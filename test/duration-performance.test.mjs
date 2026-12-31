import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
const fixturesDir = path.join(repo, 'test', 'fixtures', 'videos');

async function perfFixture(t) {
  const root = fs.mkdtempSync(path.join(repo, '.scheduler-test-'));
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  const settings = {
    minIntervalMs: 1000,
    maxIntervalMs: 2000,
    folderScanIntervalMs: 60000,
    timezone: 'Asia/Manila',
    dailyPublishLimit: 4,
    shortVideoMaxSeconds: 15.5,
    durationMix: { enabled: true, short: 3, long: 1, allowFallback: false },
    videoExtensions: ['.mp4'],
    postingSlots: { enabled: false },
    postingWindow: { enabled: false },
    deleteAfterPublish: false,
    notifications: { enabled: false },
  };
  fs.writeFileSync(path.join(root, 'config', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(root, 'config', 'accounts.json'), '[]');
  const serverPath = path.join(root, 'src', 'server.js');
  fs.writeFileSync(serverPath, fs.readFileSync(serverPath, 'utf8')
    .replace("import open from 'open';", 'const open = async () => {};')
    .replace('void versions.start();', '// perf test'));
  const load = (f) => import(pathToFileURL(path.join(root, 'src', f)));
  const vd = await load('videoDuration.js');
  const store = await load('stateStore.js');
  const controller = await load('controller.js');
  t.after(async () => {
    await vd.flushDurationCache();
    vd.resetDurationCacheForTests({ deleteFile: true });
    controller.stop();
    if (path.dirname(root) === repo && path.basename(root).startsWith('.scheduler-test-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, settings, load, vd, store, controller };
}

test('50账号×100条=5000条视频性能与资源约束：缓存命中、并发<=2、轮询公平、/api/status零解析、不重复落盘、不覆盖发布状态', async (t) => {
  const f = await perfFixture(t);
  const sampleShort = path.join(fixturesDir, 'short-10s.mp4');
  const sampleLong = path.join(fixturesDir, 'long-29.9s.mp4');

  // 为节省测试磁盘写入时间，使用少量真实视频目录 + 50 个账号各 100 条硬链接/引用（5000 条独立缓存键）
  const baseVideoDir = path.join(f.root, 'shared-videos');
  fs.mkdirSync(baseVideoDir);
  const old = new Date(Date.now() - 120_000);
  const fileNames = [];
  for (let i = 0; i < 100; i++) {
    const name = `${100000 + i}.mp4`;
    fileNames.push(name);
    const dest = path.join(baseVideoDir, name);
    if (i === 5) {
      fs.writeFileSync(dest, 'corrupt-video-payload-here'); // 故意混入损坏文件
    } else {
      fs.copyFileSync(i % 2 === 0 ? sampleShort : sampleLong, dest);
    }
    fs.utimesSync(dest, old, old);
  }
  const baseRecords = fileNames.map((name) => {
    const st = fs.statSync(path.join(baseVideoDir, name));
    return {
      filename: name,
      relativePath: name,
      productId: name.replace('.mp4', ''),
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  });

  const accounts = [];
  for (let a = 0; a < 50; a++) {
    const acc = { name: `压测账号${String(a + 1).padStart(2, '0')}`, browser: 'fake', videoFolder: baseVideoDir };
    accounts.push(acc);
    f.store.setState(acc.name, {
      ...f.store.getState(acc.name),
      items: baseRecords.map((r) => ({ ...r })),
      doneIndex: -1,
    });
  }
  fs.writeFileSync(path.join(f.root, 'config', 'accounts.json'), JSON.stringify(accounts));

  // 用带并发计数和最小延迟的 probeFn 监控真实队列调度（含 1 条损坏抛错）
  let activeProbes = 0;
  let peakProbes = 0;
  let probeCalls = 0;
  const firstOrder = [];
  const probeFn = async (filePath) => {
    activeProbes += 1;
    if (activeProbes > peakProbes) peakProbes = activeProbes;
    probeCalls += 1;
    if (firstOrder.length < 10) firstOrder.push(filePath);
    await new Promise((r) => setTimeout(r, 0));
    activeProbes -= 1;
    if (path.basename(filePath) === '100005.mp4') throw new Error('模拟损坏文件');
    const id = Number(path.basename(filePath, '.mp4'));
    return id % 2 === 0 ? 10000 : 29900;
  };

  // 第 1 轮：同时向 50 个账号提交共 5000 条任务（重复提交一次验证去重）
  const t0 = performance.now();
  let totalEnqueued = 0;
  for (const acc of accounts) {
    const r = f.vd.refreshVideoDurations(acc, f.store.getState(acc.name).items, f.settings, {
      probeFn, stabilityWindowMs: 0, stabilityDelayMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [3_600_000],
    });
    totalEnqueued += r.enqueued;
  }
  assert.equal(totalEnqueued, 5000);

  // 重复提交同一批，任务不得重复堆积
  let dupEnqueued = 0;
  for (const acc of accounts) {
    const r = f.vd.refreshVideoDurations(acc, f.store.getState(acc.name).items, f.settings, {
      probeFn, stabilityWindowMs: 0, stabilityDelayMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [3_600_000],
    });
    dupEnqueued += r.enqueued;
  }
  assert.equal(dupEnqueued, 0, '同一批文件正在排队/识别时不能重复创建任务');

  // 在异步识别正在进行时更新账号0的发布状态，验证完成后不会覆盖状态文件
  const s0 = f.store.getState(accounts[0].name);
  s0.publishedToday = 1;
  s0.publishedShortToday = 1;
  s0.doneIndex = 0;
  f.store.setState(accounts[0].name, s0);

  await f.vd.waitForProbeQueueIdle();
  await f.vd.flushDurationCache();
  const initialProbeMs = Math.round(performance.now() - t0);

  const statsAfter = f.vd.getProbeQueueStats();
  assert.equal(peakProbes, 2, `最大并发应严格 <= 2，实际 ${peakProbes}`);
  assert.equal(statsAfter.peakWorkers <= 2, true);
  assert.equal(probeCalls, 5000);
  assert.equal(statsAfter.cacheEntryCount, 5000);
  assert.ok(
    statsAfter.persistWriteCount > 0 && statsAfter.persistWriteCount < 250,
    `应合并批量落盘（显著低于 5000 次），实际写入次数=${statsAfter.persistWriteCount}`
  );

  // 确认发布状态未被异步识别覆盖
  assert.equal(f.store.getState(accounts[0].name).publishedToday, 1);
  assert.equal(f.store.getState(accounts[0].name).doneIndex, 0);

  // 确认已缓存后再次 refresh 0 新任务、0 重读
  const probesBeforeRescan = probeCalls;
  const writesBeforeRescan = statsAfter.persistWriteCount;
  for (const acc of accounts) {
    const r = f.vd.refreshVideoDurations(acc, f.store.getState(acc.name).items, f.settings, {
      probeFn, stabilityWindowMs: 0, stabilityDelayMs: 0, zeroByteGraceMs: 0, retryBackoffMs: [3_600_000],
    });
    assert.equal(r.enqueued, 0);
  }
  await f.vd.flushDurationCache();
  assert.equal(probeCalls, probesBeforeRescan, '已缓存视频和退避中损坏文件不得重复读取');
  assert.equal(f.vd.getProbeQueueStats().persistWriteCount, writesBeforeRescan, '无变化扫描不得重写缓存文件');

  // /api/status 只读缓存、零触发解析、响应快且汇总严格等于各卡片之和
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  process.env.PORT = String(port);
  const { server } = await f.load('server.js');
  if (!server.listening) await once(server, 'listening');
  delete process.env.PORT;
  try {
    const memBefore = process.memoryUsage().heapUsed;
    const tStatus = performance.now();
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    const statusMs = Math.round(performance.now() - tStatus);
    assert.equal(probeCalls, probesBeforeRescan, '/api/status 绝不能触发实际视频解析');
    assert.equal(status.accounts.length, 50);
    assert.equal(status.durationSummary.total, 4999, '账号0已发1条，剩余4999条');
    assert.equal(
      status.durationSummary.short + status.durationSummary.long + status.durationSummary.unknown + status.durationSummary.failed,
      status.durationSummary.total
    );
    const sumShort = status.accounts.reduce((acc, a) => acc + a.durationInventory.short, 0);
    const sumLong = status.accounts.reduce((acc, a) => acc + a.durationInventory.long, 0);
    const sumFailed = status.accounts.reduce((acc, a) => acc + a.durationInventory.failed, 0);
    assert.equal(sumShort, status.durationSummary.short);
    assert.equal(sumLong, status.durationSummary.long);
    assert.equal(sumFailed, 50);
    assert.ok(statusMs < 1000, `5000条记录 /api/status 响应过慢: ${statusMs}ms`);

    // 连续多次调用 /api/status，内存增长应有界
    for (let i = 0; i < 10; i++) {
      await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json());
    }
    const memGrowthMB = (process.memoryUsage().heapUsed - memBefore) / (1024 * 1024);
    assert.ok(memGrowthMB < 64, `连续刷新状态内存异常增长: ${memGrowthMB.toFixed(1)}MB`);
    console.log(JSON.stringify({
      accounts: 50,
      videosPerAccount: 100,
      totalRecords: 5000,
      initialProbeMs,
      peakProbes,
      persistWriteCount: statsAfter.persistWriteCount,
      statusResponseMs: statusMs,
      memGrowthMB: Number(memGrowthMB.toFixed(2)),
    }));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('轮询公平性：单账号大量新视频不能独占并发队列饿死其他账号', async (t) => {
  const f = await perfFixture(t);
  const dir = path.join(f.root, 'fair-videos');
  fs.mkdirSync(dir);
  const old = new Date(Date.now() - 60_000);
  const makeItems = (prefix, count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      const name = `${prefix}_${i}.mp4`;
      fs.copyFileSync(path.join(fixturesDir, 'short-10s.mp4'), path.join(dir, name));
      fs.utimesSync(path.join(dir, name), old, old);
      const st = fs.statSync(path.join(dir, name));
      out.push({ filename: name, relativePath: name, productId: name, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    }
    return out;
  };
  const bigAcc = { name: '大号', videoFolder: dir };
  const smallAcc = { name: '小号', videoFolder: dir };
  const bigItems = makeItems('big', 20);
  const smallItems = makeItems('small', 2);
  const order = [];
  const probeFn = async (fp) => {
    order.push(path.basename(fp));
    await new Promise((r) => setTimeout(r, 2));
    return 10000;
  };
  f.vd.refreshVideoDurations(bigAcc, bigItems, f.settings, { probeFn, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  f.vd.refreshVideoDurations(smallAcc, smallItems, f.settings, { probeFn, stabilityWindowMs: 0, stabilityDelayMs: 0 });
  await f.vd.waitForProbeQueueIdle();
  const firstSmallIdx = order.findIndex((n) => n.startsWith('small_'));
  assert.ok(firstSmallIdx >= 0 && firstSmallIdx <= 3, `小号应很快被轮询到，实际位置=${firstSmallIdx}`);
});
