import fs from 'node:fs';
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

export async function scanDirectory(rootDir, extensions, prefix = '') {
  const dir = prefix ? path.join(rootDir, prefix) : rootDir;
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...(await scanDirectory(rootDir, extensions, relativePath)));
    } else if (entry.isFile() && isVideoFilename(entry.name, extensions)) {
      const full = path.join(rootDir, relativePath);
      const info = await stat(full);
      results.push({
        filename: entry.name,
        relativePath,
        productId: productIdFromFilename(entry.name),
        size: info.size,
        mtimeMs: Math.round(info.mtimeMs),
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

function normalizeCanonicalPath(targetPath) {
  let normalized = path.normalize(path.resolve(targetPath));
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && (normalized.endsWith('/') || normalized.endsWith('\\'))) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function canonicalizeFolder(folderPath) {
  try {
    return normalizeCanonicalPath(fs.realpathSync(folderPath));
  } catch {
    return normalizeCanonicalPath(path.resolve(folderPath));
  }
}

function isPathInsideFolder(canonicalFolder, filePath) {
  let normFile;
  try {
    normFile = normalizeCanonicalPath(fs.realpathSync(filePath));
  } catch {
    normFile = normalizeCanonicalPath(path.resolve(filePath));
  }
  const rel = path.relative(canonicalFolder, normFile);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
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
    const regular = fs.statSync(absolutePath);
    if (!regular.isFile()) return null;
    const big = fs.statSync(absolutePath, { bigint: true });
    return {
      videoFolder,
      canonicalFolder,
      relativePath: item.relativePath,
      size: regular.size,
      mtimeMs: Math.round(regular.mtimeMs),
      mtimeNs: typeof big.mtimeNs === 'bigint' ? big.mtimeNs.toString() : null,
      ino: typeof big.ino === 'bigint' && big.ino > 0n ? big.ino.toString() : null,
      dev: typeof big.dev === 'bigint' && big.dev > 0n ? big.dev.toString() : null,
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
  let regular;
  let big;
  try {
    regular = fs.statSync(absolutePath);
    big = fs.statSync(absolutePath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return true; // 已经不在了(比如手动删过)，等于达到目的
    if (log) log.warn(`无法核实待回收原文件状态，跳过移入回收站: ${rel} - ${err.message}`);
    return false;
  }
  if (!regular.isFile() || !isPathInsideFolder(expectedIdentity.canonicalFolder, absolutePath)) {
    if (log) log.warn(`待回收目标路径异常或不在原根目录内，跳过移入回收站: ${rel}`);
    return false;
  }
  const mtimeMsMatch = Math.round(regular.mtimeMs) === expectedIdentity.mtimeMs;
  const mtimeNsMatch = expectedIdentity.mtimeNs == null || typeof big.mtimeNs !== 'bigint'
    || big.mtimeNs.toString() === expectedIdentity.mtimeNs;
  const inoMatch = expectedIdentity.ino == null || typeof big.ino !== 'bigint' || big.ino <= 0n
    || big.ino.toString() === expectedIdentity.ino;
  const devMatch = expectedIdentity.dev == null || typeof big.dev !== 'bigint' || big.dev <= 0n
    || big.dev.toString() === expectedIdentity.dev;
  if (regular.size !== expectedIdentity.size || !mtimeMsMatch || !mtimeNsMatch || !inoMatch || !devMatch) {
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

function queueIdentity(item) {
  return `${(item.relativePath || item.filename).toLowerCase()}|${item.size || 0}|${item.mtimeMs || 0}`;
}

// 直接对应原脚本 syncFilesIntoQueue：保留原队列顺序和已完成计数，
// 只把文件夹里已经不存在的项目真正删掉，新文件追加到队尾。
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
  const currentByIdentity = new Map(records.map((r) => [queueIdentity(r), r]));
  const retainedItems = [];
  const retainedIdentities = new Set();
  let retainedCompletedCount = 0;

  previousItems.forEach((item, oldIndex) => {
    const identity = queueIdentity(item);
    const currentRecord = currentByIdentity.get(identity);
    if (!currentRecord) return;
    // 队列同步时保留已有 durationMs 元数据，避免被新扫描对象冲掉。
    const preserved =
      currentRecord.durationMs == null && typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0
        ? { ...currentRecord, durationMs: item.durationMs }
        : currentRecord;
    retainedItems.push(preserved);
    retainedIdentities.add(identity);
    if (oldIndex <= previousDoneIndex) retainedCompletedCount += 1;
  });

  const additions = records.filter((r) => !retainedIdentities.has(queueIdentity(r)));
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
