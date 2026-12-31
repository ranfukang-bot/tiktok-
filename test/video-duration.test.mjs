import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  getVideoDurationMs,
  classifyVideoDuration,
} from '../src/videoDuration.js';
import { syncFilesIntoQueue } from '../src/folderScanner.js';

const repo = path.resolve(import.meta.dirname, '..');
const fixturesDir = path.join(repo, 'test', 'fixtures', 'videos');

async function isolatedDuration(t) {
  const root = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  const mod = await import(pathToFileURL(path.join(root, 'src', 'videoDuration.js')));
  t.after(async () => {
    await mod.flushDurationCache();
    mod.resetDurationCacheForTests({ deleteFile: true });
    if (path.dirname(root) === repo && path.basename(root).startsWith('.scheduler-test-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, mod };
}

function makeRecord(videoFolder, relativePath) {
  const full = path.join(videoFolder, relativePath.split('/').join(path.sep));
  const st = fs.statSync(full);
  return {
    filename: path.basename(relativePath),
    relativePath,
    productId: path.basename(relativePath).replace(/\.[^.]+$/, ''),
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
  };
}

// ===== 真实视频容器与分界值分类测试 =====
const expectedFixtures = [
  ['short-10s.mp4', 10000, 'short', '10秒视频'],
  ['short-15s.mp4', 15000, 'short', '15秒视频'],
  ['short-15.03s.mp4', 15030, 'short', '15.03秒视频'],
  ['short-15.5s.mp4', 15500, 'short', '15.5秒视频'],
  ['long-15.6s.mp4', 15600, 'long', '分界值以上15.6秒视频'],
  ['long-29.9s.mp4', 29900, 'long', '29.9秒视频'],
  ['long-30s-moov-end.mp4', 30000, 'long', '30秒 moov 在末尾的真实 MP4'],
  ['long-30s.mov', 30000, 'long', '真实 MOV 文件'],
  ['short-12s.webm', 12000, 'short', '真实 WebM 文件'],
  ['long-60s.avi', 60000, 'long', '60秒真实 AVI 文件'],
];

for (const [file, expectedMs, expectedType, label] of expectedFixtures) {
  test(`真实视频识别：${label} (${file})`, async () => {
    const ms = await getVideoDurationMs(path.join(fixturesDir, file));
    assert.ok(Math.abs(ms - expectedMs) <= 20, `期望约 ${expectedMs}ms，实际 ${ms}ms`);
    assert.equal(classifyVideoDuration(ms, 15.5), expectedType);
  });
}

test('无效时长（0/负数/NaN/Infinity/非数字）绝不能归类为短视频', () => {
  for (const invalid of [0, -1, -15000, NaN, Infinity, -Infinity, null, undefined, '10000', {}]) {
    assert.equal(classifyVideoDuration(invalid, 15.5), 'unknown', String(invalid));
  }
  assert.equal(classifyVideoDuration(15500, 15.5), 'short');
  assert.equal(classifyVideoDuration(15501, 15.5), 'long');
});

test('修改分界值后根据缓存真实毫秒重新分类，不重新读取视频文件', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const names = ['short-15.5s.mp4', 'long-15.6s.mp4', 'long-29.9s.mp4'];
  for (const n of names) fs.copyFileSync(path.join(fixturesDir, n), path.join(videos, n));
  const account = { name: '分界测试', videoFolder: videos };
  const items = names.map((n) => makeRecord(videos, n));

  await mod.refreshVideoDurations(account, items, {}, {
    wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0,
  });
  const probesAfterFirst = mod.getProbeQueueStats().totalProbesStarted;
  assert.equal(probesAfterFirst, 3);

  const inv155 = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 15.5 });
  assert.equal(inv155.short, 1);
  assert.equal(inv155.long, 2);

  // 分界值调高至 20 秒：15.6s 变为短视频
  const inv20 = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 20 });
  assert.equal(inv20.short, 2);
  assert.equal(inv20.long, 1);

  // 分界值调低至 15.0 秒：全部变为长视频
  const inv15 = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 15 });
  assert.equal(inv15.short, 0);
  assert.equal(inv15.long, 3);

  // 确认没有触发额外视频读取
  assert.equal(mod.getProbeQueueStats().totalProbesStarted, probesAfterFirst);
});

test('中文路径以及包含空格和括号的文件名可正常识别', async (t) => {
  const { root } = await isolatedDuration(t);
  const nested = path.join(root, '菲律宾3号机1号', '新品素材（精选）');
  fs.mkdirSync(nested, { recursive: true });
  const target = path.join(nested, '1737318339699312031 (2) [横版 测试].mp4');
  fs.copyFileSync(path.join(fixturesDir, 'short-15.03s.mp4'), target);
  const ms = await getVideoDurationMs(target);
  assert.ok(Math.abs(ms - 15030) <= 20);
  assert.equal(classifyVideoDuration(ms, 15.5), 'short');
});

test('损坏视频和0字节视频识别失败且不归类为短视频，并按退避避免高频重复读取', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const corrupt = path.join(videos, 'bad.mp4');
  const truncated = path.join(videos, 'truncated.mp4');
  const zero = path.join(videos, 'empty.mp4');
  fs.writeFileSync(corrupt, Buffer.from('not a real mp4 file contents here!!!'));
  const orig = fs.readFileSync(path.join(fixturesDir, 'long-30s-moov-end.mp4'));
  fs.writeFileSync(truncated, orig.subarray(0, 200)); // 缺少末尾 moov
  fs.writeFileSync(zero, Buffer.alloc(0));

  const old = new Date(Date.now() - 60_000);
  for (const f of [corrupt, truncated, zero]) fs.utimesSync(f, old, old);

  const account = { name: '损坏测试', videoFolder: videos };
  const items = ['bad.mp4', 'truncated.mp4', 'empty.mp4'].map((n) => makeRecord(videos, n));
  await mod.refreshVideoDurations(account, items, {}, {
    wait: true, stabilityWindowMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [60_000],
  });

  const inv = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 15.5 });
  assert.equal(inv.short, 0);
  assert.equal(inv.long, 0);
  assert.equal(inv.failed, 3);
  assert.equal(inv.failedVideos.length, 3);
  assert.match(inv.failedVideos.find((v) => v.filename === 'empty.mp4').reason, /0字节/);
  assert.match(inv.failedVideos.find((v) => v.filename === 'truncated.mp4').reason, /容器被截断（mdat|moov/);

  // 退避期内再次刷新不重复读取
  const before = mod.getProbeQueueStats().totalProbesStarted;
  const res = await mod.refreshVideoDurations(account, items, {}, {
    wait: true, stabilityWindowMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [60_000],
  });
  assert.equal(res.enqueued, 0);
  assert.equal(mod.getProbeQueueStats().totalProbesStarted, before);
});

test('正在复制的文件暂标记为待识别，不误判为0秒短视频或识别失败', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const copying = path.join(videos, 'copying.mp4');
  fs.writeFileSync(copying, Buffer.alloc(0)); // 刚创建 0 字节，mtime 为当前时刻

  const account = { name: '复制中测试', videoFolder: videos };
  const items = [makeRecord(videos, 'copying.mp4')];
  await mod.refreshVideoDurations(account, items, {}, {
    wait: true,
    stabilityWindowMs: 5000,
    stabilityDelayMs: 30,
    zeroByteGraceMs: 5000,
  });

  const info = mod.getDurationInfo(account, items[0]);
  assert.equal(info.status, 'pending');
  assert.equal(info.durationMs, null);
  const inv = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 15.5 });
  assert.equal(inv.short, 0);
  assert.equal(inv.unknown, 1);
  assert.equal(inv.failed, 0);

  // 文件持续写入时，也不误判
  fs.writeFileSync(copying, Buffer.from('partial'));
  const st1 = makeRecord(videos, 'copying.mp4');
  const p = mod.refreshVideoDurations(account, [st1], {}, {
    wait: true,
    stabilityWindowMs: 5000,
    stabilityDelayMs: 80,
    zeroByteGraceMs: 5000,
  });
  setTimeout(() => {
    fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), copying);
  }, 25);
  await p;
  assert.equal(mod.getDurationInfo(account, st1).status, 'pending');
});

test('视频时长识别超时正确报错并记录失败', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const f = path.join(videos, 'slow.mp4');
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), f);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(f, old, old);

  await assert.rejects(
    getVideoDurationMs(f, {
      timeoutMs: 40,
      probeFn: () => new Promise((resolve) => setTimeout(() => resolve(10000), 300)),
    }),
    /超时/
  );

  const account = { name: '超时测试', videoFolder: videos };
  const items = [makeRecord(videos, 'slow.mp4')];
  await mod.refreshVideoDurations(account, items, {}, {
    wait: true,
    stabilityWindowMs: 0,
    stabilityDelayMs: 0,
    timeoutMs: 40,
    probeFn: () => new Promise((resolve) => setTimeout(() => resolve(10000), 300)),
  });
  const info = mod.getDurationInfo(account, items[0]);
  assert.equal(info.status, 'failed');
  assert.match(info.lastError, /超时/);
});

test('syncFilesIntoQueue 保留已有 durationMs 元数据', () => {
  const state = {
    items: [
      { filename: '100.mp4', relativePath: '100.mp4', productId: '100', size: 1000, mtimeMs: 100, durationMs: 29870 },
    ],
    doneIndex: -1,
    pendingIndex: null,
  };
  const records = [
    { filename: '100.mp4', relativePath: '100.mp4', productId: '100', size: 1000, mtimeMs: 100 },
    { filename: '200.mp4', relativePath: '200.mp4', productId: '200', size: 2000, mtimeMs: 200 },
  ];
  syncFilesIntoQueue(state, records);
  assert.equal(state.items[0].durationMs, 29870);
  assert.equal(state.items[1].productId, '200');
});

test('分片 MP4（单轨 6 段与音视频双轨 12 段 sidx）均按完整时间线识别，不误判首段或音视频双算', async () => {
  const single = await getVideoDurationMs(path.join(fixturesDir, 'long-30s-frag.mp4'));
  assert.equal(single, 30000);
  assert.equal(classifyVideoDuration(single, 15.5), 'long');

  const av = await getVideoDurationMs(path.join(fixturesDir, 'long-30s-frag-av.mp4'));
  assert.ok(Math.abs(av - 30023) <= 5, `期望约 30023ms，实际 ${av}ms`);
  assert.equal(classifyVideoDuration(av, 15.5), 'long');
});

test('截断/空媒体负载（空 mdat、仅头 WebM、截断或无 movi AVI）一律拒绝，不归类为可发短视频', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);

  // 1) MP4 截至 mdat 头部（0 字节媒体负载）
  const shortBuf = fs.readFileSync(path.join(fixturesDir, 'short-10s.mp4'));
  const mdatIx = shortBuf.indexOf('mdat');
  assert.ok(mdatIx > 0);
  const truncMdat = path.join(videos, 'trunc-mdat.mp4');
  fs.writeFileSync(truncMdat, shortBuf.subarray(0, mdatIx + 4));

  // 2) MP4 mdat 声明长度 8（即负载为 0 字节，未越界但无任何媒体数据）
  const zeroMdat = path.join(videos, 'zero-mdat.mp4');
  const beforeMdat = shortBuf.subarray(0, mdatIx - 4);
  const emptyMdatBox = Buffer.from([0, 0, 0, 8, 0x6d, 0x64, 0x61, 0x74]);
  fs.writeFileSync(zeroMdat, Buffer.concat([beforeMdat, emptyMdatBox]));

  // 3) 仅包含头的 WebM（不含 Cluster）
  const webmBuf = fs.readFileSync(path.join(fixturesDir, 'short-12s.webm'));
  const clusterIx = webmBuf.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  assert.ok(clusterIx > 0);
  const truncWebm = path.join(videos, 'no-cluster.webm');
  fs.writeFileSync(truncWebm, webmBuf.subarray(0, clusterIx));

  // 4) 截断 AVI（声明长度大于实际文件长度）
  const aviBuf = fs.readFileSync(path.join(fixturesDir, 'long-60s.avi'));
  const truncAvi = path.join(videos, 'trunc.avi');
  fs.writeFileSync(truncAvi, aviBuf.subarray(0, 200));

  const old = new Date(Date.now() - 60_000);
  for (const fp of [truncMdat, zeroMdat, truncWebm, truncAvi]) {
    fs.utimesSync(fp, old, old);
    await assert.rejects(() => getVideoDurationMs(fp));
  }

  const account = { name: '空媒体测试', videoFolder: videos };
  const items = ['trunc-mdat.mp4', 'zero-mdat.mp4', 'no-cluster.webm', 'trunc.avi'].map((n) => makeRecord(videos, n));
  await mod.refreshVideoDurations(account, items, {}, {
    wait: true, stabilityWindowMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [60_000],
  });
  const inv = mod.getDurationInventory({ items, doneIndex: -1 }, account, { shortVideoMaxSeconds: 15.5 });
  assert.equal(inv.short, 0);
  assert.equal(inv.long, 0);
  assert.equal(inv.failed, 4);
});

test('旧版缓存 schema(version:1) 升级后自动丢弃重建，避免继续命中错误旧时长', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const fp = path.join(videos, 'frag.mp4');
  fs.copyFileSync(path.join(fixturesDir, 'long-30s-frag.mp4'), fp);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(fp, old, old);
  const rec = makeRecord(videos, 'frag.mp4');

  const cacheDir = path.join(root, 'state', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const key = `升级账号\0${path.resolve(videos).replace(/[\\/]+$/, '').toLowerCase()}\0frag.mp4`;
  fs.writeFileSync(path.join(cacheDir, 'video-durations.json'), JSON.stringify({
    version: 1,
    entries: {
      [key]: {
        accountName: '升级账号', videoFolder: videos, relativePath: 'frag.mp4',
        size: rec.size, mtimeMs: rec.mtimeMs, status: 'ok', durationMs: 5000,
      },
    },
  }));
  const account = { name: '升级账号', videoFolder: videos };
  assert.equal(mod.getDurationInfo(account, rec).status, 'pending', '旧 version:1 缓存不得命中');
  await mod.refreshVideoDurations(account, [rec], {}, { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  assert.equal(mod.getDurationInfo(account, rec).durationMs, 30000);
});

test('在途探测在删除、改名、换根目录、移除文件时均作废，成功与失败均不得写回旧缓存', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const v1 = path.join(root, 'v1');
  const v2 = path.join(root, 'v2');
  fs.mkdirSync(v1);
  fs.mkdirSync(v2);
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(v1, 'a.mp4'));
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(v1, 'b.mp4'));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(v1, 'a.mp4'), old, old);
  fs.utimesSync(path.join(v1, 'b.mp4'), old, old);
  const recA = makeRecord(v1, 'a.mp4');
  const recB = makeRecord(v1, 'b.mp4');

  // 1) 删除账号作废在途成功与失败任务（一次传入 [recA, recB]，避免二次 refresh 触发 prune 作废 recA）
  const gates = [];
  const started = [];
  const probeFn = (fp) => new Promise((resolve, reject) => {
    const name = path.basename(fp);
    started.push(name);
    gates.push(() => name === 'b.mp4' ? reject(new Error('probe boom')) : resolve(10000));
  });
  const delAcc = { name: '待删号', videoFolder: v1 };
  mod.refreshVideoDurations(delAcc, [recA, recB], {}, { stabilityWindowMs: 0, stabilityDelayMs: 0, probeFn });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(started.length, 2);
  mod.removeAccountDurationCache(delAcc.name);
  gates.splice(0).forEach((fn) => fn());
  await mod.waitForProbeQueueIdle();
  await mod.flushDurationCache();
  assert.equal(mod.getProbeQueueStats().cacheEntryCount, 0);

  // 2) 改名与换根目录作废在途任务
  let relRename;
  const renAcc = { name: '原名号', videoFolder: v1 };
  mod.refreshVideoDurations(renAcc, [recA], {}, {
    stabilityWindowMs: 0, stabilityDelayMs: 0,
    probeFn: () => new Promise((res) => { relRename = res; }),
  });
  await new Promise((r) => setTimeout(r, 20));
  mod.renameAccountDurationCache('原名号', '新名号');
  relRename(10000);
  await mod.waitForProbeQueueIdle();
  assert.equal(mod.getProbeQueueStats().cacheEntryCount, 0);

  let relPrune;
  const rootAcc = { name: '换目录号', videoFolder: v1 };
  mod.refreshVideoDurations(rootAcc, [recA], {}, {
    stabilityWindowMs: 0, stabilityDelayMs: 0,
    probeFn: () => new Promise((res) => { relPrune = res; }),
  });
  await new Promise((r) => setTimeout(r, 20));
  mod.pruneAccountDurationCache(rootAcc.name, v2, []);
  relPrune(10000);
  await mod.waitForProbeQueueIdle();
  assert.equal(mod.getProbeQueueStats().cacheEntryCount, 0);
});

test('混合分片 MP4（普通首段15s + moof分片续段15s）解析为 30000ms，并失效 v2 错误缓存', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  fs.mkdirSync(videos);
  const hybridPath = path.join(videos, 'hybrid.mp4');
  fs.copyFileSync(path.join(fixturesDir, 'long-30s-hybrid.mp4'), hybridPath);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(hybridPath, old, old);
  const rec = makeRecord(videos, 'hybrid.mp4');

  const ms = await getVideoDurationMs(hybridPath);
  assert.ok(Math.abs(ms - 30000) <= 1, `期望约 30000ms，实际 ${ms}ms`);
  assert.equal(classifyVideoDuration(ms, 15.5), 'long');

  // 预置旧 version:2 错误缓存（15000ms），不得命中，扫描写路径应重建为 version:4 / 30000ms。
  const cacheDir = path.join(root, 'state', 'cache');
  const cacheFile = path.join(cacheDir, 'video-durations.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  const key = `混合账号\0${path.resolve(videos).replace(/[\\/]+$/, '').toLowerCase()}\0hybrid.mp4`;
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    entries: {
      [key]: {
        accountName: '混合账号', videoFolder: videos, relativePath: 'hybrid.mp4',
        size: rec.size, mtimeMs: rec.mtimeMs, status: 'ok', durationMs: 15000,
      },
    },
  }));
  const account = { name: '混合账号', videoFolder: videos };
  assert.equal(mod.getDurationInfo(account, rec).status, 'pending', '旧 version:2 缓存不得命中');
  await mod.refreshVideoDurations(account, [rec], {}, { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  const info = mod.getDurationInfo(account, rec);
  assert.equal(info.status, 'ok');
  assert.ok(Math.abs(info.durationMs - 30000) <= 1, `重建后期望约 30000ms，实际 ${info.durationMs}ms`);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version, 4);
});

test('GET /api/status 遇到旧版本缓存严格只读，不重写缓存也不修改账号状态', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const videos = path.join(root, 'videos');
  const cfgDir = path.join(root, 'config');
  const stateDir = path.join(root, 'state');
  const cacheDir = path.join(stateDir, 'cache');
  for (const d of [videos, cfgDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(videos, '88.mp4'));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(videos, '88.mp4'), old, old);
  const rec = makeRecord(videos, '88.mp4');
  const account = { name: '只读测试', browser: 'fake', videoFolder: videos };
  fs.writeFileSync(path.join(cfgDir, 'accounts.json'), JSON.stringify([account]));
  fs.writeFileSync(path.join(cfgDir, 'settings.json'), JSON.stringify({
    timezone: 'Asia/Manila', minIntervalMs: 1, maxIntervalMs: 2, dailyPublishLimit: 4,
    shortVideoMaxSeconds: 15.5, durationMix: { enabled: true, short: 1, long: 0, allowFallback: false },
    videoExtensions: ['.mp4'], postingSlots: { enabled: false }, postingWindow: { enabled: false },
    notifications: { enabled: false }, deleteAfterPublish: true,
  }));
  const stateFile = path.join(stateDir, '只读测试.json');
  fs.writeFileSync(stateFile, JSON.stringify({ publishDayKey: '2026-10-15', publishedToday: 2, items: [rec], doneIndex: -1 }));
  const cacheFile = path.join(cacheDir, 'video-durations.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, entries: {} }));

  const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const beforeCache = sha(cacheFile);
  const beforeState = sha(stateFile);

  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const origPort = process.env.PORT;
  process.env.PORT = String(port);
  const { server } = await import(pathToFileURL(path.join(root, 'src', 'server.js')));
  if (!server.listening) await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (origPort === undefined) delete process.env.PORT;
    else process.env.PORT = origPort;
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.durationMixPolicy, 'duration-mix-v1');
  await new Promise((r) => setTimeout(r, 750));

  assert.equal(sha(cacheFile), beforeCache, 'GET /api/status 不得重写旧版本缓存');
  assert.equal(sha(stateFile), beforeState, 'GET /api/status 不得修改账号状态');
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version, 1);

  // 扫描写路径才负责落盘升级到 version:4
  await mod.refreshVideoDurations(account, [rec], {}, { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).version, 4);
});

test('同名同大小同纳秒修改时间换片（仅文件 ID 不同）：缓存重探 10s->30s 且队列重置；旧版无强身份队列仍保留已完成前缀', async (t) => {
  const { root, mod } = await isolatedDuration(t);
  const { scanDirectory } = await import(pathToFileURL(path.join(root, 'src', 'folderScanner.js')).href);
  const videos = path.join(root, 'videos');
  const other = path.join(root, 'other');
  fs.mkdirSync(videos);
  fs.mkdirSync(other);

  // 生成两条内容有效、大小完全相等（追加合法 MP4 free 盒）、修改时间精确到纳秒相同的 10s 与 30s 视频。
  const shortPad = path.join(root, 'short-eq.mp4');
  const longPad = path.join(root, 'long-eq.mp4');
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), shortPad);
  fs.copyFileSync(path.join(fixturesDir, 'long-30s-moov-end.mp4'), longPad);
  const sSize = fs.statSync(shortPad).size;
  const lSize = fs.statSync(longPad).size;
  const targetSize = Math.max(sSize, lSize) + 16;
  for (const [p, sz] of [[shortPad, sSize], [longPad, lSize]]) {
    const free = Buffer.alloc(targetSize - sz);
    free.writeUInt32BE(free.length, 0);
    free.write('free', 4);
    fs.appendFileSync(p, free);
  }
  assert.equal(fs.statSync(shortPad).size, fs.statSync(longPad).size);

  const target = path.join(videos, '88.mp4');
  fs.copyFileSync(shortPad, target);
  fs.utimesSync(target, 1700000000, 1700000000);
  const id1 = fs.statSync(target, { bigint: true });

  const account = { name: '同元换片', videoFolder: videos };
  const recs1 = await scanDirectory(videos, ['.mp4']);
  assert.equal(recs1.length, 1);
  assert.equal(typeof recs1[0].ino, 'string');
  assert.equal(typeof recs1[0].mtimeNs, 'string');
  assert.ok(recs1[0].canonicalFolder);

  const state = { items: [], doneIndex: -1, pendingIndex: null };
  syncFilesIntoQueue(state, recs1);
  state.doneIndex = 0; // 假设旧 10s 短片已发布完成
  await mod.refreshVideoDurations(account, state.items, {}, { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  assert.equal(mod.getDurationInfo(account, state.items[0]).durationMs, 10000);

  // 旧版队列记录缺少 canonicalFolder/mtimeNs/ino/dev 时，升级扫描必须保留已完成前缀且补齐强身份，避免重发旧片
  const legacyState = {
    items: [{ filename: '88.mp4', relativePath: '88.mp4', productId: '88', size: recs1[0].size, mtimeMs: recs1[0].mtimeMs }],
    doneIndex: 0,
    pendingIndex: null,
  };
  syncFilesIntoQueue(legacyState, recs1);
  assert.equal(legacyState.doneIndex, 0, '旧版已完成记录升级后不得被当成新片重发');
  assert.equal(legacyState.items[0].ino, recs1[0].ino, '升级后应平滑补齐强文件身份');

  // 原目录同名同大小同纳秒修改时间替换为 30s 长视频（不同 ino）
  fs.renameSync(target, path.join(root, 'orig.mp4'));
  fs.copyFileSync(longPad, target);
  fs.utimesSync(target, 1700000000, 1700000000);
  const id2 = fs.statSync(target, { bigint: true });
  assert.equal(id1.size, id2.size);
  assert.equal(id1.mtimeNs, id2.mtimeNs);
  assert.notEqual(id1.ino, id2.ino);

  const recs2 = await scanDirectory(videos, ['.mp4']);
  syncFilesIntoQueue(state, recs2);
  assert.equal(state.doneIndex, -1, '换片后旧已完成记录必须被移除，新长片成为待发');
  assert.equal(state.items.length, 1);
  assert.equal(mod.getDurationInfo(account, state.items[0]).status, 'pending', '换片后不得命中旧 10s 缓存');
  await mod.refreshVideoDurations(account, state.items, {}, { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  assert.equal(mod.getDurationInfo(account, state.items[0]).durationMs, 30000);

  // 变更根目录但放入同名同大小同纳秒修改时间文件也必须识别为新视频
  const movedTarget = path.join(other, '88.mp4');
  fs.copyFileSync(shortPad, movedTarget);
  fs.utimesSync(movedTarget, 1700000000, 1700000000);
  state.doneIndex = 0;
  const recs3 = await scanDirectory(other, ['.mp4']);
  syncFilesIntoQueue(state, recs3);
  assert.equal(state.doneIndex, -1, '切换根目录后同名同元数据文件不得复用旧已完成状态');
  assert.equal(mod.getDurationInfo({ name: account.name, videoFolder: other }, state.items[0]).status, 'pending');
});
