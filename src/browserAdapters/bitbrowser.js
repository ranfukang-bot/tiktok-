// 比特浏览器 (BitBrowser) 本地API：客户端在本机起一个 http://127.0.0.1:54345 的服务
// （具体端口以客户端「系统设置」里显示的为准，免费版目前就能用，不需要升级套餐）。
// 接口信息来自官方文档 https://doc.bitbrowser.cn/api-jie-kou-wen-dang/liu-lan-qi-jie-kou：
//   POST /browser/open   body: { id }               -> { success, data: { ws, http, ... } }
//   POST /browser/close  body: { id }
//   POST /browser/list   body: { page, pageSize }    -> 环境列表（用于网页上按名字选账号，不用手抄ID）
// 窗口被全屏游戏等完全挡住时，Chromium 默认把页面当作后台：定时器最慢一分钟才跑一次，
// 页面里"等元素出现"的短超时会误判失败。自动发布不再把窗口提到前台，所以启动时关掉这些限速。
// 只影响浏览器内部调度，不改变指纹；对已经开着的窗口不生效，下次重新打开时生效。
export const BACKGROUND_SAFE_ARGS = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

const memoryCooldowns = new Map();
const MEMORY_COOLDOWN_MS = 2 * 60 * 1000;

function memoryWaitError(retryAt, cause) {
  const error = new Error('比特浏览器因电脑内存使用率过高暂停开新窗口。请关闭闲置的比特窗口或减少同时处理的账号数。此时尚未上传视频。', { cause });
  error.code = 'BITBROWSER_MEMORY_PRESSURE';
  error.retryAt = retryAt;
  return error;
}

export function createBitBrowserAdapter(settings, { request = fetch, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const baseUrl = (settings.baseUrl || 'http://127.0.0.1:54345').replace(/\/$/, '');

  async function post(pathname, body = {}, timeoutMs = 120000) {
    let res;
    try {
      res = await request(baseUrl + pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`连不上比特浏览器本地API (${baseUrl})：${err.message}。请确认比特浏览器客户端已经打开，并去客户端「系统设置」核对本地API地址/端口是否和全局设置里填的一致。`);
    }
    if (!res.ok) throw new Error(`比特浏览器接口 ${pathname} HTTP ${res.status}（本地API地址不对的话，去客户端「系统设置」核对端口）`);
    const json = await res.json();
    if (!json.success) {
      const error = new Error(`比特浏览器接口 ${pathname} 返回错误: ${json.msg || JSON.stringify(json)}`);
      if (pathname === '/browser/open') {
        if (/内存(?:使用率|占用(?:率)?)[^。\r\n]{0,30}(?:超[出过]|过高)|(?:insufficient|out of) memory|memory usage.{0,30}(?:exceed|too high)/i.test(json.msg || '')) {
          const retryAt = Date.now() + MEMORY_COOLDOWN_MS;
          memoryCooldowns.set(baseUrl, retryAt);
          throw memoryWaitError(retryAt, error);
        }
        if (/Client network socket disconnected before secure TLS connection was established/i.test(json.msg || '')) {
          error.code = 'BITBROWSER_START_TLS';
        }
      }
      throw error;
    }
    return json.data;
  }

  // 官方 /browser/ports 返回环境ID到调试端口的映射。仅复用本账号已打开的环境，
  // 并核验端口可连接，避免每次重试都再次触发比特的打开/同步过程。
  async function alreadyOpen(id) {
    try {
      const ports = await post('/browser/ports', {}, 5000);
      const port = Number(ports?.[id]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      const endpoint = new URL(baseUrl);
      endpoint.port = String(port);
      endpoint.pathname = '/'; endpoint.search = ''; endpoint.hash = '';
      const http = endpoint.origin;
      const response = await request(http + '/json/version', { signal: AbortSignal.timeout(3000) });
      if (!response.ok || !(await response.json()).webSocketDebuggerUrl) return null;
      return { wsEndpoint: http, reused: true };
    } catch { return null; } // 旧版客户端不支持查询时继续原来的打开路径
  }

  // 不同版本 /browser/list 的返回结构可能是 data 直接是数组，也可能包在 list/rows 字段里，做个兼容提取。
  function extractList(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.list)) return data.list;
    if (Array.isArray(data?.rows)) return data.rows;
    return [];
  }

  async function listProfiles() {
    const all = [];
    for (let page = 0; page < 5; page += 1) {
      const data = await post('/browser/list', { page, pageSize: 100 });
      const items = extractList(data);
      all.push(...items.map((it) => ({ id: it.id, name: it.name || '', seq: it.seq, remark: it.remark || '' })));
      if (items.length < 100) break;
    }
    return all;
  }

  // /browser/open 报"服务调用成功，但没有找到相应数据"这类业务错误时，查一下这个ID在比特里到底存不存在，
  // 把"ID填错/窗口删了重建"和"窗口在、但比特那边打不开"分开说清楚。查询本身出错时保留原错误，不乱下结论。
  async function explainOpenFailure(account, err) {
    const id = account.browserId;
    let found = null;
    try {
      const detail = await post('/browser/detail', { id }, 10000);
      if (detail && (detail.id === id || detail.name || detail.seq !== undefined)) found = detail;
    } catch { /* 查不到再去列表里核对 */ }
    if (!found) {
      let list;
      try { list = await listProfiles(); } catch { return err; }
      found = list.find((p) => p.id === id) || null;
      // 列表是空的（没登录/还没同步）或者超过能翻到的500个，没法断定ID不存在
      if (!found && list.length > 0 && list.length < 500) {
        const error = new Error(
          `比特浏览器里找不到环境ID「${id}」：当前登录的比特账号的窗口列表里没有这个ID（比特原话：${err.message.replace(/^比特浏览器接口 \/browser\/open 返回错误: /, '')}）。` +
          `多半是选错/没选上窗口，或者窗口删了重建过（重建后ID会变）。请点这个账号的「编辑」，在环境ID右边的下拉框里重新选对应的比特窗口，保存后点「继续」。`,
          { cause: err },
        );
        error.code = 'BITBROWSER_PROFILE_NOT_FOUND';
        return error;
      }
      if (!found) return err;
    }
    const label = [found.seq !== undefined && found.seq !== null ? `序号${found.seq}` : '', found.name ? `「${found.name}」` : ''].join('') || id;
    const error = new Error(
      `${err.message}。环境ID是对的，比特浏览器里能查到这个窗口（${label}），但比特拒绝打开它。` +
      `请在比特浏览器里手动点这个窗口的「打开」试试：手动也打不开，就检查它绑的代理IP是否被删除/过期、窗口是否授权给了当前登录的比特账号、是不是正在别的电脑上打开。`,
      { cause: err },
    );
    return error;
  }

  return {
    name: 'bitbrowser',

    async startProfile(account) {
      const id = account.browserId;
      if (!id) throw new Error(`账号 ${account.name} 缺少 browserId（比特浏览器环境ID）`);
      const existing = await alreadyOpen(id);
      if (existing) return existing;
      let data;
      for (let attempt = 0; attempt < 3; attempt++) {
        const blockedUntil = memoryCooldowns.get(baseUrl);
        if (blockedUntil > Date.now()) throw memoryWaitError(blockedUntil);
        memoryCooldowns.delete(baseUrl);
        try { data = await post('/browser/open', { id, args: BACKGROUND_SAFE_ARGS }); break; }
        catch (err) {
          if (/没有找到相应数据/.test(err.message)) throw await explainOpenFailure(account, err);
          // 仅明确的启动TLS业务失败短重试；请求超时等结果不明情况交给外层退避。
          if (err.code !== 'BITBROWSER_START_TLS') throw err;
          const opened = await alreadyOpen(id);
          if (opened) return opened;
          if (attempt === 2) {
            err.message += '。故障发生在比特启动环境阶段，尚未上传视频；短重试仍失败，请检查比特客户端的网络/代理连接，随后按发布器退避策略重试。';
            throw err;
          }
          await delay(attempt === 0 ? 2000 : 5000);
        }
      }
      const wsEndpoint = data?.ws || (data?.http ? `http://${data.http}` : null);
      if (!wsEndpoint) {
        const error = new Error(`比特浏览器打开环境 ${id} 成功，但没有返回ws/http调试地址，实际返回: ${JSON.stringify(data)}`);
        error.profileOpened = true;
        throw error;
      }
      return { wsEndpoint };
    },

    async stopProfile(account) {
      const id = account.browserId;
      let failure;
      try { await post('/browser/close', { id }, 15000); }
      catch (err) { failure = err; }
      // 部分版本先接受关闭请求，再异步退出。只核对当前环境，旧版无端口查询时以关闭响应为准。
      for (const ms of [0, 500, 1500]) {
        if (ms) await delay(ms);
        const ports = await post('/browser/ports', {}, 5000).catch(() => null);
        if (!ports || typeof ports !== 'object' || Array.isArray(ports)) break;
        if (!Object.hasOwn(ports, id)) return;
        failure ??= new Error('比特浏览器仍报告该窗口正在运行');
      }
      if (failure) throw failure;
    },

    // 供网页控制台"从比特浏览器读取环境列表"按钮使用，最多翻5页（500个）。
    listProfiles,
  };
}
