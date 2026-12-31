import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

let browser;
after(async () => { await browser?.close(); });

async function openConsole(t) {
  if (!browser) {
    const executablePath = process.env.CHROMIUM_PATH || [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ].find(existsSync);
    browser = await chromium.launch(executablePath ? { executablePath } : {});
  }
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => { window.setInterval = () => 0; });

  const settings = {
    minIntervalMs: 5400000,
    maxIntervalMs: 9000000,
    concurrency: 1,
    folderScanIntervalMs: 30000,
    dailyPublishLimit: 4,
    shortVideoMaxSeconds: 15.5,
    durationMix: { enabled: true, short: 3, long: 1, allowFallback: false },
    timezone: 'Asia/Manila',
    postingSlots: {
      enabled: true,
      slots: [
        { start: '11:30', end: '12:30', label: '午休高峰' },
        { start: '16:30', end: '17:30', label: '下班通勤' },
        { start: '19:30', end: '20:30', label: '核心晚高峰' },
        { start: '21:30', end: '22:30', label: '睡前冲动期' },
      ],
    },
    postingWindow: { enabled: false, startHour: 12, endHour: 24 },
    notifications: { enabled: false, provider: 'telegram' },
    bitbrowser: { baseUrl: 'http://127.0.0.1:54345' },
  };
  const accounts = [
    { name: '菲律宾3号机1号', phoneGroup: '菲律宾3号机', browser: 'bitbrowser', browserId: 'b1', videoFolder: 'C:\\Videos\\菲律宾3号机1号' },
    { name: '菲律宾3号机2号', phoneGroup: '菲律宾3号机', browser: 'bitbrowser', browserId: 'b2', videoFolder: 'C:\\Videos\\菲律宾3号机2号', durationMix: { mode: 'custom', short: 2, long: 2, allowFallback: false } },
    { name: '菲律宾3号机3号', phoneGroup: '菲律宾3号机', browser: 'bitbrowser', browserId: 'b3', videoFolder: 'C:\\Videos\\菲律宾3号机3号', durationMix: { mode: 'off' } },
  ];
  const savedPayloads = { settings: null, accounts: null };
  const statusPayload = {
    running: true,
    shortVideoMaxSeconds: 15.5,
    durationMixPolicy: 'duration-mix-v1',
    durationSummary: { total: 84, short: 56, long: 24, unknown: 2, failed: 2 },
    accounts: [
      {
        name: '菲律宾3号机1号', browser: 'bitbrowser', videoFolder: 'C:\\Videos\\菲律宾3号机1号',
        total: 56, doneIndex: 1, remaining: 54, publishedToday: 2, dailyLimit: 4,
        paused: false, timezone: 'Asia/Manila', timezoneSource: 'global', inPostingWindow: false,
        scheduleMode: 'slots', slotsUsedToday: 2, slotsTotal: 4, missedSlotsToday: 0,
        durationMix: { enabled: true, mode: 'inherit', source: 'global', shortTarget: 3, longTarget: 1, allowFallback: false, legacyDeferred: false, unclassifiedLegacyToday: 0 },
        durationInventory: {
          short: 36, long: 16, unknown: 0, failed: 2,
          shortPublishable: 20, longPublishable: 8, shortPublishableProducts: 10, longPublishableProducts: 4,
          failedVideos: [
            { filename: 'bad_1.mp4', relativePath: '新品/bad_1.mp4', reason: '视频文件为空（0字节）', failCount: 1 },
            { filename: 'bad_2.mp4', relativePath: 'bad_2.mp4', reason: '缺少 moov 盒', failCount: 2 },
          ],
        },
        durationPublishedToday: { short: 1, long: 1, unknown: 0 },
        nextDurationType: 'short', nextDurationIsFallback: false, durationWaitReason: null, durationWaitMessage: '',
      },
      {
        name: '菲律宾3号机2号', browser: 'bitbrowser', videoFolder: 'C:\\Videos\\菲律宾3号机2号',
        total: 10, doneIndex: -1, remaining: 10, publishedToday: 0, dailyLimit: 4,
        paused: false, timezone: 'Asia/Manila', timezoneSource: 'global', inPostingWindow: true,
        scheduleMode: 'slots', slotsUsedToday: 0, slotsTotal: 4, missedSlotsToday: 0,
        durationMix: { enabled: true, mode: 'custom', source: 'custom', shortTarget: 2, longTarget: 2, allowFallback: false, legacyDeferred: false, unclassifiedLegacyToday: 0 },
        durationInventory: {
          short: 0, long: 8, unknown: 2, failed: 0,
          shortPublishable: 0, longPublishable: 0, shortPublishableProducts: 0, longPublishableProducts: 0,
          failedVideos: [],
        },
        durationPublishedToday: { short: 0, long: 0, unknown: 0 },
        nextDurationType: null, nextDurationIsFallback: false,
        durationWaitReason: 'duration_shortage', durationWaitMessage: '等待补充短视频，今日还缺2条；长视频库存8条，今日暂无可发商品',
      },
      {
        name: '菲律宾3号机3号', browser: 'bitbrowser', videoFolder: 'C:\\Videos\\菲律宾3号机3号',
        total: 20, doneIndex: -1, remaining: 20, publishedToday: 1, dailyLimit: 4,
        paused: false, timezone: 'Asia/Manila', timezoneSource: 'global', inPostingWindow: true,
        scheduleMode: 'slots', slotsUsedToday: 1, slotsTotal: 4, missedSlotsToday: 0,
        durationMix: { enabled: false, mode: 'off', source: 'off', shortTarget: 0, longTarget: 0, allowFallback: false, legacyDeferred: false, unclassifiedLegacyToday: 0 },
        durationInventory: {
          short: 20, long: 0, unknown: 0, failed: 0,
          shortPublishable: 15, longPublishable: 0, shortPublishableProducts: 10, longPublishableProducts: 0,
          failedVideos: [],
        },
        durationPublishedToday: { short: 1, long: 0, unknown: 0 },
        nextDurationType: 'short', nextDurationIsFallback: false, durationWaitReason: null, durationWaitMessage: '',
      },
    ],
  };

  await page.route('http://duration-ui.test/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (['/', '/app.js', '/style.css'].includes(pathname)) {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      return route.fulfill({
        body: readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'),
        contentType: file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css',
      });
    }
    if (pathname === '/api/logs/stream') return route.fulfill({ body: '', contentType: 'text/event-stream' });
    if (pathname === '/api/settings' && req.method() === 'PUT') {
      savedPayloads.settings = req.postDataJSON();
      return route.fulfill({ json: { ok: true } });
    }
    if (pathname === '/api/accounts' && req.method() === 'PUT') {
      savedPayloads.accounts = req.postDataJSON();
      return route.fulfill({ json: { ok: true, warnings: [] } });
    }
    if (pathname === '/api/settings') return route.fulfill({ json: settings });
    if (pathname === '/api/accounts') return route.fulfill({ json: accounts });
    if (pathname === '/api/status') return route.fulfill({ json: statusPayload });
    if (pathname === '/api/bitbrowser/profiles') return route.fulfill({ json: [] });
    return route.fulfill({ json: [] });
  });

  page.on('dialog', async (d) => { await d.accept(); });
  await page.goto('http://duration-ui.test/');
  await page.waitForFunction(() => document.querySelectorAll('.account-card').length === 3);
  return { page, errors, savedPayloads, settings, accounts };
}

test('顶部总览与账号卡片：长短视频标签、库存、今日配额、暂无可发商品、识别失败弹窗在刷新后保持打开', async (t) => {
  const { page, errors } = await openConsole(t);
  const statsText = await page.locator('#stats').innerText();
  assert.match(statsText, /待发布视频[\s\S]*84[\s\S]*短视频 56条[\s\S]*长视频 24条[\s\S]*待识别 2条[\s\S]*识别失败 2条/);

  const card1 = page.locator('.account-card').nth(0);
  const t1 = await card1.innerText();
  assert.match(t1, /短视频[\s\S]*库存 36条[\s\S]*今日 1\/3/);
  assert.match(t1, /长视频[\s\S]*库存 16条[\s\S]*今日 1\/1/);
  assert.match(t1, /下一条：[\s\S]*短视频/);
  assert.match(t1, /识别失败 2条/);

  const card2 = page.locator('.account-card').nth(1);
  const t2 = await card2.innerText();
  assert.match(t2, /长视频[\s\S]*库存 8条[\s\S]*今日暂无可发商品/);
  assert.match(t2, /待识别 2条/);
  assert.match(t2, /等待补充短视频，今日还缺2条/);

  // 关闭配比的账号只显示实际库存与实际发布数，不显示 /目标
  const card3 = page.locator('.account-card').nth(2);
  const t3 = await card3.innerText();
  assert.match(t3, /短视频[\s\S]*库存 20条[\s\S]*今日 1(?!\/)/);

  // 点击识别失败按钮打开弹窗，3秒刷新后弹窗仍保持打开
  await card1.getByRole('button', { name: '识别失败 2条' }).click();
  const failedModal = page.locator('#duration-failed-modal');
  assert.equal(await failedModal.isVisible(), true);
  assert.match(await failedModal.innerText(), /bad_1\.mp4[\s\S]*视频文件为空（0字节）/);
  await page.evaluate(() => refreshStatus());
  assert.equal(await failedModal.isVisible(), true);
  await page.locator('#duration-failed-close').click();
  assert.equal(await failedModal.isVisible(), false);
  assert.deepEqual(errors, []);
});

test('全局设置与单账号弹窗：快捷配比、预计顺序、超额拦截与正确保存payload', async (t) => {
  const { page, errors, savedPayloads } = await openConsole(t);
  await page.locator('#settings-details > summary').click();

  assert.equal(await page.locator('#s-short-max-seconds').inputValue(), '15.5');
  await page.locator('.mix-presets[data-scope="global"] button', { hasText: '2短2长' }).click();
  assert.equal(await page.locator('#s-mix-short').inputValue(), '2');
  assert.equal(await page.locator('#s-mix-long').inputValue(), '2');
  assert.match(await page.locator('#s-mix-sequence').innerText(), /短视频[\s\S]*长视频[\s\S]*短视频[\s\S]*长视频/);

  // 超过上限实时提示并拦截保存
  await page.locator('#s-mix-short').fill('3');
  assert.match(await page.locator('#s-mix-summary').innerText(), /合计5条，超过每日发布上限4条/);
  await page.locator('#settings-form button[type="submit"]').click();
  assert.equal(savedPayloads.settings, null);
  assert.match(await page.locator('#global-error').innerText(), /超过每日发布上限4条/);

  // 改回 3短1长 并修改阈值后成功保存
  await page.locator('.mix-presets[data-scope="global"] button', { hasText: '3短1长' }).click();
  await page.locator('#s-short-max-seconds').fill('16.2');
  await page.locator('#settings-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#global-error').classList.contains('hidden'));
  assert.equal(savedPayloads.settings.shortVideoMaxSeconds, 16.2);
  assert.deepEqual(savedPayloads.settings.durationMix, { enabled: true, short: 3, long: 1, allowFallback: false });

  // 打开账号编辑弹窗，验证 3 种模式
  await page.locator('.account-card').nth(0).getByRole('button', { name: '编辑' }).click();
  assert.equal(await page.locator('#a-mix-mode').inputValue(), 'inherit');
  assert.match(await page.locator('#a-mix-inherit-hint').innerText(), /当前生效：每天3条短视频、1条长视频/);

  await page.locator('#a-mix-mode').selectOption('custom');
  assert.equal(await page.locator('#a-mix-custom-fields').isVisible(), true);
  await page.locator('.mix-presets[data-scope="account"] button', { hasText: '1短3长' }).click();
  await page.locator('#a-mix-fallback').check();
  await page.locator('#account-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#account-modal').classList.contains('hidden'));
  assert.deepEqual(savedPayloads.accounts.accounts[0].durationMix, { mode: 'custom', short: 1, long: 3, allowFallback: true });
  assert.deepEqual(errors, []);
});

test('主状态标签按 durationWaitReason 正确展示且无矛盾倒计时；显示可发独立商品数；暂停/重试/处理中优先级不变', async (t) => {
  const { page, errors } = await openConsole(t);
  await page.evaluate(() => {
    const base = {
      browser: 'bitbrowser', videoFolder: 'C:\\Videos\\test',
      total: 10, doneIndex: -1, remaining: 10, publishedToday: 0, dailyLimit: 4,
      paused: false, processing: false, retryAt: null,
      timezone: 'Asia/Manila', timezoneSource: 'global',
      inPostingWindow: true, nextTime: Date.now() - 1000,
      scheduleMode: 'window', slotsUsedToday: 0, slotsTotal: 0, missedSlotsToday: 0,
      durationMix: { enabled: true, mode: 'custom', source: 'custom', shortTarget: 2, longTarget: 2, allowFallback: false, legacyDeferred: false, unclassifiedLegacyToday: 0 },
      durationPublishedToday: { short: 0, long: 0, unknown: 0 },
      nextDurationType: null, nextDurationIsFallback: false,
    };
    accountsConfig = [
      { name: '缺短', browser: 'bitbrowser', videoFolder: 'C:\\v\\1' },
      { name: '已完成', browser: 'bitbrowser', videoFolder: 'C:\\v\\2' },
      { name: '识别中', browser: 'bitbrowser', videoFolder: 'C:\\v\\3' },
      { name: '暂停优先', browser: 'bitbrowser', videoFolder: 'C:\\v\\4' },
    ];
    statusData = {
      running: true,
      durationSummary: { total: 24, short: 8, long: 14, unknown: 2, failed: 0 },
      accounts: [
        { ...base, name: '缺短', durationInventory: { short: 0, long: 6, unknown: 0, failed: 0, shortPublishable: 0, longPublishable: 6, shortPublishableProducts: 0, longPublishableProducts: 2, failedVideos: [] }, durationWaitReason: 'duration_shortage', durationWaitMessage: '等待补充短视频，今日还缺2条' },
        { ...base, name: '已完成', publishedToday: 2, durationPublishedToday: { short: 1, long: 1, unknown: 0 }, durationMix: { ...base.durationMix, shortTarget: 1, longTarget: 1 }, durationInventory: { short: 4, long: 4, unknown: 0, failed: 0, shortPublishable: 4, longPublishable: 4, shortPublishableProducts: 2, longPublishableProducts: 1, failedVideos: [] }, durationWaitReason: 'duration_quota_complete', durationWaitMessage: '今日配比已完成' },
        { ...base, name: '识别中', durationInventory: { short: 0, long: 0, unknown: 2, failed: 0, shortPublishable: 0, longPublishable: 0, shortPublishableProducts: 0, longPublishableProducts: 0, failedVideos: [] }, durationWaitReason: 'waiting_duration_probe', durationWaitMessage: '正在识别视频时长，稍后继续选片' },
        { ...base, name: '暂停优先', paused: true, pauseReason: '人工暂停', durationInventory: { short: 4, long: 4, unknown: 0, failed: 0, shortPublishable: 4, longPublishable: 4, shortPublishableProducts: 1, longPublishableProducts: 1, failedVideos: [] }, durationWaitReason: 'duration_shortage', durationWaitMessage: '等待补充短视频，今日还缺1条' },
      ],
    };
    renderStats();
    renderAccounts();
  });

  const cards = page.locator('.account-card');
  const s0 = await cards.nth(0).locator('.state').innerText();
  const s1 = await cards.nth(1).locator('.state').innerText();
  const s2 = await cards.nth(2).locator('.state').innerText();
  const s3 = await cards.nth(3).locator('.state').innerText();
  assert.equal(s0, '等待补充短视频');
  assert.equal(s1, '今日配比已完成');
  assert.equal(s2, '等待识别视频时长');
  assert.equal(s3, '已暂停');
  for (const txt of [s0, s1, s2, s3]) assert.equal(txt.includes('后发下一条'), false);

  // 同商品多条视频必须准确显示独立可发商品数，不把 6 条误显示成 6 品
  const t0 = await cards.nth(0).innerText();
  assert.match(t0, /长视频[\s\S]*库存 6条[\s\S]*可发 2品/);
  assert.deepEqual(errors, []);
});
