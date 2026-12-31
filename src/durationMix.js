import { currentDayKey, publishedProductIdsForDay } from './dailyQuota.js';
import { classifyVideoDuration, DEFAULT_SHORT_VIDEO_MAX_SECONDS } from './videoDuration.js';

export { DEFAULT_SHORT_VIDEO_MAX_SECONDS };

export const DEFAULT_DURATION_MIX = Object.freeze({
  enabled: false,
  short: 3,
  long: 1,
  allowFallback: false,
});

// ==================== 配置解析 ====================

export function resolveShortVideoMaxSeconds(settings) {
  const raw = settings?.shortVideoMaxSeconds;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SHORT_VIDEO_MAX_SECONDS;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return num;
  return DEFAULT_SHORT_VIDEO_MAX_SECONDS;
}

export function resolveGlobalDurationMix(settings) {
  const raw = settings?.durationMix;
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_DURATION_MIX };
  }
  const short = Number.isInteger(raw.short) && raw.short >= 0 ? raw.short : DEFAULT_DURATION_MIX.short;
  const long = Number.isInteger(raw.long) && raw.long >= 0 ? raw.long : DEFAULT_DURATION_MIX.long;
  return {
    enabled: Boolean(raw.enabled),
    short,
    long,
    allowFallback: Boolean(raw.allowFallback),
  };
}

export function resolveDurationMix(settings, account) {
  const accRaw = account?.durationMix;
  const mode = accRaw && typeof accRaw === 'object' && typeof accRaw.mode === 'string'
    ? accRaw.mode
    : 'inherit';

  if (mode === 'off') {
    return {
      enabled: false,
      mode: 'off',
      source: 'off',
      shortTarget: 0,
      longTarget: 0,
      totalTarget: 0,
      allowFallback: false,
    };
  }

  if (mode === 'custom') {
    const shortTarget = Number.isInteger(accRaw.short) && accRaw.short >= 0 ? accRaw.short : DEFAULT_DURATION_MIX.short;
    const longTarget = Number.isInteger(accRaw.long) && accRaw.long >= 0 ? accRaw.long : DEFAULT_DURATION_MIX.long;
    return {
      enabled: true,
      mode: 'custom',
      source: 'custom',
      shortTarget,
      longTarget,
      totalTarget: shortTarget + longTarget,
      allowFallback: Boolean(accRaw.allowFallback),
    };
  }

  const globalMix = resolveGlobalDurationMix(settings);
  return {
    enabled: globalMix.enabled,
    mode: 'inherit',
    source: 'global',
    shortTarget: globalMix.short,
    longTarget: globalMix.long,
    totalTarget: globalMix.short + globalMix.long,
    allowFallback: globalMix.allowFallback,
  };
}

// ==================== 配置校验（前后端共用严格规则） ====================

export function validateShortVideoMaxSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('短视频时长上限必须是大于 0 的有效数值（支持小数）');
  }
  return value;
}

function effectiveDailyLimitValue(settings, account) {
  const raw = account && account.dailyPublishLimit !== undefined && account.dailyPublishLimit !== null
    ? account.dailyPublishLimit
    : settings?.dailyPublishLimit;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : Infinity;
}

function effectiveSlotCount(settings) {
  const raw = settings?.postingSlots;
  if (raw && raw.enabled === false) return Infinity;
  const slots = Array.isArray(raw?.slots) && raw.slots.length ? raw.slots : null;
  if (slots) return slots.length;
  // 未配置 postingSlots 时默认使用 4 个固定时间节点
  return 4;
}

export function validateMixCounts({ short, long, enabled, dailyLimit = Infinity, slotCount = Infinity, labelPrefix = '' }) {
  if (typeof short !== 'number' || !Number.isInteger(short) || short < 0) {
    throw new Error(`${labelPrefix}每天短视频数量必须是非负整数`);
  }
  if (typeof long !== 'number' || !Number.isInteger(long) || long < 0) {
    throw new Error(`${labelPrefix}每天长视频数量必须是非负整数`);
  }
  const total = short + long;
  if (enabled && total <= 0) {
    throw new Error(`${labelPrefix}启用时长配比时，短视频和长视频目标不能同时为 0`);
  }
  if (enabled && Number.isFinite(dailyLimit) && total > dailyLimit) {
    throw new Error(`${labelPrefix}短视频与长视频合计${total}条，超过每日发布上限${dailyLimit}条，请调整`);
  }
  if (enabled && Number.isFinite(slotCount) && total > slotCount) {
    throw new Error(`${labelPrefix}短视频与长视频合计${total}条，超过每日发布时间节点数量${slotCount}个，请调整`);
  }
}

export function validateAccountDurationMix(settings, account) {
  const name = account?.name || '';
  const labelPrefix = name ? `账号「${name}」：` : '';
  const dailyLimit = effectiveDailyLimitValue(settings, account);
  const slotCount = effectiveSlotCount(settings);
  const raw = account?.durationMix;

  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${labelPrefix}视频时长配比配置格式不对`);
    }
    const mode = raw.mode === undefined ? 'inherit' : raw.mode;
    if (mode !== 'inherit' && mode !== 'custom' && mode !== 'off') {
      throw new Error(`${labelPrefix}视频时长配比模式无效：${mode}（只能是 inherit / custom / off）`);
    }
    if (mode === 'off') return;
    if (mode === 'custom') {
      validateMixCounts({
        short: raw.short,
        long: raw.long,
        enabled: true,
        dailyLimit,
        slotCount,
        labelPrefix,
      });
      return;
    }
  }

  // inherit（或缺省）：若全局开启了配比，还须校验账号级 dailyPublishLimit 是否冲突
  const globalMix = settings?.durationMix;
  if (globalMix && typeof globalMix === 'object' && globalMix.enabled) {
    validateMixCounts({
      short: globalMix.short,
      long: globalMix.long,
      enabled: true,
      dailyLimit,
      slotCount,
      labelPrefix,
    });
  }
}

export function validateGlobalDurationMix(settings, accounts = []) {
  if (!settings || typeof settings !== 'object') throw new Error('设置内容格式不对');
  if (settings.shortVideoMaxSeconds !== undefined) {
    validateShortVideoMaxSeconds(settings.shortVideoMaxSeconds);
  }
  const globalLimit = effectiveDailyLimitValue(settings, null);
  const slotCount = effectiveSlotCount(settings);
  if (settings.durationMix !== undefined) {
    const raw = settings.durationMix;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('全局视频时长配比格式不对');
    }
    validateMixCounts({
      short: raw.short,
      long: raw.long,
      enabled: Boolean(raw.enabled),
      dailyLimit: globalLimit,
      slotCount,
      labelPrefix: '',
    });
  }
  for (const account of accounts || []) {
    validateAccountDurationMix(settings, account);
  }
}

export function validateDurationMix(input, { dailyLimit = Infinity, slotCount = Infinity, labelPrefix = '' } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${labelPrefix}视频时长配比格式不对`);
  }
  if (input.mode === 'off') return true;
  if (input.mode === 'inherit') return true;
  if (input.mode !== undefined && input.mode !== 'custom') {
    throw new Error(`${labelPrefix}视频时长配比模式无效：${input.mode}`);
  }
  const enabled = input.mode === 'custom' ? true : Boolean(input.enabled);
  validateMixCounts({ short: input.short, long: input.long, enabled, dailyLimit, slotCount, labelPrefix });
  return true;
}

// ==================== 当日分类统计与配额算法 ====================

export function getTodayDurationCounts(state, timezone, nowMs = Date.now()) {
  const dayKey = currentDayKey(timezone, nowMs);
  if (!state || state.publishDayKey !== dayKey) {
    return {
      publishedToday: 0,
      short: 0,
      long: 0,
      unknown: 0,
      recordedUnknown: 0,
      unclassifiedLegacyToday: 0,
    };
  }
  const publishedToday = Math.max(0, Number(state.publishedToday) || 0);
  const short = Math.max(0, Number(state.publishedShortToday) || 0);
  const long = Math.max(0, Number(state.publishedLongToday) || 0);
  const recordedUnknown = Math.max(0, Number(state.publishedUnknownToday) || 0);
  const persistedLegacy = Math.max(0, Number(state.legacyUnclassifiedToday) || 0);
  const gap = Math.max(0, publishedToday - (short + long + recordedUnknown));
  const unclassifiedLegacyToday = persistedLegacy + gap;
  return {
    publishedToday,
    short,
    long,
    unknown: recordedUnknown + gap,
    recordedUnknown,
    unclassifiedLegacyToday,
  };
}

export function getRemainingDurationQuota({ mix, published, dailyLimit = Infinity }) {
  const remainingDailyTotal = Number.isFinite(dailyLimit)
    ? Math.max(0, dailyLimit - (published?.publishedToday || 0))
    : Infinity;
  if (!mix || !mix.enabled) {
    return {
      remainingDailyTotal,
      remainingTotal: remainingDailyTotal,
      shortRemaining: Infinity,
      longRemaining: Infinity,
    };
  }
  const totalTarget = mix.shortTarget + mix.longTarget;
  const remainingTotal = Math.min(remainingDailyTotal, Math.max(0, totalTarget - (published?.publishedToday || 0)));
  const shortRemaining = Math.min(Math.max(0, mix.shortTarget - (published?.short || 0)), remainingTotal);
  const longRemaining = Math.min(Math.max(0, mix.longTarget - (published?.long || 0)), remainingTotal);
  return { remainingDailyTotal, remainingTotal, shortRemaining, longRemaining };
}

export function getPreferredDurationType({
  shortTarget,
  longTarget,
  publishedShort = 0,
  publishedLong = 0,
  shortRemaining,
  longRemaining,
}) {
  const sRem = shortRemaining !== undefined ? shortRemaining : Math.max(0, shortTarget - publishedShort);
  const lRem = longRemaining !== undefined ? longRemaining : Math.max(0, longTarget - publishedLong);
  const canShort = sRem > 0;
  const canLong = lRem > 0;
  if (!canShort && !canLong) return null;
  if (canShort && !canLong) return 'short';
  if (!canShort && canLong) return 'long';

  // 使用整数缩放公式计算欠缺值，避免浮点精度误差：
  // deficit_short = k * S / N - s  <=>  scaled_short = k * S - s * N
  const N = shortTarget + longTarget;
  if (N <= 0) return null;
  const k = publishedShort + publishedLong + 1;
  const shortScaled = k * shortTarget - publishedShort * N;
  const longScaled = k * longTarget - publishedLong * N;

  if (shortScaled > longScaled) return 'short';
  if (longScaled > shortScaled) return 'long';
  if (shortTarget > longTarget) return 'short';
  if (longTarget > shortTarget) return 'long';
  return 'short';
}

export function predictPublishSequence({ shortTarget, longTarget, publishedShort = 0, publishedLong = 0 }) {
  const sT = Math.max(0, Math.floor(Number(shortTarget) || 0));
  const lT = Math.max(0, Math.floor(Number(longTarget) || 0));
  const total = sT + lT;
  const seq = [];
  let s = Math.max(0, Math.floor(Number(publishedShort) || 0));
  let l = Math.max(0, Math.floor(Number(publishedLong) || 0));
  while (s + l < total) {
    const shortRemaining = Math.max(0, sT - s);
    const longRemaining = Math.max(0, lT - l);
    const next = getPreferredDurationType({
      shortTarget: sT,
      longTarget: lT,
      publishedShort: s,
      publishedLong: l,
      shortRemaining,
      longRemaining,
    });
    if (!next) break;
    seq.push(next);
    if (next === 'short') s += 1;
    else l += 1;
  }
  return seq;
}

// ==================== 统一纯选片与库存统计（零副作用） ====================

export function selectNextPublishableVideo({
  state,
  settings,
  account,
  timezone,
  nowMs = Date.now(),
  durationLookup = () => ({ status: 'pending', durationMs: null }),
  remainingSlotsToday = Infinity,
}) {
  const shortMaxSeconds = resolveShortVideoMaxSeconds(settings);
  const mix = resolveDurationMix(settings, account);
  const published = getTodayDurationCounts(state, timezone, nowMs);
  const legacyDeferred = Boolean(mix.enabled && published.unclassifiedLegacyToday > 0);
  const dailyLimit = effectiveDailyLimitValue(settings, account);
  const remaining = getRemainingDurationQuota({ mix, published, dailyLimit });
  const publishedProducts = new Set(publishedProductIdsForDay(state, timezone, nowMs));

  const items = Array.isArray(state?.items) ? state.items : [];
  const doneIndex = Number.isInteger(state?.doneIndex) ? state.doneIndex : -1;
  const pendingIndex = Number.isInteger(state?.pendingIndex) ? state.pendingIndex : null;

  const inventory = {
    short: 0,
    long: 0,
    unknown: 0,
    failed: 0,
    shortPublishable: 0,
    longPublishable: 0,
    unknownPublishable: 0,
    failedPublishable: 0,
    shortPublishableProducts: 0,
    longPublishableProducts: 0,
    publishableProducts: 0,
    failedVideos: [],
  };

  const candidates = { short: [], long: [], all: [] };
  const shortProducts = new Set();
  const longProducts = new Set();
  let unpublishedCount = 0;

  for (let i = doneIndex + 1; i < items.length; i++) {
    if (i === pendingIndex) continue;
    const item = items[i];
    if (!item) continue;
    unpublishedCount += 1;

    const productId = String(item.productId || '').trim();
    const productEligible = !publishedProducts.has(productId);
    const info = durationLookup(item) || { status: 'pending', durationMs: null };

    let durationType = 'unknown';
    let durationMs = null;
    if (info.status === 'failed') {
      inventory.failed += 1;
      if (productEligible) inventory.failedPublishable += 1;
      inventory.failedVideos.push({
        filename: item.filename || item.relativePath || '',
        relativePath: item.relativePath || item.filename || '',
        reason: info.lastError || '视频时长识别失败',
        failCount: info.failCount || 1,
      });
    } else if (info.status === 'ok' && Number.isFinite(info.durationMs) && info.durationMs > 0) {
      durationMs = info.durationMs;
      durationType = classifyVideoDuration(durationMs, shortMaxSeconds);
      inventory[durationType] += 1;
      if (productEligible) {
        if (durationType === 'short') {
          inventory.shortPublishable += 1;
          if (productId) shortProducts.add(productId);
          candidates.short.push({ index: i, item, durationType, durationMs, productId });
        } else if (durationType === 'long') {
          inventory.longPublishable += 1;
          if (productId) longProducts.add(productId);
          candidates.long.push({ index: i, item, durationType, durationMs, productId });
        } else {
          inventory.unknownPublishable += 1;
        }
      }
    } else {
      inventory.unknown += 1;
      if (productEligible) inventory.unknownPublishable += 1;
    }

    if (productEligible) {
      candidates.all.push({ index: i, item, durationType, durationMs, productId });
    }
  }

  inventory.shortPublishableProducts = shortProducts.size;
  inventory.longPublishableProducts = longProducts.size;
  const allPublishableProducts = new Set([...shortProducts, ...longProducts]);
  inventory.publishableProducts = allPublishableProducts.size;

  const onlyShort = new Set();
  for (const id of shortProducts) if (!longProducts.has(id)) onlyShort.add(id);
  const onlyLong = new Set();
  for (const id of longProducts) if (!shortProducts.has(id)) onlyLong.add(id);

  const base = {
    mix: { ...mix, legacyDeferred, unclassifiedLegacyToday: published.unclassifiedLegacyToday },
    shortMaxSeconds,
    published,
    remaining,
    inventory,
    legacyDeferred,
  };

  if (remaining.remainingDailyTotal <= 0) {
    return {
      ...base,
      eligible: false,
      index: -1,
      item: null,
      durationType: null,
      durationMs: null,
      isFallback: false,
      reason: 'daily_quota_exhausted',
      waitMessage: '',
    };
  }

  // 未开启配比，或升级当天存在无法分类的历史发布记录（配比次日生效）
  if (!mix.enabled || legacyDeferred) {
    const picked = candidates.all[0] || null;
    if (picked) {
      return {
        ...base,
        eligible: true,
        index: picked.index,
        item: picked.item,
        durationType: picked.durationType,
        durationMs: picked.durationMs,
        isFallback: false,
        reason: null,
        waitMessage: '',
      };
    }
    return {
      ...base,
      eligible: false,
      index: -1,
      item: null,
      durationType: null,
      durationMs: null,
      isFallback: false,
      reason: unpublishedCount > 0 ? 'product_daily_limit' : 'no_videos',
      waitMessage: '',
    };
  }

  // 配比生效
  if (remaining.remainingTotal <= 0) {
    return {
      ...base,
      eligible: false,
      index: -1,
      item: null,
      durationType: null,
      durationMs: null,
      isFallback: false,
      reason: 'duration_quota_complete',
      waitMessage: '今日配比已完成',
    };
  }

  const primaryType = getPreferredDurationType({
    shortTarget: mix.shortTarget,
    longTarget: mix.longTarget,
    publishedShort: published.short,
    publishedLong: published.long,
    shortRemaining: remaining.shortRemaining,
    longRemaining: remaining.longRemaining,
  });

  const pickCandidateForCategory = (category) => {
    const list = candidates[category];
    if (!list.length) return null;
    const opp = category === 'short' ? 'long' : 'short';
    const oppRemaining = opp === 'short' ? remaining.shortRemaining : remaining.longRemaining;
    const oppOnly = opp === 'short' ? onlyShort : onlyLong;
    const catOnly = category === 'short' ? onlyShort : onlyLong;

    // 保留另一类稀缺的独立商品ID（O(M) 扫描，不做指数级搜索）
    const effectiveSlots = Math.min(
      remaining.remainingTotal,
      Number.isFinite(remainingSlotsToday) ? remainingSlotsToday : Infinity
    );
    const slotsAfterThis = Math.max(0, effectiveSlots - 1);
    const neededOpp = Math.min(oppRemaining, slotsAfterThis);

    if (neededOpp > 0 && oppOnly.size < neededOpp && catOnly.size > 0) {
      const safe = list.find((c) => c.productId && catOnly.has(c.productId));
      if (safe) return safe;
    }
    return list[0];
  };

  // 先尝试有剩余配额的优先类别，再尝试仍有配额的另一类
  const otherType = primaryType === 'short' ? 'long' : 'short';
  const ordered = [];
  if (primaryType) ordered.push(primaryType);
  if ((otherType === 'short' ? remaining.shortRemaining : remaining.longRemaining) > 0 && otherType !== primaryType) {
    ordered.push(otherType);
  }

  for (const category of ordered) {
    const picked = pickCandidateForCategory(category);
    if (picked) {
      return {
        ...base,
        eligible: true,
        index: picked.index,
        item: picked.item,
        durationType: category,
        durationMs: picked.durationMs,
        isFallback: false,
        reason: null,
        waitMessage: '',
      };
    }
  }

  // 有剩余配额的类别当前都无合格视频：若仍有正在识别的视频，绝不能误判为库存不足或触发补发！
  if (inventory.unknownPublishable > 0) {
    return {
      ...base,
      eligible: false,
      index: -1,
      item: null,
      durationType: null,
      durationMs: null,
      isFallback: false,
      reason: 'waiting_duration_probe',
      waitMessage: '正在识别视频时长，稍后继续选片',
    };
  }

  // 允许补足：仅当所有尚有配额的类别均无合格视频时，才允许已满配额的另一类超过原目标补发
  if (mix.allowFallback) {
    for (const category of ['short', 'long']) {
      if (ordered.includes(category)) continue;
      const picked = pickCandidateForCategory(category);
      if (picked) {
        return {
          ...base,
          eligible: true,
          index: picked.index,
          item: picked.item,
          durationType: category,
          durationMs: picked.durationMs,
          isFallback: true,
          reason: null,
          waitMessage: '',
        };
      }
    }
  }

  // 库存不足（或被同商品当日限制挡住）
  const messages = [];
  for (const category of ['short', 'long']) {
    const rem = category === 'short' ? remaining.shortRemaining : remaining.longRemaining;
    if (rem <= 0) continue;
    const label = category === 'short' ? '短视频' : '长视频';
    const actual = inventory[category];
    const publishable = category === 'short' ? inventory.shortPublishable : inventory.longPublishable;
    if (actual > 0 && publishable === 0) {
      messages.push(`${label}库存${actual}条，今日暂无可发商品`);
    } else {
      messages.push(`等待补充${label}，今日还缺${rem}条`);
    }
  }

  return {
    ...base,
    eligible: false,
    index: -1,
    item: null,
    durationType: null,
    durationMs: null,
    isFallback: false,
    reason: unpublishedCount === 0 ? 'no_videos' : 'duration_shortage',
    shortage: { short: remaining.shortRemaining, long: remaining.longRemaining },
    waitMessage: messages.join('；'),
  };
}
