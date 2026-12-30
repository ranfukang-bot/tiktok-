// 真实网页、CSS 和 JS；所有请求均在独立浏览器中拦截，不访问网络或用户数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

async function consolePage(t, data = {}) {
  const executablePath = process.env.CHROMIUM_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync);
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const current = { sha: '107bc1c6d692d7bb8a3ed839c7229eac6628d687', date: '2026-11-04T09:41:08Z' };
  const next = { sha: 'b'.repeat(40), date: '2026-11-06T00:00:00Z' };
  const info = { current, latest: current, updateAvailable: false };
  const unexpected = [];
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://console.test') {
      unexpected.push(url.origin);
      return route.abort();
    }
    const pathname = url.pathname;
    if (['/', '/app.js', '/style.css'].includes(pathname)) {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      return route.fulfill({
        body: readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'),
        contentType: file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css',
      });
    }
    if (pathname === '/api/logs/stream') return route.fulfill({ body: '', contentType: 'text/event-stream' });
    const values = {
      '/api/version': info,
      '/api/settings': JSON.parse(readFileSync(new URL('../config/settings.example.json', import.meta.url), 'utf8')),
      '/api/accounts': [], '/api/joblist': [], '/api/logs': [],
      '/api/status': { running: false, accounts: [] }, ...data,
    };
    return route.fulfill({ json: values[pathname] || {} });
  });
  await page.goto('http://console.test/');
  await page.waitForFunction(() => document.getElementById('current-version').textContent.includes('107bc1c'));
  return { page, info, current, next, unexpected };
}

test('版本相同时隐藏更新提示，有新提交才显示，重新检查相同版本后再次隐藏', async t => {
  const { page, info, current, next, unexpected } = await consolePage(t);
  const notice = page.locator('#update-notice');
  assert.match(await page.locator('#current-version').innerText(), /107bc1c.*2026-11-04/);
  assert.equal(await notice.isVisible(), false, '相同提交不应显示“有新版本”');

  Object.assign(info, { current, latest: next, updateAvailable: true });
  await page.evaluate(() => refreshVersion());
  assert.equal(await notice.isVisible(), true);
  assert.equal(await notice.innerText(), '有新版本：关掉控制台，重新双击 start.bat 即可更新');

  Object.assign(info, { current: next, latest: next, updateAvailable: false });
  await page.evaluate(() => refreshVersion());
  assert.equal(await notice.isVisible(), false);
  assert.match(await page.locator('#current-version').innerText(), /bbbbbbb.*2026-11-06/);
  assert.deepEqual(unexpected, []);
});

test('真实网页：暂停、重试和待确认显示各自文件，文件名可复制，长文件名不截断', async t => {
  const filename = '商品 & ' + '9'.repeat(70) + ' (2).mp4';
  const failedVideo = { filename, relativePath: '素材 & 1/' + filename };
  const accounts = [
    { name: '甲', paused: true, pauseReason: '商品橱窗为空', failedVideo },
    { name: '乙', retryAt: Date.now() + 60000, lastError: '等待超时', failedVideo: { filename: '456.mp4' } },
    { name: '丙', paused: true, pauseCode: 'uncertain_publish', pauseReason: '待确认', failedVideo: { filename: '789.mp4' } },
    { name: '丁', paused: true, pauseReason: '浏览器无法打开' },
  ];
  const { page } = await consolePage(t, {
    '/api/accounts': accounts.map(({ name }) => ({ name, browser: 'bitbrowser', videoFolder: 'videos' })),
    '/api/status': { running: true, accounts },
  });
  const cards = page.locator('.account-card');
  await cards.nth(3).waitFor();
  const first = cards.first();
  assert.ok((await first.innerText()).includes('出错视频：' + filename));
  assert.ok((await first.innerText()).includes('子文件夹：素材 & 1/'));
  assert.ok(await first.locator('.reason').evaluate(e => e.scrollWidth <= e.clientWidth));
  assert.ok((await cards.nth(1).innerText()).includes('出错视频：456.mp4'));
  assert.ok((await cards.nth(2).innerText()).includes('待确认视频：789.mp4'));
  assert.equal(await cards.nth(3).locator('.failed-video').count(), 0);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async value => { window.copied = value; } },
  }));
  await first.getByRole('button', { name: '复制文件名' }).click();
  assert.equal(await page.evaluate(() => window.copied), filename);
  accounts[0] = { name: '甲', paused: false };
  await page.evaluate(() => refreshStatus());
  assert.equal(await first.locator('.failed-video').count(), 0);
});

test('状态损坏只标红该卡，轮询自动清除已恢复的全局错误并保留按钮报错', async t => {
  const status = { settingsError: '设置读取失败', accounts: [
    { name: '甲', paused: true, pauseCode: 'corrupt_state', pauseReason: '状态文件损坏(a.json)' },
    { name: '乙', paused: false, doneIndex: -1, total: 2, remaining: 2, nextTime: 0 },
  ] };
  const { page } = await consolePage(t, {
    '/api/status': status,
    '/api/accounts': status.accounts.map(({ name }) => ({ name, browser: 'bitbrowser', videoFolder: 'videos' })),
  });
  const banner = page.locator('#global-error');
  await banner.waitFor({ state: 'visible', timeout: 5000 });
  const cards = page.locator('.account-card');
  assert.equal(await cards.count(), 2);
  assert.ok((await cards.first().innerText()).includes('已隔离'));
  assert.equal(await cards.first().getByText('继续').count(), 0);
  assert.ok(await cards.first().getByRole('button', { name: '立即扫描' }).isVisible());
  assert.ok(await cards.last().getByText('暂停').isVisible());
  status.settingsError = null;
  await page.evaluate(() => refreshStatus());
  assert.equal(await banner.isVisible(), false);
  status.settingsError = '配置损坏';
  await page.evaluate(() => refreshStatus());
  status.settingsError = null;
  await page.evaluate(async () => { showGlobalError('按钮操作失败'); await refreshStatus(); });
  assert.equal(await banner.innerText(), '按钮操作失败');
});
