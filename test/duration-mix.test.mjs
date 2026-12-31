import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  predictPublishSequence,
  resolveDurationMix,
  selectNextPublishableVideo,
  validateGlobalDurationMix,
  validateAccountDurationMix,
} from '../src/durationMix.js';

const repo = path.resolve(import.meta.dirname, '..');
const fixturesDir = path.join(repo, 'test', 'fixtures', 'videos');
const TZ = 'Asia/Manila';
const DAY = '2026-10-15';
const NOW = Date.UTC(2026, 9, 15, 4, 0); // Manila 12:00

async function apiFixture(t, initialSettings = {}, initialAccounts = []) {
  const root = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  const settings = {
    minIntervalMs: 1000,
    maxIntervalMs: 2000,
    folderScanIntervalMs: 60000,
    timezone: TZ,
    dailyPublishLimit: 4,
    videoExtensions: ['.mp4', '.mov', '.webm', '.avi'],
    postingSlots: {
      enabled: true,
      slots: [
        { start: '11:30', end: '12:30' },
        { start: '16:30', end: '17:30' },
        { start: '19:30', end: '20:30' },
        { start: '21:30', end: '22:30' },
      ],
    },
    notifications: { enabled: false },
    ...initialSettings,
  };
  fs.writeFileSync(path.join(root, 'config', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(root, 'config', 'accounts.json'), JSON.stringify(initialAccounts));
  const serverPath = path.join(root, 'src', 'server.js');
  fs.writeFileSync(serverPath, fs.readFileSync(serverPath, 'utf8')
    .replace("import open from 'open';", 'const open = async () => {};')
    .replace('void versions.start();', '// test'));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const prevPort = process.env.PORT;
  process.env.PORT = String(port);
  const load = (f) => import(pathToFileURL(path.join(root, 'src', f)));
  const { server } = await load('server.js');
  if (!server.listening) await once(server, 'listening');
  if (prevPort === undefined) delete process.env.PORT;
  else process.env.PORT = prevPort;
  const url = `http://127.0.0.1:${port}`;
  t.after(async () => {
    const vd = await load('videoDuration.js');
    await vd.flushDurationCache();
    vd.resetDurationCacheForTests({ deleteFile: true });
    (await load('controller.js')).stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (path.dirname(root) === repo && path.basename(root).startsWith('.scheduler-test-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const req = async (method, p, body) => {
    const res = await fetch(`${url}${p}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { root, settings, url, load, req };
}

function makeItem(name, productId, durationMs, extra = {}) {
  return {
    filename: name,
    relativePath: name,
    productId,
    size: 1000,
    mtimeMs: 1000,
    durationMs,
    ...extra,
  };
}

function lookupFromItems(map = null) {
  return (item) => {
    if (map && map.has(item.relativePath)) return map.get(item.relativePath);
    if (typeof item.durationMs === 'number' && item.durationMs > 0) {
      return { status: 'ok', durationMs: item.durationMs };
    }
    return { status: 'pending', durationMs: null };
  };
}

// ==================== 第二组：配比设置测试 ====================

test('预计发布顺序：3短1长 / 2短2长 / 1短3长 / 4短0长 / 0短4长 / 自定义6条', () => {
  assert.deepEqual(predictPublishSequence({ shortTarget: 3, longTarget: 1 }), ['short', 'short', 'long', 'short']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 2, longTarget: 2 }), ['short', 'long', 'short', 'long']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 1, longTarget: 3 }), ['long', 'long', 'short', 'long']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 4, longTarget: 0 }), ['short', 'short', 'short', 'short']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 0, longTarget: 4 }), ['long', 'long', 'long', 'long']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 4, longTarget: 2 }), ['short', 'long', 'short', 'short', 'long', 'short']);
  assert.deepEqual(predictPublishSequence({ shortTarget: 3, longTarget: 3 }), ['short', 'long', 'short', 'long', 'short', 'long']);
});

test('全局继承、单账号覆盖、单账号关闭，且修改全局设置不覆盖独立账号', async (t) => {
  const accounts = [
    { name: '菲律宾1号', browser: 'bitbrowser', browserId: 'b1', videoFolder: 'C:/v/1' }, // 无字段 -> inherit
    { name: '菲律宾2号', browser: 'bitbrowser', browserId: 'b2', videoFolder: 'C:/v/2', durationMix: { mode: 'custom', short: 2, long: 2, allowFallback: false } },
    { name: '菲律宾3号', browser: 'bitbrowser', browserId: 'b3', videoFolder: 'C:/v/3', durationMix: { mode: 'custom', short: 1, long: 3, allowFallback: true } },
    { name: '菲律宾4号', browser: 'bitbrowser', browserId: 'b4', videoFolder: 'C:/v/4', durationMix: { mode: 'off' } },
  ];
  const f = await apiFixture(t, {}, accounts);
  const { loadAllAccounts, loadSettings } = await f.load('config.js');

  // 默认升级后关闭
  assert.equal(resolveDurationMix(loadSettings(), accounts[0]).enabled, false);

  // 开启全局 3短1长
  const putRes = await f.req('PUT', '/api/settings', {
    ...f.settings,
    shortVideoMaxSeconds: 15.5,
    durationMix: { enabled: true, short: 3, long: 1, allowFallback: false },
  });
  assert.equal(putRes.status, 200);

  const s = loadSettings();
  const saved = loadAllAccounts();
  assert.deepEqual(resolveDurationMix(s, saved[0]), {
    enabled: true, mode: 'inherit', source: 'global', shortTarget: 3, longTarget: 1, totalTarget: 4, allowFallback: false,
  });
  assert.deepEqual(resolveDurationMix(s, saved[1]), {
    enabled: true, mode: 'custom', source: 'custom', shortTarget: 2, longTarget: 2, totalTarget: 4, allowFallback: false,
  });
  assert.deepEqual(resolveDurationMix(s, saved[2]), {
    enabled: true, mode: 'custom', source: 'custom', shortTarget: 1, longTarget: 3, totalTarget: 4, allowFallback: true,
  });
  assert.deepEqual(resolveDurationMix(s, saved[3]), {
    enabled: false, mode: 'off', source: 'off', shortTarget: 0, longTarget: 0, totalTarget: 0, allowFallback: false,
  });

  // 修改全局为 2短1长，只有 inherit 跟随变化
  assert.equal((await f.req('PUT', '/api/settings', {
    ...s,
    durationMix: { enabled: true, short: 2, long: 1, allowFallback: true },
  })).status, 200);
  const s2 = loadSettings();
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[0]).shortTarget, 2);
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[0]).longTarget, 1);
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[1]).shortTarget, 2);
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[1]).longTarget, 2);
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[2]).shortTarget, 1);
  assert.equal(resolveDurationMix(s2, loadAllAccounts()[2]).longTarget, 3);
});

test('保存校验：拒绝非法阈值、超额配比、超节点数、双0、负数、小数、非数字及账号级额度冲突', async (t) => {
  const f = await apiFixture(t, { dailyPublishLimit: 4 });
  const badSettings = [
    [{ shortVideoMaxSeconds: 0 }, /大于 0/],
    [{ shortVideoMaxSeconds: -5 }, /大于 0/],
    [{ shortVideoMaxSeconds: '15.5' }, /大于 0/],
    [{ durationMix: { enabled: true, short: 3, long: 2, allowFallback: false } }, /合计5条.*超过每日发布上限4条/],
    [{ dailyPublishLimit: 10, durationMix: { enabled: true, short: 3, long: 2, allowFallback: false } }, /合计5条.*超过每日发布时间节点数量4个/],
    [{ durationMix: { enabled: true, short: 0, long: 0, allowFallback: false } }, /不能同时为 0/],
    [{ durationMix: { enabled: true, short: -1, long: 2, allowFallback: false } }, /非负整数/],
    [{ durationMix: { enabled: true, short: 1.5, long: 2, allowFallback: false } }, /非负整数/],
    [{ durationMix: { enabled: true, short: '2', long: 2, allowFallback: false } }, /非负整数/],
    [{ durationMix: { enabled: true, short: null, long: 2, allowFallback: false } }, /非负整数/],
  ];
  for (const [patch, re] of badSettings) {
    const res = await f.req('PUT', '/api/settings', { ...f.settings, ...patch });
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.match(res.body.error, re, JSON.stringify(patch));
  }

  // 允许小于上限的设置（例：2短1长 <= 4）
  assert.equal((await f.req('PUT', '/api/settings', {
    ...f.settings,
    durationMix: { enabled: true, short: 2, long: 1, allowFallback: false },
  })).status, 200);

  // 单账号独立每日上限为 2 时，先保存（当前全局 2短1长=3 > 2 必须拦截；单独设为 1短1长 可保存）
  const acc = { name: '小额度号', browser: 'bitbrowser', browserId: 'x', videoFolder: 'C:/v/small', dailyPublishLimit: 2 };
  const inheritConflict = await f.req('PUT', '/api/accounts', { accounts: [acc] });
  assert.equal(inheritConflict.status, 400);
  assert.match(inheritConflict.body.error, /小额度号/);
  assert.match(inheritConflict.body.error, /超过每日发布上限2条/);

  // 恢复全局关闭后再保存小额度号，然后测试全局开启 3短1长 冲突拦截
  assert.equal((await f.req('PUT', '/api/settings', {
    ...f.settings,
    durationMix: { enabled: false, short: 3, long: 1, allowFallback: false },
  })).status, 200);
  assert.equal((await f.req('PUT', '/api/accounts', { accounts: [acc] })).status, 200);
  const conflict = await f.req('PUT', '/api/settings', {
    ...f.settings,
    durationMix: { enabled: true, short: 3, long: 1, allowFallback: false },
  });
  assert.equal(conflict.status, 400);
  assert.match(conflict.body.error, /小额度号/);
  assert.match(conflict.body.error, /超过每日发布上限2条/);

  // 单账号自己设超额配比也被拒
  const badAcc = await f.req('PUT', '/api/accounts', {
    accounts: [{ ...acc, durationMix: { mode: 'custom', short: 2, long: 1, allowFallback: false } }],
  });
  assert.equal(badAcc.status, 400);
  assert.match(badAcc.body.error, /小额度号/);

  // 减少节点数量至 2 个时，全局 2短1长冲突被拒
  const slotConflict = await f.req('PUT', '/api/settings', {
    ...f.settings,
    postingSlots: { enabled: true, slots: [{ start: '11:00', end: '12:00' }, { start: '19:00', end: '20:00' }] },
    durationMix: { enabled: true, short: 2, long: 1, allowFallback: false },
  });
  assert.equal(slotConflict.status, 400);
  assert.match(slotConflict.body.error, /时间节点数量2个/);
});

// ==================== 第三组：队列、稀缺商品与库存测试 ====================

test('长短视频混合跳选，不误标记跳过视频为已发布，保持其余相对顺序', () => {
  const settings = { shortVideoMaxSeconds: 15.5, dailyPublishLimit: 4, durationMix: { enabled: true, short: 3, long: 1, allowFallback: false } };
  const items = [
    makeItem('001.mp4', 'p1', 30000),
    makeItem('002.mp4', 'p2', 30000),
    makeItem('003.mp4', 'p3', 30000),
    makeItem('004.mp4', 'p4', 15000),
    makeItem('005.mp4', 'p5', 15000),
    makeItem('006.mp4', 'p6', 30000),
    makeItem('007.mp4', 'p7', 15000),
  ];
  const state = { items: [...items], doneIndex: -1, publishDayKey: DAY, publishedToday: 0, publishedShortToday: 0, publishedLongToday: 0, publishedProductIdsToday: [] };
  const sel = selectNextPublishableVideo({ state, settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(sel.eligible, true);
  assert.equal(sel.index, 3);
  assert.equal(sel.item.filename, '004.mp4');
  assert.equal(sel.durationType, 'short');
  // 纯函数不能改变原队列
  assert.deepEqual(state.items.map((x) => x.filename), ['001.mp4', '002.mp4', '003.mp4', '004.mp4', '005.mp4', '006.mp4', '007.mp4']);

  // 模拟发布时提到队首（004.mp4 -> index 0）并保持其余相对顺序
  const nextIdx = state.doneIndex + 1;
  const [selected] = state.items.splice(sel.index, 1);
  state.items.splice(nextIdx, 0, selected);
  assert.deepEqual(state.items.map((x) => x.filename), ['004.mp4', '001.mp4', '002.mp4', '003.mp4', '005.mp4', '006.mp4', '007.mp4']);
});

test('同商品不同视频时长：优先保留另一类别稀缺商品ID', () => {
  const settings = { shortVideoMaxSeconds: 15.5, dailyPublishLimit: 2, durationMix: { enabled: true, short: 1, long: 1, allowFallback: false } };
  const items = [
    makeItem('A_short.mp4', 'A', 15000),
    makeItem('A_long.mp4', 'A', 30000),
    makeItem('B_short.mp4', 'B', 15000),
  ];
  const state = { items, doneIndex: -1, publishDayKey: DAY, publishedToday: 0, publishedShortToday: 0, publishedLongToday: 0, publishedProductIdsToday: [] };
  const pick1 = selectNextPublishableVideo({ state, settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(pick1.item.filename, 'B_short.mp4', '应优先选 B 短视频，避免占用 A 唯一的长视频商品ID');
  state.doneIndex = 0;
  state.items = [items[2], items[0], items[1]];
  state.publishedToday = 1;
  state.publishedShortToday = 1;
  state.publishedProductIdsToday = ['B'];
  const pick2 = selectNextPublishableVideo({ state, settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(pick2.item.filename, 'A_long.mp4');
});

test('实际库存与今日可发库存区分，严格模式与允许补足模式行为准确', () => {
  const baseItems = Array.from({ length: 8 }, (_, i) => makeItem(`L${i}.mp4`, `p${i}`, 30000));
  const stateBlocked = {
    items: baseItems, doneIndex: -1, publishDayKey: DAY, publishedToday: 0,
    publishedShortToday: 0, publishedLongToday: 0,
    publishedProductIdsToday: baseItems.map((x) => x.productId),
  };
  const strictSettings = { shortVideoMaxSeconds: 15.5, dailyPublishLimit: 4, durationMix: { enabled: true, short: 2, long: 2, allowFallback: false } };
  const blocked = selectNextPublishableVideo({ state: stateBlocked, settings: strictSettings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.inventory.long, 8);
  assert.equal(blocked.inventory.longPublishable, 0);
  assert.match(blocked.waitMessage, /长视频库存8条，今日暂无可发商品/);

  // 严格模式：2短2长，20短0长 -> 发2短后停止，不暂停不补发
  const twentyShort = Array.from({ length: 20 }, (_, i) => makeItem(`S${i}.mp4`, `s${i}`, 15000));
  const sStrict = { items: twentyShort, doneIndex: 1, publishDayKey: DAY, publishedToday: 2, publishedShortToday: 2, publishedLongToday: 0, publishedProductIdsToday: ['s0', 's1'] };
  const rStrict = selectNextPublishableVideo({ state: sStrict, settings: strictSettings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(rStrict.eligible, false);
  assert.equal(rStrict.reason, 'duration_shortage');
  assert.match(rStrict.waitMessage, /等待补充长视频，今日还缺2条/);

  // 允许补足模式：2短2长，20短0长 -> 允许发第3、4条短视频（isFallback=true），不超过总额度4
  const fallbackSettings = { ...strictSettings, durationMix: { enabled: true, short: 2, long: 2, allowFallback: true } };
  const rFallback = selectNextPublishableVideo({ state: sStrict, settings: fallbackSettings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(rFallback.eligible, true);
  assert.equal(rFallback.durationType, 'short');
  assert.equal(rFallback.isFallback, true);

  // 3短1长，1短20长 -> 第1条发短，后续3条长视频补足
  const s31 = {
    items: [makeItem('S0.mp4', 's0', 15000), ...Array.from({ length: 20 }, (_, i) => makeItem(`L${i}.mp4`, `l${i}`, 30000))],
    doneIndex: 0, publishDayKey: DAY, publishedToday: 1, publishedShortToday: 1, publishedLongToday: 0, publishedProductIdsToday: ['s0'],
  };
  const m31 = { shortVideoMaxSeconds: 15.5, dailyPublishLimit: 4, durationMix: { enabled: true, short: 3, long: 1, allowFallback: true } };
  const p2 = selectNextPublishableVideo({ state: s31, settings: m31, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(p2.durationType, 'long');
  assert.equal(p2.isFallback, false);
  s31.doneIndex = 1; s31.publishedToday = 2; s31.publishedLongToday = 1; s31.publishedProductIdsToday.push('l0');
  const p3 = selectNextPublishableVideo({ state: s31, settings: m31, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems() });
  assert.equal(p3.durationType, 'long');
  assert.equal(p3.isFallback, true);
});

test('分类未完成时不误发不补发；识别失败不影响其他正常视频', () => {
  const settings = { shortVideoMaxSeconds: 15.5, dailyPublishLimit: 4, durationMix: { enabled: true, short: 2, long: 2, allowFallback: true } };
  const items = [makeItem('S0.mp4', 's0', null), makeItem('S1.mp4', 's1', 15000)];
  const state = { items, doneIndex: -1, publishDayKey: DAY, publishedToday: 1, publishedShortToday: 1, publishedLongToday: 0, publishedProductIdsToday: ['x'] };
  const map = new Map([
    ['S0.mp4', { status: 'pending', durationMs: null }],
    ['S1.mp4', { status: 'ok', durationMs: 15000 }],
  ]);
  const r1 = selectNextPublishableVideo({ state, settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems(map) });
  // S1 仍有短视频剩余配额（1/2），可以直接发；若短配额已满只剩待识别时，绝不补发
  assert.equal(r1.item.filename, 'S1.mp4');

  state.publishedToday = 2;
  state.publishedShortToday = 2;
  const r2 = selectNextPublishableVideo({ state, settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems(map) });
  assert.equal(r2.eligible, false);
  assert.equal(r2.reason, 'waiting_duration_probe');

  // 识别失败的视频不阻止另一条正常长视频被选中
  const itemsWithFail = [makeItem('bad.mp4', 'bad', null), makeItem('good.mp4', 'good', 30000)];
  const mapFail = new Map([
    ['bad.mp4', { status: 'failed', durationMs: null, lastError: '损坏', failCount: 1 }],
    ['good.mp4', { status: 'ok', durationMs: 30000 }],
  ]);
  const r3 = selectNextPublishableVideo({
    state: { items: itemsWithFail, doneIndex: -1, publishDayKey: DAY, publishedToday: 0, publishedShortToday: 0, publishedLongToday: 0, publishedProductIdsToday: [] },
    settings, account: { name: 'a' }, timezone: TZ, nowMs: NOW, durationLookup: lookupFromItems(mapFail),
  });
  assert.equal(r3.eligible, true);
  assert.equal(r3.item.filename, 'good.mp4');
  assert.equal(r3.inventory.failed, 1);
});

test('无合格视频不打开浏览器；删除/替换/重命名/改根目录正确失效缓存；中途新增自动参与', async (t) => {
  const f = await apiFixture(t, {
    postingSlots: { enabled: false },
    postingWindow: { enabled: false },
    dailyPublishLimit: 4,
    durationMix: { enabled: true, short: 1, long: 1, allowFallback: false },
    deleteAfterPublish: false,
  });
  const videos1 = path.join(f.root, 'v1');
  const videos2 = path.join(f.root, 'v2');
  fs.mkdirSync(videos1);
  fs.mkdirSync(videos2);
  const account = { name: '缓存验证', browser: 'fake', videoFolder: videos1 };
  fs.writeFileSync(path.join(f.root, 'config', 'accounts.json'), JSON.stringify([account]));
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(videos1, '100.mp4'));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(videos1, '100.mp4'), old, old);

  const vd = await f.load('videoDuration.js');
  const orch = await f.load('orchestrator.js');
  const store = await f.load('stateStore.js');

  let opens = 0;
  const runtime = {
    adapters: new Map([['fake', { async startProfile() { opens++; return { wsEndpoint: 'fixture' }; }, async stopProfile() {} }]]),
    connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
    uploadCycle: async ({ beforeUpload, beforePublishClick }) => { beforeUpload(); await beforePublishClick(); return { published: true }; },
  };

  // 先扫描触发识别（此时未完成不打开浏览器）
  await orch.syncAccountFolder(account, f.settings, { info() {}, warn() {}, error() {} });
  await vd.waitForProbeQueueIdle();
  await vd.flushDurationCache();

  // 第 1 次发布：发出 100.mp4（短视频）
  const liveSettings = (await f.load('config.js')).loadSettings();
  await orch.tickAll(liveSettings, [account], { runtime });
  for (let i = 0; i < 50 && orch.isAccountProcessing(account.name); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(opens, 1);
  assert.equal(store.getState(account.name).publishedShortToday, 1);

  // 现在缺长视频：再次 tick 不得打开浏览器
  fs.copyFileSync(path.join(fixturesDir, 'short-15s.mp4'), path.join(videos1, '200.mp4'));
  fs.utimesSync(path.join(videos1, '200.mp4'), old, old);
  await orch.syncAccountFolder(account, liveSettings, { info() {}, warn() {}, error() {} });
  await vd.waitForProbeQueueIdle();
  await orch.tickAll(liveSettings, [account], { runtime });
  assert.equal(opens, 1, '只有短视频而缺长视频时不得打开浏览器');

  // 替换文件（改为长视频）-> 缓存失效重识别 -> 中途新增自动参与发布
  fs.copyFileSync(path.join(fixturesDir, 'long-29.9s.mp4'), path.join(videos1, '200.mp4'));
  fs.utimesSync(path.join(videos1, '200.mp4'), new Date(Date.now() - 50_000), new Date(Date.now() - 50_000));
  await orch.syncAccountFolder(account, liveSettings, { info() {}, warn() {}, error() {} });
  await vd.waitForProbeQueueIdle();
  const s = store.getState(account.name);
  const replaced = s.items.find((x) => x.filename === '200.mp4');
  assert.ok(Math.abs(vd.getDurationInfo(account, replaced).durationMs - 29900) <= 20);
  s.nextTime = 0;
  store.setState(account.name, s);
  await orch.tickAll(liveSettings, [account], { runtime });
  for (let i = 0; i < 50 && orch.isAccountProcessing(account.name); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(opens, 2);
  assert.equal(store.getState(account.name).publishedLongToday, 1);

  // 重命名与删除：清理旧缓存
  fs.renameSync(path.join(videos1, '200.mp4'), path.join(videos1, '300.mp4'));
  await orch.syncAccountFolder(account, liveSettings, { info() {}, warn() {}, error() {} });
  await vd.waitForProbeQueueIdle();
  assert.equal(vd.getDurationInfo(account, replaced).status, 'pending');

  // 修改视频根目录后不复用旧缓存
  const movedAccount = { ...account, videoFolder: videos2 };
  fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(videos2, '100.mp4'));
  const stSame = fs.statSync(path.join(videos2, '100.mp4'));
  assert.equal(vd.getDurationInfo(movedAccount, { relativePath: '100.mp4', size: stSame.size, mtimeMs: Math.round(stSame.mtimeMs) }).status, 'pending');
  fs.unlinkSync(path.join(videos1, '300.mp4'));
  vd.pruneAccountDurationCache(account.name, videos1, []);
});

test('跨截止时间同窗口补发保留原节点机会，避免提前占用下午唯一长视频的商品ID', async (t) => {
  const f = await apiFixture(t, {
    dailyPublishLimit: 4,
    shortVideoMaxSeconds: 15.5,
    durationMix: { enabled: true, short: 1, long: 1, allowFallback: false },
    postingSlots: { enabled: true, slots: [{ start: '12:00', end: '12:01' }, { start: '16:30', end: '16:31' }] },
    deleteAfterPublish: false,
  });
  const videos = path.join(f.root, 'slot-videos');
  const bad = path.join(f.root, 'slot-bad');
  fs.mkdirSync(path.join(videos, 'alt'), { recursive: true });
  const copy = (rel, sample) => {
    const dest = path.join(videos, rel);
    fs.copyFileSync(path.join(fixturesDir, sample), dest);
    fs.utimesSync(dest, 1700000000, 1700000000);
  };
  copy('100.mp4', 'short-10s.mp4');
  copy('200.mp4', 'short-10s.mp4');
  copy('300.mp4', 'short-10s.mp4');
  copy('alt/200.mp4', 'long-30s-moov-end.mp4');

  const account = { name: '跨节点稀缺号', browser: 'fake', videoFolder: videos, problemFolder: bad };
  fs.writeFileSync(path.join(f.root, 'config', 'accounts.json'), JSON.stringify([account]));
  const vd = await f.load('videoDuration.js');
  const orch = await f.load('orchestrator.js');
  const store = await f.load('stateStore.js');
  const cfg = await f.load('config.js');
  const liveSettings = cfg.loadSettings();

  let clock = Date.UTC(2026, 9, 15, 4, 0, 15); // Manila 12:00:15
  t.mock.method(Date, 'now', () => clock);

  await orch.syncAccountFolder(account, liveSettings, { info() {}, warn() {}, error() {} });
  await vd.waitForProbeQueueIdle();
  await vd.flushDurationCache();

  const clicked = [];
  const runtime = {
    adapters: new Map([['fake', { async startProfile() { return { wsEndpoint: 'fixture' }; }, async stopProfile() {} }]]),
    connectBrowser: async () => ({ contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} }),
    waitBetweenVideos: async () => {},
    uploadCycle: async (ctx) => {
      await ctx.beforeUpload();
      if (ctx.item.productId === '100') {
        clock = Date.UTC(2026, 9, 15, 4, 2, 15); // 12:02:15 已过 12:00-12:01 节点截止时间
        throw new Error('商品没库存：0');
      }
      await ctx.beforePublishClick();
      clicked.push(ctx.item.relativePath);
      return { published: true };
    },
  };

  await orch.tick(liveSettings, [account], runtime.adapters, runtime);
  assert.deepEqual(clicked, ['300.mp4'], '补发时应保留 200 给下午唯一长视频');
  assert.deepEqual(store.getState(account.name).slotsUsedToday, ['12:00']);

  clock = Date.UTC(2026, 9, 15, 8, 30, 15); // Manila 16:30:15
  await orch.tick(liveSettings, [account], runtime.adapters, runtime);
  assert.deepEqual(clicked, ['300.mp4', 'alt/200.mp4']);
  const finalState = store.getState(account.name);
  assert.equal(finalState.publishedShortToday, 1);
  assert.equal(finalState.publishedLongToday, 1);
  assert.equal(finalState.publishedToday, 2);
  assert.deepEqual(finalState.slotsUsedToday, ['12:00', '16:30']);
});
