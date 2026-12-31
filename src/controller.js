import { loadSettings, loadAccounts, loadAllAccounts, resolveDailyLimit, resolveTimezone, resolveTimezoneSource, resolvePostingPlan } from './config.js';
import { tickAll, isAccountProcessing, syncAccountFolder } from './orchestrator.js';
import { getState, setState, resume, videoSnapshot } from './stateStore.js';
import { createLogger } from './logger.js';
import { deletePublishedFile } from './folderScanner.js';
import { movedVideoCountsToday } from './problemVideos.js';
import { currentDayKey, isWithinPostingWindow, nextPostingWindowStartMs, evaluateSlots, creditedSlotOnConfirm, slotTargetsForDay, recordConfirmedQuota, nextPublishableIndex } from './dailyQuota.js';
import {
  selectNextPublishableVideo,
  resolveShortVideoMaxSeconds,
  validateAccountDurationMix,
} from './durationMix.js';
import { getDurationInfo, removeItemDurationCache } from './videoDuration.js';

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
  let shortVideoMaxSeconds = 15.5;
  const durationSummary = { total: 0, short: 0, long: 0, unknown: 0, failed: 0 };
  try {
    const settings = loadSettings();
    shortVideoMaxSeconds = resolveShortVideoMaxSeconds(settings);
    const plan = resolvePostingPlan(settings);
    const nowMs = Date.now();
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
          durationMix: null, durationInventory: null, durationPublishedToday: null,
          nextDurationType: null, nextDurationIsFallback: false,
          durationWaitReason: null, durationWaitMessage: '',
        };
      }
      const timezone = resolveTimezone(settings, account);
      const dailyLimit = resolveDailyLimit(settings, account);
      const dayKey = currentDayKey(timezone, nowMs);
      let inPostingWindow = true;
      let nextWindowStart = null;
      let slotsUsed = 0;
      let slotsTotal = 0;
      let remainingSlotsToday = Infinity;
      if (plan.mode === 'slots') {
        const decision = evaluateSlots({
          nowMs,
          timezone,
          dayKey,
          slots: plan.slots,
          accountName: account.name,
          usedKeys: state.publishDayKey === dayKey ? state.slotsUsedToday || [] : [],
        });
        slotsTotal = plan.slots.length;
        remainingSlotsToday = decision.remainingSlots;
        slotsUsed = slotsTotal - decision.remainingSlots;
        inPostingWindow = Boolean(decision.due);
        nextWindowStart = decision.due ? null : decision.nextAt;
      } else {
        inPostingWindow = isWithinPostingWindow(nowMs, timezone, plan.window);
        nextWindowStart = inPostingWindow ? null : nextPostingWindowStartMs(nowMs, timezone, plan.window);
      }

      // 单个账号手改出非法时长配比时只隔离该账号，不能影响其余正常账号展示或调度。
      let configError = null;
      try {
        validateAccountDurationMix(settings, account);
      } catch (err) {
        configError = err.message;
      }

      // 纯只读查询：绝不触发视频文件读取、队列重排或写盘。
      const selection = selectNextPublishableVideo({
        state,
        settings,
        account: configError ? { ...account, durationMix: { mode: 'off' } } : account,
        timezone,
        nowMs,
        durationLookup: (item) => getDurationInfo(account, item),
        remainingSlotsToday,
      });

      const publishedToday = selection.published.publishedToday;
      const inv = selection.inventory;
      const remaining = inv.short + inv.long + inv.unknown + inv.failed;
      durationSummary.short += inv.short;
      durationSummary.long += inv.long;
      durationSummary.unknown += inv.unknown;
      durationSummary.failed += inv.failed;
      durationSummary.total += remaining;

      return {
        name: account.name,
        browser: account.browser,
        videoFolder: account.videoFolder,
        total: state.items.length,
        doneIndex: state.doneIndex,
        remaining,
        movedToday: movedCounts.get(account.name) || 0,
        productLimitReached: state.doneIndex + 1 < state.items.length && nextPublishableIndex(state, timezone, nowMs) < 0,
        paused: configError ? true : state.paused,
        pauseReason: configError || state.pauseReason,
        pauseCode: configError ? 'config_error' : state.pauseCode,
        nextTime: state.nextTime,
        processing: isAccountProcessing(account.name),
        consecutiveFailures: state.consecutiveFailures || 0,
        retryAt: state.retryAt,
        retryCode: state.retryCode,
        lastError: configError || state.lastError,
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
        missedSlotsToday: state.missedSlotsDayKey === dayKey ? (state.missedSlotsToday || []).length : 0,
        durationMix: configError ? null : {
          enabled: selection.mix.enabled,
          mode: selection.mix.mode,
          source: selection.mix.source,
          shortTarget: selection.mix.shortTarget,
          longTarget: selection.mix.longTarget,
          allowFallback: selection.mix.allowFallback,
          legacyDeferred: selection.mix.legacyDeferred,
          unclassifiedLegacyToday: selection.mix.unclassifiedLegacyToday,
        },
        durationInventory: {
          short: inv.short,
          long: inv.long,
          unknown: inv.unknown,
          failed: inv.failed,
          shortPublishable: inv.shortPublishable,
          longPublishable: inv.longPublishable,
          shortPublishableProducts: inv.shortPublishableProducts,
          longPublishableProducts: inv.longPublishableProducts,
          publishableProducts: inv.publishableProducts,
          failedVideos: inv.failedVideos,
        },
        durationPublishedToday: {
          short: selection.published.short,
          long: selection.published.long,
          unknown: selection.published.unknown,
        },
        nextDurationType: configError ? null : (
          selection.eligible && (selection.durationType === 'short' || selection.durationType === 'long')
            ? selection.durationType
            : null
        ),
        nextDurationIsFallback: configError ? false : Boolean(selection.eligible && selection.isFallback),
        durationWaitReason: configError ? null : (selection.eligible ? null : selection.reason),
        durationWaitMessage: configError ? '' : (selection.eligible ? '' : (selection.waitMessage || '')),
      };
    });
  } catch (err) {
    settingsError = err.message;
  }
  return {
    running,
    lastTickAt,
    lastTickError,
    settingsError,
    accounts,
    shortVideoMaxSeconds,
    durationSummary,
    durationMixPolicy: 'duration-mix-v1',
    stateStoragePolicy: 'atomic-isolation-v1',
    productIssuePolicy: 'move-aside-v2',
    slotCompletionPolicy: 'finish-started-upload',
    schedulerPolicy: 'single-flight-v1',
    profileClosePolicy: 'close-before-retry-v1',
    uploadSelectionPolicy: 'match-video-accept-v3',
    checksRecoveryPolicy: 'content-ready-fallback-v1',
    pageLogPolicy: 'polled-buffer-v1',
  };
}

export async function resolveUncertain(accountName, decision) {
  const state = getState(accountName);
  if (state.pauseCode !== 'uncertain_publish') {
    throw new Error(`账号 "${accountName}" 当前不是"发布结果不确定"状态`);
  }
  const settings = loadSettings();
  const confirmedFileIdentity = state.pendingFileIdentity;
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
    recordConfirmedQuota(state, timezone, Date.now(), publishedItem?.productId || '', state.pendingDurationType);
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
  state.pendingDurationMs = null;
  state.pendingDurationType = null;
  state.pendingFileIdentity = null;
  setState(accountName, state);

  if (publishedItem && settings.deleteAfterPublish !== false) {
    const account = loadAllAccounts().find((a) => a.name === accountName);
    if (account) {
      const log = createLogger(accountName);
      const removed = await deletePublishedFile(account.videoFolder, publishedItem, log, confirmedFileIdentity);
      if (removed) removeItemDurationCache(account, publishedItem);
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
