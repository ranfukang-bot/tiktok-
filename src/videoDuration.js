import * as fsp from 'node:fs/promises';
import fs, { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { statBigIntToMeta } from './folderScanner.js';

export const DEFAULT_SHORT_VIDEO_MAX_SECONDS = 15.5;
export const DEFAULT_PROBE_CONCURRENCY = 2;
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_STABILITY_WINDOW_MS = 2_500;
export const DEFAULT_STABILITY_DELAY_MS = 1_000;
export const DEFAULT_ZERO_BYTE_GRACE_MS = 3_000;
export const DEFAULT_RETRY_BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];
export const DEFAULT_MAX_PROBE_RETRIES = 5;
const CACHE_PERSIST_DEBOUNCE_MS = 300;
const CACHE_VERSION = 4;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 独立放在 state/cache 下，与 state/<账号名>.json 账号状态文件物理隔离，绝不与历史同名账号冲突。
const CACHE_DIR = path.join(__dirname, '..', 'state', 'cache');
const CACHE_PATH = path.join(CACHE_DIR, 'video-durations.json');

// ==================== 纯分类与阈值工具 ====================

export function normalizeShortVideoMaxSeconds(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_SHORT_VIDEO_MAX_SECONDS;
  return num;
}

export function classifyVideoDuration(durationMs, shortVideoMaxSeconds = DEFAULT_SHORT_VIDEO_MAX_SECONDS) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return 'unknown';
  }
  const thresholdMs = Math.round(normalizeShortVideoMaxSeconds(shortVideoMaxSeconds) * 1000);
  return durationMs <= thresholdMs ? 'short' : 'long';
}

// ==================== 流式容器元数据解析（零外部依赖） ====================

function wallNow() {
  return Math.round(performance.timeOrigin + performance.now());
}

function createDeadline(timeoutMs) {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const endAt = performance.now() + limit;
  const check = () => {
    if (performance.now() >= endAt) {
      const err = new Error(`视频时长识别超时（超过 ${Math.max(1, Math.round(limit))}ms）`);
      err.code = 'PROBE_TIMEOUT';
      throw err;
    }
  };
  return { endAt, limit, check };
}

async function readExact(fh, position, length, deadline) {
  deadline.check();
  if (length <= 0) return Buffer.alloc(0);
  if (length > 2 * 1024 * 1024) {
    throw new Error('容器元数据块异常过大，已跳过以保护内存');
  }
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    deadline.check();
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

const VALID_BMFF_TOP_TYPES = new Set([
  'ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'styp', 'moof', 'uuid', 'meta', 'pdin', 'sidx', 'mfra',
]);

async function readBmffBoxHeader(fh, offset, parentEnd, deadline) {
  if (offset + 8 > parentEnd) return null;
  const hdr = await readExact(fh, offset, 8, deadline);
  if (hdr.length < 8) return null;
  const rawSize = hdr.readUInt32BE(0);
  const type = hdr.toString('ascii', 4, 8);
  let headerSize = 8;
  let boxSize;
  if (rawSize === 1) {
    if (offset + 16 > parentEnd) throw new Error(`MP4/MOV 64位盒头不完整: ${type}`);
    const ext = await readExact(fh, offset + 8, 8, deadline);
    if (ext.length < 8) throw new Error(`MP4/MOV 64位盒头读取失败: ${type}`);
    const big = ext.readBigUInt64BE(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`MP4/MOV 盒尺寸异常: ${type}`);
    boxSize = Number(big);
    headerSize = 16;
  } else if (rawSize === 0) {
    boxSize = parentEnd - offset;
  } else {
    boxSize = rawSize;
  }
  if (boxSize < headerSize) throw new Error(`MP4/MOV 盒尺寸非法: ${type} (${boxSize})`);
  const end = Math.min(parentEnd, offset + boxSize);
  const truncated = offset + boxSize > parentEnd;
  return { type, offset, dataOffset: offset + headerSize, size: boxSize, headerSize, end, truncated };
}

function durationFromScale(duration, timescale) {
  if (typeof duration === 'bigint') {
    if (duration <= 0n || !Number.isFinite(timescale) || timescale <= 0) return null;
    const ms = Number((duration * 1000n) / BigInt(timescale));
    const rem = Number((duration * 1000n) % BigInt(timescale));
    const rounded = Math.round(ms + rem / timescale);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
  }
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(timescale) || timescale <= 0) return null;
  const ms = Math.round((duration / timescale) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

async function parseMvhd(fh, box, deadline) {
  const len = Math.min(36, box.end - box.dataOffset);
  if (len < 20) return null;
  const buf = await readExact(fh, box.dataOffset, len, deadline);
  const version = buf[0];
  if (version === 0 && buf.length >= 20) {
    const timescale = buf.readUInt32BE(12);
    const duration = buf.readUInt32BE(16);
    if (timescale <= 0) return null;
    return { timescale, duration: duration === 0xFFFFFFFF ? 0 : duration };
  }
  if (version === 1 && buf.length >= 32) {
    const timescale = buf.readUInt32BE(20);
    const duration = buf.readBigUInt64BE(24);
    if (timescale <= 0) return null;
    return { timescale, duration: duration === 0xFFFFFFFFFFFFFFFFn ? 0n : duration };
  }
  return null;
}

async function parseTkhd(fh, box, deadline) {
  const len = Math.min(40, box.end - box.dataOffset);
  if (len < 24) return null;
  const buf = await readExact(fh, box.dataOffset, len, deadline);
  const version = buf[0];
  if (version === 0 && buf.length >= 24) {
    const trackId = buf.readUInt32BE(12);
    const duration = buf.readUInt32BE(20);
    return { trackId, duration: duration === 0xFFFFFFFF ? 0 : duration };
  }
  if (version === 1 && buf.length >= 36) {
    const trackId = buf.readUInt32BE(20);
    const duration = buf.readBigUInt64BE(28);
    return { trackId, duration: duration === 0xFFFFFFFFFFFFFFFFn ? 0n : duration };
  }
  return null;
}

async function parseMdhd(fh, box, deadline) {
  const len = Math.min(36, box.end - box.dataOffset);
  if (len < 20) return null;
  const buf = await readExact(fh, box.dataOffset, len, deadline);
  const version = buf[0];
  if (version === 0 && buf.length >= 20) {
    const timescale = buf.readUInt32BE(12);
    const duration = buf.readUInt32BE(16);
    if (timescale <= 0) return null;
    return { timescale, duration: duration === 0xFFFFFFFF ? 0 : duration };
  }
  if (version === 1 && buf.length >= 32) {
    const timescale = buf.readUInt32BE(20);
    const duration = buf.readBigUInt64BE(24);
    if (timescale <= 0) return null;
    return { timescale, duration: duration === 0xFFFFFFFFFFFFFFFFn ? 0n : duration };
  }
  return null;
}

async function parseHdlr(fh, box, deadline) {
  const len = Math.min(12, box.end - box.dataOffset);
  if (len < 12) return null;
  const buf = await readExact(fh, box.dataOffset, len, deadline);
  return buf.toString('ascii', 8, 12);
}

async function parseMvex(fh, box, deadline, state) {
  let offset = box.dataOffset;
  let count = 0;
  while (offset + 8 <= box.end && count++ < 1024) {
    const child = await readBmffBoxHeader(fh, offset, box.end, deadline);
    if (!child) break;
    if (child.type === 'mehd') {
      const len = Math.min(12, child.end - child.dataOffset);
      if (len >= 8) {
        const buf = await readExact(fh, child.dataOffset, len, deadline);
        const version = buf[0];
        if (version === 0) state.mehdDuration = buf.readUInt32BE(4);
        else if (version === 1 && buf.length >= 12) state.mehdDuration = buf.readBigUInt64BE(4);
      }
    } else if (child.type === 'trex') {
      const len = Math.min(20, child.end - child.dataOffset);
      if (len >= 16) {
        const buf = await readExact(fh, child.dataOffset, len, deadline);
        const trackId = buf.readUInt32BE(4);
        const defaultSampleDuration = buf.readUInt32BE(12);
        if (trackId > 0 && defaultSampleDuration > 0) {
          state.trexDefaultDurations.set(trackId, defaultSampleDuration);
        }
      }
    }
    offset = child.end;
  }
}

async function parseStts(fh, box, deadline) {
  const avail = box.end - box.dataOffset;
  if (avail < 8) return null;
  const hdr = await readExact(fh, box.dataOffset, 8, deadline);
  if (hdr.length < 8) return null;
  const entryCount = hdr.readUInt32BE(4);
  if (entryCount === 0) return { sampleCount: 0n, duration: 0n };
  if (entryCount > 5_000_000) return null;
  let remaining = entryCount;
  let pos = box.dataOffset + 8;
  let sampleCount = 0n;
  let duration = 0n;
  const chunkEntries = 4096;
  while (remaining > 0 && pos + 8 <= box.end) {
    const take = Math.min(remaining, chunkEntries, Math.floor((box.end - pos) / 8));
    if (take <= 0) break;
    const buf = await readExact(fh, pos, take * 8, deadline);
    for (let i = 0; i < take; i++) {
      const count = BigInt(buf.readUInt32BE(i * 8));
      const delta = BigInt(buf.readUInt32BE(i * 8 + 4));
      sampleCount += count;
      duration += count * delta;
    }
    pos += take * 8;
    remaining -= take;
  }
  return { sampleCount, duration };
}

async function parseMdia(fh, box, deadline, track) {
  let offset = box.dataOffset;
  let count = 0;
  while (offset + 8 <= box.end && count++ < 256) {
    const child = await readBmffBoxHeader(fh, offset, box.end, deadline);
    if (!child) break;
    if (child.type === 'mdhd') {
      track.mdhd = await parseMdhd(fh, child, deadline);
    } else if (child.type === 'hdlr') {
      track.handlerType = await parseHdlr(fh, child, deadline);
    } else if (child.type === 'minf') {
      // 仅记录 stts 盒坐标，普通渐进式 MP4 无需额外读取，混合分片 MP4 才按需读取初始样本时长。
      let mOff = child.dataOffset;
      let mCount = 0;
      while (mOff + 8 <= child.end && mCount++ < 256) {
        const minfChild = await readBmffBoxHeader(fh, mOff, child.end, deadline);
        if (!minfChild) break;
        if (minfChild.type === 'stbl') {
          let sOff = minfChild.dataOffset;
          let sCount = 0;
          while (sOff + 8 <= minfChild.end && sCount++ < 256) {
            const stblChild = await readBmffBoxHeader(fh, sOff, minfChild.end, deadline);
            if (!stblChild) break;
            if (stblChild.type === 'stts') {
              track.sttsBox = { dataOffset: stblChild.dataOffset, end: stblChild.end };
            }
            sOff = stblChild.end;
          }
        }
        mOff = minfChild.end;
      }
    }
    offset = child.end;
  }
}

async function parseTrak(fh, box, deadline) {
  const track = { trackId: null, tkhdDuration: null, mdhd: null, handlerType: null, sttsBox: null };
  let offset = box.dataOffset;
  let count = 0;
  while (offset + 8 <= box.end && count++ < 256) {
    const child = await readBmffBoxHeader(fh, offset, box.end, deadline);
    if (!child) break;
    if (child.type === 'tkhd') {
      const tkhd = await parseTkhd(fh, child, deadline);
      if (tkhd) {
        track.trackId = tkhd.trackId;
        track.tkhdDuration = tkhd.duration;
      }
    } else if (child.type === 'mdia') {
      await parseMdia(fh, child, deadline, track);
    }
    offset = child.end;
  }
  return track;
}

async function parseSidx(fh, box, deadline) {
  const avail = box.end - box.dataOffset;
  if (avail < 24) return null;
  const headerLen = Math.min(32, avail);
  const hdr = await readExact(fh, box.dataOffset, headerLen, deadline);
  const version = hdr[0];
  const referenceId = hdr.readUInt32BE(4);
  const timescale = hdr.readUInt32BE(8);
  if (timescale <= 0) return null;
  const refCountOffset = version === 0 ? 22 : 30;
  if (hdr.length < refCountOffset + 2) return null;
  const refCount = hdr.readUInt16BE(refCountOffset);
  if (refCount <= 0 || refCount > 50_000) return null;
  const refsStart = box.dataOffset + refCountOffset + 2;
  let totalDuration = 0n;
  let hasLeafRefs = false;
  let remaining = refCount;
  let pos = refsStart;
  const chunkEntries = 2048;
  while (remaining > 0 && pos + 12 <= box.end) {
    const take = Math.min(remaining, chunkEntries, Math.floor((box.end - pos) / 12));
    if (take <= 0) break;
    const buf = await readExact(fh, pos, take * 12, deadline);
    for (let i = 0; i < take; i++) {
      const refWord0 = buf.readUInt32BE(i * 12);
      // 仅累加 reference_type === 0 的叶子媒体段，避免重复统计嵌套 sidx。
      if ((refWord0 & 0x80000000) === 0) {
        totalDuration += BigInt(buf.readUInt32BE(i * 12 + 4));
        hasLeafRefs = true;
      }
    }
    pos += take * 12;
    remaining -= take;
  }
  return { referenceId, timescale, subsegmentDuration: totalDuration, hasLeafRefs };
}

async function parseTrunDuration(fh, sub, deadline, defaultDur) {
  const len = Math.min(20, sub.end - sub.dataOffset);
  if (len < 8) return 0n;
  const hdr = await readExact(fh, sub.dataOffset, len, deadline);
  const flags = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
  const sampleCount = hdr.readUInt32BE(4);
  const hasDataOffset = Boolean(flags & 0x000001);
  const hasFirstFlags = Boolean(flags & 0x000004);
  const hasDur = Boolean(flags & 0x000100);
  const hasSize = Boolean(flags & 0x000200);
  const hasFlags = Boolean(flags & 0x000400);
  const hasCto = Boolean(flags & 0x000800);
  if (!hasDur) return BigInt(sampleCount) * BigInt(defaultDur);
  let sum = 0n;
  const entrySize = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
  let pos = sub.dataOffset + 8 + (hasDataOffset ? 4 : 0) + (hasFirstFlags ? 4 : 0);
  let rem = sampleCount;
  const batch = Math.max(1, Math.floor(65536 / Math.max(4, entrySize)));
  while (rem > 0 && pos + entrySize <= sub.end) {
    const take = Math.min(rem, batch, Math.floor((sub.end - pos) / entrySize));
    if (take <= 0) break;
    const buf = await readExact(fh, pos, take * entrySize, deadline);
    for (let i = 0; i < take; i++) {
      sum += BigInt(buf.readUInt32BE(i * entrySize));
    }
    pos += take * entrySize;
    rem -= take;
  }
  return sum;
}

async function parseMoof(fh, box, deadline, trexDefaultDurations, fragmentStats) {
  let offset = box.dataOffset;
  let count = 0;
  while (offset + 8 <= box.end && count++ < 1024) {
    const child = await readBmffBoxHeader(fh, offset, box.end, deadline);
    if (!child) break;
    if (child.type === 'traf') {
      let tOff = child.dataOffset;
      let tCount = 0;
      let trackId = null;
      let defaultDur = 0;
      let tfdt = null;
      const trunBoxes = [];
      while (tOff + 8 <= child.end && tCount++ < 512) {
        const sub = await readBmffBoxHeader(fh, tOff, child.end, deadline);
        if (!sub) break;
        if (sub.type === 'tfhd') {
          const len = Math.min(32, sub.end - sub.dataOffset);
          if (len >= 8) {
            const buf = await readExact(fh, sub.dataOffset, len, deadline);
            const flags = (buf[1] << 16) | (buf[2] << 8) | buf[3];
            trackId = buf.readUInt32BE(4);
            let p = 8;
            if (flags & 0x000001) p += 8; // base-data-offset
            if (flags & 0x000002) p += 4; // sample-description-index
            if ((flags & 0x000008) && p + 4 <= buf.length) {
              defaultDur = buf.readUInt32BE(p);
            } else {
              defaultDur = trexDefaultDurations.get(trackId) || 0;
            }
          }
        } else if (sub.type === 'tfdt') {
          const avail = sub.end - sub.dataOffset;
          if (avail >= 8) {
            const buf = await readExact(fh, sub.dataOffset, Math.min(12, avail), deadline);
            const version = buf[0];
            if (version === 0 && buf.length >= 8) {
              tfdt = BigInt(buf.readUInt32BE(4));
            } else if (version === 1 && buf.length >= 12) {
              tfdt = buf.readBigUInt64BE(4);
            }
          }
        } else if (sub.type === 'trun') {
          trunBoxes.push(sub);
        }
        tOff = sub.end;
      }
      if (trackId && trunBoxes.length > 0) {
        let trafDur = 0n;
        for (const trun of trunBoxes) {
          trafDur += await parseTrunDuration(fh, trun, deadline, defaultDur);
        }
        let rec = fragmentStats.get(trackId);
        if (!rec) {
          rec = { summedDur: 0n, hasTfdt: false, minTfdt: 0n, maxTfdtEnd: 0n };
          fragmentStats.set(trackId, rec);
        }
        rec.summedDur += trafDur;
        if (tfdt !== null) {
          const trafEnd = tfdt + trafDur;
          if (!rec.hasTfdt) {
            rec.hasTfdt = true;
            rec.minTfdt = tfdt;
            rec.maxTfdtEnd = trafEnd;
          } else {
            if (tfdt < rec.minTfdt) rec.minTfdt = tfdt;
            if (trafEnd > rec.maxTfdtEnd) rec.maxTfdtEnd = trafEnd;
          }
        }
      }
    }
    offset = child.end;
  }
}

async function parseMp4OrMovDurationMs(fh, fileSize, deadline) {
  let offset = 0;
  let boxCount = 0;
  let mvhd = null;
  let mehdDuration = null;
  const trexDefaultDurations = new Map();
  const tracks = [];
  let sawMoov = false;
  let totalMdatPayloadBytes = 0;
  const sidxEntries = [];
  const moofBoxes = [];
  let moofOverflow = false;
  const MAX_TOP_BOXES = 16_384;

  // 始终遍历全部顶层盒（仅读 8-16B 盒头并跳过 mdat 负载），以验证媒体完整性并汇总全部 fMP4 分片。
  while (offset + 8 <= fileSize && boxCount < MAX_TOP_BOXES) {
    const box = await readBmffBoxHeader(fh, offset, fileSize, deadline);
    if (!box) break;
    if (boxCount === 0 && !VALID_BMFF_TOP_TYPES.has(box.type)) {
      throw new Error(`不是有效的 MP4/MOV 容器（首盒类型为 ${box.type}）`);
    }
    if (box.truncated) {
      throw new Error(`MP4/MOV 容器被截断（${box.type} 盒声明范围超出文件大小，文件可能损坏或未写完）`);
    }
    boxCount += 1;
    if (box.type === 'moov') {
      sawMoov = true;
      let childOff = box.dataOffset;
      let childCount = 0;
      const state = { mehdDuration: null, trexDefaultDurations };
      while (childOff + 8 <= box.end && childCount++ < 4096) {
        const child = await readBmffBoxHeader(fh, childOff, box.end, deadline);
        if (!child) break;
        if (child.truncated) {
          throw new Error(`MP4/MOV 元数据子盒(${child.type})被截断，文件可能损坏或未写完`);
        }
        if (child.type === 'mvhd') {
          mvhd = await parseMvhd(fh, child, deadline);
        } else if (child.type === 'trak') {
          tracks.push(await parseTrak(fh, child, deadline));
        } else if (child.type === 'mvex') {
          await parseMvex(fh, child, deadline, state);
        }
        childOff = child.end;
      }
      if (state.mehdDuration !== null) mehdDuration = state.mehdDuration;
    } else if (box.type === 'mdat') {
      totalMdatPayloadBytes += Math.max(0, box.end - box.dataOffset);
    } else if (box.type === 'sidx') {
      const sidx = await parseSidx(fh, box, deadline);
      if (sidx && sidx.hasLeafRefs) sidxEntries.push(sidx);
    } else if (box.type === 'moof') {
      if (moofBoxes.length < 16_384) moofBoxes.push(box);
      else moofOverflow = true;
    }
    if (box.end <= offset) break;
    offset = box.end;
  }

  if (boxCount >= MAX_TOP_BOXES && offset < fileSize) {
    throw new Error('MP4/MOV 顶层盒数量超出解析上限，无法可靠读取完整时长');
  }
  if (offset < fileSize && fileSize - offset < 8) {
    throw new Error('MP4/MOV 尾部盒头不完整（文件可能损坏或未写完）');
  }
  if (!sawMoov) {
    throw new Error('未找到视频时长元数据（缺少 moov 盒，文件可能损坏或未写完）');
  }
  if (totalMdatPayloadBytes <= 0) {
    throw new Error('MP4/MOV 缺少有效媒体数据（mdat 为空，文件可能损坏或未写完）');
  }

  const pickMax = (list) => list.reduce((best, v) => (v !== null && (best === null || v > best) ? v : best), null);
  const videoTracks = tracks.filter((t) => t.handlerType === 'vide');
  const videoTrackIds = new Set(videoTracks.map((t) => t.trackId).filter((id) => Number.isFinite(id)));

  const mvhdMs = mvhd ? durationFromScale(mvhd.duration, mvhd.timescale) : null;
  const mehdMs = mvhd && mehdDuration !== null ? durationFromScale(mehdDuration, mvhd.timescale) : null;

  // 分片与混合分片 MP4：依据同一视频轨的初始样本(stts)与分片时间线(tfdt/trun/timescale)求完整时长，
  // 既不漏算普通首段+分片续段的混合 MP4，也不把总片长与片段时长盲目相加或音视频双算。
  let moofMs = null;
  if (moofBoxes.length > 0 && !moofOverflow && tracks.length > 0) {
    const fragmentStats = new Map();
    for (const moof of moofBoxes) {
      await parseMoof(fh, moof, deadline, trexDefaultDurations, fragmentStats);
    }
    const targetTracks = videoTracks.length ? videoTracks : tracks;
    const candidates = [];
    for (const t of targetTracks) {
      if (!t.mdhd?.timescale) {
        candidates.push(null);
        continue;
      }
      const stts = t.sttsBox ? await parseStts(fh, t.sttsBox, deadline) : null;
      const initialDur = stts && stts.sampleCount > 0n ? stts.duration : 0n;
      const frag = fragmentStats.get(t.trackId);
      let trackTicks;
      if (!frag) {
        trackTicks = initialDur > 0n ? initialDur : (t.mdhd.duration ? BigInt(t.mdhd.duration) : 0n);
      } else {
        const tfdtSpan = frag.hasTfdt && frag.maxTfdtEnd > frag.minTfdt ? (frag.maxTfdtEnd - frag.minTfdt) : 0n;
        const fragDur = frag.summedDur > tfdtSpan ? frag.summedDur : tfdtSpan;
        if (initialDur > 0n) {
          if (frag.hasTfdt && frag.maxTfdtEnd > initialDur && frag.minTfdt <= initialDur + BigInt(t.mdhd.timescale) * 5n) {
            trackTicks = frag.maxTfdtEnd;
          } else {
            trackTicks = initialDur + fragDur;
          }
        } else {
          trackTicks = fragDur;
        }
      }
      candidates.push(trackTicks > 0n ? durationFromScale(trackTicks, t.mdhd.timescale) : null);
    }
    moofMs = pickMax(candidates);
  }

  let sidxMs = null;
  if (sidxEntries.length > 0) {
    const perTrackMs = new Map();
    for (const entry of sidxEntries) {
      const ms = (Number(entry.subsegmentDuration) / entry.timescale) * 1000;
      if (Number.isFinite(ms) && ms > 0) {
        perTrackMs.set(entry.referenceId, (perTrackMs.get(entry.referenceId) || 0) + ms);
      }
    }
    const preferredIds = videoTrackIds.size > 0
      ? [...perTrackMs.keys()].filter((id) => videoTrackIds.has(id))
      : [];
    const idsToCheck = preferredIds.length > 0 ? preferredIds : [...perTrackMs.keys()];
    const rawMax = pickMax(idsToCheck.map((id) => perTrackMs.get(id) ?? null));
    if (rawMax !== null && rawMax > 0) sidxMs = Math.round(rawMax);
  }

  // 分片 MP4 优先使用完整时间线聚合结果，避免把仅包含首段的 mvhd/sidx 当成整片时长。
  if (moofBoxes.length > 0) {
    const fragMs = moofMs !== null ? moofMs : sidxMs;
    if (fragMs !== null && mvhdMs !== null) return Math.max(mvhdMs, fragMs);
    if (fragMs !== null) return fragMs;
    if (mehdMs !== null && mvhdMs !== null) return Math.max(mvhdMs, mehdMs);
    if (mehdMs !== null) return mehdMs;
    if (mvhdMs !== null) return mvhdMs;
  } else {
    if (mvhdMs !== null) return mvhdMs;
    if (mehdMs !== null) return mehdMs;
    if (sidxMs !== null) return sidxMs;
  }

  // 回退：优先视频轨 mdhd -> tkhd -> 任意轨 mdhd -> tkhd
  const videoMdhdMs = pickMax(videoTracks.map((t) => t.mdhd ? durationFromScale(t.mdhd.duration, t.mdhd.timescale) : null));
  if (videoMdhdMs !== null) return videoMdhdMs;
  if (mvhd) {
    const videoTkhdMs = pickMax(videoTracks.map((t) => t.tkhdDuration != null ? durationFromScale(t.tkhdDuration, mvhd.timescale) : null));
    if (videoTkhdMs !== null) return videoTkhdMs;
  }
  const anyMdhdMs = pickMax(tracks.map((t) => t.mdhd ? durationFromScale(t.mdhd.duration, t.mdhd.timescale) : null));
  if (anyMdhdMs !== null) return anyMdhdMs;
  if (mvhd) {
    const anyTkhdMs = pickMax(tracks.map((t) => t.tkhdDuration != null ? durationFromScale(t.tkhdDuration, mvhd.timescale) : null));
    if (anyTkhdMs !== null) return anyTkhdMs;
  }

  throw new Error('未找到有效的视频时长元数据（文件可能损坏或缺少时长字段）');
}

// ==================== WebM / Matroska (EBML) ====================

const EBML_ID_EBML = 0x1A45DFA3;
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_SEEK_HEAD = 0x114D9B74;
const EBML_ID_SEEK = 0x4DBB;
const EBML_ID_SEEK_ID = 0x53AB;
const EBML_ID_SEEK_POS = 0x53AC;
const EBML_ID_INFO = 0x1549A966;
const EBML_ID_TIMESTAMP_SCALE = 0x2AD7B1;
const EBML_ID_DURATION = 0x4489;
const EBML_ID_CUES = 0x1C53BB6B;
const EBML_ID_CUE_POINT = 0xBB;
const EBML_ID_CUE_TIME = 0xB3;
const EBML_ID_CLUSTER = 0x1F43B675;
const EBML_ID_CLUSTER_TS = 0xE7;
const EBML_ID_SIMPLE_BLOCK = 0xA3;
const EBML_ID_BLOCK_GROUP = 0xA0;
const EBML_ID_BLOCK = 0xA1;

async function readEbmlHeader(fh, offset, limitEnd, deadline) {
  if (offset + 2 > limitEnd) return null;
  const maxPeek = Math.min(16, limitEnd - offset);
  const buf = await readExact(fh, offset, maxPeek, deadline);
  if (buf.length < 2) return null;
  const firstId = buf[0];
  if (firstId === 0) return null;
  let idLen = 0;
  for (let i = 0; i < 4; i++) {
    if (firstId & (0x80 >> i)) { idLen = i + 1; break; }
  }
  if (!idLen || idLen > buf.length) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + buf[i];

  if (idLen >= buf.length) return null;
  const firstSize = buf[idLen];
  if (firstSize === 0) return null;
  let sizeLen = 0;
  for (let i = 0; i < 8; i++) {
    if (firstSize & (0x80 >> i)) { sizeLen = i + 1; break; }
  }
  if (!sizeLen || idLen + sizeLen > buf.length) return null;

  const mask = 0x7F >> (sizeLen - 1);
  let val = BigInt(firstSize & mask);
  let allOnes = (firstSize & mask) === mask;
  for (let i = 1; i < sizeLen; i++) {
    const b = buf[idLen + i];
    if (b !== 0xFF) allOnes = false;
    val = (val << 8n) | BigInt(b);
  }
  const dataOffset = offset + idLen + sizeLen;
  if (allOnes) return { id, dataOffset, size: null, end: limitEnd };
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('EBML 元素尺寸异常');
  const size = Number(val);
  return { id, dataOffset, size, end: Math.min(limitEnd, dataOffset + size) };
}

function readUIntBE(buf) {
  let out = 0n;
  for (let i = 0; i < buf.length; i++) out = (out << 8n) | BigInt(buf[i]);
  return Number(out);
}

function readEbmlVintLength(firstByte) {
  for (let i = 0; i < 8; i++) {
    if (firstByte & (0x80 >> i)) return i + 1;
  }
  return 0;
}

async function parseEbmlInfo(fh, el, deadline) {
  if (el.size !== null && el.size > 1024 * 1024) return { timestampScale: 1_000_000, duration: null };
  let offset = el.dataOffset;
  let timestampScale = 1_000_000;
  let duration = null;
  let count = 0;
  while (offset + 2 <= el.end && count++ < 1024) {
    const child = await readEbmlHeader(fh, offset, el.end, deadline);
    if (!child || child.size === null) break;
    if (child.id === EBML_ID_TIMESTAMP_SCALE && child.size >= 1 && child.size <= 8) {
      const buf = await readExact(fh, child.dataOffset, child.size, deadline);
      const scale = readUIntBE(buf);
      if (Number.isFinite(scale) && scale > 0) timestampScale = scale;
    } else if (child.id === EBML_ID_DURATION && (child.size === 4 || child.size === 8)) {
      const buf = await readExact(fh, child.dataOffset, child.size, deadline);
      const d = child.size === 4 ? buf.readFloatBE(0) : buf.readDoubleBE(0);
      if (Number.isFinite(d) && d > 0) duration = d;
    }
    if (child.end <= offset) break;
    offset = child.end;
  }
  return { timestampScale, duration };
}

async function parseEbmlSeekHead(fh, el, segmentDataOffset, deadline) {
  const positions = {};
  let offset = el.dataOffset;
  let count = 0;
  while (offset + 2 <= el.end && count++ < 256) {
    const child = await readEbmlHeader(fh, offset, el.end, deadline);
    if (!child || child.size === null) break;
    if (child.id === EBML_ID_SEEK) {
      let sOff = child.dataOffset;
      let seekId = null;
      let seekPos = null;
      let sc = 0;
      while (sOff + 2 <= child.end && sc++ < 16) {
        const sub = await readEbmlHeader(fh, sOff, child.end, deadline);
        if (!sub || sub.size === null) break;
        if (sub.id === EBML_ID_SEEK_ID && sub.size >= 1 && sub.size <= 4) {
          const buf = await readExact(fh, sub.dataOffset, sub.size, deadline);
          seekId = readUIntBE(buf);
        } else if (sub.id === EBML_ID_SEEK_POS && sub.size >= 1 && sub.size <= 8) {
          const buf = await readExact(fh, sub.dataOffset, sub.size, deadline);
          seekPos = readUIntBE(buf);
        }
        if (sub.end <= sOff) break;
        sOff = sub.end;
      }
      if (seekId !== null && seekPos !== null && Number.isFinite(seekPos) && seekPos >= 0) {
        if (positions[seekId] === undefined) positions[seekId] = segmentDataOffset + seekPos;
      }
    }
    if (child.end <= offset) break;
    offset = child.end;
  }
  return positions;
}

async function parseEbmlCuesMaxTime(fh, el, deadline) {
  let offset = el.dataOffset;
  let maxTime = null;
  let count = 0;
  while (offset + 2 <= el.end && count++ < 100_000) {
    const child = await readEbmlHeader(fh, offset, el.end, deadline);
    if (!child || child.size === null) break;
    if (child.id === EBML_ID_CUE_POINT) {
      let pOff = child.dataOffset;
      let pc = 0;
      while (pOff + 2 <= child.end && pc++ < 16) {
        const sub = await readEbmlHeader(fh, pOff, child.end, deadline);
        if (!sub || sub.size === null) break;
        if (sub.id === EBML_ID_CUE_TIME && sub.size >= 1 && sub.size <= 8) {
          const buf = await readExact(fh, sub.dataOffset, sub.size, deadline);
          const t = readUIntBE(buf);
          if (Number.isFinite(t) && (maxTime === null || t > maxTime)) maxTime = t;
        }
        if (sub.end <= pOff) break;
        pOff = sub.end;
      }
    }
    if (child.end <= offset) break;
    offset = child.end;
  }
  return maxTime;
}

async function parseClusterMaxTimestamp(fh, cluster, deadline) {
  let offset = cluster.dataOffset;
  let clusterTs = null;
  let maxRel = 0;
  let count = 0;
  while (offset + 2 <= cluster.end && count++ < 4096) {
    const child = await readEbmlHeader(fh, offset, cluster.end, deadline);
    if (!child || child.size === null) break;
    if (child.id === EBML_ID_CLUSTER_TS && child.size >= 1 && child.size <= 8) {
      const buf = await readExact(fh, child.dataOffset, child.size, deadline);
      clusterTs = readUIntBE(buf);
    } else if (child.id === EBML_ID_SIMPLE_BLOCK && child.size >= 4) {
      const peekLen = Math.min(12, child.size);
      const buf = await readExact(fh, child.dataOffset, peekLen, deadline);
      const vlen = readEbmlVintLength(buf[0]);
      if (vlen > 0 && vlen + 2 <= buf.length) {
        const rel = buf.readInt16BE(vlen);
        if (rel > maxRel) maxRel = rel;
      }
    } else if (child.id === EBML_ID_BLOCK_GROUP) {
      let bOff = child.dataOffset;
      let bc = 0;
      while (bOff + 2 <= child.end && bc++ < 16) {
        const sub = await readEbmlHeader(fh, bOff, child.end, deadline);
        if (!sub || sub.size === null) break;
        if (sub.id === EBML_ID_BLOCK && sub.size >= 4) {
          const peekLen = Math.min(12, sub.size);
          const buf = await readExact(fh, sub.dataOffset, peekLen, deadline);
          const vlen = readEbmlVintLength(buf[0]);
          if (vlen > 0 && vlen + 2 <= buf.length) {
            const rel = buf.readInt16BE(vlen);
            if (rel > maxRel) maxRel = rel;
          }
        }
        if (sub.end <= bOff) break;
        bOff = sub.end;
      }
    } else if (cluster.size === null && (child.id === EBML_ID_CLUSTER || child.id === EBML_ID_CUES || child.id === EBML_ID_INFO)) {
      break;
    }
    if (child.end <= offset) break;
    offset = child.end;
  }
  return clusterTs === null ? null : clusterTs + maxRel;
}

async function parseWebmDurationMs(fh, fileSize, deadline) {
  const ebml = await readEbmlHeader(fh, 0, fileSize, deadline);
  if (!ebml || ebml.id !== EBML_ID_EBML || ebml.size === null) {
    throw new Error('不是有效的 WebM/MKV 容器');
  }
  const segment = await readEbmlHeader(fh, ebml.end, fileSize, deadline);
  if (!segment || segment.id !== EBML_ID_SEGMENT) {
    throw new Error('WebM/MKV 缺少 Segment 节点');
  }
  if (segment.size !== null && segment.dataOffset + segment.size > fileSize) {
    throw new Error('WebM/MKV 容器被截断（Segment 声明范围超出文件大小，文件可能损坏或未写完）');
  }

  let timestampScale = 1_000_000;
  let infoDuration = null;
  let sawInfo = false;
  let sawCluster = false;
  let cuesMaxTime = null;
  let seekPositions = {};
  const clusters = [];

  let offset = segment.dataOffset;
  let count = 0;
  while (offset + 2 <= segment.end && count++ < 4096) {
    const child = await readEbmlHeader(fh, offset, segment.end, deadline);
    if (!child) break;
    if (child.id === EBML_ID_INFO) {
      sawInfo = true;
      const info = await parseEbmlInfo(fh, child, deadline);
      timestampScale = info.timestampScale;
      infoDuration = info.duration;
    } else if (child.id === EBML_ID_SEEK_HEAD && child.size !== null) {
      const found = await parseEbmlSeekHead(fh, child, segment.dataOffset, deadline);
      seekPositions = { ...found, ...seekPositions };
    } else if (child.id === EBML_ID_CUES && child.size !== null) {
      cuesMaxTime = await parseEbmlCuesMaxTime(fh, child, deadline);
    } else if (child.id === EBML_ID_CLUSTER) {
      if (child.size === null ? child.dataOffset < fileSize : child.size > 0) {
        sawCluster = true;
      }
      clusters.push(child);
      if (child.size === null) break;
      // 已经读取到有效 Info 时长且确认存在非空 Cluster 后即可停止遍历后续 Cluster。
      if (infoDuration !== null && sawCluster) break;
    }
    if (child.size === null || child.end <= offset) break;
    offset = child.end;
  }

  if (!sawInfo && seekPositions[EBML_ID_INFO] && seekPositions[EBML_ID_INFO] < segment.end) {
    const infoEl = await readEbmlHeader(fh, seekPositions[EBML_ID_INFO], segment.end, deadline);
    if (infoEl && infoEl.id === EBML_ID_INFO) {
      const info = await parseEbmlInfo(fh, infoEl, deadline);
      timestampScale = info.timestampScale;
      infoDuration = info.duration;
    }
  }

  if (!sawCluster && seekPositions[EBML_ID_CLUSTER] && seekPositions[EBML_ID_CLUSTER] < segment.end) {
    const clusterEl = await readEbmlHeader(fh, seekPositions[EBML_ID_CLUSTER], segment.end, deadline);
    if (clusterEl && clusterEl.id === EBML_ID_CLUSTER &&
        (clusterEl.size === null ? clusterEl.dataOffset < fileSize : clusterEl.size > 0)) {
      sawCluster = true;
    }
  }

  if (!sawCluster) {
    throw new Error('WebM/MKV 缺少有效媒体数据（未找到非空 Cluster，文件可能损坏或未写完）');
  }

  if (infoDuration !== null) {
    const ms = Math.round((infoDuration * timestampScale) / 1_000_000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  if (cuesMaxTime === null && seekPositions[EBML_ID_CUES] && seekPositions[EBML_ID_CUES] < segment.end) {
    const cuesEl = await readEbmlHeader(fh, seekPositions[EBML_ID_CUES], segment.end, deadline);
    if (cuesEl && cuesEl.id === EBML_ID_CUES && cuesEl.size !== null) {
      cuesMaxTime = await parseEbmlCuesMaxTime(fh, cuesEl, deadline);
    }
  }

  if (cuesMaxTime !== null && cuesMaxTime > 0) {
    const ms = Math.round((cuesMaxTime * timestampScale) / 1_000_000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  if (clusters.length > 0) {
    const last = clusters[clusters.length - 1];
    const maxTs = await parseClusterMaxTimestamp(fh, last, deadline);
    if (maxTs !== null && maxTs > 0) {
      const ms = Math.round((maxTs * timestampScale) / 1_000_000);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }

  throw new Error('未找到有效的 WebM/MKV 时长元数据（文件可能损坏或缺少时长字段）');
}

// ==================== AVI (RIFF) ====================

async function parseAviHdrl(fh, start, end, deadline, result) {
  let offset = start;
  let count = 0;
  while (offset + 8 <= end && count++ < 1024) {
    const hdr = await readExact(fh, offset, 8, deadline);
    if (hdr.length < 8) break;
    const chunkId = hdr.toString('ascii', 0, 4);
    const size = hdr.readUInt32LE(4);
    const dataOffset = offset + 8;
    const chunkEnd = Math.min(end, dataOffset + size);
    const paddedNext = dataOffset + size + (size & 1);
    if (chunkId === 'avih' && chunkEnd - dataOffset >= 20) {
      const buf = await readExact(fh, dataOffset, 20, deadline);
      result.avih = {
        microSecPerFrame: buf.readUInt32LE(0),
        totalFrames: buf.readUInt32LE(16),
      };
    } else if (chunkId === 'LIST' && chunkEnd - dataOffset >= 4) {
      const listType = (await readExact(fh, dataOffset, 4, deadline)).toString('ascii', 0, 4);
      if (listType === 'strl') {
        await parseAviStrl(fh, dataOffset + 4, chunkEnd, deadline, result);
      } else if (listType === 'odml') {
        await parseAviOdml(fh, dataOffset + 4, chunkEnd, deadline, result);
      }
    }
    if (paddedNext <= offset) break;
    offset = paddedNext;
  }
}

async function parseAviStrl(fh, start, end, deadline, result) {
  let offset = start;
  let count = 0;
  while (offset + 8 <= end && count++ < 128) {
    const hdr = await readExact(fh, offset, 8, deadline);
    if (hdr.length < 8) break;
    const chunkId = hdr.toString('ascii', 0, 4);
    const size = hdr.readUInt32LE(4);
    const dataOffset = offset + 8;
    const chunkEnd = Math.min(end, dataOffset + size);
    const paddedNext = dataOffset + size + (size & 1);
    if (chunkId === 'strh' && chunkEnd - dataOffset >= 36) {
      const buf = await readExact(fh, dataOffset, 36, deadline);
      const fccType = buf.toString('ascii', 0, 4);
      const scale = buf.readUInt32LE(20);
      const rate = buf.readUInt32LE(24);
      const length = buf.readUInt32LE(32);
      if (fccType === 'vids') result.videoStrh = { scale, rate, length };
      else if (fccType === 'auds' && !result.audioStrh) result.audioStrh = { scale, rate, length };
    }
    if (paddedNext <= offset) break;
    offset = paddedNext;
  }
}

async function parseAviOdml(fh, start, end, deadline, result) {
  let offset = start;
  let count = 0;
  while (offset + 8 <= end && count++ < 32) {
    const hdr = await readExact(fh, offset, 8, deadline);
    if (hdr.length < 8) break;
    const chunkId = hdr.toString('ascii', 0, 4);
    const size = hdr.readUInt32LE(4);
    const dataOffset = offset + 8;
    const chunkEnd = Math.min(end, dataOffset + size);
    const paddedNext = dataOffset + size + (size & 1);
    if (chunkId === 'dmlh' && chunkEnd - dataOffset >= 4) {
      const buf = await readExact(fh, dataOffset, 4, deadline);
      result.dmlhTotalFrames = buf.readUInt32LE(0);
    }
    if (paddedNext <= offset) break;
    offset = paddedNext;
  }
}

async function parseAviDurationMs(fh, fileSize, deadline) {
  const riff = await readExact(fh, 0, 12, deadline);
  if (riff.length < 12 || riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'AVI ') {
    throw new Error('不是有效的 AVI 容器');
  }
  const riffDeclaredEnd = 8 + riff.readUInt32LE(4);
  if (riffDeclaredEnd > fileSize) {
    throw new Error('AVI 容器被截断（RIFF 声明长度超出文件大小，文件可能损坏或未写完）');
  }
  const scanEnd = Math.min(fileSize, riffDeclaredEnd > 12 ? riffDeclaredEnd : fileSize);
  const result = { avih: null, videoStrh: null, audioStrh: null, dmlhTotalFrames: 0 };
  let sawMovi = false;

  let offset = 12;
  let count = 0;
  while (offset + 8 <= scanEnd && count++ < 1024) {
    const hdr = await readExact(fh, offset, 8, deadline);
    if (hdr.length < 8) break;
    const chunkId = hdr.toString('ascii', 0, 4);
    const size = hdr.readUInt32LE(4);
    const dataOffset = offset + 8;
    if (dataOffset + size > scanEnd) {
      throw new Error(`AVI 容器被截断（${chunkId} 块超出文件大小，文件可能损坏或未写完）`);
    }
    const chunkEnd = dataOffset + size;
    const paddedNext = dataOffset + size + (size & 1);
    if (chunkId === 'LIST' && chunkEnd - dataOffset >= 4) {
      const listType = (await readExact(fh, dataOffset, 4, deadline)).toString('ascii', 0, 4);
      if (listType === 'hdrl') {
        await parseAviHdrl(fh, dataOffset + 4, chunkEnd, deadline, result);
      } else if (listType === 'movi' && size > 4) {
        sawMovi = true;
      }
    }
    if (paddedNext <= offset) break;
    offset = paddedNext;
  }

  if (!sawMovi) {
    throw new Error('AVI 缺少有效媒体数据（movi 块缺失或为空，文件可能损坏或未写完）');
  }

  if (result.videoStrh && result.videoStrh.rate > 0 && result.videoStrh.scale > 0) {
    const frames = Math.max(result.videoStrh.length || 0, result.dmlhTotalFrames || 0);
    if (frames > 0) {
      const ms = Math.round(((frames * result.videoStrh.scale) / result.videoStrh.rate) * 1000);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  if (result.avih && result.avih.microSecPerFrame > 0) {
    const frames = Math.max(result.avih.totalFrames || 0, result.dmlhTotalFrames || 0);
    if (frames > 0) {
      const ms = Math.round((frames * result.avih.microSecPerFrame) / 1000);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  if (result.audioStrh && result.audioStrh.rate > 0 && result.audioStrh.scale > 0 && result.audioStrh.length > 0) {
    const ms = Math.round(((result.audioStrh.length * result.audioStrh.scale) / result.audioStrh.rate) * 1000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  throw new Error('未找到有效的 AVI 时长元数据（文件可能损坏或缺少头信息）');
}

function detectContainerFormat(magic, filePath) {
  if (magic.length >= 4 && magic[0] === 0x1A && magic[1] === 0x45 && magic[2] === 0xDF && magic[3] === 0xA3) {
    return 'webm';
  }
  if (magic.length >= 12 && magic.toString('ascii', 0, 4) === 'RIFF' && magic.toString('ascii', 8, 12) === 'AVI ') {
    return 'avi';
  }
  if (magic.length >= 8 && VALID_BMFF_TOP_TYPES.has(magic.toString('ascii', 4, 8))) {
    return 'mp4';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.webm' || ext === '.mkv') return 'webm';
  if (ext === '.avi') return 'avi';
  if (ext === '.mp4' || ext === '.mov' || ext === '.m4v') return 'mp4';
  return null;
}

export async function getVideoDurationMs(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('视频文件路径无效');
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_PROBE_TIMEOUT_MS;

  if (typeof options.probeFn === 'function') {
    let timer = null;
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => options.probeFn(filePath, { timeoutMs })),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`视频时长识别超时（超过 ${Math.max(1, Math.round(timeoutMs))}ms）`);
            err.code = 'PROBE_TIMEOUT';
            reject(err);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`视频时长无效: ${value}`);
      }
      return Math.round(value);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const deadline = createDeadline(timeoutMs);
  let fh = null;
  let timer = null;
  let timedOut = false;

  const work = async () => {
    const info = await fsp.stat(filePath);
    if (!info.isFile()) throw new Error('路径不是普通视频文件');
    if (info.size === 0) throw new Error('视频文件为空（0字节）');
    if (info.size < 12) throw new Error('视频文件头不完整（文件可能损坏或未写完）');

    fh = await fsp.open(filePath, 'r');
    const magic = await readExact(fh, 0, Math.min(16, info.size), deadline);
    const fmt = detectContainerFormat(magic, filePath);
    if (!fmt) {
      throw new Error('不支持或无法识别的视频容器格式（文件可能已损坏）');
    }
    let durationMs;
    if (fmt === 'mp4') durationMs = await parseMp4OrMovDurationMs(fh, info.size, deadline);
    else if (fmt === 'webm') durationMs = await parseWebmDurationMs(fh, info.size, deadline);
    else durationMs = await parseAviDurationMs(fh, info.size, deadline);

    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
      throw new Error(`视频时长无效: ${durationMs}`);
    }
    return Math.round(durationMs);
  };

  try {
    return await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error(`视频时长识别超时（超过 ${Math.max(1, Math.round(timeoutMs))}ms）`);
          err.code = 'PROBE_TIMEOUT';
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (fh) {
      try { await fh.close(); } catch { /* 已关闭或超时后句柄已释放 */ }
    }
    if (timedOut) fh = null;
  }
}

// ==================== 缓存与共享并发任务队列 ====================

function normalizeFolderKey(videoFolder) {
  let resolved = path.resolve(String(videoFolder || ''));
  const root = path.parse(resolved).root;
  if (resolved.length > root.length) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeRelPathKey(relativePath) {
  const normalized = String(relativePath || '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function makeCacheKey(accountName, videoFolder, relativePath) {
  return `${String(accountName || '')}\0${normalizeFolderKey(videoFolder)}\0${normalizeRelPathKey(relativePath)}`;
}

function resolveItemFullPath(videoFolder, item) {
  return path.join(videoFolder, String(item.relativePath || item.filename).split('/').join(path.sep));
}

function normIdStr(value) {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : '';
  if (typeof value === 'string') return value.trim();
  return '';
}

function itemIdentity(item) {
  return `${item?.size || 0}|${item?.mtimeMs || 0}|${normIdStr(item?.mtimeNs)}|${normIdStr(item?.ctimeNs)}|${normIdStr(item?.ino)}|${normIdStr(item?.dev)}`;
}

// 缓存条目与队列项/磁盘元数据的统一比对：
// 当待查项带有强身份字段（mtimeNs/ctimeNs/ino/dev）时，要求缓存条目也必须具备且完全一致，防止同名同大小同修改时间换片误命中。
function entryMatchesItem(entry, item) {
  if (!entry || !item) return false;
  if ((entry.size || 0) !== (item.size || 0)) return false;
  if ((entry.mtimeMs || 0) !== (item.mtimeMs || 0)) return false;
  if (entry.canonicalFolder && item.canonicalFolder && entry.canonicalFolder !== item.canonicalFolder) return false;
  for (const field of ['mtimeNs', 'ctimeNs', 'ino', 'dev']) {
    const iv = normIdStr(item[field]);
    const ev = normIdStr(entry[field]);
    if (iv && ev && iv !== ev) return false;
    if (iv && !ev) return false;
  }
  return true;
}

function sameDiskMeta(a, b) {
  if (!a || !b) return false;
  return a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    normIdStr(a.mtimeNs) === normIdStr(b.mtimeNs) &&
    normIdStr(a.ctimeNs) === normIdStr(b.ctimeNs) &&
    normIdStr(a.ino) === normIdStr(b.ino) &&
    normIdStr(a.dev) === normIdStr(b.dev);
}

async function statFileMetaAsync(fullPath) {
  return statBigIntToMeta(await fsp.stat(fullPath, { bigint: true }));
}

function sleepUnref(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

let cacheLoaded = false;
let cacheData = { version: CACHE_VERSION, entries: {} };
let cacheDirty = false;
let cacheNeedsVersionRewrite = false;
let persistTimer = null;
let persistPromise = Promise.resolve();
let persistWriteCount = 0;

// 仅在内存中记录临时“正在复制/稳定中”标记，不写入磁盘。
const stabilizingKeys = new Set();
const stabilizingMetaMap = new Map(); // cacheKey -> { accountName, videoFolder, identity, version, accountGen }

// 共享识别队列（全程序最多默认 2 并发，按账号轮询防止单账号饿死其他账号）。
const queuesByAccount = new Map();
const accountQueueOrder = [];
let roundRobinCursor = 0;
const queuedTaskMap = new Map(); // cacheKey -> { task, identity }
const inFlightMap = new Map();   // cacheKey -> { accountName, videoFolder, identity, version, accountGen }
const keyVersionMap = new Map(); // cacheKey -> number
const accountGenerationMap = new Map(); // accountName -> number
const completionWaiters = new Set();
let activeWorkers = 0;
let peakWorkers = 0;
let totalProbesStarted = 0;
let defaultProbeFn = null;
let lastLoadWarning = null;

function nextVersion(cacheKey) {
  const v = (keyVersionMap.get(cacheKey) || 0) + 1;
  keyVersionMap.set(cacheKey, v);
  return v;
}

function getAccountGeneration(accountName) {
  return accountGenerationMap.get(accountName) || 0;
}

function bumpAccountGeneration(accountName) {
  const g = getAccountGeneration(accountName) + 1;
  accountGenerationMap.set(accountName, g);
  return g;
}

function isStaleTask(task) {
  return keyVersionMap.get(task.cacheKey) !== task.version ||
    getAccountGeneration(task.accountName) !== task.accountGen;
}

function clearStabilizing(cacheKey) {
  stabilizingKeys.delete(cacheKey);
  stabilizingMetaMap.delete(cacheKey);
}

function markStabilizing(task) {
  if (isStaleTask(task)) return;
  stabilizingKeys.add(task.cacheKey);
  stabilizingMetaMap.set(task.cacheKey, {
    accountName: task.accountName,
    videoFolder: task.videoFolder,
    size: task.size,
    mtimeMs: task.mtimeMs,
    mtimeNs: task.mtimeNs ?? null,
    ctimeNs: task.ctimeNs ?? null,
    canonicalFolder: task.canonicalFolder ?? null,
    ino: task.ino ?? null,
    dev: task.dev ?? null,
    identity: task.identity,
    version: task.version,
    accountGen: task.accountGen,
  });
}

function isValidOptionalId(value) {
  return value === undefined || value === null || typeof value === 'string';
}

function isValidCacheEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.accountName !== 'string' || typeof entry.videoFolder !== 'string' || typeof entry.relativePath !== 'string') {
    return false;
  }
  if (!Number.isFinite(entry.size) || entry.size < 0) return false;
  if (!Number.isFinite(entry.mtimeMs)) return false;
  if (!isValidOptionalId(entry.ctimeNs) || !isValidOptionalId(entry.canonicalFolder)) return false;
  if (!isValidOptionalId(entry.mtimeNs) || !isValidOptionalId(entry.ino) || !isValidOptionalId(entry.dev)) return false;
  if (entry.status !== 'ok' && entry.status !== 'failed') return false;
  if (entry.status === 'ok' && (typeof entry.durationMs !== 'number' || !Number.isFinite(entry.durationMs) || entry.durationMs <= 0)) {
    return false;
  }
  return true;
}

function loadCacheSync(log = null) {
  if (cacheLoaded) return cacheData;
  cacheLoaded = true;
  lastLoadWarning = null;
  if (!existsSync(CACHE_PATH)) {
    cacheData = { version: CACHE_VERSION, entries: {} };
    return cacheData;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
      throw new Error('缓存根结构无效');
    }
    if (raw.version !== CACHE_VERSION) {
      // 解析器规则升级后在内存中视为未命中；仅在扫描/写路径时落盘重写，保证 GET /api/status 严格只读。
      lastLoadWarning = `视频时长缓存版本已升级（${raw.version ?? '旧版'} → ${CACHE_VERSION}），已安全重建缓存`;
      if (log) log.info?.(lastLoadWarning);
      cacheData = { version: CACHE_VERSION, entries: {} };
      cacheDirty = false;
      cacheNeedsVersionRewrite = true;
      return cacheData;
    }
    const clean = {};
    for (const [key, entry] of Object.entries(raw.entries)) {
      if (isValidCacheEntry(entry)) clean[key] = entry;
    }
    cacheData = { version: CACHE_VERSION, entries: clean };
    cacheNeedsVersionRewrite = false;
  } catch (err) {
    lastLoadWarning = `视频时长缓存文件已损坏，已安全重置并自动重建（不影响账号发布历史）：${err.message}`;
    if (log) log.warn(lastLoadWarning);
    else console.warn(lastLoadWarning);
    cacheData = { version: CACHE_VERSION, entries: {} };
    cacheDirty = false;
    cacheNeedsVersionRewrite = true;
  }
  return cacheData;
}

function markCacheVersionUpgradedIfNeeded() {
  if (!cacheNeedsVersionRewrite) return;
  cacheNeedsVersionRewrite = false;
  cacheDirty = true;
  schedulePersist();
}

async function retryFileBusyAsync(operation) {
  for (let retries = 0; ; retries++) {
    try { return await operation(); }
    catch (err) {
      if (retries >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await sleepUnref((retries + 1) * 20);
    }
  }
}

async function writeCacheFileAtomic(snapshotJson) {
  // 检查项目根目录是否存在，避免延迟落盘重新创建已被测试清理的临时目录，同时允许首次创建 state/cache。
  if (!existsSync(path.dirname(path.dirname(CACHE_DIR)))) return;
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const tmp = path.join(CACHE_DIR, `.duration-cache-${randomUUID()}.tmp`);
  let fh;
  try {
    fh = await retryFileBusyAsync(() => fsp.open(tmp, 'wx'));
    try {
      await fh.writeFile(snapshotJson, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
      fh = null;
    }
    await retryFileBusyAsync(() => fsp.rename(tmp, CACHE_PATH));
    persistWriteCount += 1;
  } catch (err) {
    try { await retryFileBusyAsync(() => fsp.rm(tmp, { force: true })); } catch { /* ignore */ }
    if (err.code !== 'ENOENT') {
      console.warn(`保存视频时长缓存失败（不影响发布）: ${err.message}`);
    }
  }
}

function schedulePersist() {
  if (!cacheDirty) return;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!cacheDirty) return;
    cacheDirty = false;
    const json = JSON.stringify(cacheData);
    persistPromise = persistPromise.then(() => writeCacheFileAtomic(json)).catch(() => {});
  }, CACHE_PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

export async function flushDurationCache() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (cacheDirty) {
    cacheDirty = false;
    const json = JSON.stringify(cacheData);
    persistPromise = persistPromise.then(() => writeCacheFileAtomic(json)).catch(() => {});
  }
  await persistPromise;
}

// ==================== 纯只读查询（供 /api/status 与选片函数使用） ====================

export function getDurationInfo(account, item) {
  const data = loadCacheSync();
  if (account?.name && account?.videoFolder && item?.relativePath) {
    // 键始终使用配置路径；真实目录由扫描记录与缓存相互核对。联接路径可能不同于真实目录，查询时不访问磁盘。
    const key = makeCacheKey(account.name, account.videoFolder, item.relativePath);
    const entry = data.entries[key];
    if (entry && entryMatchesItem(entry, item)) {
      if (entry.status === 'ok' && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
        return { status: 'ok', durationMs: entry.durationMs, failCount: 0, lastError: '' };
      }
      if (entry.status === 'failed') {
        return {
          status: 'failed',
          durationMs: null,
          failCount: entry.failCount || 1,
          lastError: entry.lastError || '视频时长识别失败',
          lastFailedAt: entry.lastFailedAt || null,
          nextRetryAt: entry.nextRetryAt || null,
        };
      }
    }
    if (stabilizingKeys.has(key)) {
      const meta = stabilizingMetaMap.get(key);
      if (!meta || entryMatchesItem(meta, item)) {
        return { status: 'pending', durationMs: null, failCount: 0, lastError: '', stabilizing: true };
      }
    }
  }
  // 兼容直接传入带 durationMs 的队列对象（例如纯单元测试或历史快照）
  if (typeof item?.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0) {
    return { status: 'ok', durationMs: Math.round(item.durationMs), failCount: 0, lastError: '' };
  }
  return { status: 'pending', durationMs: null, failCount: 0, lastError: '' };
}

// 纯只读返回已成功探测缓存记录的文件身份，供上传前二次核对（不触发读盘或写盘）。
export function getDurationCacheIdentity(account, item) {
  const data = loadCacheSync();
  if (!account?.name || !account?.videoFolder || !item?.relativePath) return null;
  const key = makeCacheKey(account.name, account.videoFolder, item.relativePath);
  const entry = data.entries[key];
  if (!entry || entry.status !== 'ok' || !entryMatchesItem(entry, item)) return null;
  return {
    canonicalFolder: entry.canonicalFolder || item.canonicalFolder || normalizeFolderKey(entry.videoFolder),
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    mtimeNs: entry.mtimeNs ?? null,
    ctimeNs: entry.ctimeNs ?? null,
    ino: entry.ino ?? null,
    dev: entry.dev ?? null,
  };
}

export function getLastCacheLoadWarning() {
  return lastLoadWarning;
}

// ==================== 缓存清理与账号改名 ====================

export function pruneAccountDurationCache(accountName, videoFolder, activeItems = []) {
  const data = loadCacheSync();
  markCacheVersionUpgradedIfNeeded();
  const folderKey = normalizeFolderKey(videoFolder);
  const activeItemByKey = new Map();
  for (const item of activeItems || []) {
    if (!item?.relativePath) continue;
    activeItemByKey.set(makeCacheKey(accountName, videoFolder, item.relativePath), item);
  }
  let pruned = 0;
  for (const [key, entry] of Object.entries(data.entries)) {
    if (entry.accountName !== accountName) continue;
    const sameFolder = normalizeFolderKey(entry.videoFolder) === folderKey;
    const activeItem = activeItemByKey.get(key);
    if (!sameFolder || !activeItem || !entryMatchesItem(entry, activeItem)) {
      delete data.entries[key];
      clearStabilizing(key);
      nextVersion(key);
      pruned += 1;
    }
  }
  // 同时作废已不在活跃队列或根目录/身份已变的在途与稳定等待任务。
  for (const [key, meta] of inFlightMap) {
    if (meta.accountName !== accountName) continue;
    const sameFolder = normalizeFolderKey(meta.videoFolder) === folderKey;
    const activeItem = activeItemByKey.get(key);
    if (!sameFolder || !activeItem || !entryMatchesItem(meta, activeItem)) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  for (const [key, meta] of stabilizingMetaMap) {
    if (meta.accountName !== accountName) continue;
    const sameFolder = normalizeFolderKey(meta.videoFolder) === folderKey;
    const activeItem = activeItemByKey.get(key);
    if (!sameFolder || !activeItem || !entryMatchesItem(meta, activeItem)) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  // 同时清理已不在活跃队列里的排队任务。
  const accountQueue = queuesByAccount.get(accountName);
  if (accountQueue && accountQueue.length) {
    const kept = [];
    for (const task of accountQueue) {
      const activeItem = activeItemByKey.get(task.cacheKey);
      if (normalizeFolderKey(task.videoFolder) === folderKey && activeItem && entryMatchesItem(task, activeItem)) {
        kept.push(task);
      } else {
        nextVersion(task.cacheKey);
        clearStabilizing(task.cacheKey);
        if (queuedTaskMap.get(task.cacheKey)?.task === task) queuedTaskMap.delete(task.cacheKey);
      }
    }
    if (kept.length) queuesByAccount.set(accountName, kept);
    else {
      queuesByAccount.delete(accountName);
      const idx = accountQueueOrder.indexOf(accountName);
      if (idx >= 0) accountQueueOrder.splice(idx, 1);
    }
  }
  if (pruned > 0) {
    cacheDirty = true;
    schedulePersist();
  }
  return pruned;
}

export function removeAccountDurationCache(accountName) {
  const data = loadCacheSync();
  markCacheVersionUpgradedIfNeeded();
  // 递增账号代数，立即作废所有在途、稳定等待及排队中的旧任务（无论成功或失败都不得写回）。
  bumpAccountGeneration(accountName);
  let removed = 0;
  for (const [key, entry] of Object.entries(data.entries)) {
    if (entry.accountName === accountName) {
      delete data.entries[key];
      clearStabilizing(key);
      nextVersion(key);
      removed += 1;
    }
  }
  for (const [key, meta] of inFlightMap) {
    if (meta.accountName === accountName) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  for (const [key, meta] of stabilizingMetaMap) {
    if (meta.accountName === accountName) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  const accountQueue = queuesByAccount.get(accountName);
  if (accountQueue) {
    for (const task of accountQueue) {
      nextVersion(task.cacheKey);
      clearStabilizing(task.cacheKey);
      if (queuedTaskMap.get(task.cacheKey)?.task === task) queuedTaskMap.delete(task.cacheKey);
    }
    queuesByAccount.delete(accountName);
    const idx = accountQueueOrder.indexOf(accountName);
    if (idx >= 0) accountQueueOrder.splice(idx, 1);
  }
  if (removed > 0) {
    cacheDirty = true;
    schedulePersist();
  }
  return removed;
}

export function renameAccountDurationCache(fromName, toName) {
  if (!fromName || !toName || fromName === toName) return 0;
  const data = loadCacheSync();
  markCacheVersionUpgradedIfNeeded();
  bumpAccountGeneration(fromName);
  bumpAccountGeneration(toName);
  let renamed = 0;
  const entriesToMove = [];
  for (const [key, entry] of Object.entries(data.entries)) {
    if (entry.accountName === fromName) entriesToMove.push([key, entry]);
  }
  for (const [oldKey, entry] of entriesToMove) {
    delete data.entries[oldKey];
    clearStabilizing(oldKey);
    nextVersion(oldKey);
    const newKey = makeCacheKey(toName, entry.videoFolder, entry.relativePath);
    data.entries[newKey] = { ...entry, accountName: toName };
    renamed += 1;
  }
  for (const [key, meta] of inFlightMap) {
    if (meta.accountName === fromName) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  for (const [key, meta] of stabilizingMetaMap) {
    if (meta.accountName === fromName) {
      nextVersion(key);
      clearStabilizing(key);
    }
  }
  const accountQueue = queuesByAccount.get(fromName);
  if (accountQueue) {
    for (const task of accountQueue) {
      nextVersion(task.cacheKey);
      clearStabilizing(task.cacheKey);
      if (queuedTaskMap.get(task.cacheKey)?.task === task) queuedTaskMap.delete(task.cacheKey);
    }
    queuesByAccount.delete(fromName);
    const idx = accountQueueOrder.indexOf(fromName);
    if (idx >= 0) accountQueueOrder.splice(idx, 1);
  }
  if (renamed > 0) {
    cacheDirty = true;
    schedulePersist();
  }
  return renamed;
}

export function removeItemDurationCache(account, item) {
  if (!account?.name || !account?.videoFolder || !item?.relativePath) return false;
  const data = loadCacheSync();
  markCacheVersionUpgradedIfNeeded();
  const key = makeCacheKey(account.name, account.videoFolder, item.relativePath);
  clearStabilizing(key);
  nextVersion(key);
  const existingQueued = queuedTaskMap.get(key);
  if (existingQueued) {
    const list = queuesByAccount.get(existingQueued.task.accountName);
    if (list) {
      const idx = list.indexOf(existingQueued.task);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) {
        queuesByAccount.delete(existingQueued.task.accountName);
        const oIdx = accountQueueOrder.indexOf(existingQueued.task.accountName);
        if (oIdx >= 0) accountQueueOrder.splice(oIdx, 1);
      }
    }
    queuedTaskMap.delete(key);
  }
  if (Object.hasOwn(data.entries, key)) {
    delete data.entries[key];
    cacheDirty = true;
    schedulePersist();
    return true;
  }
  return false;
}

// ==================== 共享任务队列调度 ====================

function enqueueTask(task) {
  const existingQueued = queuedTaskMap.get(task.cacheKey);
  if (existingQueued) {
    if (existingQueued.identity === task.identity) return false;
    // 文件大小或修改时间已变，替换排队中的旧任务。
    const list = queuesByAccount.get(existingQueued.task.accountName);
    if (list) {
      const idx = list.indexOf(existingQueued.task);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) {
        queuesByAccount.delete(existingQueued.task.accountName);
        const oIdx = accountQueueOrder.indexOf(existingQueued.task.accountName);
        if (oIdx >= 0) accountQueueOrder.splice(oIdx, 1);
      }
    }
    queuedTaskMap.delete(task.cacheKey);
  }
  const existingInFlight = inFlightMap.get(task.cacheKey);
  if (existingInFlight && existingInFlight.identity === task.identity) return false;

  // 只有真正入队或替换旧版本时才递增版本号并记录当前账号代数，绝不能让被去重的重复调用作废在途任务。
  task.version = nextVersion(task.cacheKey);
  task.accountGen = getAccountGeneration(task.accountName);

  let list = queuesByAccount.get(task.accountName);
  if (!list) {
    list = [];
    queuesByAccount.set(task.accountName, list);
    accountQueueOrder.push(task.accountName);
  }
  list.push(task);
  queuedTaskMap.set(task.cacheKey, { task, identity: task.identity });
  return true;
}

function dequeueNextTask() {
  while (accountQueueOrder.length > 0) {
    if (roundRobinCursor >= accountQueueOrder.length) roundRobinCursor = 0;
    const accountName = accountQueueOrder[roundRobinCursor];
    const list = queuesByAccount.get(accountName);
    if (!list || list.length === 0) {
      queuesByAccount.delete(accountName);
      accountQueueOrder.splice(roundRobinCursor, 1);
      continue;
    }
    const task = list.shift();
    if (list.length === 0) {
      queuesByAccount.delete(accountName);
      accountQueueOrder.splice(roundRobinCursor, 1);
    } else {
      roundRobinCursor = (roundRobinCursor + 1) % accountQueueOrder.length;
    }
    if (queuedTaskMap.get(task.cacheKey)?.task === task) {
      queuedTaskMap.delete(task.cacheKey);
    }
    return task;
  }
  return null;
}

function resolveBackoffDelay(failCount, retryBackoffMs) {
  const arr = Array.isArray(retryBackoffMs) && retryBackoffMs.length ? retryBackoffMs : DEFAULT_RETRY_BACKOFF_MS;
  return arr[Math.min(Math.max(0, failCount - 1), arr.length - 1)];
}

function notifyIdleIfDone() {
  if (activeWorkers === 0 && queuedTaskMap.size === 0) {
    for (const resolve of [...completionWaiters]) {
      completionWaiters.delete(resolve);
      resolve();
    }
  }
}

async function runSingleTask(task) {
  const data = loadCacheSync();
  const { cacheKey, accountName, videoFolder, relativePath, filename, size, mtimeMs, options } = task;
  const fullPath = resolveItemFullPath(videoFolder, { relativePath, filename });
  const stabilityWindowMs = Number.isFinite(options.stabilityWindowMs) ? options.stabilityWindowMs : DEFAULT_STABILITY_WINDOW_MS;
  const stabilityDelayMs = Number.isFinite(options.stabilityDelayMs) ? options.stabilityDelayMs : DEFAULT_STABILITY_DELAY_MS;
  const zeroByteGraceMs = Number.isFinite(options.zeroByteGraceMs) ? options.zeroByteGraceMs : DEFAULT_ZERO_BYTE_GRACE_MS;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : DEFAULT_MAX_PROBE_RETRIES;
  const retryBackoffMs = options.retryBackoffMs || DEFAULT_RETRY_BACKOFF_MS;
  const probeFn = options.probeFn || defaultProbeFn;

  const isStale = () => isStaleTask(task);

  let stat1;
  try {
    stat1 = await statFileMetaAsync(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      clearStabilizing(cacheKey);
      return;
    }
    if (!isStale()) recordFailure(data, task, err.message, retryBackoffMs, maxRetries, null);
    return;
  }

  if (isStale()) return;

  if (!entryMatchesItem(stat1, task)) {
    // 文件在扫描后仍被写入或已替换（含同大小同纳秒修改时间的不同文件ID），标记为待识别，等待下次稳定扫描。
    markStabilizing(task);
    return;
  }

  const ageMs = Math.abs(wallNow() - stat1.mtimeMs);
  if (ageMs < stabilityWindowMs || (stat1.size === 0 && ageMs < zeroByteGraceMs)) {
    markStabilizing(task);
    await sleepUnref(stabilityDelayMs);
    if (isStale()) return;
    let stat2;
    try {
      stat2 = await statFileMetaAsync(fullPath);
    } catch {
      clearStabilizing(cacheKey);
      return;
    }
    if (isStale()) return;
    if (!sameDiskMeta(stat1, stat2)) {
      // 文件大小、修改时间或文件 ID 发生变化：仍在复制或已被替换，不能误判为 0 秒短视频或识别失败。
      markStabilizing(task);
      return;
    }
    if (stat2.size === 0 && Math.abs(wallNow() - stat2.mtimeMs) < zeroByteGraceMs) {
      markStabilizing(task);
      return;
    }
  }

  clearStabilizing(cacheKey);
  if (isStale()) return;

  let durationMs;
  try {
    totalProbesStarted += 1;
    durationMs = await getVideoDurationMs(fullPath, { timeoutMs, probeFn });
  } catch (err) {
    if (isStale()) return;
    // 失败前复核完整文件身份，避免把正在替换中的文件误记为失败。
    try {
      const checkStat = await statFileMetaAsync(fullPath);
      if (!sameDiskMeta(stat1, checkStat)) {
        markStabilizing(task);
        return;
      }
    } catch {
      clearStabilizing(cacheKey);
      return;
    }
    if (isStale()) return;
    recordFailure(data, task, err.message, retryBackoffMs, maxRetries, stat1);
    options.log?.warn?.(`视频时长识别失败（不影响账号其他视频）: ${relativePath} - ${err.message}`);
    return;
  }

  if (isStale()) return;

  // 完成后二次核对完整文件身份，若已被删除或替换则丢弃过期结果。
  try {
    const stat3 = await statFileMetaAsync(fullPath);
    if (!sameDiskMeta(stat1, stat3)) {
      markStabilizing(task);
      return;
    }
  } catch {
    clearStabilizing(cacheKey);
    return;
  }

  if (isStale()) return;
  data.entries[cacheKey] = {
    accountName,
    videoFolder,
    relativePath,
    size: stat1.size,
    mtimeMs: stat1.mtimeMs,
    mtimeNs: stat1.mtimeNs,
    ctimeNs: stat1.ctimeNs ?? null,
    canonicalFolder: task.canonicalFolder ?? null,
    ino: stat1.ino,
    dev: stat1.dev,
    status: 'ok',
    durationMs,
    failCount: 0,
    lastError: '',
    lastFailedAt: null,
    nextRetryAt: null,
    updatedAt: Date.now(),
  };
  cacheNeedsVersionRewrite = false;
  cacheDirty = true;
  schedulePersist();
}

function recordFailure(data, task, message, retryBackoffMs, maxRetries, diskMeta = null) {
  if (isStaleTask(task)) return;
  const meta = diskMeta || task;
  const prev = data.entries[task.cacheKey];
  const sameFile = prev && entryMatchesItem(prev, meta);
  const failCount = (sameFile ? prev.failCount || 0 : 0) + 1;
  const now = Date.now();
  const delay = resolveBackoffDelay(failCount, retryBackoffMs);
  data.entries[task.cacheKey] = {
    accountName: task.accountName,
    videoFolder: task.videoFolder,
    relativePath: task.relativePath,
    size: meta.size,
    mtimeMs: meta.mtimeMs,
    mtimeNs: meta.mtimeNs ?? null,
    ctimeNs: meta.ctimeNs ?? null,
    canonicalFolder: task.canonicalFolder ?? null,
    ino: meta.ino ?? null,
    dev: meta.dev ?? null,
    status: 'failed',
    durationMs: null,
    failCount,
    lastError: String(message || '视频时长识别失败').slice(0, 300),
    lastFailedAt: now,
    nextRetryAt: failCount >= maxRetries ? null : now + delay,
    updatedAt: now,
  };
  cacheNeedsVersionRewrite = false;
  cacheDirty = true;
  schedulePersist();
}

function pumpQueue(maxConcurrency) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || DEFAULT_PROBE_CONCURRENCY));
  while (activeWorkers < limit && queuedTaskMap.size > 0) {
    const task = dequeueNextTask();
    if (!task) break;
    activeWorkers += 1;
    if (activeWorkers > peakWorkers) peakWorkers = activeWorkers;
    inFlightMap.set(task.cacheKey, {
      accountName: task.accountName,
      videoFolder: task.videoFolder,
      size: task.size,
      mtimeMs: task.mtimeMs,
      mtimeNs: task.mtimeNs ?? null,
      ctimeNs: task.ctimeNs ?? null,
      canonicalFolder: task.canonicalFolder ?? null,
      ino: task.ino ?? null,
      dev: task.dev ?? null,
      identity: task.identity,
      version: task.version,
      accountGen: task.accountGen,
    });
    Promise.resolve()
      .then(() => runSingleTask(task))
      .catch(() => {})
      .finally(() => {
        activeWorkers -= 1;
        if (inFlightMap.get(task.cacheKey)?.version === task.version) {
          inFlightMap.delete(task.cacheKey);
        }
        pumpQueue(limit);
        notifyIdleIfDone();
      });
  }
}

export function waitForProbeQueueIdle() {
  if (activeWorkers === 0 && queuedTaskMap.size === 0) return Promise.resolve();
  return new Promise((resolve) => completionWaiters.add(resolve));
}

export function refreshVideoDurations(account, items = [], settings = {}, options = {}) {
  const data = loadCacheSync(options.log);
  markCacheVersionUpgradedIfNeeded();
  const accountName = account?.name;
  const videoFolder = account?.videoFolder;
  if (!accountName || !videoFolder) return { enqueued: 0, pruned: 0 };

  const pruned = pruneAccountDurationCache(accountName, videoFolder, items);
  const doneIndex = Number.isInteger(options.doneIndex) ? options.doneIndex : -1;
  const pendingIndex = Number.isInteger(options.pendingIndex) ? options.pendingIndex : null;
  const includeCompleted = Boolean(options.includeCompleted);
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : DEFAULT_MAX_PROBE_RETRIES;
  const now = Date.now();
  const maxConcurrency = Number.isFinite(options.concurrency) && options.concurrency > 0
    ? options.concurrency
    : (Number.isFinite(settings?.durationProbeConcurrency) && settings.durationProbeConcurrency > 0
      ? settings.durationProbeConcurrency
      : DEFAULT_PROBE_CONCURRENCY);

  let enqueued = 0;
  for (let i = 0; i < items.length; i++) {
    if (!includeCompleted && (i <= doneIndex || i === pendingIndex)) continue;
    const item = items[i];
    if (!item?.relativePath) continue;
    const cacheKey = makeCacheKey(accountName, videoFolder, item.relativePath);
    const id = itemIdentity(item);
    const existing = data.entries[cacheKey];
    if (existing && entryMatchesItem(existing, item)) {
      if (existing.status === 'ok' && Number.isFinite(existing.durationMs) && existing.durationMs > 0) {
        continue;
      }
      if (existing.status === 'failed') {
        if ((existing.failCount || 0) >= maxRetries) continue;
        if (Number.isFinite(existing.nextRetryAt) && now < existing.nextRetryAt) continue;
      }
    }
    const task = {
      cacheKey,
      accountName,
      videoFolder,
      relativePath: item.relativePath,
      filename: item.filename || path.basename(item.relativePath),
      size: item.size || 0,
      mtimeMs: item.mtimeMs || 0,
      mtimeNs: item.mtimeNs ?? null,
      ctimeNs: item.ctimeNs ?? null,
      canonicalFolder: item.canonicalFolder ?? null,
      ino: item.ino ?? null,
      dev: item.dev ?? null,
      identity: id,
      version: 0,
      options,
    };
    if (enqueueTask(task)) enqueued += 1;
  }

  pumpQueue(maxConcurrency);
  if (options.wait) {
    return waitForProbeQueueIdle().then(async () => {
      await flushDurationCache();
      return { enqueued, pruned };
    });
  }
  return { enqueued, pruned };
}

export function getProbeQueueStats() {
  return {
    activeWorkers,
    peakWorkers,
    queuedCount: queuedTaskMap.size,
    inFlightCount: inFlightMap.size,
    totalProbesStarted,
    persistWriteCount,
    cacheEntryCount: Object.keys(loadCacheSync().entries).length,
  };
}

export function setDefaultProbeFnForTests(fn) {
  defaultProbeFn = typeof fn === 'function' ? fn : null;
}

export function resetDurationCacheForTests({ deleteFile = false } = {}) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  cacheLoaded = false;
  cacheData = { version: CACHE_VERSION, entries: {} };
  cacheDirty = false;
  cacheNeedsVersionRewrite = false;
  lastLoadWarning = null;
  stabilizingKeys.clear();
  stabilizingMetaMap.clear();
  queuesByAccount.clear();
  accountQueueOrder.length = 0;
  roundRobinCursor = 0;
  queuedTaskMap.clear();
  inFlightMap.clear();
  keyVersionMap.clear();
  accountGenerationMap.clear();
  activeWorkers = 0;
  peakWorkers = 0;
  totalProbesStarted = 0;
  persistWriteCount = 0;
  if (deleteFile) {
    try { fs.rmSync(CACHE_PATH, { force: true }); } catch { /* ignore */ }
  }
}

export function getDurationInventory(state, account, settings, timezone, nowMs = Date.now(), selectFn = null) {
  if (typeof selectFn === 'function') {
    return selectFn({
      state,
      settings,
      account,
      timezone,
      nowMs,
      durationLookup: (item) => getDurationInfo(account, item),
    }).inventory;
  }
  const threshold = normalizeShortVideoMaxSeconds(settings?.shortVideoMaxSeconds);
  const doneIndex = Number.isInteger(state?.doneIndex) ? state.doneIndex : -1;
  const pendingIndex = Number.isInteger(state?.pendingIndex) ? state.pendingIndex : null;
  const items = Array.isArray(state?.items) ? state.items : [];
  const inventory = { short: 0, long: 0, unknown: 0, failed: 0, failedVideos: [] };
  for (let i = doneIndex + 1; i < items.length; i++) {
    if (i === pendingIndex) continue;
    const item = items[i];
    const info = getDurationInfo(account, item);
    if (info.status === 'failed') {
      inventory.failed += 1;
      inventory.failedVideos.push({
        filename: item.filename || path.basename(item.relativePath || ''),
        relativePath: item.relativePath || item.filename || '',
        reason: info.lastError || '视频时长识别失败',
        failCount: info.failCount || 1,
      });
    } else if (info.status === 'ok') {
      const cat = classifyVideoDuration(info.durationMs, threshold);
      inventory[cat] += 1;
    } else {
      inventory.unknown += 1;
    }
  }
  return inventory;
}
