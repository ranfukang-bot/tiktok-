import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { moveToTrash } from './trash.js';

// 与原油猴脚本保持一致的规则：文件名(去扩展名、去" (1)"这类重名后缀)就是商品ID。
export function productIdFromFilename(name) {
  let base = name.replace(/\.[^.]+$/, '');
  base = base.replace(/\s*\(\d+\)$/, '');
  return base.trim();
}

function isVideoFilename(name, extensions) {
  const lower = name.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext));
}

function normalizeCanonicalPath(targetPath) {
  let normalized = path.normalize(path.resolve(targetPath));
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && (normalized.endsWith('/') || normalized.endsWith('\\'))) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function canonicalizeFolder(folderPath) {
  try {
    return normalizeCanonicalPath(fs.realpathSync(folderPath));
  } catch {
    return normalizeCanonicalPath(path.resolve(folderPath));
  }
}

function normIdentityStr(value) {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : '';
  if (typeof value === 'string') return value.trim();
  return '';
}

// 将 fs.stat(..., { bigint: true }) 结果无损转换为可序列化身份字段，避免 64 位文件 ID 与纳秒时间戳丢失精度。
export function statBigIntToMeta(big) {
  const mtimeMs = typeof big.mtimeNs === 'bigint'
    ? (big.mtimeNs >= 0n ? Number((big.mtimeNs + 500_000n) / 1_000_000n) : Number(big.mtimeMs))
    : Math.round(Number(big.mtimeMs));
  return {
    isFile: typeof big.isFile === 'function' ? big.isFile() : true,
    size: Number(big.size),
    mtimeMs,
    ctimeNs: typeof big.ctimeNs === 'bigint' ? big.ctimeNs.toString() : null,
    mtimeNs: typeof big.mtimeNs === 'bigint' ? big.mtimeNs.toString() : null,
    ino: typeof big.ino === 'bigint' && big.ino > 0n ? big.ino.toString() : null,
    dev: typeof big.dev === 'bigint' && big.dev > 0n ? big.dev.toString() : null,
  };
}

// 统一文件身份比对：排队匹配、上传前校验与时长缓存共用此规则。
// 旧版队列记录缺少强身份字段时在 requireStrict=false 下仍可按 size+mtimeMs 兼容匹配，避免升级后误重发已发视频。
export function matchesFileIdentity(reference, actual, { requireStrict = false } = {}) {
  if (!reference || !actual) return false;
  if ((reference.size || 0) !== (actual.size || 0)) return false;
  if ((reference.mtimeMs || 0) !== (actual.mtimeMs || 0)) return false;

  const refFolder = normIdentityStr(reference.canonicalFolder);
  const actFolder = normIdentityStr(actual.canonicalFolder);
  if (refFolder && actFolder && refFolder !== actFolder) return false;
  if (requireStrict && refFolder && !actFolder) return false;

  for (const field of ['mtimeNs', 'ctimeNs', 'ino', 'dev']) {
    const refVal = normIdentityStr(reference[field]);
    const actVal = normIdentityStr(actual[field]);
    if (refVal && actVal && refVal !== actVal) return false;
    if (requireStrict && actVal && !refVal) return false;
  }
  return true;
}

export async function scanDirectory(rootDir, extensions, prefix = '', canonicalRoot = null) {
  const rootCanonical = canonicalRoot ?? canonicalizeFolder(rootDir);
  const dir = prefix ? path.join(rootDir, prefix) : rootDir;
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...(await scanDirectory(rootDir, extensions, relativePath, rootCanonical)));
    } else if (entry.isFile() && isVideoFilename(entry.name, extensions)) {
      const full = path.join(rootDir, relativePath);
      const meta = statBigIntToMeta(await stat(full, { bigint: true }));
      results.push({
        filename: entry.name,
        relativePath,
        productId: productIdFromFilename(entry.name),
        size: meta.size,
        mtimeMs: meta.mtimeMs,
        mtimeNs: meta.mtimeNs,
        ctimeNs: meta.ctimeNs,
        ino: meta.ino,
        dev: meta.dev,
        canonicalFolder: rootCanonical,
      });
    }
  }
  return results;
}

// 队列里的相对路径统一用 "/" 分隔（跨平台好存好比对），落到磁盘操作时才转成
// 当前系统的分隔符——跟 tiktokStudio.js 里选文件用的是同一套换算，抽出来共用。
export function resolveItemPath(videoFolder, item) {
  return path.join(videoFolder, item.relativePath.split('/').join(path.sep));
}

function isPathInsideFolder(canonicalFolder, filePath) {
  let normFile;
  try {
    normFile = normalizeCanonicalPath(fs.realpathSync(filePath));
  } catch {
    normFile = normalizeCanonicalPath(path.resolve(filePath));
  }
  const rel = path.relative(canonicalFolder, normFile);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// 捕获当次上传原文件的精确身份（含规范化根目录、相对路径、大小、修改时间及可选文件ID），
// 供自动确认与人工确认共用，防止同名替换或切换根目录后误删新视频。
export function captureFileIdentity(videoFolder, item) {
  if (typeof videoFolder !== 'string' || !videoFolder.trim()) return null;
  if (typeof item?.relativePath !== 'string' || !item.relativePath.trim()) return null;
  try {
    const canonicalFolder = canonicalizeFolder(videoFolder);
    const absolutePath = resolveItemPath(videoFolder, item);
    if (!isPathInsideFolder(canonicalFolder, absolutePath)) return null;
    const meta = statBigIntToMeta(fs.statSync(absolutePath, { bigint: true }));
    if (!meta.isFile) return null;
    return {
      videoFolder,
      canonicalFolder,
      relativePath: item.relativePath,
      size: meta.size,
      mtimeMs: meta.mtimeMs,
      mtimeNs: meta.mtimeNs,
      ctimeNs: meta.ctimeNs,
      ino: meta.ino,
      dev: meta.dev,
    };
  } catch {
    return null;
  }
}

function isValidExpectedIdentity(expectedIdentity, item) {
  if (!expectedIdentity || typeof expectedIdentity !== 'object' || Array.isArray(expectedIdentity)) return false;
  if (typeof expectedIdentity.videoFolder !== 'string' || !expectedIdentity.videoFolder.trim()) return false;
  if (typeof expectedIdentity.canonicalFolder !== 'string' || !expectedIdentity.canonicalFolder.trim()) return false;
  if (typeof expectedIdentity.relativePath !== 'string' || !expectedIdentity.relativePath.trim()) return false;
  if (!Number.isFinite(expectedIdentity.size) || expectedIdentity.size < 0) return false;
  if (!Number.isFinite(expectedIdentity.mtimeMs)) return false;
  if (expectedIdentity.relativePath !== item?.relativePath) return false;
  return true;
}

// 确认发布成功后把源文件送进回收站，让文件夹本身就是"待发布清单"：夹子里还有视频
// 就是没发完，没了就该加新的。用回收站而不是永久删除，误删还能捞回来。
// 必须先核对保存的原文件身份（规范化根目录、相对路径、大小、mtimeMs/mtimeNs、ino/dev），
// 身份缺失、根目录已变更或文件已被替换时绝不回收，仅记录警告日志以免误删新视频。
// 删除失败(文件被占用/权限问题/当前系统不支持回收站)只当警告处理，不能因为这个
// 收尾动作失败就把整条发布流程搞挂——发布本身已经成功了。
export async function deletePublishedFile(videoFolder, item, log, expectedIdentity) {
  const rel = item?.relativePath || item?.filename || '';
  if (!isValidExpectedIdentity(expectedIdentity, item)) {
    if (log) log.warn(`原文件身份缺失或无法核实，为避免误删新视频，跳过移入回收站: ${rel}`);
    return false;
  }
  const currentCanonicalFolder = typeof videoFolder === 'string' && videoFolder.trim()
    ? canonicalizeFolder(videoFolder)
    : '';
  if (!currentCanonicalFolder || currentCanonicalFolder !== expectedIdentity.canonicalFolder) {
    if (log) log.warn(`账号视频根目录已变更，无法安全核实原文件，跳过移入回收站: ${rel}`);
    return false;
  }
  const absolutePath = resolveItemPath(expectedIdentity.videoFolder, item);
  let meta;
  try {
    meta = statBigIntToMeta(fs.statSync(absolutePath, { bigint: true }));
  } catch (err) {
    if (err?.code === 'ENOENT') return true; // 已经不在了(比如手动删过)，等于达到目的
    if (log) log.warn(`无法核实待回收原文件状态，跳过移入回收站: ${rel} - ${err.message}`);
    return false;
  }
  if (!meta.isFile || !isPathInsideFolder(expectedIdentity.canonicalFolder, absolutePath)) {
    if (log) log.warn(`待回收目标路径异常或不在原根目录内，跳过移入回收站: ${rel}`);
    return false;
  }
  const mtimeMsMatch = meta.mtimeMs === expectedIdentity.mtimeMs;
  const mtimeNsMatch = expectedIdentity.mtimeNs == null || meta.mtimeNs === expectedIdentity.mtimeNs;
  const ctimeNsMatch = expectedIdentity.ctimeNs == null || meta.ctimeNs === expectedIdentity.ctimeNs;
  const inoMatch = expectedIdentity.ino == null || meta.ino === expectedIdentity.ino;
  const devMatch = expectedIdentity.dev == null || meta.dev === expectedIdentity.dev;
  if (meta.size !== expectedIdentity.size || !mtimeMsMatch || !mtimeNsMatch || !ctimeNsMatch || !inoMatch || !devMatch) {
    if (log) log.warn(`目标文件已被替换或修改（身份不匹配），跳过移入回收站以免误删新视频: ${rel}`);
    return false;
  }
  try {
    await moveToTrash(absolutePath);
    if (log) log.info(`已把发布成功的视频文件移到回收站: ${item.relativePath}`);
    return true;
  } catch (err) {
    if (log) log.warn(`发布成功了，但移到回收站失败(不影响发布结果，文件还留在原地): ${item.relativePath} - ${err.message}`);
    return false;
  }
}

// 仅在上传时、已发文件仅 ctime 变化时取样，普通扫描不读视频内容。
// 文件属性/权限变化也会更新 ctime，不能仅凭该字段把已发布的视频重新入队。
export function sampleVideo(identity) {
  if (!identity?.canonicalFolder || !identity.relativePath) return null;
  const file = resolveItemPath(identity.canonicalFolder, identity);
  let fd;
  try {
    if (!isPathInsideFolder(identity.canonicalFolder, file)) return null;
    fd = fs.openSync(file, 'r');
    const stat = () => statBigIntToMeta(fs.fstatSync(fd, { bigint: true }));
    if (!matchesFileIdentity(identity, stat())) return null;
    const hash = createHash('sha256');
    const len = Math.min(4096, identity.size);
    const buf = Buffer.alloc(len);
    const last = identity.size - len;
    for (const offset of new Set([0, Math.floor(last / 2), last])) {
      if (fs.readSync(fd, buf, 0, len, offset) !== len) return null;
      hash.update(buf);
    }
    return matchesFileIdentity(identity, stat()) ? hash.digest('hex') : null;
  } catch {
    return null;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 只读句柄，清理失败不打断扫描 */ } }
  }
}

function sameQueueFile(item, record, completed) {
  if (matchesFileIdentity(item, record)) return true;
  if (!completed || !item.ctimeNs || !record.ctimeNs ||
      item.ctimeNs === record.ctimeNs || !matchesFileIdentity({ ...item, ctimeNs: null }, record)) return false;
  // 升级前已完成的队列没有上传时的取样；不能只因属性变化就把它当作新视频。
  if (item.legacyCompleted) return true;
  if (!item.publishedSample) return false;
  const current = sampleVideo(record);
  // 不能核实是否换片时保留已发状态，避免重发。
  return !current || current === item.publishedSample;
}

function normalizedRelKey(item) {
  return String(item.relativePath || item.filename || '')
    .replaceAll('\\', '/')
    .toLowerCase();
}

// 直接对应原脚本 syncFilesIntoQueue：保留原队列顺序和已完成计数，
// 只把文件夹里已经不存在的项目真正删掉，新文件追加到队尾。
// 同名替换或变更根目录时通过规范化根目录与强文件身份（mtimeNs/ino/dev）区分新旧视频；
// 旧版队列记录缺少强身份字段时兼容按 size+mtimeMs 保留原位置并平滑补齐身份，避免误重发。
export function syncFilesIntoQueue(state, records) {
  records = [...records].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true })
  );

  if (Number.isInteger(state.pendingIndex)) {
    return { added: 0, removed: 0, total: state.items.length, resumed: false, deferred: true };
  }

  if (state.items.length === 0) {
    state.items = records;
    state.doneIndex = -1;
    return { added: records.length, removed: 0, total: records.length, resumed: false };
  }

  const previousItems = state.items;
  const previousDoneIndex = Math.min(state.doneIndex, previousItems.length - 1);
  const buckets = new Map();
  for (const r of records) {
    const key = normalizedRelKey(r);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(r);
  }
  const retainedItems = [];
  const matchedRecords = new Set();
  let retainedCompletedCount = 0;

  previousItems.forEach((item, oldIndex) => {
    const candidates = buckets.get(normalizedRelKey(item));
    if (!candidates) return;
    const currentRecord = candidates.find((cand) => !matchedRecords.has(cand) && sameQueueFile(item, cand, oldIndex <= previousDoneIndex));
    if (!currentRecord) return;
    // 队列同步时保留已有 durationMs 元数据，避免被新扫描对象冲掉。
    const preserved =
      currentRecord.durationMs == null && typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0
        ? { ...currentRecord, durationMs: item.durationMs }
        : currentRecord;
    if (oldIndex <= previousDoneIndex && item.publishedSample) {
      retainedItems.push({ ...preserved, publishedSample: item.publishedSample });
    } else if (oldIndex <= previousDoneIndex && (item.legacyCompleted || !item.ctimeNs)) {
      retainedItems.push({ ...preserved, legacyCompleted: true });
    } else {
      retainedItems.push(preserved);
    }
    matchedRecords.add(currentRecord);
    if (oldIndex <= previousDoneIndex) retainedCompletedCount += 1;
  });

  const additions = records.filter((r) => !matchedRecords.has(r));
  const removed = previousItems.length - retainedItems.length;
  state.items = [...retainedItems, ...additions];
  state.doneIndex = retainedCompletedCount - 1;

  const wasMissingFilePause = state.paused && state.pauseCode === 'missing_queue_file';
  const resumed = wasMissingFilePause && removed > 0;
  if (resumed) {
    state.paused = false;
    state.pauseReason = '';
    state.pauseCode = '';
    state.failedVideo = null;
    state.nextTime = Math.min(state.nextTime, Date.now());
  }

  return { added: additions.length, removed, total: state.items.length, resumed };
}
