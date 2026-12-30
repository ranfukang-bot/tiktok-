import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { classifyError } from '../src/errorPolicy.js';

const repo = path.resolve(import.meta.dirname, '..');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(root, 'config'));
  const accounts = ['正常甲', '损坏乙', '正常丙'].map(name => {
    const videoFolder = path.join(root, name);
    fs.mkdirSync(videoFolder);
    fs.writeFileSync(path.join(videoFolder, '123456.mp4'), 'fixture');
    return { name, videoFolder, browser: 'fake' };
  });
  const settings = {
    concurrency: 3, timezone: 'UTC', minIntervalMs: 10000, maxIntervalMs: 20000,
    postingSlots: { enabled: false }, postingWindow: { enabled: false }, videoExtensions: ['.mp4'],
    deleteAfterPublish: false, notifications: { enabled: true, provider: 'webhook', webhook: { url: 'https://fixture.invalid/' } },
  };
  fs.writeFileSync(path.join(root, 'config/settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(root, 'config/accounts.json'), JSON.stringify(accounts));
  const load = name => import(pathToFileURL(path.join(root, 'src', name + '.js')));
  const store = await load('stateStore');
  const controller = await load('controller');
  const scheduler = await load('orchestrator');
  const { recentLogs } = await load('logBus');
  const file = name => path.join(dir, store.slug(name) + '.json');
  const tmp = () => fs.readdirSync(dir).filter(s => s.endsWith('.tmp'));
  const notices = [], opened = [], closed = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    notices.push(JSON.parse(options.body));
    return new Response('{}');
  });
  const adapter = {
    async startProfile(a) { opened.push(a.name); return { wsEndpoint: 'fixture' }; },
    async stopProfile(a) { closed.push(a.name); },
  };
  const runtime = {
    adapters: new Map([['fake', adapter]]),
    async connectBrowser() {
      return { contexts: () => [{ pages: () => [{ url: () => '/tiktokstudio/upload' }] }], async close() {} };
    },
    async uploadCycle({ beforeUpload, beforePublishClick }) {
      beforeUpload();
      await beforePublishClick();
      return { published: true };
    },
  };
  async function scan(list = accounts) {
    await scheduler.tickAll(settings, list, { runtime });
    for (let i = 0; i < 200 && list.some(a => scheduler.isAccountProcessing(a.name)); i++) await delay(10);
    assert.ok(list.every(a => !scheduler.isAccountProcessing(a.name)), '任务应已收尾');
  }
  return { root, load, store, file, tmp, settings, accounts, scheduler, controller, recentLogs, notices, opened, closed, runtime, scan };
}

function busy(code) { return Object.assign(new Error(code), { code }); }

test('状态和品单先刷盘再替换，临时文件唯一；写入、刷盘、替换失败都保留原文', async t => {
  const f = await fixture(t);
  const { saveJoblist } = await f.load('joblist');
  const name = '写入测试';
  assert.equal(f.store.hasStateFile(name), false);
  const state = f.store.getState(name);
  f.store.setState(name, state);
  assert.equal(f.store.hasStateFile(name), true);
  const previous = fs.readFileSync(f.file(name));
  const rename = fs.renameSync, sync = fs.fsyncSync;
  let synced = false;
  const seen = new Set();
  t.mock.method(fs, 'fsyncSync', fd => { sync(fd); synced = true; });
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    assert.equal(synced, true);
    synced = false;
    assert.equal(path.dirname(from), path.dirname(to));
    assert.equal(path.extname(from), '.tmp');
    assert.equal(seen.has(from), false);
    seen.add(from);
    JSON.parse(fs.readFileSync(from, 'utf8'));
    if (to === f.file(name)) assert.deepEqual(fs.readFileSync(to), previous);
    rename(from, to);
  });
  f.store.setState(name, { ...state, pauseReason: '中文' });
  saveJoblist([{ productId: '123456', account: name }]);
  assert.equal(seen.size, 2);
  assert.equal(f.store.getState(name).pauseReason, '中文');
  assert.deepEqual(f.tmp(), []);
  mock.mock.restore();
  const before = fs.readFileSync(f.file(name));
  for (const operation of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    const failure = t.mock.method(fs, operation, () => { throw busy('ENOSPC'); });
    assert.throws(() => f.store.setState(name, state), { code: 'ENOSPC' });
    failure.mock.restore();
    assert.deepEqual(fs.readFileSync(f.file(name)), before);
    assert.deepEqual(f.tmp(), []);
  }
});

test('替换被占用短等五次，恢复则成功，持续占用时不覆盖原文件', async t => {
  const f = await fixture(t);
  const name = '锁定测试', state = f.store.getState(name);
  f.store.setState(name, state);
  const rename = fs.renameSync;
  const sleeps = [];
  t.mock.method(Atomics, 'wait', (_a, _i, _v, ms) => sleeps.push(ms));
  let n = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (++n === 6) return rename(from, to);
    throw busy(['EPERM', 'EBUSY', 'EACCES'][n % 3]);
  });
  f.store.setState(name, { ...state, publishedToday: 1 });
  assert.deepEqual(sleeps, [20, 40, 60, 80, 100]);
  const original = fs.readFileSync(f.file(name));
  assert.throws(() => f.store.setState(name, state), { code: 'EPERM' });
  assert.equal(n, 12);
  assert.deepEqual(fs.readFileSync(f.file(name)), original);
  assert.deepEqual(f.tmp(), []);
});

test('0 字节、截断、空值、数组和非法队列只报损坏，点过发布仍按结果不确定处理', async t => {
  const f = await fixture(t);
  const name = '损坏乙', file = f.file(name);
  for (const raw of ['', '{"doneIndex":', 'null', '[]', 'false', '42', '{"items":null}', '{"items":[null]}']) {
    fs.writeFileSync(file, raw);
    assert.throws(() => f.store.getState(name), err => {
      assert.equal(err.code, 'CORRUPT_STATE_FILE');
      assert.equal(err.stateFile, file);
      assert.equal(classifyError(err).kind, 'config');
      assert.equal(classifyError(err).code, 'corrupt_state');
      assert.equal(classifyError(new Error(err.message)).code, 'corrupt_state');
      assert.equal(classifyError(err, { publishAttempted: true }).code, 'uncertain_publish');
      return true;
    });
    const status = f.controller.getStatus();
    assert.equal(status.settingsError, null);
    assert.deepEqual(status.accounts.map(a => a.paused), [false, true, false]);
    const bad = status.accounts[1];
    assert.equal(bad.pauseCode, 'corrupt_state');
    assert.equal(bad.lastError, bad.pauseReason);
    assert.ok(bad.pauseReason.includes(file));
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(f.store.hasStateFile('正常甲'), false);
  }
  fs.writeFileSync(path.join(f.root, 'config/settings.json'), JSON.stringify({ ...f.settings,
    postingSlots: { slots: [{ start: '16:00', end: '14:00' }] } }));
  assert.match(f.controller.getStatus().settingsError, /结束时间/);
});

for (const first of [true, false]) {
  test(`坏号在队${first ? '首' : '尾'}：正常账号照发，告警去重，人工移走坏文件后恢复，再坏重新告警`, async t => {
    const f = await fixture(t);
    const [a, bad, b] = f.accounts;
    const order = first ? [bad, a, b] : [a, b, bad];
    fs.writeFileSync(f.file(bad.name), '');
    await f.scan(order);
    await f.scan(order);
    await f.scheduler.tick(f.settings, order, f.runtime.adapters, f.runtime);
    assert.deepEqual(f.opened.sort(), [a.name, b.name].sort());
    for (const { name } of [a, b]) assert.equal(f.store.getState(name).publishedToday, 1);
    assert.equal(f.recentLogs().filter(e => e.level === 'error' && e.account === bad.name).length, 1);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].account, bad.name);
    assert.match(f.notices[0].text, /核对.*立即扫描/);
    await assert.rejects(f.controller.scanAccountNow(bad.name), { code: 'CORRUPT_STATE_FILE' });
    assert.equal(fs.statSync(f.file(bad.name)).size, 0);
    fs.unlinkSync(f.file(bad.name));
    if (first) await f.controller.scanAccountNow(bad.name);
    await f.scan(order);
    assert.equal(f.store.getState(bad.name).publishedToday, 1);
    assert.equal(f.controller.getStatus().accounts[1].paused, false);
    fs.writeFileSync(f.file(bad.name), '');
    await f.scan(order);
    assert.equal(f.notices.length, 2);
    fs.writeFileSync(f.file(bad.name), '[]');
    await f.scan(order);
    assert.equal(f.notices.length, 3, '不同原因需要重新提醒');
  });
}

test('处理中的账号状态损坏不释放别人的锁，后续错误处理再次读取坏状态也不打断同批账号', async t => {
  const f = await fixture(t);
  const [good, bad] = f.accounts;
  let release, entered;
  const blocked = new Promise(r => { release = r; });
  const ready = new Promise(r => { entered = r; });
  const run = f.runtime.uploadCycle;
  f.runtime.uploadCycle = async ctx => {
    if (ctx.account !== bad) return run(ctx);
    entered();
    await blocked;
    throw new Error('审核等待超时（可重试）：测试');
  };
  const task = f.scheduler.tick(f.settings, [bad], f.runtime.adapters, f.runtime);
  await ready;
  try {
    fs.writeFileSync(f.file(bad.name), '');
    await f.scheduler.tickAll(f.settings, [bad, good], { runtime: f.runtime });
    assert.equal(f.scheduler.isAccountProcessing(bad.name), true);
    assert.ok(f.opened.includes(good.name));
  } finally { release(); await task; }
  await f.scan([good]);
  assert.equal(f.store.getState(good.name).publishedToday, 1);
  assert.equal(f.notices.length, 1);
  assert.equal(f.scheduler.isAccountProcessing(bad.name), false);
  assert.equal(fs.statSync(f.file(bad.name)).size, 0);
});

test('队列、节点没变不重写，变化才写，待确认时手动扫描不写', async t => {
  const f = await fixture(t);
  const [account] = f.accounts;
  let now = Date.UTC(2026, 1, 1, 8);
  t.mock.method(Date, 'now', () => now);
  f.settings.postingSlots = { enabled: true, slots: [{ start: '10:00', end: '11:00' }] };
  const scan = () => f.scan([account]);
  await scan();
  const rename = t.mock.method(fs, 'renameSync');
  now += 30000;
  await scan();
  await f.controller.scanAccountNow(account.name);
  assert.equal(rename.mock.callCount(), 0);
  fs.writeFileSync(path.join(account.videoFolder, '999999.mp4'), 'next');
  await scan();
  assert.equal(rename.mock.callCount(), 1);
  now += 4 * 3600000;
  await scan();
  assert.equal(rename.mock.callCount(), 2);
  const state = f.store.getState(account.name);
  assert.deepEqual(state.missedSlotsToday, ['10:00']);
  await scan();
  assert.equal(rename.mock.callCount(), 2);
  f.store.setState(account.name, { ...state, pendingIndex: 0 });
  const before = rename.mock.callCount();
  const result = await f.controller.scanAccountNow(account.name);
  assert.equal(result.deferred, true);
  assert.equal(rename.mock.callCount(), before);
});

test('单账号写入及错误处理同时失败，tickAll 和 tick 均可完成，原状态不被覆盖', async t => {
  const f = await fixture(t);
  const [a, bad, b] = f.accounts;
  f.store.setState(bad.name, f.store.getState(bad.name));
  const before = fs.readFileSync(f.file(bad.name));
  const rename = fs.renameSync;
  let failed = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== f.file(bad.name)) return rename(from, to);
    failed++;
    throw busy('ENOSPC');
  });
  await f.scan([bad, a]);
  assert.equal(f.store.getState(a.name).publishedToday, 1);
  await f.scheduler.tick(f.settings, [bad, b], f.runtime.adapters, f.runtime);
  assert.equal(f.store.getState(b.name).publishedToday, 1);
  assert.equal(failed, 4);
  assert.equal(f.opened.includes(bad.name), false);
  assert.deepEqual(fs.readFileSync(f.file(bad.name)), before);
  assert.deepEqual(f.tmp(), []);
});

test('首次扫描空目录要建状态文件，后续空扫描不再写', async t => {
  const f = await fixture(t);
  const [account] = f.accounts;
  fs.unlinkSync(path.join(account.videoFolder, '123456.mp4'));
  assert.equal(f.store.hasStateFile(account.name), false);
  await f.controller.scanAccountNow(account.name);
  assert.equal(f.store.hasStateFile(account.name), true);
  const spy = t.mock.method(fs, 'renameSync');
  await f.controller.scanAccountNow(account.name);
  assert.equal(spy.mock.callCount(), 0);
});
