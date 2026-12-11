import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, openSync, ftruncateSync, closeSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { cdpConnectOptions } from '../src/orchestrator.js';
import { waitForVideoInput, selectVideoFile } from '../src/browser/tiktokStudio.js';

test('本机指纹浏览器地址才标记 isLocal，远程地址保持原传输方式', () => {
  assert.deepEqual(cdpConnectOptions('ws://127.0.0.1:52011/devtools/browser/abc'), { isLocal: true });
  assert.deepEqual(cdpConnectOptions('http://127.0.0.1:9222'), { isLocal: true });
  assert.deepEqual(cdpConnectOptions('http://localhost:9222'), { isLocal: true });
  assert.deepEqual(cdpConnectOptions('ws://[::1]:9222/devtools/browser/x'), { isLocal: true });
  assert.deepEqual(cdpConnectOptions('ws://192.168.1.20:9222/devtools/browser/x'), {});
  assert.deepEqual(cdpConnectOptions('not a url'), {});
});

test('本机 CDP 按 TikTok 新旧 accept 格式选择超过 50MB 的视频', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tkq-cdp-'));
  // 和真实账号文件夹一样带中文。Windows 上必须通过；Linux 需在 UTF-8 locale 下运行。
  mkdirSync(path.join(dir, '2号机印尼5号'));
  const video = path.join(dir, '2号机印尼5号', '1737318339699312031.mp4');
  const fd = openSync(video, 'w');
  ftruncateSync(fd, 60 * 1024 * 1024); // 60MB 稀疏文件，不真正写满磁盘
  closeSync(fd);
  const profile = path.join(dir, 'profile');
  // 与其他测试一致：优先用电脑上已装的 Chrome/Edge，没有才用 Playwright 自带浏览器。
  const executablePath = process.env.CHROMIUM_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync);
  const launched = await chromium.launchPersistentContext(profile, {
    ...(executablePath ? { executablePath } : {}),
    args: ['--remote-debugging-port=0'],
  });
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 50 && !existsSync(portFile); i += 1) await new Promise((r) => setTimeout(r, 100));
    const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
    const endpoint = `http://127.0.0.1:${port}`;
    const browser = await chromium.connectOverCDP(endpoint, cdpConnectOptions(endpoint));
    try {
      const page = await browser.contexts()[0].newPage();
      const url = 'https://www.tiktok.com/tiktokstudio/upload';
      await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
      await page.goto(url);
      const basename = path.basename(video);
      const log = { warn() {} };
      for (const accept of ['.mp4,.mov,.mkv,.webm,.m4v,.avi,.wmv,.mpg,.mpeg', 'video/*', 'VIDEO/MP4, .MOV']) {
        await page.setContent(`<input type="file" accept="image/*"><input id="upload" hidden type="file" accept="${accept}">`);
        const fileInput = await waitForVideoInput(page, log, basename, { timeoutMs: 2000 });
        try { await selectVideoFile({ page, fileInput, absolutePath: video, filename: basename, log }); }
        finally { await fileInput.dispose(); }
        const picked = await page.locator('#upload').evaluate(el => {
          const f = el.files[0];
          return { name: f.name, size: f.size };
        });
        assert.deepEqual(picked, { name: basename, size: 60 * 1024 * 1024 });
        assert.equal(await page.locator('input[accept="image/*"]').evaluate(el => el.files.length), 0);
      }
      for (const fixture of [
        '<input type="file" accept="image/*"><input type="file" accept=".mov">',
        '<input type="file" accept=".mp4" disabled>',
        '<input type="file" accept="video/*" webkitdirectory>',
        '<input type="file" accept="video/*"><input type="file" accept=".mp4">',
        '<video></video><input type="file" accept=".mp4">',
      ]) {
        await page.setContent(fixture);
        await assert.rejects(waitForVideoInput(page, log, basename, { timeoutMs: 350 }), /尚未选择视频/);
      }
    } finally {
      await browser.close();
    }
  } finally {
    await launched.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
