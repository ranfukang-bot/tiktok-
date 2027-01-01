import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { currentDayKey, rolloverIfNewDay, recordConfirmedQuota } from '../src/dailyQuota.js';

const repo = path.resolve(import.meta.dirname, '..');
const fixturesDir = path.join(repo, 'test', 'fixtures', 'videos');
const MANILA_NOON = Date.UTC(2026, 9, 15, 4, 0); // Manila 12:00, Jakarta 11:00
const DAY_MS = 86_400_000;

async function recoveryFixture(t, settingsOverrides = {}, accountOverrides = {}) {
  const root = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  const videos = path.join(root, 'videos');
  const problemFolder = path.join(root, 'problem');
  fs.mkdirSync(videos);
  const settings = {
    minIntervalMs: 1,
    maxIntervalMs: 2,
    timezone: 'Asia/Manila',
    dailyPublishLimit: 4,
    shortVideoMaxSeconds: 15.5,
    durationMix: { enabled: true, short: 2, long: 2, allowFallback: false },
    videoExtensions: ['.mp4', '.mov', '.webm', '.avi'],
    postingSlots: { enabled: false },
    postingWindow: { enabled: false },
    deleteAfterPublish: false,
    notifications: { enabled: false },
    retryBackoffMs: [1000],
    ...settingsOverrides,
  };
  const account = {
    name: '恢复夹具',
    browser: 'fake',
    videoFolder: videos,
    problemFolder,
    ...accountOverrides,
  };
  fs.writeFileSync(path.join(root, 'config', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(root, 'config', 'accounts.json'), JSON.stringify([account]));
  let now = MANILA_NOON;
  const origNow = Date.now;
  Date.now = () => now;
  const load = (f, bust = '') => import(pathToFileURL(path.join(root, 'src', f)).href + bust);
  const vd = await load('videoDuration.js');
  const orch = await load('orchestrator.js');
  const store = await load('stateStore.js');
  const controller = await load('controller.js');
  const cfg = await load('config.js');
  t.after(async () => {
    Date.now = origNow;
    await vd.flushDurationCache();
    vd.resetDurationCacheForTests({ deleteFile: true });
    if (path.dirname(root) === repo && path.basename(root).startsWith('.scheduler-test-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const addVideo = async (name, fixtureName) => {
    const dest = path.join(videos, name);
    fs.copyFileSync(path.join(fixturesDir, fixtureName), dest);
    const old = new Date(MANILA_NOON - 60_000);
    fs.utimesSync(dest, old, old);
  };
  const syncAndProbe = async (acc = account, s = cfg.loadSettings()) => {
    await orch.syncAccountFolder(acc, s, { info() {}, warn() {}, error() {} });
    await vd.waitForProbeQueueIdle();
    await vd.flushDurationCache();
  };
  let opens = 0;
  let stops = 0;
  const uploaded = [];
  const makeRuntime = (uploadHandler) => ({
    adapters: new Map([['fake', {
      async startProfile() { opens += 1; return { wsEndpoint: 'fixture' }; },
      async stopProfile() { stops += 1; },
    }]]),
    connectBrowser: async () => ({
      contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }],
      async close() {},
    }),
    waitBetweenVideos: async () => {},
    uploadCycle: async (ctx) => {
      await ctx.beforeUpload();
      uploaded.push(ctx.item.filename);
      const res = await uploadHandler(ctx);
      return res;
    },
  });
  const runTick = async (runtime, s = cfg.loadSettings(), accs = [account]) => {
    now += 100;
    await orch.tick(s, accs, runtime.adapters, runtime);
  };
  return {
    root, videos, problemFolder, settings, account, load, vd, orch, store, controller, cfg,
    addVideo, syncAndProbe, makeRuntime, runTick,
    at: (ms) => { now = ms; },
    opens: () => opens,
    stops: () => stops,
    uploaded,
    state: (name = account.name) => store.getState(name),
    saveSettings: (s) => fs.writeFileSync(path.join(root, 'config', 'settings.json'), JSON.stringify(s)),
  };
}

test('目录联接：识别及上传使用同一真实目录，重启读缓存不触碰视频目录', async t => {
  const f = await recoveryFixture(t);
  await f.addVideo('88.mp4', 'short-10s.mp4');
  const alias = path.join(f.root, '视频入口');
  fs.symlinkSync(f.videos, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.account.videoFolder = alias;
  f.cfg.saveAccounts([f.account]);
  await f.syncAndProbe();
  const item = f.state().items[0];
  assert.equal(f.controller.getStatus().accounts[0].durationInventory.short, 1);
  const fresh = await f.load('videoDuration.js', '?alias');
  fs.unlinkSync(alias);
  assert.equal(fresh.getDurationInfo(f.account, item).durationMs, 10000);
  assert.equal(fresh.getDurationCacheIdentity(f.account, item).canonicalFolder, item.canonicalFolder);
  fs.symlinkSync(f.videos, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await f.runTick(f.makeRuntime(async ctx => {
    await ctx.beforePublishClick();
    return { published: true };
  }));
  assert.equal(f.state().publishedShortToday, 1);
  assert.deepEqual(f.uploaded, ['88.mp4']);
  fs.unlinkSync(alias);
});

test('仅文件属性变化不能重发已完成视频，原地改成等长的新内容才重新入队', async t => {
  const f = await recoveryFixture(t);
  const file = path.join(f.videos, '88.mp4');
  const files = ['short-10s.mp4', 'long-30s-moov-end.mp4'].map(n => fs.readFileSync(path.join(fixturesDir, n)));
  const size = Math.max(...files.map(buf => buf.length)) + 16;
  function write(buf) {
    const pad = Buffer.alloc(size - buf.length);
    pad.writeUInt32BE(pad.length);
    pad.write('free', 4);
    fs.writeFileSync(file, Buffer.concat([buf, pad]));
    fs.utimesSync(file, 1700000000, 1700000000);
  }
  write(files[0]);
  await f.syncAndProbe();
  await f.runTick(f.makeRuntime(async ctx => {
    await ctx.beforePublishClick();
    return { published: true };
  }));
  const previous = fs.statSync(file, { bigint: true });
  const scanner = await f.load('folderScanner.js');
  const legacy = { items: [{ relativePath: '88.mp4', size: Number(previous.size),
    mtimeMs: 1700000000000 }], doneIndex: 0 };
  scanner.syncFilesIntoQueue(legacy, await scanner.scanDirectory(f.videos, ['.mp4']));
  assert.equal(legacy.doneIndex, 0);
  await new Promise(resolve => setTimeout(resolve, 40));
  fs.utimesSync(file, 1700000100, 1700000000);
  scanner.syncFilesIntoQueue(legacy, await scanner.scanDirectory(f.videos, ['.mp4']));
  assert.equal(legacy.doneIndex, 0);
  await f.syncAndProbe();
  assert.equal(f.state().doneIndex, 0);
  assert.equal(f.controller.getStatus().accounts[0].remaining, 0);
  await new Promise(resolve => setTimeout(resolve, 40));
  write(files[1]);
  assert.equal(fs.statSync(file, { bigint: true }).ino, previous.ino);
  await f.syncAndProbe();
  assert.equal(f.state().doneIndex, -1);
  assert.equal(f.controller.getStatus().accounts[0].durationInventory.long, 1);
  assert.equal(f.state().publishedShortToday, 1);
});

test('短视频和长视频发布失败均不扣分类额度；关窗后重开仍选正确类别', async (t) => {
  const f = await recoveryFixture(t);
  await f.addVideo('100.mp4', 'short-10s.mp4');
  await f.addVideo('200.mp4', 'long-30s-moov-end.mp4');
  await f.syncAndProbe();

  // 第 1 次失败（短视频）
  await f.runTick(f.makeRuntime(async () => { throw new Error('等待元素超时'); }));
  assert.equal(f.state().publishedShortToday, 0);
  assert.equal(f.state().publishedLongToday, 0);
  assert.equal(f.state().publishedToday, 0);
  assert.equal(f.stops(), 1);

  // 退避后重新打开，成功发短视频
  f.at(MANILA_NOON + 5000);
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }));
  assert.equal(f.state().publishedShortToday, 1);
  assert.equal(f.state().publishedLongToday, 0);

  // 下一次选长视频，失败不扣额度
  await f.runTick(f.makeRuntime(async () => { throw new Error('等待元素超时'); }));
  assert.equal(f.state().publishedLongToday, 0);
  assert.equal(f.state().publishedToday, 1);
  assert.equal(f.stops(), 3);

  // 重开后仍选长视频并成功
  f.at(MANILA_NOON + 10000);
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }));
  assert.equal(f.state().publishedShortToday, 1);
  assert.equal(f.state().publishedLongToday, 1);
  assert.equal(f.state().publishedToday, 2);
});

test('问题视频挪走后同窗口按配比补发（含跨过节点截止时间）并正确记账', async (t) => {
  const f = await recoveryFixture(t, {
    postingSlots: {
      enabled: true,
      slots: [
        { start: '11:30', end: '12:30' },
        { start: '16:30', end: '17:30' },
        { start: '19:30', end: '20:30' },
        { start: '21:30', end: '22:30' },
      ],
    },
  });
  await f.addVideo('100.mp4', 'short-10s.mp4');
  await f.addVideo('101.mp4', 'short-15s.mp4');
  await f.addVideo('200.mp4', 'long-30s-moov-end.mp4');
  await f.syncAndProbe();

  // 100.mp4 没库存被挪走，同窗口等待时跨过 12:30 截止时间，继续补发另一条短视频 101.mp4
  await f.runTick(f.makeRuntime(async ({ item, beforePublishClick }) => {
    if (item.productId === '100') {
      f.at(Date.UTC(2026, 9, 15, 4, 35)); // 12:35 已过截止时间
      throw new Error('商品没库存：库存为0');
    }
    await beforePublishClick();
    return { published: true };
  }));

  assert.equal(f.opens(), 1, '同窗口补发复用浏览器');
  assert.equal(f.stops(), 1);
  assert.deepEqual(f.uploaded, ['100.mp4', '101.mp4']);
  assert.equal(f.state().publishedShortToday, 1);
  assert.equal(f.state().publishedLongToday, 0);
  assert.equal(f.state().publishedToday, 1);
  assert.deepEqual(f.state().slotsUsedToday, ['11:30']);
  assert.equal(fs.existsSync(path.join(f.problemFolder, '100.mp4')), true);
});

test('第三个不同商品问题触发保险暂停', async (t) => {
  const f = await recoveryFixture(t);
  await f.addVideo('100.mp4', 'short-10s.mp4');
  await f.addVideo('200.mp4', 'short-15s.mp4');
  await f.addVideo('300.mp4', 'long-30s-moov-end.mp4');
  await f.syncAndProbe();

  await f.runTick(f.makeRuntime(async () => { throw new Error('商品没库存：库存为0'); }));
  assert.equal(f.state().paused, true);
  assert.equal(f.state().pauseCode, 'product_move_breaker');
  assert.equal(f.state().publishedToday, 0);
  assert.equal(f.state().publishedShortToday, 0);
  assert.equal(f.state().publishedLongToday, 0);
});

test('发布结果不确定：锁定分类，修改分界值后人工确认仍按原类别记账；确认未发布不扣额度', async (t) => {
  const f = await recoveryFixture(t, { shortVideoMaxSeconds: 15.5 });
  await f.addVideo('200.mp4', 'long-15.6s.mp4'); // 当时按 15.5s 判为 long
  await f.syncAndProbe();

  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => {
    await beforePublishClick();
    return { published: false };
  }));
  const pending = f.state();
  assert.equal(pending.pauseCode, 'uncertain_publish');
  assert.equal(pending.pendingDurationType, 'long');
  assert.ok(Math.abs(pending.pendingDurationMs - 15600) <= 20);
  assert.equal(pending.publishedLongToday, 0);

  // 确认未发布
  await f.controller.resolveUncertain(f.account.name, 'retry');
  assert.equal(f.state().publishedLongToday, 0);
  assert.equal(f.state().pendingDurationMs, null);
  assert.equal(f.state().pendingDurationType, null);

  // 重新进入待确认
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => {
    await beforePublishClick();
    return { published: false };
  }));
  assert.equal(f.state().pendingDurationType, 'long');

  // 等待人工确认期间将分界值改为 20 秒（15.6s 按新分界会变 short）
  f.saveSettings({ ...f.cfg.loadSettings(), shortVideoMaxSeconds: 20 });

  await f.controller.resolveUncertain(f.account.name, 'published');
  const after = f.state();
  assert.equal(after.publishedToday, 1);
  assert.equal(after.publishedLongToday, 1, '人工确认必须使用点击发布时锁定的原分类 long');
  assert.equal(after.publishedShortToday, 0);
  assert.equal(after.pendingDurationMs, null);
  assert.equal(after.pendingDurationType, null);
});

test('重启恢复分类记录；跨天重置与不同时区独立重置；缓存不被跨天清空', async (t) => {
  const f = await recoveryFixture(t);
  await f.addVideo('100.mp4', 'short-10s.mp4');
  await f.syncAndProbe();

  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }));
  // 模拟重启（重新带 query bust 加载 stateStore 和 controller）
  const freshStore = await f.load('stateStore.js', '?restart=1');
  assert.equal(freshStore.getState(f.account.name).publishedShortToday, 1);

  // 不同时区独立重置（Manila 10-16 00:10 vs Jakarta 10-15 23:10）
  const manilaMidnight = Date.UTC(2026, 9, 15, 16, 10);
  const s = freshStore.getState(f.account.name);
  const sJakarta = { ...s };
  assert.equal(rolloverIfNewDay(sJakarta, 'Asia/Jakarta', manilaMidnight), false);
  assert.equal(sJakarta.publishedShortToday, 1);
  assert.equal(rolloverIfNewDay(s, 'Asia/Manila', manilaMidnight), true);
  assert.equal(s.publishedShortToday, 0);
  assert.equal(s.publishedLongToday, 0);
  assert.equal(s.publishedUnknownToday, 0);
  // 跨天后时长缓存仍然保留
  assert.ok(f.vd.getDurationInfo(f.account, s.items[0]).durationMs > 0);
});

test('当天中途修改配比不突破总额度，也不清空已发布记录', async (t) => {
  const f = await recoveryFixture(t, {
    durationMix: { enabled: true, short: 3, long: 1, allowFallback: false },
  });
  await f.addVideo('s1.mp4', 'short-10s.mp4');
  await f.addVideo('s2.mp4', 'short-15s.mp4');
  await f.addVideo('l1.mp4', 'long-29.9s.mp4');
  await f.addVideo('l2.mp4', 'long-30s-moov-end.mp4');
  await f.addVideo('l3.mp4', 'long-30s.mov');
  await f.syncAndProbe();

  const pub = f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; });
  await f.runTick(pub);
  await f.runTick(pub);
  assert.equal(f.state().publishedShortToday, 2);
  assert.equal(f.state().publishedLongToday, 0);

  // 中途改为 1短3长：已发2短，剩余总额度只有2条，只能再发2条长视频
  const newSettings = { ...f.cfg.loadSettings(), durationMix: { enabled: true, short: 1, long: 3, allowFallback: false } };
  f.saveSettings(newSettings);
  await f.runTick(pub, newSettings);
  await f.runTick(pub, newSettings);
  await f.runTick(pub, newSettings); // 总额度满，不再发第5条
  assert.equal(f.state().publishedToday, 4);
  assert.equal(f.state().publishedShortToday, 2);
  assert.equal(f.state().publishedLongToday, 2);
});

test('旧版状态文件无分类字段正常兼容，且配比次日生效；分类总和始终等于今日总数', async (t) => {
  const f = await recoveryFixture(t);
  await f.addVideo('100.mp4', 'short-10s.mp4');
  await f.addVideo('200.mp4', 'long-30s-moov-end.mp4');
  await f.syncAndProbe();

  // 写入旧版状态：今天已发 2 条，无 publishedShortToday / publishedLongToday / publishedUnknownToday
  const legacyState = {
    items: f.state().items,
    doneIndex: -1,
    publishDayKey: currentDayKey('Asia/Manila', MANILA_NOON),
    publishedToday: 2,
    publishedProductIdsToday: [],
    slotsUsedToday: [],
    paused: false,
  };
  f.store.setState(f.account.name, legacyState);
  const status = f.controller.getStatus().accounts[0];
  assert.equal(status.durationMix.legacyDeferred, true);
  assert.equal(status.durationMix.unclassifiedLegacyToday, 2);
  assert.equal(status.durationPublishedToday.short + status.durationPublishedToday.long + status.durationPublishedToday.unknown, status.publishedToday);

  // 跨天后配比立即生效
  f.at(MANILA_NOON + DAY_MS);
  const nextDay = f.controller.getStatus().accounts[0];
  assert.equal(nextDay.durationMix.legacyDeferred, false);
  assert.equal(nextDay.publishedToday, 0);
});

test('损坏状态只隔离该账号；损坏缓存安全重建且不清空发布历史；关闭配比恢复原队列顺序', async (t) => {
  const f = await recoveryFixture(t);
  const badAcc = { name: '损坏账号', browser: 'fake', videoFolder: f.videos };
  fs.writeFileSync(path.join(f.root, 'config', 'accounts.json'), JSON.stringify([f.account, badAcc]));
  await f.addVideo('l0.mp4', 'long-30s-moov-end.mp4');
  await f.addVideo('s0.mp4', 'short-10s.mp4');
  await f.syncAndProbe();

  // 正常账号先发1条
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }));
  assert.equal(f.state().publishedShortToday, 1);

  // 写入损坏状态给 badAcc，并写入损坏 JSON 到独立缓存文件 state/cache/video-durations.json
  fs.writeFileSync(path.join(f.root, 'state', `${f.store.slug(badAcc.name)}.json`), '{broken');
  const cacheDir = path.join(f.root, 'state', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'video-durations.json'), '{not-json');
  f.vd.resetDurationCacheForTests({ deleteFile: false });

  const status = f.controller.getStatus();
  assert.equal(status.durationMixPolicy, 'duration-mix-v1');
  // 确认原有 8 个策略标记全部保留
  for (const [k, v] of Object.entries({
    stateStoragePolicy: 'atomic-isolation-v1',
    productIssuePolicy: 'move-aside-v2',
    slotCompletionPolicy: 'finish-started-upload',
    schedulerPolicy: 'single-flight-v1',
    profileClosePolicy: 'close-before-retry-v1',
    uploadSelectionPolicy: 'match-video-accept-v3',
    checksRecoveryPolicy: 'content-ready-fallback-v1',
    pageLogPolicy: 'polled-buffer-v1',
  })) {
    assert.equal(status[k], v);
  }
  assert.equal(status.accounts[1].pauseCode, 'corrupt_state');
  assert.equal(status.accounts[0].paused, false);
  // 发布历史未被损坏缓存清空
  assert.equal(f.state().publishedShortToday, 1);

  // 关闭时长配比后恢复原队列顺序（队首长视频直接发，同时尽量记录实际分类）
  await f.vd.refreshVideoDurations(f.account, f.state().items, f.cfg.loadSettings(), { wait: true, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  const offSettings = { ...f.cfg.loadSettings(), durationMix: { enabled: false, short: 2, long: 2, allowFallback: false } };
  f.saveSettings(offSettings);
  // 把已发布的 s0 挪到未发布前验证 l0 按队列顺序发
  const cur = f.state();
  assert.equal(cur.items[cur.doneIndex + 1].filename, 'l0.mp4');
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }), offSettings);
  assert.equal(f.state().publishedLongToday, 1);
  assert.equal(f.state().publishedToday, 2);

  // 确认 recordConfirmedQuota 分类总和一致
  const s = { publishDayKey: '2026-10-15', publishedToday: 0, publishedShortToday: 0, publishedLongToday: 0, publishedUnknownToday: 0 };
  recordConfirmedQuota(s, 'Asia/Manila', MANILA_NOON, 'p1', 'short');
  recordConfirmedQuota(s, 'Asia/Manila', MANILA_NOON, 'p2', 'long');
  recordConfirmedQuota(s, 'Asia/Manila', MANILA_NOON, 'p3', 'unknown');
  assert.equal(s.publishedShortToday + s.publishedLongToday + s.publishedUnknownToday, s.publishedToday);
});

test('历史重名账号 video-durations 与时长缓存物理隔离，探测/重启/保存均不覆盖旧状态', async (t) => {
  const f = await recoveryFixture(t);
  const legacyName = 'video-durations';
  const legacyAccount = { name: legacyName, browser: 'fake', videoFolder: f.videos, problemFolder: f.problemFolder };
  fs.writeFileSync(path.join(f.root, 'config', 'accounts.json'), JSON.stringify([f.account, legacyAccount]));

  const legacyState = {
    publishedToday: 3,
    publishDayKey: currentDayKey('Asia/Manila', MANILA_NOON),
    paused: true,
    pauseCode: 'uncertain_publish',
    pendingIndex: 0,
    pendingSince: MANILA_NOON,
    doneIndex: -1,
    items: [{ filename: '42.mp4', relativePath: '42.mp4', productId: '42', size: 100, mtimeMs: 100 }],
  };
  f.store.setState(legacyName, legacyState);
  const accountStatePath = path.join(f.root, 'state', 'video-durations.json');
  const rawBefore = fs.readFileSync(accountStatePath);

  // 另一账号探测视频并刷新缓存
  await f.addVideo('other.mp4', 'short-10s.mp4');
  await f.syncAndProbe();

  // 验证账号文件未被碰过、缓存落在 state/cache/video-durations.json
  assert.equal(fs.existsSync(path.join(f.root, 'state', 'cache', 'video-durations.json')), true);
  assert.equal(rawBefore.equals(fs.readFileSync(accountStatePath)), true);

  // validateAccountNames 允许历史同名账号继续保存
  assert.doesNotThrow(() => f.store.validateAccountNames([f.account, legacyAccount]));

  // 模拟重启读取，暂停、待确认、今日额度均完整保留
  const restarted = await f.load('stateStore.js', '?legacy-restart=1');
  const readBack = restarted.getState(legacyName);
  assert.equal(readBack.paused, true);
  assert.equal(readBack.pauseCode, 'uncertain_publish');
  assert.equal(readBack.pendingIndex, 0);
  assert.equal(readBack.publishedToday, 3);
});

test('上传前同名文件被替换为长视频：放弃提交、重扫重选、不记额度、不移走、不暂停、不删新文件；点击发布后仍保待确认', async (t) => {
  const f = await recoveryFixture(t, { durationMix: { enabled: true, short: 1, long: 0, allowFallback: false } });
  await f.addVideo('88.mp4', 'short-10s.mp4');
  await f.syncAndProbe();
  const target = path.join(f.videos, '88.mp4');
  let actualUploads = 0;
  let clicks = 0;
  const rt = {
    adapters: new Map([['fake', { async startProfile() { return { wsEndpoint: 'fixture' }; }, async stopProfile() {} }]]),
    connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
    waitBetweenVideos: async () => {},
    uploadCycle: async (ctx) => {
      // 在真正上传前把 10s 短视频替换成 30s 长视频
      fs.copyFileSync(path.join(fixturesDir, 'long-30s-moov-end.mp4'), target);
      fs.utimesSync(target, 1700000005, 1700000005);
      await ctx.beforeUpload();
      actualUploads += 1;
      await ctx.beforePublishClick();
      clicks += 1;
      return { published: true };
    },
  };
  await f.orch.tick(f.cfg.loadSettings(), [f.account], rt.adapters, rt);
  assert.equal(actualUploads, 0);
  assert.equal(clicks, 0);
  assert.equal(f.state().publishedToday, 0);
  assert.equal(f.state().publishedShortToday, 0);
  assert.equal(f.state().paused, false);
  assert.equal(f.state().consecutiveFailures, 0);
  assert.equal(fs.existsSync(target), true, '替换后的新文件不能被删除或移走');
  assert.equal(fs.existsSync(path.join(f.problemFolder, '88.mp4')), false);

  // 点击发布后若文件变动或出错，仍必须走 uncertain_publish 待确认保护，不能重传或删除替换后的文件
  await f.addVideo('99.mp4', 'short-10s.mp4');
  await f.syncAndProbe();
  const rtAfterClick = {
    ...rt,
    uploadCycle: async (ctx) => {
      await ctx.beforeUpload();
      await ctx.beforePublishClick();
      fs.copyFileSync(path.join(fixturesDir, 'long-30s-moov-end.mp4'), path.join(f.videos, '99.mp4'));
      throw new Error('网络中断');
    },
  };
  await f.orch.tick(f.cfg.loadSettings(), [f.account], rtAfterClick.adapters, rtAfterClick);
  assert.equal(f.state().pauseCode, 'uncertain_publish');
  assert.equal(f.state().pendingDurationType, 'short');
  assert.equal(fs.existsSync(path.join(f.videos, '99.mp4')), true);
});

test('旧版当日未分类差额在写盘时补齐 unknown 并持久化延期标记，重启不重复补，次日清零', async (t) => {
  const f = await recoveryFixture(t, { durationMix: { enabled: true, short: 1, long: 1, allowFallback: false } });
  await f.addVideo('11.mp4', 'short-10s.mp4');
  await f.addVideo('12.mp4', 'short-15s.mp4');
  await f.syncAndProbe();

  const dayKey = currentDayKey('Asia/Manila', MANILA_NOON);
  f.store.setState(f.account.name, {
    items: f.state().items,
    doneIndex: -1,
    publishedToday: 2,
    publishDayKey: dayKey,
    publishedProductIdsToday: ['22', '33'],
  });

  // 确认第 1 条短视频 -> 磁盘总数 3，short=1, long=0, unknown=2, legacyUnclassifiedToday=2
  await f.runTick(f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; }));
  const after1 = f.state();
  assert.equal(after1.publishedToday, 3);
  assert.equal(after1.publishedShortToday, 1);
  assert.equal(after1.publishedLongToday, 0);
  assert.equal(after1.publishedUnknownToday, 2);
  assert.equal(after1.legacyUnclassifiedToday, 2);
  const api1 = f.controller.getStatus().accounts[0];
  assert.deepEqual(api1.durationPublishedToday, { short: 1, long: 0, unknown: 2 });
  assert.equal(api1.durationMix.legacyDeferred, true);

  // 重启后再确认 1 条短视频 -> legacyUnclassifiedToday 仍为 2，不重复补记
  const restartedStore = await f.load('stateStore.js', '?ledger-restart=1');
  const nextTick = f.makeRuntime(async ({ beforePublishClick }) => { await beforePublishClick(); return { published: true }; });
  await f.runTick(nextTick);
  const after2 = restartedStore.getState(f.account.name);
  assert.equal(after2.publishedToday, 4);
  assert.equal(after2.publishedShortToday, 2);
  assert.equal(after2.publishedUnknownToday, 2);
  assert.equal(after2.legacyUnclassifiedToday, 2);

  // 次日清零
  f.at(MANILA_NOON + DAY_MS);
  const nextDayState = f.state();
  assert.equal(rolloverIfNewDay(nextDayState, 'Asia/Manila', MANILA_NOON + DAY_MS), true);
  assert.equal(nextDayState.publishedUnknownToday, 0);
  assert.equal(nextDayState.legacyUnclassifiedToday, 0);
});

test('旧版状态首次正常写盘（暂停）即幂等补齐未知与延期字段，保留原商品与状态，次日清零', async (t) => {
  const f = await recoveryFixture(t, { durationMix: { enabled: true, short: 1, long: 1, allowFallback: false } });
  await f.addVideo('88.mp4', 'short-10s.mp4');
  const filePath = path.join(f.videos, '88.mp4');
  const st = fs.statSync(filePath);
  const item = { filename: '88.mp4', relativePath: '88.mp4', productId: '88', size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  const stateFile = path.join(f.root, 'state', `${f.store.slug(f.account.name)}.json`);
  const dayKey = currentDayKey('Asia/Manila', MANILA_NOON);
  fs.writeFileSync(stateFile, JSON.stringify({
    publishDayKey: dayKey,
    publishedToday: 2,
    items: [item],
    doneIndex: -1,
    publishedProductIdsToday: ['60', '70'],
  }));

  const rawBefore = fs.readFileSync(stateFile, 'utf8');
  const apiBefore = f.controller.getStatus().accounts[0];
  assert.equal(apiBefore.durationPublishedToday.unknown, 2);
  assert.equal(apiBefore.durationMix.legacyDeferred, true);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), rawBefore, '只读查询不得写回账号状态');

  // 第一次正常写状态（暂停）必须把未知与延期字段原子补齐落盘
  f.controller.setAccountPaused(f.account.name, true);
  const disk1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(disk1.publishedToday, 2);
  assert.equal(disk1.publishedShortToday, 0);
  assert.equal(disk1.publishedLongToday, 0);
  assert.equal(disk1.publishedUnknownToday, 2);
  assert.equal(disk1.legacyUnclassifiedToday, 2);
  assert.deepEqual(disk1.publishedProductIdsToday, ['60', '70']);
  assert.equal(f.controller.getStatus().accounts[0].durationMix.legacyDeferred, true);

  // 继续并再次暂停必须幂等，不重复翻倍
  f.controller.setAccountPaused(f.account.name, false);
  f.controller.setAccountPaused(f.account.name, true);
  const disk2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(disk2.publishedUnknownToday, 2);
  assert.equal(disk2.legacyUnclassifiedToday, 2);

  // 次日按账号时区清零
  f.at(MANILA_NOON + DAY_MS);
  const next = f.state();
  assert.equal(rolloverIfNewDay(next, 'Asia/Manila', MANILA_NOON + DAY_MS), true);
  f.store.setState(f.account.name, next);
  const diskNext = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(diskNext.publishedToday, 0);
  assert.equal(diskNext.publishedUnknownToday, 0);
  assert.equal(diskNext.legacyUnclassifiedToday, 0);
});

test('混合分片 MP4 计入长视频库存，只发短视频配比下不得入选', async (t) => {
  const f = await recoveryFixture(t, { durationMix: { enabled: true, short: 1, long: 0, allowFallback: false } });
  await f.addVideo('88.mp4', 'long-30s-hybrid.mp4');
  await f.syncAndProbe();
  const inv = f.controller.getStatus().accounts[0].durationInventory;
  assert.equal(inv.short, 0);
  assert.equal(inv.long, 1);
  const rt = f.makeRuntime(async ({ beforePublishClick }) => {
    await beforePublishClick();
    return { published: true };
  });
  await f.runTick(rt);
  assert.equal(f.opens(), 0);
  assert.equal(f.uploaded.length, 0);
  assert.equal(f.state().publishedToday, 0);
});

test('deleteAfterPublish=true 时回收站严格核对原文件身份：未换片正常回收，同名替换、改根目录、缺失身份绝不误删', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  const sandboxUrl = pathToFileURL(sandbox + path.sep).href;
  const recycled = [];
  const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const shortSrc = path.join(fixturesDir, 'short-10s.mp4');
  const longSrc = path.join(fixturesDir, 'long-30s-moov-end.mp4');
  const shortHash = sha(shortSrc);
  const longHash = sha(longSrc);
  const writeVideo = (target, src) => {
    fs.copyFileSync(src, target);
    fs.utimesSync(target, 1700000000, 1700000000);
  };
  globalThis.__recoveryTestRecycle = async (file) => {
    const resolved = fs.realpathSync(file);
    assert.ok(resolved.startsWith(sandbox + path.sep));
    recycled.push({ file: resolved, bytes: fs.statSync(resolved).size, hash: sha(resolved) });
    fs.renameSync(resolved, path.join(sandbox, `mock-bin-${recycled.length}.mp4`));
  };
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.startsWith(sandboxUrl) && url.endsWith('/src/trash.js')) {
        return { shortCircuit: true, format: 'module', source: 'export const moveToTrash = globalThis.__recoveryTestRecycle;' };
      }
      return next(url, context);
    },
  });
  const origNow = Date.now;
  let now = MANILA_NOON;
  Date.now = () => now;
  const mods = [];
  t.after(async () => {
    Date.now = origNow;
    for (const m of mods) await m.flushDurationCache();
    hooks.deregister();
    delete globalThis.__recoveryTestRecycle;
    if (path.dirname(sandbox) === repo && path.basename(sandbox).startsWith('.scheduler-test-')) {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  async function setupCase(name) {
    const root = path.join(sandbox, name);
    const videos = path.join(root, 'videos');
    const cfgDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    for (const d of [videos, cfgDir, stateDir]) fs.mkdirSync(d, { recursive: true });
    fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
    const account = { name, browser: 'fake', videoFolder: videos, problemFolder: path.join(root, 'bad') };
    const settings = {
      timezone: 'Asia/Manila', minIntervalMs: 1, maxIntervalMs: 2, dailyPublishLimit: 4,
      shortVideoMaxSeconds: 15.5, durationMix: { enabled: true, short: 1, long: 0, allowFallback: false },
      videoExtensions: ['.mp4'], postingSlots: { enabled: false }, postingWindow: { enabled: false },
      notifications: { enabled: false }, deleteAfterPublish: true,
    };
    const setAccounts = (list) => fs.writeFileSync(path.join(cfgDir, 'accounts.json'), JSON.stringify(list));
    setAccounts([account]);
    fs.writeFileSync(path.join(cfgDir, 'settings.json'), JSON.stringify(settings));
    const load = (rel, bust = '') => import(pathToFileURL(path.join(root, 'src', rel)).href + bust);
    const vd = await load('videoDuration.js');
    const orch = await load('orchestrator.js');
    const ctl = await load('controller.js');
    const store = await load('stateStore.js');
    mods.push(vd);
    const file = path.join(videos, '88.mp4');
    writeVideo(file, shortSrc);
    const log = { info() {}, warn() {}, error() {} };
    const sync = async () => {
      await orch.syncAccountFolder(account, settings, log);
      await vd.waitForProbeQueueIdle();
      await vd.flushDurationCache();
    };
    const clicks = [];
    const tick = async (fn = async () => ({ published: true })) => {
      const adapters = new Map([['fake', { async startProfile() { return { wsEndpoint: 'fake' }; }, async stopProfile() {} }]]);
      now += 100;
      await orch.tick(settings, [account], adapters, {
        adapters,
        connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
        waitBetweenVideos: async () => {},
        uploadCycle: async (ctx) => {
          await ctx.beforeUpload();
          await ctx.beforePublishClick();
          clicks.push(store.getState(name).pendingDurationType);
          return fn(ctx);
        },
      });
    };
    return { root, videos, file, account, settings, load, vd, orch, ctl, store, sync, tick, clicks, setAccounts, state: () => store.getState(name) };
  }

  // 1) intact：未换片时正常送入回收站
  {
    const c = await setupCase('intact');
    await c.sync();
    const before = recycled.length;
    await c.tick();
    assert.equal(recycled.length, before + 1);
    assert.equal(recycled[before].hash, shortHash);
    assert.equal(fs.existsSync(c.file), false);
    assert.equal(c.state().publishedShortToday, 1);
    assert.equal(c.state().publishedToday, 1);
    assert.equal(c.state().pendingFileIdentity, null);
  }

  // 2) success-replaced：返回成功前被替换成同名 30s 长视频 -> 绝不回收新文件，记账一次且后续重扫可见新长视频
  {
    const c = await setupCase('success-replaced');
    await c.sync();
    const before = recycled.length;
    await c.tick(async () => {
      writeVideo(c.file, longSrc);
      return { published: true };
    });
    assert.equal(recycled.length, before, '不得回收替换后的新文件');
    assert.equal(sha(c.file), longHash);
    assert.equal(c.state().publishedShortToday, 1);
    assert.equal(c.state().publishedToday, 1);
    assert.equal(c.state().pendingFileIdentity, null);
    assert.equal(c.clicks.length, 1);
    await c.sync();
    const inv = c.ctl.getStatus().accounts[0].durationInventory;
    assert.equal(inv.long, 1, '新长视频应作为新库存保留');
    assert.ok(c.state().publishedProductIdsToday.includes('88'));
  }

  // 3) manual-replaced：发布结果不确定并模拟重启后先换片再人工确认 -> 绝不回收新文件
  {
    const c = await setupCase('manual-replaced');
    await c.sync();
    const before = recycled.length;
    await c.tick(async () => { throw new Error('网络中断'); });
    assert.equal(c.state().pauseCode, 'uncertain_publish');
    assert.ok(c.state().pendingFileIdentity, 'pendingFileIdentity 必须随待确认状态落盘');
    const restartedStore = await c.load('stateStore.js', '?restart-id=1');
    assert.deepEqual(restartedStore.getState('manual-replaced').pendingFileIdentity, c.state().pendingFileIdentity);
    writeVideo(c.file, longSrc);
    await c.ctl.resolveUncertain('manual-replaced', 'published');
    assert.equal(recycled.length, before);
    assert.equal(sha(c.file), longHash);
    assert.equal(c.state().publishedShortToday, 1);
    assert.equal(c.state().publishedToday, 1);
    assert.equal(c.state().pendingFileIdentity, null);
  }

  // 4) manual-new-root：等待确认期间变更根目录且新目录有同名同大小同修改时间视频 -> 绝不回收新目录或原目录文件
  {
    const c = await setupCase('manual-new-root');
    await c.sync();
    const before = recycled.length;
    await c.tick(async () => { throw new Error('网络中断'); });
    const newRoot = path.join(c.root, 'other');
    fs.mkdirSync(newRoot);
    const newFile = path.join(newRoot, '88.mp4');
    writeVideo(newFile, shortSrc);
    c.setAccounts([{ ...c.account, videoFolder: newRoot }]);
    await c.ctl.resolveUncertain('manual-new-root', 'published');
    assert.equal(recycled.length, before);
    assert.equal(fs.existsSync(newFile), true);
    assert.equal(fs.existsSync(c.file), true);
    assert.equal(c.state().publishedShortToday, 1);
    assert.equal(c.state().publishedToday, 1);
    assert.equal(c.state().pendingFileIdentity, null);
  }

  // 5) 历史待确认记录缺失 pendingFileIdentity -> 不回收文件，但正常记账一次
  {
    const c = await setupCase('missing-identity');
    await c.sync();
    const before = recycled.length;
    await c.tick(async () => { throw new Error('网络中断'); });
    const s = c.state();
    s.pendingFileIdentity = null;
    c.store.setState('missing-identity', s);
    await c.ctl.resolveUncertain('missing-identity', 'published');
    assert.equal(recycled.length, before);
    assert.equal(fs.existsSync(c.file), true);
    assert.equal(c.state().publishedShortToday, 1);
    assert.equal(c.state().publishedToday, 1);
  }
});

test('同名同大小同纳秒修改时间换片（替换与原地覆盖）：pre-upload/during-open 零上传零回收；same-root/new-root 当日入长片库存且次日可按长片发出', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  const sandboxUrl = pathToFileURL(sandbox + path.sep).href;
  const recycled = [];
  const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const shortPad = path.join(sandbox, 'short-eq.mp4');
  const longPad = path.join(sandbox, 'long-eq.mp4');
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
  const writeVideo = (target, src) => {
    fs.copyFileSync(src, target);
    fs.utimesSync(target, 1700000000, 1700000000);
  };
  globalThis.__round3TestRecycle = async (file) => {
    const resolved = fs.realpathSync(file);
    assert.ok(resolved.startsWith(sandbox + path.sep));
    recycled.push({ file: resolved, bytes: fs.statSync(resolved).size, hash: sha(resolved) });
    fs.renameSync(resolved, path.join(sandbox, `mock-bin-${recycled.length}.mp4`));
  };
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.startsWith(sandboxUrl) && url.endsWith('/src/trash.js')) {
        return { shortCircuit: true, format: 'module', source: 'export const moveToTrash = globalThis.__round3TestRecycle;' };
      }
      return next(url, context);
    },
  });
  const origNow = Date.now;
  let now = MANILA_NOON;
  Date.now = () => now;
  const mods = [];
  t.after(async () => {
    Date.now = origNow;
    for (const m of mods) await m.flushDurationCache();
    hooks.deregister();
    delete globalThis.__round3TestRecycle;
    if (path.dirname(sandbox) === repo && path.basename(sandbox).startsWith('.scheduler-test-')) {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  async function setupCase(name) {
    const root = path.join(sandbox, name);
    const videos = path.join(root, 'videos');
    const cfgDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    for (const d of [videos, cfgDir, stateDir]) fs.mkdirSync(d, { recursive: true });
    fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
    const account = { name, browser: 'fake', videoFolder: videos, problemFolder: path.join(root, 'bad') };
    const settings = {
      timezone: 'Asia/Manila', minIntervalMs: 1, maxIntervalMs: 2, dailyPublishLimit: 4,
      shortVideoMaxSeconds: 15.5, durationMix: { enabled: true, short: 1, long: 0, allowFallback: false },
      videoExtensions: ['.mp4'], postingSlots: { enabled: false }, postingWindow: { enabled: false },
      notifications: { enabled: false }, deleteAfterPublish: true,
    };
    const setAccounts = (list) => fs.writeFileSync(path.join(cfgDir, 'accounts.json'), JSON.stringify(list));
    setAccounts([account]);
    fs.writeFileSync(path.join(cfgDir, 'settings.json'), JSON.stringify(settings));
    const load = (rel) => import(pathToFileURL(path.join(root, 'src', rel)).href);
    const vd = await load('videoDuration.js');
    const orch = await load('orchestrator.js');
    const ctl = await load('controller.js');
    const store = await load('stateStore.js');
    const cfg = await load('config.js');
    mods.push(vd);
    const file = path.join(videos, '88.mp4');
    writeVideo(file, shortPad);
    const log = { info() {}, warn() {}, error() {} };
    const sync = async (acc = account, s = settings) => {
      await orch.syncAccountFolder(acc, s, log);
      await vd.waitForProbeQueueIdle();
      await vd.flushDurationCache();
    };
    return { root, videos, file, account, settings, vd, orch, ctl, store, cfg, sync, setAccounts, state: () => store.getState(name) };
  }

  // 1) pre-upload 与 during-open
  for (const mode of ['pre-upload', 'during-open', 'in-place-open']) {
    const c = await setupCase(mode);
    await c.sync();
    const startId = fs.statSync(c.file, { bigint: true });
    if (mode.startsWith('in-place')) await new Promise(resolve => setTimeout(resolve, 40));
    const swap = () => {
      if (mode === 'in-place-open') {
        fs.writeFileSync(c.file, fs.readFileSync(longPad));
        fs.utimesSync(c.file, 1700000000, 1700000000);
      } else {
        fs.renameSync(c.file, path.join(c.root, 'orig.mp4'));
        writeVideo(c.file, longPad);
      }
      const nextId = fs.statSync(c.file, { bigint: true });
      assert.equal(nextId.size, startId.size);
      assert.equal(nextId.mtimeNs, startId.mtimeNs);
      if (mode === 'in-place-open') assert.equal(nextId.ino, startId.ino);
      else assert.notEqual(nextId.ino, startId.ino);
    };
    if (mode === 'pre-upload') {
      swap();
      await c.sync();
    }
    const beforeBin = recycled.length;
    const uploads = [];
    const clicks = [];
    const adapters = new Map([['fake', {
      async startProfile() { if (mode !== 'pre-upload') swap(); return { wsEndpoint: 'fake' }; },
      async stopProfile() {},
    }]]);
    now += 100;
    await c.orch.tick(c.settings, [c.account], adapters, {
      adapters,
      connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
      waitBetweenVideos: async () => {},
      uploadCycle: async (ctx) => {
        await ctx.beforeUpload();
        uploads.push(await c.vd.getVideoDurationMs(c.file));
        await ctx.beforePublishClick();
        clicks.push(c.state().pendingDurationType);
        return { published: true };
      },
    });
    await c.sync();
    const status = c.ctl.getStatus().accounts[0];
    assert.deepEqual(uploads, []);
    assert.deepEqual(clicks, []);
    assert.equal(status.publishedToday, 0);
    assert.equal(status.paused, false);
    assert.equal(recycled.length, beforeBin);
    assert.equal(fs.existsSync(c.file), true);
    assert.equal(status.durationInventory.long, 1);
    assert.equal(status.durationInventory.short, 0);
  }

  // 2) same-root 与 new-root
  for (const mode of ['same-root', 'new-root', 'in-place-confirm']) {
    const c = await setupCase(mode);
    await c.sync();
    const startId = fs.statSync(c.file, { bigint: true });
    if (mode.startsWith('in-place')) await new Promise(resolve => setTimeout(resolve, 40));
    const beforeBin = recycled.length;
    const adapters = new Map([['fake', { async startProfile() { return { wsEndpoint: 'fake' }; }, async stopProfile() {} }]]);
    now += 100;
    await c.orch.tick(c.settings, [c.account], adapters, {
      adapters,
      connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
      waitBetweenVideos: async () => {},
      uploadCycle: async (ctx) => {
        await ctx.beforeUpload();
        await ctx.beforePublishClick();
        throw new Error('网络中断');
      },
    });
    assert.equal(c.state().pauseCode, 'uncertain_publish');
    const nextRoot = mode === 'new-root' ? path.join(c.root, 'different') : c.videos;
    if (mode === 'new-root') {
      fs.mkdirSync(nextRoot);
      c.setAccounts([{ ...c.account, videoFolder: nextRoot }]);
    } else if (mode === 'same-root') {
      fs.renameSync(c.file, path.join(c.root, 'orig.mp4'));
    }
    const current = path.join(nextRoot, '88.mp4');
    if (mode === 'in-place-confirm') {
      fs.writeFileSync(current, fs.readFileSync(longPad));
      fs.utimesSync(current, 1700000000, 1700000000);
    } else {
      writeVideo(current, longPad);
    }
    const nextId = fs.statSync(current, { bigint: true });
    assert.equal(nextId.size, startId.size);
    assert.equal(nextId.mtimeNs, startId.mtimeNs);
    if (mode === 'in-place-confirm') assert.equal(nextId.ino, startId.ino);
    else assert.notEqual(nextId.ino, startId.ino);

    await c.ctl.resolveUncertain(mode, 'published');
    const updatedAcc = c.cfg.loadAllAccounts()[0];
    await c.sync(updatedAcc);
    await c.sync(updatedAcc);

    const day1Status = c.ctl.getStatus().accounts[0];
    assert.equal(recycled.length, beforeBin);
    assert.equal(fs.existsSync(current), true);
    assert.equal(day1Status.publishedToday, 1);
    assert.equal(day1Status.durationPublishedToday.short, 1);
    assert.equal(day1Status.remaining, 1);
    assert.equal(day1Status.durationInventory.long, 1);
    assert.equal(day1Status.durationInventory.short, 0);
    assert.equal(c.state().doneIndex, -1);
    assert.ok(c.state().publishedProductIdsToday.includes('88'));

    // 当日即使切为 0短1长 也不得突破同商品每日一次限制
    const day1LongUploads = [];
    const day1LongSettings = { ...c.settings, durationMix: { enabled: true, short: 0, long: 1, allowFallback: false } };
    now += 100;
    await c.orch.tick(day1LongSettings, [updatedAcc], adapters, {
      adapters,
      connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
      waitBetweenVideos: async () => {},
      uploadCycle: async (ctx) => {
        await ctx.beforeUpload();
        day1LongUploads.push(await c.vd.getVideoDurationMs(current));
        await ctx.beforePublishClick();
        return { published: true };
      },
    });
    assert.deepEqual(day1LongUploads, []);

    // 次日重置后切为 0短1长，新长视频正常发出并按长片记 1
    now += DAY_MS;
    const day2Uploads = [];
    await c.orch.tick(day1LongSettings, [updatedAcc], adapters, {
      adapters,
      connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
      waitBetweenVideos: async () => {},
      uploadCycle: async (ctx) => {
        await ctx.beforeUpload();
        day2Uploads.push(await c.vd.getVideoDurationMs(current));
        await ctx.beforePublishClick();
        return { published: true };
      },
    });
    assert.deepEqual(day2Uploads, [30000]);
    assert.equal(c.state().publishedLongToday, 1);
    assert.equal(c.state().publishedShortToday, 0);
  }
});
