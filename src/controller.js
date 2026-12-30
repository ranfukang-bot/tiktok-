import { loadSettings, loadAccounts, loadAllAccounts, resolveDailyLimit, resolveTimezone, resolveTimezoneSource, resolvePostingPlan } from './config.js';
import { tickAll, isAccountProcessing, syncAccountFolder } from './orchestrator.js';
import { getState, setState, resume, videoSnapshot } from './stateStore.js';
import { createLogger } from './logger.js';
import { deletePublishedFile } from './folderScanner.js';
import { movedVideoCountsToday } from './problemVideos.js';
import { currentDayKey, isWithinPostingWindow, nextPostingWindowStartMs, evaluateSlots, creditedSlotOnConfirm, slotTargetsForDay, recordConfirmedQuota, nextPublishableIndex } from './dailyQuota.js';

let running = false;
let loopPromise = null;
let runGeneration = 0;
let lastTickError = null;
let lastTickAt = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loop() {
  while (running) {
    let intervalMs = 30000;
    try {
      const settings = loadSettings();
      intervalMs = settings.folderScanIntervalMs || intervalMs;
      const accounts = loadAccounts();
      const generation = runGeneration;
      await tickAll(settings, accounts, { shouldContinue: () => running && runGeneration === generation });
      lastTickError = null;
    } catch (err) {
      lastTickError = err.message;
      console.error('调度循环出错:', err);
    }
    lastTickAt = Date.now();
    if (running) await sleep(intervalMs);
  }
}

function ensureLoop() {
  // 停止不会强杀正在发布的任务。再次启动时复用尚未退出的循环，绝不并排再开一个。
  if (loopPromise) return;
  loopPromise = loop().finally(() => {
    loopPromise = null;
    if (running) ensureLoop();
  });
}

export function start() {
  if (running) return;
  running = true;
  ensureLoop();
}

export function stop() {
  running = false;
  runGeneration += 1; // 当前账号可收尾，但旧一轮不能继续启动后面的账号。
}

// 配置保存后丢弃旧扫描中的候选账号，下一圈重新加载；已运行任务仍可收尾。
export function invalidateSchedule() {
  runGeneration += 1;
}

export function isRunning() {
  return running;
}

export function getStatus() {
  let accounts = [];
  let settingsError = null;
  try {
    const settings = loadSettings();
    const plan = resolvePostingPlan(settings);
    let movedCounts = new Map();
    try { movedCounts = movedVideoCountsToday(); } catch { /* 记录读取失败不影响控制台状态 */ }
    accounts = loadAccounts().map((account) => {
      let state;
      try {
        state = getState(account.name);
      } catch (err) {
        // 不知道已发数量和队列时不要用空状态替代，更不能影响其他账号。
        return {
          name: account.name, browser: account.browser, videoFolder: account.videoFolder,
          paused: true, pauseCode: 'corrupt_state', pauseReason: err.message, lastError: err.message,
          processing: isAccountProcessing(account.name), retryAt: null, failedVideo: null,
          timezone: resolveTimezone(settings, account), timezoneSource: resolveTimezoneSource(settings, account),
          total: null, remaining: null, doneIndex: null, publishedToday: null, dailyLimit: null,
        };
      }
      const timezone = resolveTimezone(settings, account);
      const dailyLimit = resolveDailyLimit(settings, account);
      // 这里只算展示用的数字，不落盘：真正的跨天重置由调度循环下一轮tick做，
      // GET接口不该有副作用。跨天了就当作今天还没发过来显示，不用等下一轮tick。
      const publishedToday = state.publishDayKey === currentDayKey(timezone) ? state.publishedToday || 0 : 0;
      let inPostingWindow = true;
      let nextWindowStart = null;
      let slotsUsed = 0;
      let slotsTotal = 0;
      if (plan.mode === 'slots') {
        const decision = evaluateSlots({
          nowMs: Date.now(),
          timezone,
          dayKey: currentDayKey(timezone),
          slots: plan.slots,
          accountName: account.name,
          usedKeys: state.publishDayKey === currentDayKey(timezone) ? state.slotsUsedToday || [] : [],
        });
        slotsTotal = plan.slots.length;
        slotsUsed = slotsTotal - decision.remainingSlots;
        inPostingWindow = Boolean(decision.due);
        nextWindowStart = decision.due ? null : decision.nextAt;
      } else {
        inPostingWindow = isWithinPostingWindow(Date.now(), timezone, plan.window);
        nextWindowStart = inPostingWindow ? null : nextPostingWindowStartMs(Date.now(), timezone, plan.window);
      }
      return {
        name: account.name,
        browser: account.browser,
        videoFolder: account.videoFolder,
        total: state.items.length,
        doneIndex: state.doneIndex,
        remaining: Math.max(0, state.items.length - (state.doneIndex + 1)),
        movedToday: movedCounts.get(account.name) || 0,
        productLimitReached: state.doneIndex + 1 < state.items.length && nextPublishableIndex(state, timezone) < 0,
        paused: state.paused,
        pauseReason: state.pauseReason,
        pauseCode: state.pauseCode,
        nextTime: state.nextTime,
        processing: isAccountProcessing(account.name),
        consecutiveFailures: state.consecutiveFailures || 0,
        retryAt: state.retryAt,
        retryCode: state.retryCode,
        lastError: state.lastError,
        // 旧版只有待确认记录具备可靠索引，其他历史错误不能拿当前队首猜。
        failedVideo: state.failedVideo ?? (state.pauseCode === 'uncertain_publish' && Number.isInteger(state.pendingIndex)
          ? videoSnapshot(state.items[state.pendingIndex]) : null),
        publishedToday,
        timezone,
        timezoneSource: resolveTimezoneSource(settings, account),
        dailyLimit: Number.isFinite(dailyLimit) ? dailyLimit : null,
        quotaExhausted: Number.isFinite(dailyLimit) && publishedToday >= dailyLimit,
        inPostingWindow,
        nextWindowStart,
        scheduleMode: plan.mode,
        slotsUsedToday: slotsUsed,
        slotsTotal,
        missedSlotsToday: state.missedSlotsDayKey === currentDayKey(timezone) ? (state.missedSlotsToday || []).length : 0,
      };
    });
  } catch (err) {
    settingsError = err.message;
  }
  return { running, lastTickAt, lastTickError, settingsError, accounts, stateStoragePolicy: 'atomic-isolation-v1', productIssuePolicy: 'move-aside-v2', slotCompletionPolicy: 'finish-started-upload', schedulerPolicy: 'single-flight-v1', profileClosePolicy: 'close-before-retry-v1', uploadSelectionPolicy: 'match-video-accept-v3', checksRecoveryPolicy: 'content-ready-fallback-v1', pageLogPolicy: 'polled-buffer-v1' };
}

export async function resolveUncertain(accountName, decision) {
  const state = getState(accountName);
  if (state.pauseCode !== 'uncertain_publish') {
    throw new Error(`账号 "${accountName}" 当前不是"发布结果不确定"状态`);
  }
  const settings = loadSettings();
  let publishedItem = null;
  if (decision === 'published') {
    const uncertainIndex = state.doneIndex + 1;
    if (uncertainIndex < state.items.length) {
      publishedItem = state.items[uncertainIndex];
      state.doneIndex = uncertainIndex;
    }
    // 这一条确实发出去了，就把它【当初发的时候】占的那个节点标记成已用掉。
    //
    // 关键是用 pendingSlot 里存的节点，不是"确认这一刻正开着的节点"：中午发的
    // 一条卡在结果不确定，人可能晚上19:45才来点确认，那时候按当前节点记账会把
    // 晚上的节点白白占掉，晚上该发的那条就发不出去了。
    //
    // 时区也必须用账号自己的：全局印尼、账号菲律宾时，按全局时区算当天日期会错。
    const plan = resolvePostingPlan(settings);
    const account = loadAllAccounts().find((a) => a.name === accountName);
    const timezone = resolveTimezone(settings, account || { name: accountName });
    recordConfirmedQuota(state, timezone, Date.now(), publishedItem?.productId || '');
    state.consecutiveProductMoves = [];
    const dayKey = state.publishDayKey;
    if (plan.mode === 'slots') {
      state.nextTime = Date.now();
      const targets = slotTargetsForDay({ dayKey, timezone, slots: plan.slots, accountName });
      const credited = creditedSlotOnConfirm(state, dayKey, targets);
      if (credited) {
        state.slotsUsedToday = [...new Set([...(state.slotsUsedToday || []), credited])];
      }
    } else {
      state.nextTime = Date.now() + settings.minIntervalMs + Math.random() * (settings.maxIntervalMs - settings.minIntervalMs);
    }
  } else {
    state.nextTime = Date.now();
  }
  state.paused = false;
  state.pauseReason = '';
  state.pauseCode = '';
  state.failedVideo = null;
  state.pendingIndex = null;
  state.pendingSince = null;
  state.pendingSlot = null;
  setState(accountName, state);

  if (publishedItem && settings.deleteAfterPublish !== false) {
    const account = loadAllAccounts().find((a) => a.name === accountName);
    if (account) {
      const log = createLogger(accountName);
      await deletePublishedFile(account.videoFolder, publishedItem, log);
    }
  }
}

// 手动触发一次文件夹扫描，不需要先启动整个自动发布循环，方便添加账号后马上验证路径对不对。
export async function scanAccountNow(accountName) {
  const account = loadAllAccounts().find((a) => a.name === accountName);
  if (!account) throw new Error(`没找到账号 "${accountName}"`);
  if (isAccountProcessing(accountName)) {
    return { deferred: true, message: '该账号正在处理，本轮结束后自动同步文件夹' };
  }
  const settings = loadSettings();
  const log = createLogger(accountName);
  return syncAccountFolder(account, settings, log);
}

export function setAccountPaused(accountName, paused) {
  const state = getState(accountName);
  state.paused = paused;
  if (!paused) {
    if (state.pauseCode === 'uncertain_publish' || Number.isInteger(state.pendingIndex)) {
      throw new Error('请先确认上一条是否已发布，不能直接继续以免重复发布');
    }
    resume(accountName); // 用户重试是新一轮，不携带上一次已经耗尽的失败次数。
    return;
  } else {
    if (!state.pauseCode) state.failedVideo = null;
    state.pauseReason = state.pauseReason || '用户手动暂停';
    state.pauseCode = state.pauseCode || 'user';
  }
  setState(accountName, state);
}
