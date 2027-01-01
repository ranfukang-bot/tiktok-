import { chromium } from 'playwright-core';
import {
  loadSettings,
  loadAccounts,
  loadAllAccounts,
  resolveText,
  resolveHashtags,
  resolveDailyLimit,
  resolveTimezone,
  resolvePostingPlan,
} from './config.js';
import { createAdapter } from './browserAdapters/index.js';
import { createLogger } from './logger.js';
import { isDeepStrictEqual } from 'node:util';
import { getState as readState, hasStateFile, setState, pause, clearFailures, videoSnapshot } from './stateStore.js';
import {
  scanDirectory,
  syncFilesIntoQueue,
  deletePublishedFile,
  captureFileIdentity,
  sampleVideo,
  canonicalizeFolder,
  matchesFileIdentity,
} from './folderScanner.js';
import {
  refreshVideoDurations,
  getDurationInfo,
  getDurationCacheIdentity,
  removeItemDurationCache,
  classifyVideoDuration,
} from './videoDuration.js';
import {
  selectNextPublishableVideo,
  resolveShortVideoMaxSeconds,
  validateAccountDurationMix,
} from './durationMix.js';
import { runOneUploadCycle } from './browser/tiktokStudio.js';
import { classifyError, retryDelayMs, maxRetries, productIssueReason } from './errorPolicy.js';
import { moveProductVideos, flushMovedVideoCsv, validateProblemFolder, productMoveBreaker, PRODUCT_ISSUE_LABELS } from './problemVideos.js';
import { notify } from './notifier.js';
import { watchForStall, DEFAULT_CYCLE_ALERT_MS, SCHEDULER_ALERT_MS } from './stallAlert.js';
import { routeInbox } from './inbox.js';
import { loadJoblist } from './joblist.js';
import { createForegroundWatch } from './foregroundWatch.js';
import {
  rolloverIfNewDay,
  hasQuotaRemaining,
  isWithinPostingWindow,
  currentDayKey,
  evaluateSlots,
  slotTargetsForDay,
  assertSlotCanStartUpload,
  recordConfirmedQuota,
  assertProductCanPublish,
} from './dailyQuota.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInterval(min, max) {
  return min + Math.random() * (max - min);
}

const corruptStateNotices = new Map();

function getState(name) {
  const state = readState(name);
  corruptStateNotices.delete(name);
  return state;
}

async function reportCorruptState(account, settings, reason, log) {
  // 坏文件不能用 pause() 读写。先记去重键，再等待推送，防止并发重复通知。
  if (corruptStateNotices.get(account.name) === reason) return;
  corruptStateNotices.set(account.name, reason);
  const help = '已隔离该账号，其他账号不受影响。请先核对今天是否已发布，尤其是待确认的视频。修复前点「停止」并等任务结束，备份损坏文件，优先恢复有效备份。若只能移走损坏文件重建，先移出已发视频，注意当天额度和节点会重置。点「立即扫描」核对后再启动。';
  log.error(`${reason}。${help}`);
  await notify(settings, {
    title: '⚠️ 自动发布账号状态文件损坏',
    account: account.name,
    text: `账号：${account.name}\n\n${reason}\n\n${help}`,
  }, log);
}

const processingAccounts = new Set();
const activeSlots = new Map();
// 一个环境只能有一个使用者。关窗失败后保留原环境和适配器，不用可能已修改的账号配置补关。
const activeProfiles = new Set();
const pendingClosures = new Map();

function profileKey(account) {
  const id = { bitbrowser: account.browserId, adspower: account.profileId, hubstudio: account.containerCode }[account.browser];
  return JSON.stringify([account.browser, id || account.name]);
}

async function closeProfile(key, entry) {
  const { account, adapter, log } = entry;
  entry.closing = true;
  try {
    await adapter.stopProfile(account);
    pendingClosures.delete(key);
    log.info('已关闭该账号的指纹浏览器窗口，释放内存');
  } catch (err) {
    pendingClosures.set(key, entry);
    log.warn(`关窗失败，保留并发名额，下轮扫描再关，请检查指纹浏览器：${err.message}`);
  } finally {
    entry.closing = false;
  }
}

function retryPendingClosures() {
  for (const [key, entry] of pendingClosures) {
    // 只重试关窗，不重跑发布，也不阻塞其他空闲名额。
    if (!entry.closing && !activeProfiles.has(key)) void closeProfile(key, entry);
  }
}

// 发布期间记录"最前面的窗口"每次变化（只在 Windows 上），用来查到底是谁把游戏切出去。
const foregroundWatch = createForegroundWatch({ fallbackLog: createLogger('调度器') });
export function isAccountProcessing(name) {
  return processingAccounts.has(name);
}

function fmtMinutes(ms) {
  return Math.max(1, Math.round(ms / 60000));
}

// 真正需要人来处理时才走这里：暂停账号 + 推送通知（每次暂停只推一条）
async function pauseAndNotify(account, settings, { reason, code, log, howToFix, item }) {
  const state = pause(account.name, reason, code, item);
  // 具体错误内容由调用方负责打印，这里只说明"停了、需要人管"，避免同一段长报错刷两遍
  const video = state.failedVideo?.relativePath;
  log.warn(video ? `已暂停该账号，需要你处理，视频：${video}` : '已暂停该账号，需要你处理');

  if (state.notifiedForPause) return;
  const lines = [`账号：${account.name}`];
  if (video) lines.push(`视频：${video}`);
  lines.push('', reason);
  if (howToFix) lines.push('', `怎么处理：${howToFix}`);
  const result = await notify(
    settings,
    { title: '⚠️ TikTok自动发布需要你处理', text: lines.join('\n'), account: account.name },
    log
  );
  if (result.sent) {
    const latest = getState(account.name);
    latest.notifiedForPause = true;
    setState(account.name, latest);
    log.info(result.queued ? '通知已提交 PushPlus，手机送达以接收端为准' : '已推送通知');
  }
}

// quiet: 没有任何变化时不打日志。调度循环每 30 秒扫一次，不加这个会一直刷
// "扫描完成，文件夹和队列一致"；网页上手动点"扫描"时不传 quiet，照常给回音。
export async function syncAccountFolder(account, settings, log, { quiet = false } = {}) {
  let records;
  try {
    records = await scanDirectory(account.videoFolder, settings.videoExtensions);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`找不到文件夹 "${account.videoFolder}"，请检查路径是否正确、文件夹是否还在`);
    }
    throw err;
  }
  // 扫目录期间用户可能点暂停、发布流程可能更新 pending，不能拿旧快照覆盖新状态。
  const state = getState(account.name);
  const { items, doneIndex } = state;
  const result = syncFilesIntoQueue(state, records);
  if (result.deferred) {
    log.info('本条正在等待发布结果确认，暂不同步文件夹');
    return result;
  }
  if (result.added || result.removed || result.resumed || state.doneIndex !== doneIndex ||
      !hasStateFile(account.name) || !isDeepStrictEqual(items, state.items)) {
    setState(account.name, state);
  }
  // 异步刷新时长缓存（全程序共享并发队列，不阻塞扫描与发布，也不写账号状态文件）
  refreshVideoDurations(account, state.items, settings, {
    log,
    doneIndex: state.doneIndex,
    pendingIndex: state.pendingIndex,
  });
  if (result.added || result.removed) {
    log.info(`文件夹同步：新增 ${result.added} 个，移除 ${result.removed} 个，队列共 ${result.total} 个`);
    if (result.resumed) log.info('▶️ 已移除缺失文件的旧记录，自动发布已恢复');
  } else if (!quiet) {
    log.info(`扫描完成，文件夹和队列一致（共 ${result.total} 个）`);
  }
  return result;
}

// 指纹浏览器开在本机时告诉 Playwright isLocal：选视频只把文件路径交给浏览器自己读。
// 不加的话 Playwright 按"浏览器在别的机器"处理，把整个视频转成 base64 塞进 CDP：
// 超过 50MB 直接报错，几十MB 的也常常卡到 setInputFiles 30 秒超时。
// 只认回环地址；以后真接远程浏览器时自动退回原来的传文件方式。
export function cdpConnectOptions(endpoint) {
  try {
    const host = new URL(endpoint).hostname;
    return ['127.0.0.1', 'localhost', '[::1]'].includes(host) ? { isLocal: true } : {};
  } catch {
    return {};
  }
}

async function findOrOpenStudioPage(browser) {
  const contexts = browser.contexts();
  for (const ctx of contexts) {
    for (const p of ctx.pages()) {
      if (p.url().includes('/tiktokstudio/')) return p;
    }
  }
  const ctx = contexts[0] || (await browser.newContext());
  const pages = ctx.pages();
  return pages[0] || (await ctx.newPage());
}

async function moveBeforePublish(account, settings, attempt, err, log, accounts, moveOptions) {
  const { item } = attempt;
  const reason = productIssueReason(err);
  if (err.publishAttempted !== false || !reason || !account.problemFolder?.trim()) return null;
  const fresh = getState(account.name);
  if (fresh.paused || Number.isInteger(fresh.pendingIndex)) return null;
  const validate = () => {
    const current = loadSettings();
    const configured = loadAllAccounts();
    const latest = configured.find(entry => entry.name === account.name);
    if (!latest || latest.enabled === false || latest.problemFolder?.trim() !== account.problemFolder.trim() ||
        latest.videoFolder !== account.videoFolder) {
      throw new Error('处理期间账号或视频文件夹设置已更改');
    }
    const all = [...accounts, account, ...configured];
    validateProblemFolder(settings, all, account.problemFolder);
    return validateProblemFolder(current, all, account.problemFolder);
  };
  try {
    validate();
    const limit = productMoveBreaker(settings.productMoveBreaker);
    const ids = new Set(fresh.consecutiveProductMoves);
    ids.add(item.productId);
    if (ids.size >= limit) {
      const reason = `连续${limit}个不同商品挂车失败（没库存/找不到/不可用），更可能是橱窗没加载、挂车权限或页面问题，已停下。前面移走的视频在问题文件夹里。`;
      log.error(reason);
      await pauseAndNotify(account, settings, { reason, code: 'product_move_breaker', item, log });
      return { paused: true };
    }
    const items = fresh.items.slice(fresh.doneIndex + 1).filter(video => video.productId === item.productId);
    const moved = await moveProductVideos({
      account, productId: item.productId, reason, items, validate, log,
      // 同商品多条视频一起移走时，可能只有后面某个文件被占用。
      onMoving: video => { attempt.item = video; },
    }, moveOptions);
    attempt.item = null;
    const state = getState(account.name);
    // 移动期间点了「继续」时尊重用户清零。
    if (JSON.stringify(state.consecutiveProductMoves) === JSON.stringify(fresh.consecutiveProductMoves)) {
      state.consecutiveProductMoves = [...ids];
      setState(account.name, state);
    }
    await syncAccountFolder(account, settings, log, { quiet: true });
    log.info(`商品ID ${item.productId} ${PRODUCT_ISSUE_LABELS[reason]}，已把 ${moved.count} 条视频挪到 ${moved.directory}`);
    return { filename: item.filename, label: PRODUCT_ISSUE_LABELS[reason] };
  } catch (moveError) {
    // 一组文件可能已经有部分移完；保留已写记录，并同步剩余队列。
    await syncAccountFolder(account, settings, log, { quiet: true }).catch(() => {});
    throw new Error(`${classifyError(err).reason} 问题视频没能全部移走：${moveError.message}`, { cause: moveError });
  }
}

function assertSelectedFileUnchanged(account, item) {
  const configured = loadAllAccounts().find((entry) => entry.name === account.name);
  if (configured && canonicalizeFolder(configured.videoFolder) !== canonicalizeFolder(account.videoFolder)) {
    const err = new Error(`上传前账号视频根目录已变化，放弃本次提交并等待重新扫描: ${item.relativePath}`);
    err.videoFileChanged = true;
    err.videoRootChanged = true;
    throw err;
  }
  const identity = captureFileIdentity(account.videoFolder, item);
  if (!identity) {
    const err = new Error(`上传前视频文件已不存在或无法读取，放弃本次提交并重新扫描: ${item.relativePath}`);
    err.videoFileChanged = true;
    throw err;
  }
  if (!matchesFileIdentity(item, identity)) {
    const err = new Error(`上传前视频文件已被替换或修改，放弃本次提交并重新扫描: ${item.relativePath}`);
    err.videoFileChanged = true;
    throw err;
  }
  const probedIdentity = getDurationCacheIdentity(account, item);
  if (probedIdentity && !matchesFileIdentity(probedIdentity, identity)) {
    const err = new Error(`上传前视频文件与已识别时长的文件身份不一致，放弃本次提交并重新扫描: ${item.relativePath}`);
    err.videoFileChanged = true;
    throw err;
  }
  return identity;
}

function captureVerifiedFallbackIdentity(account, item) {
  const configured = loadAllAccounts().find((entry) => entry.name === account.name);
  if (configured && canonicalizeFolder(configured.videoFolder) !== canonicalizeFolder(account.videoFolder)) return null;
  const identity = captureFileIdentity(account.videoFolder, item);
  if (!identity) return null;
  if (!matchesFileIdentity(item, identity)) return null;
  const probedIdentity = getDurationCacheIdentity(account, item);
  if (probedIdentity && !matchesFileIdentity(probedIdentity, identity)) return null;
  return identity;
}

function remainingSlotsForAccount(state, settings, account, timezone, nowMs = Date.now(), activeSlot = null) {
  const plan = resolvePostingPlan(settings);
  if (plan.mode !== 'slots') return Infinity;
  const dayKey = currentDayKey(timezone, nowMs);
  const usedKeys = state.publishDayKey === dayKey ? state.slotsUsedToday || [] : [];
  const decision = evaluateSlots({
    nowMs,
    timezone,
    dayKey,
    slots: plan.slots,
    accountName: account.name,
    usedKeys,
  });
  // 同窗口补发跨过原节点截止时间时仍占用原节点一次，计算后续稀缺商品保留额度时不能把原节点漏算。
  if (activeSlot && activeSlot.key) {
    const alreadyCounted = activeSlot.dayKey === dayKey &&
      !usedKeys.includes(activeSlot.key) &&
      nowMs < activeSlot.endMs;
    if (!alreadyCounted) return decision.remainingSlots + 1;
  }
  return decision.remainingSlots;
}

function evaluateAccountSelection(state, settings, account, timezone, nowMs = Date.now(), { remainingSlotsToday, activeSlot = null } = {}) {
  validateAccountDurationMix(settings, account);
  const slotsLeft = remainingSlotsToday !== undefined
    ? remainingSlotsToday
    : remainingSlotsForAccount(state, settings, account, timezone, nowMs, activeSlot);
  return selectNextPublishableVideo({
    state,
    settings,
    account,
    timezone,
    nowMs,
    durationLookup: (item) => getDurationInfo(account, item),
    remainingSlotsToday: slotsLeft,
  });
}

function eligibleSelection(state, settings, account, timezone, activeSlot = null) {
  if (rolloverIfNewDay(state, timezone)) setState(account.name, state);
  return evaluateAccountSelection(state, settings, account, timezone, Date.now(), { activeSlot });
}

async function processAccountOnce(account, settings, adapter, log, slot, accounts, attempt, {
  connectBrowser = (endpoint) => chromium.connectOverCDP(endpoint, cdpConnectOptions(endpoint)),
  uploadCycle = runOneUploadCycle, moveOptions, waitBetweenVideos = sleep,
} = {}, shouldContinue = () => true) {
  const timezone = resolveTimezone(settings, account);
  if (!eligibleSelection(getState(account.name), settings, account, timezone, slot).eligible) return;

  const key = profileKey(account);
  if (activeProfiles.has(key) || pendingClosures.has(key)) return;
  activeProfiles.add(key);
  let browser;
  let opened = false;
  let published = false;
  let moved = null;
  try {
    const { wsEndpoint, reused } = await adapter.startProfile(account);
    opened = true;
    if (reused) log.info('已复用本账号正在运行的浏览器环境，跳过重复启动');
    browser = await connectBrowser(wsEndpoint);
    const page = await findOrOpenStudioPage(browser);
    const config = {
      text: resolveText(settings, account),
      hashtagKeywords: resolveHashtags(settings, account),
      checks: settings.checks,
    };

    let fileChangeRetries = 0;
    while (!moved || shouldContinue()) {
      const state = getState(account.name);
      if (state.paused || Number.isInteger(state.pendingIndex)) break;
      const selection = eligibleSelection(state, settings, account, timezone, slot);
      if (!selection.eligible) break;
      const eligibleIndex = selection.index;

      const nextIdx = state.doneIndex + 1;
      // 提到待发队首，不能把跳过的库存标成已发布。
      if (eligibleIndex !== nextIdx) {
        const [selected] = state.items.splice(eligibleIndex, 1);
        state.items.splice(nextIdx, 0, selected);
      }
      setState(account.name, state);
      const item = state.items[nextIdx];
      attempt.item = item;
      const typeLabel = selection.durationType === 'short' ? '短视频' : selection.durationType === 'long' ? '长视频' : '';
      if (selection.isFallback && typeLabel) {
        log.info(`库存不足补发：目标类型无符合条件的视频，改发${typeLabel}: ${item.relativePath}`);
      }
      if (moved) {
        log.info(`已挪走 ${moved.filename}（${moved.label}），立刻在同一个窗口处理下一条：${item.relativePath}`);
      } else {
        log.info(`账号到点，开始处理第 ${nextIdx + 1}/${state.items.length} 条${typeLabel ? `（${typeLabel}）` : ''}: ${item.relativePath}`);
      }

      let publishAttempted = false;
      let uploadedFileIdentity = null;
      let uploadSample = null;
      let result;
      try {
        result = await uploadCycle({
          page,
          account,
          item,
          config,
          log,
          beforeUpload: () => {
            // 开浏览器、等页面可能耗时，必须在真正提交视频文件前再检查准入及文件身份未变。
            if (!moved) assertSlotCanStartUpload(slot, Date.now());
            const latest = getState(account.name);
            if (rolloverIfNewDay(latest, timezone)) setState(account.name, latest);
            assertProductCanPublish(latest, item.productId, timezone);
            uploadedFileIdentity = assertSelectedFileUnchanged(account, item);
            uploadSample = sampleVideo(uploadedFileIdentity);
            // 取样期间如果又被替换/删除，不能把新文件交给浏览器。
            if (!uploadSample) assertSelectedFileUnchanged(account, item);
          },
          beforePublishClick: async () => {
            // 第一条必须在节点内开始；本轮补发也通过同一套安全检查。
            if (slot && Date.now() >= slot.endMs) {
              log.info(moved
                ? `已过 ${slot.start}-${slot.end} 节点截止时间，仍在原轮次完成补发（安全检查已通过）`
                : `已在 ${slot.start}-${slot.end} 节点内开始上传，虽然已过截止时间，仍完成本条发布（安全检查已通过）`);
            }
            const s = getState(account.name);
            assertProductCanPublish(s, item.productId, timezone);
            publishAttempted = true;
            s.pendingIndex = nextIdx;
            s.pendingSince = Date.now();
            // 记下这一条是为哪个节点发的：万一发布结果不确定，人可能过几个小时才来
            // 确认，那时候得按【当初这个】节点记账，不能占掉确认那一刻的节点。
            s.pendingSlot = slot ? { key: slot.key, dayKey: slot.dayKey, start: slot.start, end: slot.end } : null;
            // 锁定点击发布当刻的视频时长与分类：优先保留本次选片已确定的分类，仅在未知时补充读取缓存。
            const durationInfo = getDurationInfo(account, item);
            const shortMaxSeconds = resolveShortVideoMaxSeconds(settings);
            const hasSelectionType = selection.durationType === 'short' || selection.durationType === 'long';
            const hasSelectionMs = typeof selection.durationMs === 'number' && Number.isFinite(selection.durationMs) && selection.durationMs > 0;
            const lockedDurationMs = hasSelectionMs
              ? selection.durationMs
              : (durationInfo.status === 'ok' && Number.isFinite(durationInfo.durationMs) && durationInfo.durationMs > 0
                ? durationInfo.durationMs
                : null);
            const lockedDurationType = hasSelectionType
              ? selection.durationType
              : (lockedDurationMs ? classifyVideoDuration(lockedDurationMs, shortMaxSeconds) : 'unknown');
            s.pendingDurationMs = lockedDurationMs;
            s.pendingDurationType = lockedDurationType;
            // 同步落盘当次上传的原文件身份，自动确认或人工确认（含重启后）都按这份核实后再回收。
            s.pendingFileIdentity = uploadedFileIdentity || captureVerifiedFallbackIdentity(account, item);
            if (uploadSample) s.items[nextIdx].publishedSample = uploadSample;
            else s.items[nextIdx].legacyCompleted = true;
            setState(account.name, s);
          },
        });
      } catch (err) {
        // 点过发布的错误仍归为发布结果不确定，绝不移走视频。
        err.publishAttempted = publishAttempted;
        if (!publishAttempted && err.videoFileChanged) {
          log.info(err.message);
          attempt.item = null;
          removeItemDurationCache(account, item);
          if (err.videoRootChanged) break;
          await syncAccountFolder(account, settings, log, { quiet: true }).catch(() => {});
          fileChangeRetries += 1;
          if (fileChangeRetries >= 2) break;
          const current = getState(account.name);
          if (current.paused || Number.isInteger(current.pendingIndex)) break;
          if (!moved && slot && Date.now() >= slot.endMs) break;
          if (!eligibleSelection(current, settings, account, timezone, slot).eligible) break;
          continue;
        }
        const outcome = await moveBeforePublish(account, settings, attempt, err, log, accounts, moveOptions);
        if (!outcome) throw err;
        if (outcome.paused) break;
        moved = outcome;
        const current = getState(account.name);
        if (current.paused || Number.isInteger(current.pendingIndex)) break;
        if (!eligibleSelection(current, settings, account, timezone, slot).eligible) break;
        if (shouldContinue()) await waitBetweenVideos(randomInterval(10000, 30000));
        continue;
      }

      const latest = getState(account.name);
      if (result.published) {
        latest.doneIndex = nextIdx;
        // 在清掉 pendingSince / pendingDurationType / pendingFileIdentity 之前保存原值，跨午夜确认不扣新一天额度。
        const confirmedFileIdentity = latest.pendingFileIdentity;
        const countedToday = recordConfirmedQuota(latest, timezone, Date.now(), item.productId, latest.pendingDurationType);
        latest.pendingIndex = null;
        latest.pendingSince = null;
        latest.pendingDurationMs = null;
        latest.pendingDurationType = null;
        latest.pendingFileIdentity = null;
        // 时间节点模式下由节点本身控制什么时候发，不能再叠一个随机间隔：
        // 那个间隔可能一睡就是两三个小时，足以让账号整个错过下一个节点。
        latest.nextTime = slot ? Date.now() : Date.now() + randomInterval(settings.minIntervalMs, settings.maxIntervalMs);
        // 跨天了就别记了：这个节点属于昨天，记下来会把今天同名的节点白白占掉
        if (slot && countedToday && slot.dayKey === latest.publishDayKey) {
          latest.slotsUsedToday = [...new Set([...(latest.slotsUsedToday || []), slot.key])];
        }
        latest.pendingSlot = null;
        setState(account.name, latest);
        clearFailures(account.name);
        published = true;
        attempt.item = null;

        const dailyLimit = resolveDailyLimit(settings, account);
        if (!hasQuotaRemaining(latest, dailyLimit)) {
          log.info(
            `本条发布完成，今天已经发了 ${latest.publishedToday}/${dailyLimit} 条，额度用完，` +
              `等 ${resolveTimezone(settings, account)} 过完这一天再继续`
          );
        } else {
          log.info(
            slot
              ? `本条发布完成（${slot.key} 这个时间节点已用掉），等下一个时间节点`
              : `本条发布完成，下一条将在约 ${fmtMinutes(latest.nextTime - Date.now())} 分钟后开始`
          );
        }
        if (settings.deleteAfterPublish !== false) {
          const currentAccount = loadAllAccounts().find((a) => a.name === account.name);
          const currentVideoFolder = currentAccount ? currentAccount.videoFolder : account.videoFolder;
          const removed = await deletePublishedFile(currentVideoFolder, item, log, confirmedFileIdentity);
          if (removed) removeItemDurationCache(account, item);
        }
      } else {
        await pauseAndNotify(account, settings, {
          reason: '点击发布后没等到跳转，这一条到底发出去没有不确定，已停下等你确认（不会自动重试，避免同一条发两遍）',
          code: 'uncertain_publish', item,
          howToFix: '打开这个账号的指纹浏览器看一眼TikTok内容列表，然后在控制台网页上点"确认已发布"或"确认未发布，重试"',
          log,
        });
      }
      break; // 一轮最多确认发布一条。
    }
  } catch (err) {
    // 比特已成功开窗但没有返回调试地址，仍须回收这个窗口。
    if (err.profileOpened) opened = true;
    throw err;
  } finally {
    // CDP 断开不会退出指纹浏览器。失败、暂停和跳过都要先关窗再让出名额。
    try { await browser?.close(); } catch (err) { log.warn(`断开浏览器连接失败：${err.message}`); }
    if (opened && (!published || settings.closeProfileAfterCycle !== false)) {
      await closeProfile(key, { account, adapter, log });
    }
    activeProfiles.delete(key);
  }
}

async function tickAccount(settings, account, adapters, { folderSynced = false, accounts = [account], runtime, shouldContinue } = {}) {
  // 必须在第一个 await（扫目录）之前占用，且覆盖错误分类、通知、收尾。
  if (processingAccounts.has(account.name)) return;
  processingAccounts.add(account.name);
  const log = createLogger(account.name);
  // 每个并发任务单独跟踪。启动浏览器或扫目录失败时，还没有正在处理的视频。
  const attempt = { item: null };
  let stopForegroundRecord = () => {};
  const alertMs = Number.isFinite(settings.cycleAlertMs) && settings.cycleAlertMs > 0
    ? settings.cycleAlertMs : DEFAULT_CYCLE_ALERT_MS;
  const cycleWatchdog = watchForStall(settings, {
    delayMs: alertMs, account: account.name,
    text: `账号${account.name}这一轮已运行超过${fmtMinutes(alertMs)}分钟，可能卡住，请打开窗口看一眼`,
  }, log);
  try {
    const state = getState(account.name);
    if (state.paused) return;
    // 上一轮失败后正在等待重试，时间没到就先不动
    if (Number.isFinite(state.retryAt) && Date.now() < state.retryAt) return;

    const timezone = resolveTimezone(settings, account);
    const dailyLimit = resolveDailyLimit(settings, account);
    if (rolloverIfNewDay(state, timezone)) {
      setState(account.name, state);
      log.info(`${timezone} 进入新的一天，今日发布额度已刷新`);
    }
    // 文件夹同步放在下面那些闸门【之前】：闸门管的是"什么时候发"，不该顺带把
    // "界面上显示文件夹里还有几条"也一起冻住。节点模式一天只开四个一小时的窗口，
    // 放在闸门后面的话，你下午三点丢进去的视频要等到 16:30 才会在界面上出现，
    // 看着像程序坏了。这一步只是读一下本地目录，很便宜。
    if (!folderSynced && !Number.isInteger(state.pendingIndex)) {
      await syncAccountFolder(account, settings, log, { quiet: true });
    }

    // 今天的额度用完了，安安静静跳过，不算错误也不用暂停/通知——按账号自己的时区过了0点自动恢复
    if (!hasQuotaRemaining(state, dailyLimit)) return;

    // 到点了没？两种模式都是"没到就安安静静跳过"，不暂停不通知。
    //
    // 时间节点模式(默认)：每个档口最多一条。过点不新开，已经开始上传的允许完成。
    // 视频做晚了就少发几条，绝不在晚上把当天额度硬塞完——五个半小时连发四条是
    // 被判"营销灌水"的典型特征，而且前一条还没在初始流量池里跑完就被下一条截断。
    //
    // 时间段模式(旧行为)：只要在时段内、间隔够了就发。
    const plan = resolvePostingPlan(settings);
    const dayKey = currentDayKey(timezone);
    let slot = null;
    if (plan.mode === 'slots') {
      const decision = evaluateSlots({
        nowMs: Date.now(),
        timezone,
        dayKey,
        slots: plan.slots,
        accountName: account.name,
        usedKeys: state.slotsUsedToday || [],
      });
      if (!decision.due) return;
      slot = { ...decision.due, dayKey };
    } else if (!isWithinPostingWindow(Date.now(), timezone, plan.window)) {
      return;
    }

    const fresh = getState(account.name);
    if (fresh.paused || Number.isInteger(fresh.pendingIndex)) return;
    if (!evaluateAccountSelection(fresh, settings, account, timezone, Date.now()).eligible) return;
    // nextTime 是【时段模式】那套随机发布间隔，节点模式下不该再看它：
    // 从时段模式升级过来的状态文件里可能留着一个几小时后的 nextTime，
    // 那会把整个 19:30-20:30 节点白白挡掉。失败退避用的是 retryAt，在上面单独判。
    if (plan.mode === 'window' && Date.now() < fresh.nextTime) return;

    const adapter = adapters.get(account.browser);
    if (slot) activeSlots.set(account.name, slot);
    // 默认关闭：原因已查明（比特打开窗口那一刻抢前台），以后要排查时在 settings.json 设 "foregroundWatch": true。
    stopForegroundRecord = foregroundWatch.track(account.name, log, { enabled: settings.foregroundWatch === true });
    await processAccountOnce(account, settings, adapter, log, slot, accounts, attempt, runtime, shouldContinue);
  } catch (err) {
    // 开浏览器/等页面时过点、尚未上传：不计失败，留到下一节点；已上传的不走此分支。
    if (err.slotExpired) {
      log.info(err.message);
      return;
    }
    if (err.productDailyLimitReached && !err.publishAttempted) {
      log.info(err.message);
      return;
    }
    await handleAccountErrorSafely(account, settings, err, log, attempt.item);
  } finally {
    stopForegroundRecord();
    cycleWatchdog.stop();
    activeSlots.delete(account.name);
    processingAccounts.delete(account.name);
  }
}

// 出错收尾本身也可能读写失败（如发布期间文件损坏或磁盘已满）。
// 这时不递归写入暂停状态，也不让本账号的异常中止整轮扫描。
async function handleAccountErrorSafely(account, settings, err, log, item) {
  try {
    await handleAccountError(account, settings, err, log, item);
  } catch (secondary) {
    const verdict = classifyError(secondary);
    if (verdict.code === 'corrupt_state') {
      await reportCorruptState(account, settings, verdict.reason, log);
    } else {
      log.error(`账号异常处理失败：${verdict.reason}`);
    }
  }
}

// 出错之后的决策：自己重试，还是停下来叫人
async function handleAccountError(account, settings, err, log, item = null) {
  const verdict = classifyError(err, { publishAttempted: err.publishAttempted });
  if (verdict.code === 'corrupt_state') {
    await reportCorruptState(account, settings, verdict.reason, log);
    return;
  }
  log.error(item ? `视频：${item.relativePath || item.filename}，出错：${verdict.reason}` : `出错: ${verdict.reason}`);

  const backoff = settings.retryBackoffMs;
  const limit = maxRetries(backoff);

  if (verdict.kind !== 'transient') {
    let howToFix;
    if (verdict.code === 'missing_history_tag') {
      howToFix = '这个账号自己打开TikTok Studio手动发一条带上这个话题标签的作品，TikTok记住之后再点控制台网页上的"继续"';
    } else if (verdict.kind === 'config') {
      howToFix = '这属于配置问题，重试也没用。在控制台网页上点这个账号的"编辑"核对一下环境ID/视频文件夹和页面结构，或者检查指纹浏览器客户端是不是开着';
    } else {
      howToFix = '这一条需要你人工看一眼再决定怎么处理，处理完在控制台网页上点"继续"';
    }
    await pauseAndNotify(account, settings, { reason: verdict.reason, code: verdict.code, item, howToFix, log });
    return;
  }

  const state = getState(account.name);
  state.failedVideo = videoSnapshot(item);
  if (verdict.code === 'bitbrowser_memory_pressure') {
    const now = Date.now();
    state.retryAt = Number.isFinite(err.retryAt) ? Math.max(now + 1000, err.retryAt) : now + 120000;
    state.retryCode = verdict.code;
    state.lastError = verdict.reason;
    setState(account.name, state);
    log.warn(`等待电脑释放内存，约 ${fmtMinutes(state.retryAt - now)} 分钟后再试，不计账号失败次数`);
    return;
  }
  const failures = (state.consecutiveFailures || 0) + 1;

  if (failures > limit) {
    await pauseAndNotify(account, settings, {
      reason: `连续失败 ${failures} 次，已经自动重试过 ${limit} 次仍然不行，最后一次的错误是：${verdict.reason}`,
      code: 'retry_exhausted', item,
      howToFix: '看一下控制台网页底部的运行日志，找到反复失败的那一步；处理完点"继续"',
      log,
    });
    return;
  }

  const delay = retryDelayMs(failures, backoff);
  state.consecutiveFailures = failures;
  state.retryAt = Date.now() + delay;
  state.retryCode = '';
  state.lastError = verdict.reason;
  setState(account.name, state);
  log.warn(`看起来是临时问题，${fmtMinutes(delay)} 分钟后自动重试（第 ${failures}/${limit} 次），暂时不打扰你`);
}

// 同一批次内的账号各自独立(各自的浏览器环境、各自的状态文件)，可以放心并发跑。
export async function tick(settings, accounts, adapters, runtime) {
  retryPendingClosures();
  flushMovedVideoCsv(createLogger('问题视频'));
  await Promise.all(accounts.map((account) => tickAccount(settings, account, adapters, { accounts, runtime })));
}

function buildAdapters(settings, accounts) {
  const adapters = new Map();
  for (const kind of new Set(accounts.map((a) => a.browser))) {
    adapters.set(kind, createAdapter(kind, settings));
  }
  return adapters;
}

// 收件箱归档。放在所有账号动作【之前】跑：刚归位的视频这一轮就能被扫进队列，
// 不用白等一圈。失败只打日志不往上抛——收件箱路径填错不该让整个调度停摆，
// 那样连发布都不走了，代价远大于"这一轮没归档"。
async function runInbox(settings, accounts) {
  if (!String(settings.inboxFolder || '').trim()) return;
  const log = createLogger('收件箱');
  try {
    const result = await routeInbox(settings, accounts, loadJoblist());
    for (const item of result.moved) {
      log.info(`${item.filename} → ${item.account}（商品 ${item.productId}）`);
    }
    for (const item of result.skipped) {
      log.warn(`${item.filename} 留在收件箱：${item.reason}`);
    }
  } catch (err) {
    log.warn(`收件箱这一轮没跑成(不影响发布)：${err.message}`);
  }
}

// 只记录到期时的可发状态，检查过的节点不因后来补视频或恢复账号而倒算。
function recordMissedSlots(account, settings, state, log) {
  const timezone = resolveTimezone(settings, account);
  const dayKey = currentDayKey(timezone);
  let changed = false;
  if (state.missedSlotsDayKey !== dayKey) {
    changed = true;
    state.missedSlotsDayKey = dayKey;
    state.missedSlotsToday = [];
    state.slotObservations = {};
  }
  const plan = resolvePostingPlan(settings);
  if (plan.mode !== 'slots') return changed;
  let eligible = false;
  try {
    eligible = !state.paused && evaluateAccountSelection(state, settings, account, timezone, Date.now()).eligible;
  } catch {
    eligible = false;
  }
  for (const slot of slotTargetsForDay({ dayKey, timezone, slots: plan.slots, accountName: account.name })) {
    const previous = state.slotObservations[slot.key];
    if (previous?.checked) continue;
    if (Date.now() < slot.endMs) {
      if (previous?.eligible !== eligible) {
        state.slotObservations[slot.key] = { eligible };
        changed = true;
      }
      continue;
    }
    // 仍在处理的账号由下一圈检查；待人工确认的原节点也不能提前认定错过。
    const active = activeSlots.get(account.name);
    if (active?.dayKey === dayKey && active.key === slot.key) continue;
    if (state.pendingSlot?.dayKey === dayKey && state.pendingSlot.key === slot.key) continue;
    state.slotObservations[slot.key] = { checked: true };
    changed = true;
    if (!state.slotsUsedToday.includes(slot.key) && (previous?.eligible ?? eligible)) {
      state.missedSlotsToday.push(slot.key);
      log.warn(`错过节点 ${slot.start}-${slot.end}：当时未暂停且有可发视频，今天不补发`);
    }
  }
  return changed;
}

// 扫描只负责发现任务、填充空闲并发位；浏览器工作独立收尾，不阻塞下一圈。
export async function tickAll(settings, accounts, options = {}) {
  const watchdog = watchForStall(settings, {
    delayMs: SCHEDULER_ALERT_MS,
    text: '调度循环超过30分钟没有跑完一圈，可能卡住，请打开控制台看一眼',
  }, createLogger('调度器'));
  try {
    await scanAndDispatch(settings, accounts, options);
  } finally {
    watchdog.stop();
  }
}

async function scanAndDispatch(settings, accounts, { shouldContinue = () => true, runtime } = {}) {
  if (!shouldContinue()) return;
  retryPendingClosures();
  flushMovedVideoCsv(createLogger('问题视频'));
  await runInbox(settings, accounts);
  const adapters = runtime?.adapters ?? buildAdapters(settings, accounts);
  const candidates = [];
  for (const account of accounts) {
    if (!shouldContinue()) return;
    const log = createLogger(account.name);
    if (processingAccounts.has(account.name)) {
      // 不能释放正在发布的任务持有的锁，也不能在这里替它计失败或改暂停状态。
      try {
        const state = getState(account.name);
        if (recordMissedSlots(account, settings, state, log)) setState(account.name, state);
      } catch (err) {
        if (classifyError(err).code === 'corrupt_state') {
          await handleAccountErrorSafely(account, settings, err, log);
        } else {
          log.error(`检查正在处理账号的时间节点失败：${err.message}`);
        }
      }
      continue;
    }
    // 扫描期间也持有单账号锁，避免手动扫描/其它入口覆盖状态。
    processingAccounts.add(account.name);
    try {
      let state = getState(account.name);
      const timezone = resolveTimezone(settings, account);
      if (rolloverIfNewDay(state, timezone)) setState(account.name, state);
      // 与旧版 tickAccount 一致：已暂停、或正在等失败退避的账号不碰文件夹。
      // 否则人工暂停的账号文件夹不存在时，每一圈都会报错并重复"暂停"。
      const waiting = state.paused || (Number.isFinite(state.retryAt) && Date.now() < state.retryAt);
      if (!waiting && !Number.isInteger(state.pendingIndex)) {
        await syncAccountFolder(account, settings, log, { quiet: true });
      }
      state = getState(account.name);
      if (recordMissedSlots(account, settings, state, log)) setState(account.name, state);
      if (state.paused || state.pendingIndex != null || Date.now() < state.retryAt ||
          !evaluateAccountSelection(state, settings, account, timezone, Date.now()).eligible) continue;
      const plan = resolvePostingPlan(settings);
      if (plan.mode === 'slots') {
        const { due } = evaluateSlots({ nowMs: Date.now(), timezone, dayKey: currentDayKey(timezone),
          slots: plan.slots, accountName: account.name, usedKeys: state.slotsUsedToday });
        if (due) candidates.push({ account, endMs: due.endMs });
      } else if (Date.now() >= state.nextTime && isWithinPostingWindow(Date.now(), timezone, plan.window)) {
        candidates.push({ account, endMs: Infinity });
      }
    } catch (err) {
      await handleAccountErrorSafely(account, settings, err, log);
    } finally {
      processingAccounts.delete(account.name);
    }
  }
  candidates.sort((a, b) => a.endMs - b.endMs);
  const concurrency = Math.max(1, Math.floor(Number(settings.concurrency) || 1));
  for (const { account } of candidates) {
    if (!shouldContinue() || processingAccounts.size + pendingClosures.size >= concurrency) break;
    // tickAccount 在第一个 await 前占锁。异常兜底，后台任务不能产生未处理拒绝。
    void tickAccount(settings, account, adapters, { folderSynced: true, accounts, shouldContinue, runtime }).catch(err => {
      createLogger(account.name).error(`账号处理收尾失败：${err.message}`);
    });
  }
}

export async function runOrchestrator() {
  const settings = loadSettings();
  const accounts = loadAccounts();
  console.log(`已加载 ${accounts.length} 个账号，并发数=${settings.concurrency || 1}，每 ${settings.folderScanIntervalMs / 1000}s 检查一次。Ctrl+C 退出。`);
  while (true) {
    await tickAll(loadSettings(), loadAccounts());
    await sleep(settings.folderScanIntervalMs);
  }
}
