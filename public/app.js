let accountsConfig = [];
let currentSettings = null;
let statusData = { running: false, accounts: [] };

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const data = isJson ? await res.json() : null;
  if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
  return data;
}

// 保存账号列表。服务端对"这次没改动、但配置不合格"的老账号只发 warning 不拦截
// （否则一个坏账号会把人锁死，连修它删它都做不了），所以这些 warning 必须显示出来，
// 不然用户要等到那个账号真的跑不动了才知道。
async function putAccounts(next, renames = []) {
  const res = await api('PUT', '/api/accounts', { accounts: next, renames });
  const warnings = (res && res.warnings) || [];
  showAccountWarnings(warnings);
  return res;
}

function showAccountWarnings(warnings) {
  const el = document.getElementById('accounts-warning');
  if (!el) return;
  if (!warnings.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.innerHTML =
    '<b>这些账号还不能跑：</b><ul style="margin:6px 0 0;padding-left:20px;">' +
    warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('') +
    '</ul>';
  el.classList.remove('hidden');
}

let statusGlobalErrorShown = false;
function showGlobalError(msg) {
  statusGlobalErrorShown = false;
  const el = document.getElementById('global-error');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

function fmtRemaining(ms) {
  if (ms <= 0) return '已到时间';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h > 0) return `还要 ${h} 小时 ${m} 分`;
  const s = Math.floor((ms % 60000) / 1000);
  return `还要 ${m} 分 ${s} 秒`;
}

// ===================== 时长配比纯辅助函数 =====================

function predictMixSequence(shortTarget, longTarget) {
  const sT = Math.max(0, Math.floor(Number(shortTarget) || 0));
  const lT = Math.max(0, Math.floor(Number(longTarget) || 0));
  const N = sT + lT;
  if (N <= 0 || N > 60) return [];
  const seq = [];
  let s = 0, l = 0;
  while (s + l < N) {
    const canS = s < sT, canL = l < lT;
    let pick;
    if (canS && !canL) pick = 'short';
    else if (!canS && canL) pick = 'long';
    else {
      const k = s + l + 1;
      const sd = k * sT - s * N;
      const ld = k * lT - l * N;
      if (sd > ld) pick = 'short';
      else if (ld > sd) pick = 'long';
      else if (sT > lT) pick = 'short';
      else if (lT > sT) pick = 'long';
      else pick = 'short';
    }
    seq.push(pick);
    if (pick === 'short') s += 1;
    else l += 1;
  }
  return seq;
}

function renderSequenceBadges(seq) {
  if (!seq.length) return '';
  return '预计发布顺序：' + seq.map((t) =>
    t === 'short'
      ? '<span class="dur-badge short">短视频</span>'
      : '<span class="dur-badge long">长视频</span>'
  ).join('<span class="mix-seq-arrow">→</span>');
}

function parseStrictNonNegInt(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function validateMixUi({ shortRaw, longRaw, enabled, dailyLimit, slotCount, labelPrefix = '' }) {
  const short = parseStrictNonNegInt(shortRaw);
  const long = parseStrictNonNegInt(longRaw);
  if (short === null) return { error: `${labelPrefix}每天短视频数量必须是非负整数`, short: null, long: null };
  if (long === null) return { error: `${labelPrefix}每天长视频数量必须是非负整数`, short: null, long: null };
  const total = short + long;
  if (enabled && total <= 0) return { error: `${labelPrefix}启用时长配比时，短视频和长视频目标不能同时为 0`, short, long };
  if (enabled && Number.isFinite(dailyLimit) && dailyLimit > 0 && total > dailyLimit) {
    return { error: `${labelPrefix}短视频与长视频合计${total}条，超过每日发布上限${dailyLimit}条，请调整`, short, long };
  }
  if (enabled && Number.isFinite(slotCount) && slotCount > 0 && total > slotCount) {
    return { error: `${labelPrefix}短视频与长视频合计${total}条，超过每日发布时间节点数量${slotCount}个，请调整`, short, long };
  }
  return { error: '', short, long, total };
}

function syncPresetHighlight(scope, shortVal, longVal) {
  document.querySelectorAll(`.mix-presets[data-scope="${scope}"] .mix-preset-btn`).forEach((btn) => {
    const match = Number(btn.dataset.short) === Number(shortVal) && Number(btn.dataset.long) === Number(longVal);
    btn.classList.toggle('active', match);
  });
}

function effectiveFormSlotCount() {
  const useSlots = document.getElementById('s-slots-enabled')?.checked;
  if (!useSlots) return Infinity;
  const rows = document.querySelectorAll('#slots-editor .slot-row').length;
  return rows > 0 ? rows : Infinity;
}

function updateGlobalMixPreview() {
  const enabled = Boolean(document.getElementById('s-mix-enabled')?.checked);
  const shortRaw = document.getElementById('s-mix-short')?.value;
  const longRaw = document.getElementById('s-mix-long')?.value;
  const limitRaw = Number(document.getElementById('s-daily-limit')?.value) || 0;
  const dailyLimit = limitRaw > 0 ? limitRaw : Infinity;
  const slotCount = effectiveFormSlotCount();
  const check = validateMixUi({ shortRaw, longRaw, enabled, dailyLimit, slotCount });
  const sumEl = document.getElementById('s-mix-summary');
  const seqEl = document.getElementById('s-mix-sequence');
  syncPresetHighlight('global', check.short, check.long);
  if (check.error) {
    if (sumEl) sumEl.innerHTML = `<span class="mix-error">${escapeHtml(check.error)}</span>`;
    if (seqEl) seqEl.innerHTML = '';
    return;
  }
  if (sumEl) {
    sumEl.textContent = `每日合计：${check.total}条${enabled ? '' : '（当前未启用配比，开启后生效）'}`;
  }
  if (seqEl) {
    seqEl.innerHTML = check.total > 0 ? renderSequenceBadges(predictMixSequence(check.short, check.long)) : '';
  }
}

function formatGlobalMixDescription() {
  const g = currentSettings?.durationMix || {};
  if (!g.enabled) return '当前生效：全局未启用时长配比（按原队列顺序发布）。';
  const s = Number.isInteger(g.short) ? g.short : 3;
  const l = Number.isInteger(g.long) ? g.long : 1;
  return `当前生效：每天${s}条短视频、${l}条长视频${g.allowFallback ? '（库存不足允许补足）' : '（严格按配比等待）'}。`;
}

function updateAccountMixUI() {
  const mode = document.getElementById('a-mix-mode')?.value || 'inherit';
  const inheritHint = document.getElementById('a-mix-inherit-hint');
  const offHint = document.getElementById('a-mix-off-hint');
  const customBox = document.getElementById('a-mix-custom-fields');
  if (inheritHint) {
    inheritHint.style.display = mode === 'inherit' ? 'block' : 'none';
    inheritHint.textContent = formatGlobalMixDescription();
  }
  if (offHint) offHint.style.display = mode === 'off' ? 'block' : 'none';
  if (customBox) customBox.style.display = mode === 'custom' ? 'block' : 'none';
  if (mode === 'custom') updateAccountMixPreview();
}

function accountEffectiveDailyLimit(previous) {
  const raw = previous && previous.dailyPublishLimit !== undefined && previous.dailyPublishLimit !== null
    ? previous.dailyPublishLimit
    : currentSettings?.dailyPublishLimit;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : Infinity;
}

function currentSettingsSlotCount() {
  const ps = currentSettings?.postingSlots;
  if (ps && ps.enabled === false) return Infinity;
  return Array.isArray(ps?.slots) && ps.slots.length ? ps.slots.length : 4;
}

function updateAccountMixPreview() {
  const originalName = document.getElementById('a-original-name')?.value;
  const previous = accountsConfig.find((a) => a.name === originalName);
  const shortRaw = document.getElementById('a-mix-short')?.value;
  const longRaw = document.getElementById('a-mix-long')?.value;
  const check = validateMixUi({
    shortRaw,
    longRaw,
    enabled: true,
    dailyLimit: accountEffectiveDailyLimit(previous),
    slotCount: currentSettingsSlotCount(),
  });
  const sumEl = document.getElementById('a-mix-summary');
  const seqEl = document.getElementById('a-mix-sequence');
  syncPresetHighlight('account', check.short, check.long);
  if (check.error) {
    if (sumEl) sumEl.innerHTML = `<span class="mix-error">${escapeHtml(check.error)}</span>`;
    if (seqEl) seqEl.innerHTML = '';
    return;
  }
  if (sumEl) sumEl.textContent = `每日合计：${check.total}条`;
  if (seqEl) seqEl.innerHTML = renderSequenceBadges(predictMixSequence(check.short, check.long));
}

// ===================== 账号列表渲染 =====================

// 顶部概览：进来第一眼要能回答"几个号在跑 / 今天发了多少 / 还剩多少没发 /
// 有没有事等我处理"。之前这些数字散在每张卡片里，得一张张看过去才拼得出来。
function renderStats() {
  const box = document.getElementById('stats');
  if (!box) return;

  const runtimes = statusData.accounts || [];
  const enabled = accountsConfig.filter((a) => a.enabled !== false).length;
  let publishedToday = 0;
  let quotaToday = 0;
  let pending = 0;
  let needsMe = 0;
  let sumShort = 0;
  let sumLong = 0;
  let sumUnknown = 0;
  let sumFailed = 0;
  let hasDuration = Boolean(statusData.durationSummary);

  for (const r of runtimes) {
    publishedToday += r.publishedToday || 0;
    if (r.dailyLimit) quotaToday += r.dailyLimit;
    pending += r.remaining || 0;
    if (r.paused) needsMe += 1;
    if (!statusData.durationSummary && r.durationInventory) {
      hasDuration = true;
      sumShort += r.durationInventory.short || 0;
      sumLong += r.durationInventory.long || 0;
      sumUnknown += r.durationInventory.unknown || 0;
      sumFailed += r.durationInventory.failed || 0;
    }
  }
  if (statusData.durationSummary) {
    sumShort = statusData.durationSummary.short || 0;
    sumLong = statusData.durationSummary.long || 0;
    sumUnknown = statusData.durationSummary.unknown || 0;
    sumFailed = statusData.durationSummary.failed || 0;
  }

  const tile = (k, v, unit, alert, extra = '') =>
    `<div class="stat${alert ? ' alert' : ''}">
       <span class="k">${k}</span>
       <span class="v">${v}${unit ? `<small>${unit}</small>` : ''}</span>
       ${extra}
     </div>`;

  const breakdownHtml = hasDuration
    ? `<div class="stat-breakdown">
         <span class="dur-pill short">短视频 ${sumShort}条</span>
         <span class="dur-pill long">长视频 ${sumLong}条</span>
         ${sumUnknown > 0 ? `<span class="dur-pill pending">待识别 ${sumUnknown}条</span>` : ''}
         ${sumFailed > 0 ? `<span class="dur-pill failed">识别失败 ${sumFailed}条</span>` : ''}
       </div>`
    : '';

  box.innerHTML = [
    tile('启用中的账号', enabled, accountsConfig.length > enabled ? `/ 共 ${accountsConfig.length}` : ''),
    tile('今天已发布', publishedToday, quotaToday ? `/ ${quotaToday}` : ''),
    tile('待发布视频', pending, '条', false, breakdownHtml),
    tile('需要你处理', needsMe, needsMe ? '个账号' : '', needsMe > 0),
  ].join('');
}

const collapsedPhones = new Set();
function phoneGroupOf(account) {
  return typeof account.phoneGroup === 'string' ? account.phoneGroup.trim() : '';
}

function localTime(timezone, nowMs = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(nowMs);
  } catch {
    return '--:--';
  }
}

function videoErrorHtml(runtime) {
  const video = runtime?.failedVideo;
  if (!video?.filename) return '';
  const label = runtime.pauseCode === 'uncertain_publish' ? '待确认视频' : '出错视频';
  const dir = video.relativePath?.slice(0, video.relativePath.lastIndexOf('/') + 1);
  return `<div class="failed-video">
    <strong>${label}：<bdi>${escapeHtml(video.filename)}</bdi></strong>
    <button type="button" data-action="copy-filename">复制文件名</button>
  </div>${dir ? `<div class="failed-dir">子文件夹：${escapeHtml(dir)}</div>` : ''}`;
}

function renderAccounts() {
  // 状态每3秒刷新一次会重建整个列表。分组时区下拉框正在操作时跳过这一次，
  // 否则用户还在选时区，下拉框就被删掉重建、当场关闭。失去焦点后下一次刷新照常重画。
  if (document.activeElement?.classList?.contains('group-timezone')) return;
  const list = document.getElementById('accounts-list');
  const empty = document.getElementById('accounts-empty');
  list.innerHTML = '';
  if (accountsConfig.length === 0) {
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  const statusByName = new Map(statusData.accounts.map((a) => [a.name, a]));
  const globalTimezone = currentSettings?.timezone || 'Asia/Jakarta';
  const groupTimezones = currentSettings?.phoneGroupTimezones || {};
  const nowMs = Date.now();
  const groups = new Map();
  const groupNames = [...new Set(accountsConfig.map(phoneGroupOf))]
    .sort((a, b) => !a ? 1 : !b ? -1 : a.localeCompare(b, 'zh-CN', { numeric: true }));
  for (const name of groupNames) {
    const members = accountsConfig.filter(a => phoneGroupOf(a) === name);
    const group = document.createElement('details');
    group.className = 'phone-group';
    group.open = !collapsedPhones.has(name);
    group.innerHTML = `<summary><span>${escapeHtml(name || '未分组')}</span><small>${members.length} 个账号</small></summary><div class="phone-accounts"></div>`;
    const summary = group.querySelector('summary');
    const groupTimezone = Object.hasOwn(groupTimezones, name) ? groupTimezones[name] || '' : '';
    const canSetTimezone = name && name !== '未分组';
    if (canSetTimezone) {
      const select = document.createElement('select');
      select.className = 'group-timezone';
      select.setAttribute('aria-label', `${name}的时区`);
      select.innerHTML = `<option value="">沿用全局（${escapeHtml(globalTimezone)}）</option>` + timezoneOptionsHtml(groupTimezone);
      select.value = groupTimezone;
      for (const event of ['click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup', 'input']) {
        select.addEventListener(event, e => e.stopPropagation());
      }
      select.addEventListener('change', async (e) => {
        e.stopPropagation();
        // 先让出焦点，保存后的刷新才能立刻重画（见 renderAccounts 开头的跳过逻辑）。
        select.blur();
        select.disabled = true;
        try {
          const result = await api('PUT', `/api/phone-groups/${encodeURIComponent(name)}/timezone`, { timezone: select.value });
          currentSettings.phoneGroupTimezones = result.phoneGroupTimezones;
          await refreshStatus();
        } catch (err) {
          select.value = groupTimezone;
          showGlobalError(err.message);
        } finally {
          select.disabled = false;
        }
      });
      summary.appendChild(select);
    }
    const clock = document.createElement('small');
    clock.className = 'group-local-time';
    clock.textContent = `${canSetTimezone ? '' : `沿用全局 ${globalTimezone} · `}当地 ${localTime(canSetTimezone && groupTimezone || globalTimezone, nowMs)}`;
    summary.appendChild(clock);
    group.addEventListener('toggle', () => {
      if (!group.isConnected) return;
      if (group.open) collapsedPhones.delete(name); else collapsedPhones.add(name);
    });
    list.appendChild(group);
    groups.set(name, group.querySelector('.phone-accounts'));
  }

  accountsConfig.forEach((account, idx) => {
    const runtime = statusByName.get(account.name);
    const card = document.createElement('div');
    card.className = 'account-card';

    const enabled = account.enabled !== false;
    const corrupt = runtime?.pauseCode === 'corrupt_state';
    // state = 气泡样式(ok/paused/processing)，edge = 卡片左侧竖条颜色。
    // 分开是因为竖条要能区分"正常等着(绿)"和"正在处理(蓝)"，而气泡只有三种配色。
    let stateHtml = '';
    let edge = 'idle';
    // "已停用""尚未扫描"用中性色：它们不是出问题，标成红色只会白白抢走注意力
    if (!enabled) {
      stateHtml = `<span class="state off">已停用</span>`;
    } else if (!runtime) {
      stateHtml = `<span class="state off">尚未扫描</span>`;
    } else if (corrupt) {
      stateHtml = '<span class="state paused">状态损坏 · 已隔离</span>';
      edge = 'bad';
    } else if (runtime.processing) {
      stateHtml = `<span class="state processing">正在处理…</span>`;
      edge = 'busy';
    } else if (runtime.paused) {
      stateHtml = `<span class="state paused">已暂停</span>`;
      edge = 'bad';
    } else if (runtime.retryAt && runtime.retryAt > Date.now()) {
      const retryLabel = runtime.retryCode === 'bitbrowser_memory_pressure' ? '等待释放内存' : '重试中';
      stateHtml = `<span class="state processing">${retryLabel} ${fmtRemaining(runtime.retryAt - Date.now())}</span>`;
      edge = 'warn';
    } else if (runtime.quotaExhausted) {
      const tz = runtime.timezone || 'Asia/Jakarta';
      stateHtml = `<span class="state off" title="按 ${escapeAttr(tz)} 的时间算，过了当地0点自动刷新">今日额度已满 ${runtime.publishedToday}/${runtime.dailyLimit}</span>`;
      edge = 'idle';
    } else if (runtime.durationWaitReason === 'duration_quota_complete') {
      const tip = runtime.durationMix
        ? `今日配比目标已完成（${runtime.durationPublishedToday?.short ?? 0}/${runtime.durationMix.shortTarget} 短、${runtime.durationPublishedToday?.long ?? 0}/${runtime.durationMix.longTarget} 长）`
        : '今日配比已完成';
      stateHtml = `<span class="state off" title="${escapeAttr(tip)}">今日配比已完成</span>`;
      edge = 'idle';
    } else if (runtime.durationWaitReason === 'waiting_duration_probe') {
      const tip = runtime.durationWaitMessage || '正在识别视频时长，稍后继续选片';
      stateHtml = `<span class="state processing" title="${escapeAttr(tip)}">等待识别视频时长</span>`;
      edge = 'warn';
    } else if (runtime.durationWaitReason === 'duration_shortage') {
      const tip = runtime.durationWaitMessage || '当前缺少符合配比条件的视频，等待补充';
      let shortLabel = '等待补充视频';
      if (tip.includes('等待补充短视频') && tip.includes('等待补充长视频')) shortLabel = '等待补充长短视频';
      else if (tip.includes('等待补充短视频')) shortLabel = '等待补充短视频';
      else if (tip.includes('等待补充长视频')) shortLabel = '等待补充长视频';
      else if (tip.includes('今日暂无可发商品')) shortLabel = '今日暂无可发商品';
      stateHtml = `<span class="state off" title="${escapeAttr(tip)}">${shortLabel}</span>`;
      edge = 'idle';
    } else if (runtime.productLimitReached) {
      const tz = runtime.timezone || 'Asia/Jakarta';
      stateHtml = `<span class="state off" title="剩余视频的产品今天都已发过；按 ${escapeAttr(tz)} 过了当地0点恢复资格，仍按原发布计划执行。加入今天未发过的产品可继续排队。">同产品今日已发，等待次日</span>`;
      edge = 'idle';
    } else if (runtime.inPostingWindow === false) {
      const wait = runtime.nextWindowStart ? fmtRemaining(runtime.nextWindowStart - Date.now()) : '';
      if (runtime.scheduleMode === 'slots') {
        const tip = `今天的发布节点用掉 ${runtime.slotsUsedToday}/${runtime.slotsTotal} 个，今天错过 ${runtime.missedSlotsToday || 0} 个。错过的节点不补发。`;
        stateHtml = `<span class="state off" title="${escapeAttr(tip)}">等下一个时间节点${wait ? '，还要等 ' + wait : ''}</span>`;
      } else {
        stateHtml = `<span class="state off" title="只在设置里指定的时间段内发布">未到发布时段${wait ? '，还要等 ' + wait : ''}</span>`;
      }
      edge = 'idle';
    } else if (runtime.total === 0) {
      stateHtml = `<span class="state processing">文件夹里没有视频</span>`;
      edge = 'warn';
    } else if (runtime.remaining === 0) {
      stateHtml = `<span class="state ok">已发完，等新视频</span>`;
      edge = 'ok';
    } else {
      stateHtml = `<span class="state ok">${fmtRemaining(runtime.nextTime - Date.now())}后发下一条</span>`;
      edge = 'ok';
    }
    card.dataset.state = edge;

    // 还没扫描过的账号没有进度可言，那一格整个不显示，别摆一个"已发 -"在那
    const progressHtml = runtime && !corrupt
      ? `<span class="progress">待发布 ${runtime.remaining ?? 0}条</span>`
      : '';
    const quotaBadge =
      runtime && !corrupt
        ? (runtime.dailyLimit
          ? `<span class="tag" title="今日已发/每日上限">今日已发 ${runtime.publishedToday}/${runtime.dailyLimit}</span>`
          : `<span class="tag" title="今日已发">今日已发 ${runtime.publishedToday || 0}</span>`)
        : '';
    const inv = runtime?.durationInventory;
    const pubDur = runtime?.durationPublishedToday || { short: 0, long: 0, unknown: 0 };
    const mix = runtime?.durationMix;
    const mixTargetsActive = Boolean(mix?.enabled && !mix?.legacyDeferred);
    let durationHtml = '';
    if (runtime && !corrupt && inv) {
      const shortProductHint = inv.short > 0
        ? (inv.shortPublishable === 0
          ? '<span class="dur-warn-inline">今日暂无可发商品</span>'
          : `<span class="ac-dur-stat">可发 <strong>${inv.shortPublishableProducts ?? 0}</strong>品</span>`)
        : '';
      const longProductHint = inv.long > 0
        ? (inv.longPublishable === 0
          ? '<span class="dur-warn-inline">今日暂无可发商品</span>'
          : `<span class="ac-dur-stat">可发 <strong>${inv.longPublishableProducts ?? 0}</strong>品</span>`)
        : '';
      const nextLabel = runtime.nextDurationType === 'short' ? '短视频' : runtime.nextDurationType === 'long' ? '长视频' : '';
      const hasFoot = Boolean(nextLabel || inv.unknown > 0 || inv.failed > 0);
      const footHtml = hasFoot
        ? `<div class="ac-dur-foot">
             ${nextLabel ? `<span class="ac-dur-next">下一条：<span class="dur-badge ${runtime.nextDurationType}">${nextLabel}</span>${runtime.nextDurationIsFallback ? '<span class="dur-fallback-tag">补发</span>' : ''}</span>` : ''}
             ${inv.unknown > 0 ? `<span class="dur-pill pending">待识别 ${inv.unknown}条</span>` : ''}
             ${inv.failed > 0 ? `<button type="button" class="dur-failed-btn" data-action="show-duration-failed" data-name="${escapeAttr(account.name)}">识别失败 ${inv.failed}条</button>` : ''}
           </div>`
        : '';
      const legacyNote = mix?.legacyDeferred && mix.unclassifiedLegacyToday > 0
        ? `<div class="ac-dur-note">今日另有 ${mix.unclassifiedLegacyToday} 条历史视频未分类（配比次日生效）</div>`
        : (pubDur.unknown > 0 ? `<div class="ac-dur-note">今日另有 ${pubDur.unknown} 条未分类</div>` : '');
      const waitNote = !runtime.paused && !runtime.quotaExhausted &&
        runtime.durationWaitReason !== 'duration_quota_complete' && runtime.durationWaitMessage
        ? `<div class="ac-dur-wait">${escapeHtml(runtime.durationWaitMessage)}</div>`
        : '';
      durationHtml = `
        <div class="ac-duration">
          <div class="ac-dur-grid">
            <div class="ac-dur-row">
              <span class="dur-badge short">短视频</span>
              <span class="ac-dur-stat">库存 <strong>${inv.short}</strong>条</span>
              <span class="ac-dur-stat">今日 ${mixTargetsActive ? `<strong>${pubDur.short}</strong>/${mix.shortTarget}` : `<strong>${pubDur.short}</strong>`}</span>
              ${shortProductHint}
            </div>
            <div class="ac-dur-row">
              <span class="dur-badge long">长视频</span>
              <span class="ac-dur-stat">库存 <strong>${inv.long}</strong>条</span>
              <span class="ac-dur-stat">今日 ${mixTargetsActive ? `<strong>${pubDur.long}</strong>/${mix.longTarget}` : `<strong>${pubDur.long}</strong>`}</span>
              ${longProductHint}
            </div>
          </div>
          ${footHtml}
          ${legacyNote}
          ${waitNote}
        </div>`;
    }
    const groupName = phoneGroupOf(account);
    const groupTimezone = groupName && Object.hasOwn(groupTimezones, groupName) ? groupTimezones[groupName] : '';
    const timezone = runtime?.timezone || account.timezone || groupTimezone || globalTimezone;
    const timezoneLabel = PINNED_TIMEZONES.find(([value]) => value === timezone)?.[1] || timezone;
    const accountTimezone = runtime ? runtime.timezoneSource === 'account' : Boolean(account.timezone);
    const timezoneBadge = `<span class="tag account-timezone" title="${escapeAttr(timezone)}">${escapeHtml(timezoneLabel)} ${localTime(timezone, nowMs)}${accountTimezone ? ' · 账号单独设置' : ''}</span>`;

    const actions = [];
    if (enabled && runtime && runtime.paused && runtime.pauseCode === 'uncertain_publish') {
      actions.push(`<button data-action="resolve-published" data-name="${escapeAttr(account.name)}">确认已发布</button>`);
      actions.push(`<button data-action="resolve-retry" data-name="${escapeAttr(account.name)}">确认未发布，重试</button>`);
    } else if (enabled && runtime && !corrupt) {
      if (runtime.paused) {
        actions.push(`<button data-action="resume" data-name="${escapeAttr(account.name)}">继续</button>`);
      } else {
        actions.push(`<button data-action="pause" data-name="${escapeAttr(account.name)}">暂停</button>`);
      }
    }
    if (enabled) actions.push(`<button data-action="scan" data-name="${escapeAttr(account.name)}">立即扫描</button>`);
    if (account.problemFolder) actions.push(`<button data-action="open-problem-folder" data-name="${escapeAttr(account.name)}">打开问题视频文件夹</button>`);
    actions.push(`<button data-action="edit" data-idx="${idx}">编辑</button>`);

    // 三层结构：账号名+状态一行(最显眼) / 路径进度这些细节一行(弱化) / 操作按钮一行
    card.innerHTML = `
      <div class="ac-head">
        <span class="name">${escapeHtml(account.name)}</span>
        <span class="tag">${{ adspower: 'AdsPower', hubstudio: 'Hubstudio', bitbrowser: 'BitBrowser' }[account.browser] || account.browser}</span>
        <span class="spacer"></span>
        ${stateHtml}
      </div>
      <div class="ac-meta">
        ${quotaBadge}
        ${progressHtml}
        ${timezoneBadge}
        ${runtime?.movedToday > 0 ? `<span class="tag">今天移走 ${runtime.movedToday} 条</span>` : ''}
        ${runtime && runtime.scheduleMode === 'slots' ? `<span class="tag">今日错过 ${runtime.missedSlotsToday || 0} 个节点</span>` : ''}
      </div>
      ${durationHtml}
      <div class="ac-path" title="${escapeAttr(account.videoFolder)}">${escapeHtml(account.videoFolder)}</div>
      <div class="actions">${actions.join('')}</div>
      ${runtime && runtime.paused && runtime.pauseReason ? `<div class="reason">${videoErrorHtml(runtime)}${escapeHtml(runtime.pauseReason)}${corrupt ? '<br>先核对今天的发布记录，再备份并修复该文件，点「立即扫描」检查。不要直接清空，以免重复发布。' : ''}</div>` : ''}
      ${runtime && !runtime.paused && runtime.retryAt && runtime.retryAt > Date.now() && runtime.lastError
        ? `<div class="reason" style="color:var(--amber);background:var(--amber-bg);border-color:color-mix(in srgb, var(--amber) 20%, transparent);">${videoErrorHtml(runtime)}${runtime.retryCode === 'bitbrowser_memory_pressure' ? '比特浏览器暂缓开窗：' : `上次失败（已自动重试 ${runtime.consecutiveFailures} 次）：`}${escapeHtml(runtime.lastError)}</div>`
        : ''}
    `;
    groups.get(phoneGroupOf(account)).appendChild(card);
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = String(str ?? '');
  return div.innerHTML;
}
function escapeAttr(str) {
  return escapeHtml(str).replace(/"/g, '&quot;');
}

document.getElementById('accounts-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  try {
    if (action === 'copy-filename') {
      const filename = btn.closest('.failed-video').querySelector('bdi').textContent;
      try {
        await navigator.clipboard.writeText(filename);
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制文件名'; }, 1500);
      } catch {
        window.prompt('请手动复制文件名', filename);
      }
      return;
    }
    if (action === 'edit') {
      openAccountModal(Number(btn.dataset.idx));
      return;
    }
    if (action === 'show-duration-failed') {
      openDurationFailedModal(btn.dataset.name);
      return;
    }
    const name = btn.dataset.name;
    if (action === 'open-problem-folder') {
      await api('POST', `/api/accounts/${encodeURIComponent(name)}/open-problem-folder`);
      return;
    }
    if (action === 'scan') {
      btn.disabled = true;
      btn.textContent = '扫描中…';
      try {
        const result = await api('POST', `/api/accounts/${encodeURIComponent(name)}/scan`);
        if (result.deferred) {
          alert('这个账号正等待上一条的发布结果确认，暂时不能扫描文件夹。');
        } else {
          alert(`扫描完成：新增 ${result.added ?? 0} 个，移除 ${result.removed ?? 0} 个，队列共 ${result.total ?? 0} 个视频。\n如果这里是0，说明程序没能在填的那个文件夹路径里找到视频文件，回去编辑账号核对一下路径。`);
        }
      } catch (err) {
        alert('扫描失败：' + err.message);
      }
      await refreshStatus();
      return;
    }
    if (action === 'pause') await api('POST', `/api/accounts/${encodeURIComponent(name)}/pause`);
    if (action === 'resume') await api('POST', `/api/accounts/${encodeURIComponent(name)}/resume`);
    if (action === 'resolve-published') await api('POST', `/api/accounts/${encodeURIComponent(name)}/resolve`, { decision: 'published' });
    if (action === 'resolve-retry') await api('POST', `/api/accounts/${encodeURIComponent(name)}/resolve`, { decision: 'retry' });
    await refreshStatus();
  } catch (err) {
    showGlobalError(err.message);
  }
});

// ===================== 账号编辑弹窗 =====================

const modal = document.getElementById('account-modal');
const accountForm = document.getElementById('account-form');

function openAccountModal(idx) {
  document.getElementById('account-form-error').classList.add('hidden');
  const isEdit = idx !== null && idx !== undefined;
  document.getElementById('account-modal-title').textContent = isEdit ? '编辑账号' : '添加账号';
  document.getElementById('a-delete-btn').style.display = isEdit ? 'inline-block' : 'none';

  const account = isEdit ? accountsConfig[idx] : {};
  document.getElementById('a-original-name').value = isEdit ? account.name : '';
  document.getElementById('a-name').value = account.name || '';
  document.getElementById('a-phone-group').value = phoneGroupOf(account);
  document.getElementById('phone-group-options').innerHTML = [...new Set(accountsConfig.map(phoneGroupOf).filter(Boolean))]
    .map(name => `<option value="${escapeAttr(name)}"></option>`).join('');
  document.getElementById('a-browser').value = account.browser || 'bitbrowser';
  document.getElementById('a-profileid').value = profileIdOf(account);
  document.getElementById('a-folder').value = account.videoFolder || '';
  document.getElementById('a-problem-folder').value = account.problemFolder || '';
  document.getElementById('a-hashtags').value = (account.hashtagKeywords || ['fyp', 'tiktok', 'tiktokshop']).join(',');

  const accMix = account.durationMix && typeof account.durationMix === 'object' ? account.durationMix : {};
  document.getElementById('a-mix-mode').value = ['inherit', 'custom', 'off'].includes(accMix.mode) ? accMix.mode : 'inherit';
  document.getElementById('a-mix-short').value = Number.isInteger(accMix.short) ? accMix.short : 2;
  document.getElementById('a-mix-long').value = Number.isInteger(accMix.long) ? accMix.long : 2;
  document.getElementById('a-mix-fallback').checked = Boolean(accMix.allowFallback);
  updateAccountMixUI();

  updateBrowserFields({ reload: true });
  modal.classList.remove('hidden');
}

function openDurationFailedModal(accountName) {
  const runtime = (statusData.accounts || []).find((a) => a.name === accountName);
  const failedVideos = runtime?.durationInventory?.failedVideos || [];
  document.getElementById('duration-failed-title').textContent = `${accountName} — 识别失败的视频（${failedVideos.length}条）`;
  const listEl = document.getElementById('duration-failed-list');
  if (!failedVideos.length) {
    listEl.innerHTML = '<div class="muted">当前没有识别失败的视频。</div>';
  } else {
    listEl.innerHTML = failedVideos.map((v) => `
      <div class="duration-failed-item">
        <div class="name">${escapeHtml(v.filename || v.relativePath)}</div>
        ${v.relativePath && v.relativePath !== v.filename ? `<div class="path">${escapeHtml(v.relativePath)}</div>` : ''}
        <div class="err">原因：${escapeHtml(v.reason || '未知错误')}${v.failCount > 1 ? `（已尝试 ${v.failCount} 次）` : ''}</div>
      </div>`).join('');
  }
  document.getElementById('duration-failed-modal').classList.remove('hidden');
}

document.getElementById('duration-failed-close').addEventListener('click', () => {
  document.getElementById('duration-failed-modal').classList.add('hidden');
});
document.getElementById('duration-failed-modal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.add('hidden');
});

function closeAccountModal() {
  modal.classList.add('hidden');
}

function profileIdOf(account) {
  if (account.browser === 'hubstudio') return account.containerCode || '';
  if (account.browser === 'bitbrowser') return account.browserId || '';
  return account.profileId || '';
}

const PROFILE_ID_LABELS = {
  adspower: '环境ID（AdsPower环境列表里的ID）',
  hubstudio: '环境ID（containerCode）',
  bitbrowser: '环境ID（比特浏览器窗口环境的id，可以从右边下拉框按名字选）',
};

// 比特窗口下拉框只是"按名字选ID"的辅助，真正保存的是左边ID框里的值。
// 以前下拉框只读一次、打开别的账号也不重置，显示的永远是最后选过的那个窗口名，
// 和ID框对不上；而且显示的刚好是要选的窗口时，再选一次不会触发change，ID根本没填进去。
// 现在每次打开弹窗都重新读列表，并按ID框里的值反选窗口名；ID不在列表里就明说。
let bitbrowserProfiles = null; // null = 还没读到或读取失败
let bitbrowserLoadSeq = 0;
const BITBROWSER_MISSING_LABEL = '⚠ 比特列表里没有这个ID';

function updateBrowserFields({ reload = false } = {}) {
  const browser = document.getElementById('a-browser').value;
  document.getElementById('a-profileid-label').textContent = PROFILE_ID_LABELS[browser] || '环境ID';
  const picker = document.getElementById('a-bitbrowser-picker');
  const hint = document.getElementById('a-bitbrowser-hint');
  const isBit = browser === 'bitbrowser';
  picker.style.display = isBit ? 'inline-block' : 'none';
  hint.style.display = isBit ? 'block' : 'none';
  if (!isBit) return;
  if (reload || !bitbrowserProfiles) loadBitBrowserProfiles();
  else syncBitBrowserPicker();
}

// 让下拉框显示的窗口名和ID框里的ID一致。
function syncBitBrowserPicker() {
  const picker = document.getElementById('a-bitbrowser-picker');
  const id = document.getElementById('a-profileid').value.trim();
  picker.querySelector('option[data-missing]')?.remove();
  if (id && bitbrowserProfiles?.some((p) => p.id === id)) {
    picker.value = id;
    return;
  }
  picker.selectedIndex = 0;
  // 列表读到了（且不是空的）但找不到这个ID：多半是选错窗口，或窗口删了重建过（ID会变）
  if (id && bitbrowserProfiles?.length) {
    const missing = document.createElement('option');
    missing.value = '';
    missing.dataset.missing = '1';
    missing.textContent = BITBROWSER_MISSING_LABEL;
    picker.insertBefore(missing, picker.options[1] || null);
    missing.selected = true;
  }
}

async function loadBitBrowserProfiles() {
  const picker = document.getElementById('a-bitbrowser-picker');
  const seq = ++bitbrowserLoadSeq;
  syncBitBrowserPicker(); // 新列表回来之前，先按手上的旧列表对齐，不显示上一个账号的窗口名
  try {
    const profiles = await api('GET', '/api/bitbrowser/profiles');
    if (seq !== bitbrowserLoadSeq) return; // 已经有更新的读取请求，丢弃这次结果
    bitbrowserProfiles = Array.isArray(profiles) ? profiles : [];
    picker.innerHTML =
      '<option value="">从列表选择…</option>' +
      bitbrowserProfiles.map((p) => `<option value="${escapeAttr(p.id)}">${escapeHtml(p.name || p.id)}${p.remark ? ' - ' + escapeHtml(p.remark) : ''}</option>`).join('');
    syncBitBrowserPicker();
  } catch (err) {
    if (seq !== bitbrowserLoadSeq) return;
    bitbrowserProfiles = null; // 下次打开弹窗再试
    picker.innerHTML = '<option value="">读取失败，手动填ID</option>';
  }
}

document.getElementById('a-bitbrowser-picker').addEventListener('change', (e) => {
  if (e.target.value) document.getElementById('a-profileid').value = e.target.value;
  syncBitBrowserPicker();
});
// 手动粘贴/修改ID时，下拉框跟着显示对应的窗口名
document.getElementById('a-profileid').addEventListener('input', () => {
  if (document.getElementById('a-browser').value === 'bitbrowser') syncBitBrowserPicker();
});

document.getElementById('a-browser').addEventListener('change', () => updateBrowserFields());
document.getElementById('btn-add-account').addEventListener('click', () => openAccountModal(null));
document.getElementById('a-cancel-btn').addEventListener('click', closeAccountModal);

async function pickFolderInto(inputId) {
  try {
    const data = await api('POST', '/api/pick-folder');
    if (data.path) document.getElementById(inputId).value = data.path;
  } catch (err) {
    alert(err.message);
  }
}

document.getElementById('a-browse-btn').addEventListener('click', () => pickFolderInto('a-folder'));
document.getElementById('a-pick-problem-folder').addEventListener('click', () => pickFolderInto('a-problem-folder'));
document.getElementById('a-open-problem-folder').addEventListener('click', async () => {
  try {
    const name = document.getElementById('a-original-name').value || '新账号';
    await api('POST', `/api/accounts/${encodeURIComponent(name)}/open-problem-folder`, {
      path: document.getElementById('a-problem-folder').value.trim(),
    });
  } catch (err) { alert(err.message); }
});

document.getElementById('a-delete-btn').addEventListener('click', async () => {
  const originalName = document.getElementById('a-original-name').value;
  if (!confirm(`确定删除账号"${originalName}"吗？（不会删除本地视频文件，只是从列表里移除）`)) return;
  try {
    const next = accountsConfig.filter((a) => a.name !== originalName);
    await putAccounts(next);
    accountsConfig = next;
    closeAccountModal();
    renderAccounts();
    renderJoblist(); // 账号改名/新增之后，品单里的账号下拉要跟着更新
  } catch (err) {
    const el = document.getElementById('account-form-error');
    el.textContent = err.message;
    el.classList.remove('hidden');
  }
});

function splitList(value) {
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

accountForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const originalName = document.getElementById('a-original-name').value;
  const browser = document.getElementById('a-browser').value;

  // 保留旧配置和账号级额度/时区等字段，升级不覆写用户已有设置。
  const previous = accountsConfig.find((a) => a.name === originalName);
  const account = {
    ...(previous || {}),
    name: document.getElementById('a-name').value.trim(),
    phoneGroup: document.getElementById('a-phone-group').value.trim(),
    browser,
    videoFolder: document.getElementById('a-folder').value.trim(),
    problemFolder: document.getElementById('a-problem-folder').value.trim(),
    enabled: previous?.enabled !== false,
    hashtagKeywords: splitList(document.getElementById('a-hashtags').value),
  };
  if (browser === 'adspower') {
    account.profileId = document.getElementById('a-profileid').value.trim();
  } else if (browser === 'hubstudio') {
    account.containerCode = document.getElementById('a-profileid').value.trim();
  } else {
    account.browserId = document.getElementById('a-profileid').value.trim();
  }

  const mixMode = document.getElementById('a-mix-mode').value;
  if (mixMode === 'custom') {
    const check = validateMixUi({
      shortRaw: document.getElementById('a-mix-short').value,
      longRaw: document.getElementById('a-mix-long').value,
      enabled: true,
      dailyLimit: accountEffectiveDailyLimit(previous),
      slotCount: currentSettingsSlotCount(),
      labelPrefix: `账号「${account.name}」：`,
    });
    if (check.error) {
      const el = document.getElementById('account-form-error');
      el.textContent = check.error;
      el.classList.remove('hidden');
      return;
    }
    account.durationMix = {
      mode: 'custom',
      short: check.short,
      long: check.long,
      allowFallback: document.getElementById('a-mix-fallback').checked,
    };
  } else if (mixMode === 'off') {
    account.durationMix = { mode: 'off' };
  } else {
    account.durationMix = { mode: 'inherit' };
  }

  // 保留原有账号的启用状态等未在表单里出现的字段
  const existingIdx = accountsConfig.findIndex((a) => a.name === originalName);
  const next = [...accountsConfig];
  if (existingIdx >= 0) {
    account.enabled = accountsConfig[existingIdx].enabled;
    next[existingIdx] = { ...accountsConfig[existingIdx], ...account };
  } else {
    next.push(account);
  }

  try {
    const renames = previous && originalName !== account.name ? [{ from: originalName, to: account.name }] : [];
    await putAccounts(next, renames);
    accountsConfig = next;
    closeAccountModal();
    renderAccounts();
    // 保存后马上扫一次文件夹，不用等启动自动发布或等30秒的定时扫描才知道路径填对没对。
    try {
      await api('POST', `/api/accounts/${encodeURIComponent(account.name)}/scan`);
    } catch {
      // 扫描失败不影响保存本身，账号卡片上的状态/日志区会体现出来
    }
    await refreshStatus();
  } catch (err) {
    const el = document.getElementById('account-form-error');
    el.textContent = err.message;
    el.classList.remove('hidden');
  }
});

// ===================== 全局设置 =====================

// 只显示当前选中那个推送渠道需要填的字段，其它藏起来
function updateNotifyFields() {
  const provider = document.getElementById('s-notify-provider').value;
  document.querySelectorAll('.notify-cfg').forEach((el) => {
    el.style.display = el.dataset.provider === provider ? 'grid' : 'none';
  });
}

document.getElementById('s-notify-provider').addEventListener('change', updateNotifyFields);

document.getElementById('btn-test-notify').addEventListener('click', async (e) => {
  const btn = e.target;
  btn.disabled = true;
  btn.textContent = '发送中…';
  try {
    const result = await api('POST', '/api/notifications/test');
    alert(result.queued
      ? 'PushPlus 已受理测试通知，请在手机微信里确认收到。\n受理不代表送达；若未收到，请在 PushPlus 官网检查发送记录、微信接收设置和额度。'
      : '测试通知已发出，去看看收到没有。\n如果没收到，检查一下填的token/地址对不对。');
  } catch (err) {
    alert('发送失败：' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '发送一条测试通知';
  }
});

// ===== 发布时间节点编辑器 =====
const DEFAULT_SLOTS = [
  { start: '11:30', end: '12:30', label: '午休高峰' },
  { start: '16:30', end: '17:30', label: '下班通勤' },
  { start: '19:30', end: '20:30', label: '核心晚高峰' },
  { start: '21:30', end: '22:30', label: '睡前冲动期' },
];
let slotRows = [];
let usingDefaultSlots = false;

function hmToMin(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h > 23 || mi > 59 ? null : h * 60 + mi;
}

function renderSlots() {
  const box = document.getElementById('slots-editor');
  box.innerHTML = slotRows.map((slot, i) => `
    <div class="slot-row" data-idx="${i}">
      <input type="time" class="slot-start" value="${escapeAttr(slot.start)}">
      <span class="slot-dash">到</span>
      <input type="time" class="slot-end" value="${escapeAttr(slot.end)}">
      <input type="text" class="slot-label" maxlength="20" placeholder="备注（可留空）" value="${escapeAttr(slot.label || '')}">
      <button type="button" class="ghost slot-del" title="删掉这个节点">✕</button>
    </div>`).join('');
  updateSlotsSummary();
}

function readSlotsFromForm() {
  return [...document.querySelectorAll('#slots-editor .slot-row')].map((row) => ({
    start: row.querySelector('.slot-start').value.trim(),
    end: row.querySelector('.slot-end').value.trim(),
    label: row.querySelector('.slot-label').value.trim(),
  }));
}

// 把配错的地方当场说清楚，而不是等保存到后端再报错
function slotsProblem(slots) {
  if (!slots.length) return '至少要留一个时间节点，否则永远不会发布';
  for (const s of slots) {
    const a = hmToMin(s.start), b = hmToMin(s.end);
    if (a === null || b === null) return '时间要填成 19:30 这种 24 小时制';
    if (b <= a) return `${s.start}-${s.end}：结束时间要晚于开始时间，跨午夜请拆成两个节点`;
  }
  const sorted = [...slots].sort((x, y) => hmToMin(x.start) - hmToMin(y.start));
  for (let i = 1; i < sorted.length; i += 1) {
    if (hmToMin(sorted[i].start) < hmToMin(sorted[i - 1].end)) {
      return `${sorted[i - 1].start}-${sorted[i - 1].end} 和 ${sorted[i].start}-${sorted[i].end} 时间重叠了，会在几分钟内连发两条`;
    }
  }
  return '';
}

function updateSlotsSummary() {
  const el = document.getElementById('slots-summary');
  if (!el) return;
  const slots = readSlotsFromForm();
  const problem = slotsProblem(slots);
  if (problem) {
    el.innerHTML = `<b style="color:var(--red)">${escapeHtml(problem)}</b>`;
    return;
  }
  const limit = Number(document.getElementById('s-daily-limit').value) || 0;
  const sorted = [...slots].sort((a, b) => hmToMin(a.start) - hmToMin(b.start));
  let note = `节点内开始上传，过点后允许本条通过安全检查再完成；过点不新开上传。<br>按这些节点，每天最多发 <b>${sorted.length}</b> 条`;
  if (limit && limit < sorted.length) note += `；但每日额度是 ${limit} 条，所以实际最多 <b>${limit}</b> 条（发满就停，剩下的节点空着）`;
  if (limit && limit > sorted.length) note += `；每日额度设的是 ${limit} 条，比节点还多，多出来的发不掉——要么加节点，要么把额度改成 ${sorted.length}`;
  if (usingDefaultSlots) {
    note = '<b style="color:var(--amber)">这是升级后的默认节点，你还没自己配过。' +
      '以前"时段内随时发"的设置已经不再生效——不想用节点就把上面的开关关掉。</b><br>' + note;
  }
  el.innerHTML = note;
}

document.getElementById('s-slot-add').addEventListener('click', () => {
  slotRows = readSlotsFromForm();
  slotRows.push({ start: '12:00', end: '13:00', label: '' });
  renderSlots();
  updateGlobalMixPreview();
});
document.getElementById('slots-editor').addEventListener('click', (e) => {
  const del = e.target.closest('.slot-del');
  if (!del) return;
  slotRows = readSlotsFromForm();
  slotRows.splice(Number(del.closest('.slot-row').dataset.idx), 1);
  renderSlots();
  updateGlobalMixPreview();
});
document.getElementById('slots-editor').addEventListener('input', () => { updateSlotsSummary(); updateGlobalMixPreview(); });
document.getElementById('s-daily-limit').addEventListener('input', () => { updateSlotsSummary(); updateGlobalMixPreview(); });
document.getElementById('s-slots-enabled').addEventListener('change', () => { updateScheduleMode(); updateGlobalMixPreview(); });

document.getElementById('s-mix-enabled').addEventListener('change', updateGlobalMixPreview);
document.getElementById('s-mix-short').addEventListener('input', updateGlobalMixPreview);
document.getElementById('s-mix-long').addEventListener('input', updateGlobalMixPreview);
document.getElementById('a-mix-mode').addEventListener('change', updateAccountMixUI);
document.getElementById('a-mix-short').addEventListener('input', updateAccountMixPreview);
document.getElementById('a-mix-long').addEventListener('input', updateAccountMixPreview);

document.querySelectorAll('.mix-presets').forEach((container) => {
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.mix-preset-btn');
    if (!btn) return;
    const scope = container.dataset.scope;
    if (scope === 'global') {
      document.getElementById('s-mix-short').value = btn.dataset.short;
      document.getElementById('s-mix-long').value = btn.dataset.long;
      updateGlobalMixPreview();
    } else if (scope === 'account') {
      document.getElementById('a-mix-short').value = btn.dataset.short;
      document.getElementById('a-mix-long').value = btn.dataset.long;
      updateAccountMixPreview();
    }
  });
});

// 两种模式二选一，只显示当前这套的输入框，免得两套摆在一起看不出哪个在生效
function updateScheduleMode() {
  const useSlots = document.getElementById('s-slots-enabled').checked;
  for (const id of ['slots-editor-field']) {
    document.getElementById(id).style.display = useSlots ? '' : 'none';
  }
  for (const id of ['window-legacy-field', 'window-start-field', 'window-end-field']) {
    document.getElementById(id).style.display = useSlots ? 'none' : '';
  }
}

// ===================== 品单 =====================
// 一个品一行，商品ID当主键。收件箱靠它决定视频送进哪个账号的文件夹。
let joblist = [];

function jlMsg(text, kind) {
  const el = document.getElementById('jl-msg');
  el.innerHTML = text ? `<b style="color:var(--${kind || 'muted'})">${escapeHtml(text)}</b>` : '';
}

function accountOptions(selected) {
  const names = accountsConfig.map((a) => a.name);
  if (selected && !names.includes(selected)) names.unshift(selected); // 账号被改名/删掉了也要显示出来，不能静默丢掉
  return ['<option value="">（未指定）</option>']
    .concat(names.map((n) => `<option value="${escapeAttr(n)}"${n === selected ? ' selected' : ''}>${escapeHtml(n)}</option>`))
    .join('');
}

function renderJoblist() {
  const table = document.getElementById('jl-table');
  if (!table) return;
  const picker = document.getElementById('jl-default-account');
  if (picker) picker.innerHTML = accountOptions(picker.value);

  if (!joblist.length) {
    table.innerHTML = '<tbody><tr><td class="muted">品单还是空的。上面粘一份选品插件的导出表，或者点下面手动加一行。</td></tr></tbody>';
    return;
  }
  table.innerHTML =
    '<thead><tr><th>商品ID</th><th>商品名</th><th>发布账号</th><th>备注</th><th></th></tr></thead><tbody>' +
    joblist.map((item, i) => `
      <tr data-idx="${i}">
        <td><input class="jl-id mono" value="${escapeAttr(item.productId)}" inputmode="numeric" placeholder="详情页地址末尾那串数字"></td>
        <td><input class="jl-name" value="${escapeAttr(item.name || '')}" placeholder="（可留空）"></td>
        <td><select class="jl-account">${accountOptions(item.account)}</select></td>
        <td><input class="jl-note" value="${escapeAttr(item.note || '')}" placeholder="爆了 / 换脚本…"></td>
        <td><button type="button" class="ghost jl-del" title="删掉这一行">✕</button></td>
      </tr>`).join('') +
    '</tbody>';
}

function readJoblistFromForm() {
  return [...document.querySelectorAll('#jl-table tbody tr[data-idx]')].map((tr) => ({
    productId: tr.querySelector('.jl-id').value.trim(),
    name: tr.querySelector('.jl-name').value.trim(),
    account: tr.querySelector('.jl-account').value,
    note: tr.querySelector('.jl-note').value.trim(),
    addedAt: joblist[Number(tr.dataset.idx)]?.addedAt,
  }));
}

async function loadJoblist() {
  try {
    joblist = await api('GET', '/api/joblist');
    renderJoblist();
  } catch (err) {
    jlMsg('读取品单失败：' + err.message, 'red');
  }
}

document.getElementById('jl-table')?.addEventListener('click', (e) => {
  if (!e.target.closest('.jl-del')) return;
  joblist = readJoblistFromForm();
  joblist.splice(Number(e.target.closest('tr').dataset.idx), 1);
  renderJoblist();
});

document.getElementById('jl-add')?.addEventListener('click', () => {
  joblist = [...readJoblistFromForm(), { productId: '', name: '', account: '', note: '' }];
  renderJoblist();
  document.querySelector('#jl-table tbody tr:last-child .jl-id')?.focus();
});

document.getElementById('jl-save')?.addEventListener('click', async () => {
  const rows = readJoblistFromForm();
  // 空行直接丢掉，不用报错烦人——手动加了一行又不填是很正常的
  const items = rows.filter((r) => r.productId || r.name || r.note);
  const bad = items.find((r) => !/^\d{6,25}$/.test(r.productId));
  if (bad) {
    jlMsg(`这一行的商品ID不对：${bad.productId || '(空)'}${bad.name ? '（' + bad.name + '）' : ''}。商品ID是 FastMoss 详情页地址末尾那串纯数字`, 'red');
    return;
  }
  try {
    joblist = await api('PUT', '/api/joblist', items);
    renderJoblist();
    jlMsg(`已保存，共 ${joblist.length} 个品`, 'green');
  } catch (err) {
    jlMsg('保存失败：' + err.message, 'red');
  }
});

document.getElementById('jl-import')?.addEventListener('click', async () => {
  const csvText = document.getElementById('jl-csv').value;
  if (!csvText.trim()) { jlMsg('先把导出的表粘进上面那个框', 'amber'); return; }
  try {
    const r = await api('POST', '/api/joblist/import', {
      csvText,
      defaultAccount: document.getElementById('jl-default-account').value,
    });
    joblist = r.items;
    renderJoblist();
    document.getElementById('jl-csv').value = '';
    let text = `导入完成：新增 ${r.added} 个，已有的 ${r.kept} 个保留了原来指定的账号`;
    if (r.skipped?.length) text += `；有 ${r.skipped.length} 个商品插件没读到ID，跳过了（${r.skipped.slice(0, 3).join('、')}${r.skipped.length > 3 ? '…' : ''}）`;
    jlMsg(text, 'green');
  } catch (err) {
    jlMsg('导入失败：' + err.message, 'red');
  }
});

function fillSettingsForm(settings) {
  document.getElementById('s-min-hours').value = (settings.minIntervalMs / 3600000).toFixed(2);
  document.getElementById('s-max-hours').value = (settings.maxIntervalMs / 3600000).toFixed(2);
  document.getElementById('s-concurrency').value = settings.concurrency || 1;
  document.getElementById('s-scan-seconds').value = Math.round((settings.folderScanIntervalMs || 30000) / 1000);
  document.getElementById('s-delete-after-publish').checked = settings.deleteAfterPublish !== false;
  document.getElementById('s-close-profile').checked = settings.closeProfileAfterCycle !== false;
  document.getElementById('s-daily-limit').value = settings.dailyPublishLimit ?? 0;
  document.getElementById('s-short-max-seconds').value = settings.shortVideoMaxSeconds ?? 15.5;
  const gMix = settings.durationMix && typeof settings.durationMix === 'object' ? settings.durationMix : {};
  document.getElementById('s-mix-enabled').checked = Boolean(gMix.enabled);
  document.getElementById('s-mix-short').value = Number.isInteger(gMix.short) ? gMix.short : 3;
  document.getElementById('s-mix-long').value = Number.isInteger(gMix.long) ? gMix.long : 1;
  document.getElementById('s-mix-fallback').checked = Boolean(gMix.allowFallback);
  document.getElementById('s-timezone').value = settings.timezone || 'Asia/Jakarta';
  document.getElementById('s-inbox').value = settings.inboxFolder || '';
  document.getElementById('s-product-move-breaker').value = settings.productMoveBreaker ?? 3;

  const window = settings.postingWindow || {};
  document.getElementById('s-window-start').value = window.startHour ?? 12;
  document.getElementById('s-window-end').value = window.endHour ?? 24;

  // 没配过 postingSlots 的老配置：默认就是节点模式，用内置的四个波峰节点
  const slotCfg = settings.postingSlots || {};
  document.getElementById('s-slots-enabled').checked = slotCfg.enabled !== false;
  slotRows = (Array.isArray(slotCfg.slots) && slotCfg.slots.length ? slotCfg.slots : DEFAULT_SLOTS)
    .map((x) => ({ start: x.start || '', end: x.end || '', label: x.label || '' }));
  // 从旧版本升级上来的配置里没有 postingSlots，会直接落到节点模式。这是有意的
  // 行为变更，但得让人看见——尤其是以前明确把时间限制关掉了的。
  usingDefaultSlots = !Array.isArray(slotCfg.slots) || !slotCfg.slots.length;
  renderSlots();
  updateScheduleMode();
  updateGlobalMixPreview();

  const notif = settings.notifications || {};
  document.getElementById('s-notify-enabled').checked = Boolean(notif.enabled);
  document.getElementById('s-notify-provider').value = notif.provider || 'telegram';
  document.getElementById('s-notify-tg-token').value = (notif.telegram || {}).botToken || '';
  document.getElementById('s-notify-tg-chat').value = (notif.telegram || {}).chatId || '';
  document.getElementById('s-notify-wecom-url').value = (notif.wecom || {}).webhookUrl || '';
  document.getElementById('s-notify-bark-url').value = (notif.bark || {}).serverUrl || '';
  document.getElementById('s-notify-pushplus-token').value = (notif.pushplus || {}).token || '';
  document.getElementById('s-notify-webhook-url').value = (notif.webhook || {}).url || '';
  updateNotifyFields();

  const bit = settings.bitbrowser || {};
  document.getElementById('s-bit-baseurl').value = bit.baseUrl || '';

  const ads = settings.adspower || {};
  document.getElementById('s-ads-baseurl').value = ads.baseUrl || '';
  document.getElementById('s-ads-apikey').value = ads.apiKey || '';

  const hub = settings.hubstudio || {};
  document.getElementById('s-hub-baseurl').value = hub.baseUrl || '';
  document.getElementById('s-hub-apikey').value = hub.apiKey || '';
  document.getElementById('s-hub-openpath').value = hub.openPath || '/api/v1/browser/start';
  document.getElementById('s-hub-closepath').value = hub.closePath || '/api/v1/browser/stop';
  document.getElementById('s-hub-idfield').value = hub.requestIdField || 'containerCode';
  document.getElementById('s-hub-portfield').value = hub.responseDebugPortField || 'debuggingPort';
}

document.getElementById('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const settings = { ...currentSettings };
  settings.minIntervalMs = Math.round(Number(document.getElementById('s-min-hours').value) * 3600000);
  settings.maxIntervalMs = Math.round(Number(document.getElementById('s-max-hours').value) * 3600000);
  settings.concurrency = Number(document.getElementById('s-concurrency').value);
  settings.folderScanIntervalMs = Number(document.getElementById('s-scan-seconds').value) * 1000;
  settings.deleteAfterPublish = document.getElementById('s-delete-after-publish').checked;
  settings.closeProfileAfterCycle = document.getElementById('s-close-profile').checked;
  settings.dailyPublishLimit = Number(document.getElementById('s-daily-limit').value) || 0;
  const shortMaxVal = Number(document.getElementById('s-short-max-seconds').value);
  if (!Number.isFinite(shortMaxVal) || shortMaxVal <= 0) {
    showGlobalError('短视频时长上限必须是大于 0 的有效数值（支持小数）');
    return;
  }
  const mixEnabled = document.getElementById('s-mix-enabled').checked;
  const useSlotsForMix = document.getElementById('s-slots-enabled').checked;
  const slotsForMix = readSlotsFromForm();
  const mixCheck = validateMixUi({
    shortRaw: document.getElementById('s-mix-short').value,
    longRaw: document.getElementById('s-mix-long').value,
    enabled: mixEnabled,
    dailyLimit: settings.dailyPublishLimit > 0 ? settings.dailyPublishLimit : Infinity,
    slotCount: useSlotsForMix && slotsForMix.length ? slotsForMix.length : Infinity,
  });
  if (mixCheck.error) {
    showGlobalError(mixCheck.error);
    return;
  }
  settings.shortVideoMaxSeconds = shortMaxVal;
  settings.durationMix = {
    enabled: mixEnabled,
    short: mixCheck.short,
    long: mixCheck.long,
    allowFallback: document.getElementById('s-mix-fallback').checked,
  };
  settings.timezone = document.getElementById('s-timezone').value;
  settings.inboxFolder = document.getElementById('s-inbox').value.trim();
  settings.productMoveBreaker = Number(document.getElementById('s-product-move-breaker').value);
  const useSlots = document.getElementById('s-slots-enabled').checked;
  const slots = readSlotsFromForm().sort((a, b) => hmToMin(a.start) - hmToMin(b.start));
  if (useSlots) {
    const problem = slotsProblem(slots);
    if (problem) { showGlobalError(`发布时间节点：${problem}`); return; }
  }
  settings.postingSlots = { enabled: useSlots, slots };
  settings.postingWindow = {
    // 节点模式下这一段留着不动，方便随时切回去
    enabled: !useSlots,
    startHour: Number(document.getElementById('s-window-start').value),
    endHour: Number(document.getElementById('s-window-end').value),
  };
  settings.notifications = {
    ...(currentSettings.notifications || {}),
    enabled: document.getElementById('s-notify-enabled').checked,
    provider: document.getElementById('s-notify-provider').value,
    telegram: {
      botToken: document.getElementById('s-notify-tg-token').value.trim(),
      chatId: document.getElementById('s-notify-tg-chat').value.trim(),
    },
    wecom: { webhookUrl: document.getElementById('s-notify-wecom-url').value.trim() },
    bark: { serverUrl: document.getElementById('s-notify-bark-url').value.trim() },
    pushplus: { token: document.getElementById('s-notify-pushplus-token').value.trim() },
    webhook: { url: document.getElementById('s-notify-webhook-url').value.trim() },
  };
  settings.bitbrowser = {
    baseUrl: document.getElementById('s-bit-baseurl').value.trim(),
  };
  settings.adspower = {
    baseUrl: document.getElementById('s-ads-baseurl').value.trim(),
    apiKey: document.getElementById('s-ads-apikey').value.trim(),
  };
  settings.hubstudio = {
    ...(currentSettings.hubstudio || {}),
    baseUrl: document.getElementById('s-hub-baseurl').value.trim(),
    apiKey: document.getElementById('s-hub-apikey').value.trim(),
    openPath: document.getElementById('s-hub-openpath').value.trim(),
    closePath: document.getElementById('s-hub-closepath').value.trim(),
    requestIdField: document.getElementById('s-hub-idfield').value.trim(),
    responseDebugPortField: document.getElementById('s-hub-portfield').value.trim(),
  };
  try {
    await api('PUT', '/api/settings', settings);
    currentSettings = settings;
    showGlobalError(null);
    await refreshStatus();
    alert('已保存');
  } catch (err) {
    showGlobalError(err.message);
  }
});

// ===================== 全局开始/停止 + 状态轮询 =====================

document.getElementById('btn-start').addEventListener('click', async () => {
  try {
    await api('POST', '/api/orchestrator/start');
    await refreshStatus();
  } catch (err) {
    showGlobalError(err.message);
  }
});
document.getElementById('btn-stop').addEventListener('click', async () => {
  try {
    await api('POST', '/api/orchestrator/stop');
    await refreshStatus();
  } catch (err) {
    showGlobalError(err.message);
  }
});

async function refreshStatus() {
  try {
    statusData = await api('GET', '/api/status');
    const badge = document.getElementById('status-badge');
    badge.textContent = statusData.running ? '运行中' : '已停止';
    badge.className = statusData.running ? 'running' : 'stopped';
    document.getElementById('btn-start').disabled = statusData.running;
    document.getElementById('btn-stop').disabled = !statusData.running;
    if (statusData.settingsError) {
      showGlobalError(statusData.settingsError);
      statusGlobalErrorShown = true;
    } else if (statusGlobalErrorShown) {
      showGlobalError(null);
    }
    renderStats();
    renderAccounts();
  } catch (err) {
    showGlobalError(err.message);
  }
}

// ===================== 日志 =====================

function appendLog(entry) {
  const panel = document.getElementById('log-panel');
  const line = document.createElement('div');
  const time = new Date(entry.time).toLocaleTimeString();
  line.className = entry.level;
  line.innerHTML = `<span class="t">${time}</span>[${escapeHtml(entry.account)}] ${escapeHtml(entry.message)}`;
  panel.appendChild(line);
  while (panel.childElementCount > 400) panel.removeChild(panel.firstChild);
  panel.scrollTop = panel.scrollHeight;
}

async function initLogs() {
  try {
    const logs = await api('GET', '/api/logs');
    logs.forEach(appendLog);
  } catch (err) {
    // 首次加载失败不阻塞其它功能
  }
  const source = new EventSource('/api/logs/stream');
  source.onmessage = (event) => appendLog(JSON.parse(event.data));
}

// ===================== 初始化 =====================

// 时区下拉：用完整的 IANA 列表，做哪个地区都能选到。
// 必须在 fillSettingsForm 之前填好选项，否则 select.value = 存量值 会静默失败、
// 下拉显示空白，用户一保存就把时区改没了。
const PINNED_TIMEZONES = [
  ['Asia/Jakarta', '印尼西部 WIB（雅加达）'],
  ['Asia/Makassar', '印尼中部 WITA'],
  ['Asia/Jayapura', '印尼东部 WIT'],
  ['Asia/Kuala_Lumpur', '马来西亚（吉隆坡）'],
  ['Asia/Manila', '菲律宾（马尼拉）'],
  ['Asia/Bangkok', '泰国（曼谷）'],
  // 越南要用 Asia/Saigon：Asia/Ho_Chi_Minh 虽然能用，但不在
  // Intl.supportedValuesOf('timeZone') 的返回值里，写它会和下面的完整列表对不上
  ['Asia/Saigon', '越南（胡志明市）'],
  ['Asia/Singapore', '新加坡'],
  ['Asia/Tokyo', '日本（东京）'],
  ['Asia/Shanghai', '中国大陆（北京时间）'],
  ['Europe/London', '英国（伦敦）'],
  ['America/New_York', '美国东部（纽约）'],
  ['America/Los_Angeles', '美国西部（洛杉矶）'],
  ['America/Mexico_City', '墨西哥（墨西哥城）'],
];

function timezoneOptionsHtml(currentValue) {
  let all = [];
  try {
    all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    all = [];
  }
  const pinnedKeys = PINNED_TIMEZONES.map(([v]) => v);
  const rest = all.filter((z) => !pinnedKeys.includes(z));

  const opt = (v, label) => `<option value="${escapeAttr(v)}">${escapeHtml(label)}</option>`;
  let html =
    '<optgroup label="常用跨境地区">' + PINNED_TIMEZONES.map(([v, l]) => opt(v, `${l} — ${v}`)).join('') + '</optgroup>';
  if (rest.length) html += '<optgroup label="全部时区">' + rest.map((z) => opt(z, z)).join('') + '</optgroup>';
  // 存量值可能是别名(如 Asia/Ho_Chi_Minh)，不在完整列表里；补一个选项进去，
  // 否则赋值会静默落空、下拉变空白。
  if (currentValue && !pinnedKeys.includes(currentValue) && !rest.includes(currentValue)) {
    html += '<optgroup label="当前设置">' + opt(currentValue, currentValue) + '</optgroup>';
  }
  return html;
}

function populateTimezones(currentValue) {
  const sel = document.getElementById('s-timezone');
  if (sel) sel.innerHTML = timezoneOptionsHtml(currentValue);
}

async function refreshVersion() {
  try {
    const info = await api('GET', '/api/version');
    const current = info.current;
    document.getElementById('current-version').textContent = current.sha
      ? `当前版本：${current.sha.slice(0, 7)} · ${current.date.slice(0, 10)}`
      : '当前版本：未知（首次成功更新后显示）';
    document.getElementById('update-notice').classList.toggle('hidden', !info.updateAvailable);
  } catch { /* 网络重连时保留页面已显示的版本。 */ }
}

async function init() {
  void refreshVersion();
  // 只读取本机缓存；GitHub 请求由服务端统一每小时发一次。
  setInterval(refreshVersion, 60_000);
  try {
    currentSettings = await api('GET', '/api/settings');
    populateTimezones(currentSettings.timezone || 'Asia/Jakarta');
    fillSettingsForm(currentSettings);
  } catch (err) {
    showGlobalError('读取全局设置失败: ' + err.message);
  }
  try {
    accountsConfig = await api('GET', '/api/accounts');
  } catch (err) {
    showGlobalError('读取账号列表失败: ' + err.message);
  }
  await refreshStatus();
  await loadJoblist();
  initLogs();
  setInterval(refreshStatus, 3000);
}

init();

// ===================== 选品粗筛 =====================
// 定位：把 fastmoss 榜单从几十条砍到十几条，少扫几十个码。替代不了扫码本身
// （导出里没有广告佣金、库存、七天趋势）。唯一比 Excel 强的是记住你的判断。

let pickerRows = [];
// 记住上次选的文件，这样改门槛就能直接重算，不用再拖一次文件。
// (第一版没做，测试时发现改了门槛数字没反应——用户只会以为功能坏了)
let pickerFile = null;
// 记住这次筛选的元信息(原表多少条、筛掉了什么、文件名)。标记否决后要重绘表格，
// 不留着的话标题会变成"原表 10 条""来自当前结果"，把真实来源丢了。
let pickerMeta = null;

async function screenFile(file) {
  const errEl = document.getElementById('p-error');
  const resEl = document.getElementById('p-result');
  errEl.classList.add('hidden');
  if (!file) return;
  if (!/\.xlsx$/i.test(file.name)) {
    errEl.textContent = `只支持 .xlsx 文件，你选的是「${file.name}」。fastmoss 导出时选 Excel 格式。`;
    errEl.classList.remove('hidden');
    return;
  }
  resEl.innerHTML = '<div class="muted" style="padding:16px 0;">正在读取…</div>';
  try {
    pickerFile = file;
    const buf = await file.arrayBuffer();
    // 大文件直接 btoa(String.fromCharCode(...)) 会爆栈，分块转
    let binary = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    const data = await api('POST', '/api/products/screen', {
      fileBase64: btoa(binary),
      minCommission: Number(document.getElementById('p-min-commission').value),
      minShopSales: Number(document.getElementById('p-min-shopsales').value),
      requireCommission: document.getElementById('p-require-commission').checked,
    });
    pickerRows = data.passed;
    pickerMeta = { total: data.total, reasons: data.reasons, missingFields: data.missingFields, fileName: file.name };
    renderPickerResult(data, file.name);
  } catch (err) {
    resEl.innerHTML = '';
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

function renderPickerResult(data, fileName) {
  const r = data.reasons;
  const cut = [
    r.noCommission ? `没有佣金数据 ${r.noCommission} 条` : '',
    r.lowCommission ? `佣金不达标 ${r.lowCommission} 条` : '',
    r.smallShop ? `店铺太小 ${r.smallShop} 条` : '',
    r.offShelf ? `已下架 ${r.offShelf} 条` : '',
  ].filter(Boolean).join('、');

  const rows = data.passed.map((p, i) => {
    const judged = p.verdict === 'rejected'
      ? `<span class="tag" style="background:var(--red-bg);color:var(--red);border-color:transparent;">${p.verdictAt} 否决过${p.verdictNote ? '：' + escapeHtml(p.verdictNote) : ''}</span>`
      : p.verdict === 'picked'
        ? `<span class="tag" style="background:var(--green-bg);color:var(--green);border-color:transparent;">${p.verdictAt} 已选用</span>`
        : '';
    return `
      <tr data-name="${escapeAttr(p.name)}" ${p.verdict === 'rejected' ? 'class="dimmed"' : ''}>
        <td class="num">${p.rank ?? '-'}</td>
        <td class="num strong">${p.commission ?? '-'}%</td>
        <td class="num">${p.sales != null ? p.sales.toLocaleString() : '-'}</td>
        <td class="num">${p.avgPrice != null ? 'Rp' + p.avgPrice.toLocaleString() : '-'}</td>
        <td class="num">${p.shopSales != null ? p.shopSales.toLocaleString() : '-'}</td>
        <td>${escapeHtml(p.listedAt)}</td>
        <td>${escapeHtml(p.name)}<br><span class="muted">${escapeHtml(p.shop)} · ${escapeHtml(p.category)}</span> ${judged}</td>
        <td class="acts">
          <button data-pv="rejected" data-i="${i}">否决</button>
          <button data-pv="picked" data-i="${i}">选用</button>
          ${p.verdict ? `<button data-pv="" data-i="${i}">撤销</button>` : ''}
        </td>
      </tr>`;
  }).join('');

  document.getElementById('p-result').innerHTML = `
    <div class="group">
      <h3>候选 ${data.passed.length} 条（原表 ${data.total} 条）</h3>
      <div class="hint" style="margin-bottom:10px;">
        来自「${escapeHtml(fileName)}」。${cut ? '筛掉了：' + cut + '。' : ''}
        <br>这 ${data.passed.length} 条还要扫码确认 <b>${data.missingFields.join(' / ')}</b>，导出里没有这些。
      </div>
      ${data.passed.length ? `
      <div class="tablewrap">
        <table class="ptable">
          <thead><tr>
            <th>榜</th><th>佣金</th><th>销量</th><th>客单价</th><th>店铺销量</th><th>上架</th><th>商品</th><th></th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>` : '<div class="muted">没有商品通过筛选，把上面的门槛调低一点再试。</div>'}
    </div>`;
}

document.getElementById('p-file').addEventListener('change', (e) => screenFile(e.target.files[0]));

// 门槛一改就用刚才那份文件重算，边调边看剩几条
for (const id of ['p-min-commission', 'p-min-shopsales', 'p-require-commission']) {
  document.getElementById(id).addEventListener('change', () => {
    if (pickerFile) screenFile(pickerFile);
  });
}

const dropZone = document.getElementById('p-drop');
['dragenter', 'dragover'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
  e.preventDefault();
  dropZone.classList.add('over');
}));
['dragleave', 'drop'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
  e.preventDefault();
  dropZone.classList.remove('over');
}));
dropZone.addEventListener('drop', (e) => screenFile(e.dataTransfer.files[0]));

// 否决/选用：存到服务端，下次导入同一个品会直接标出来
document.getElementById('p-result').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-pv]');
  if (!btn) return;
  const row = pickerRows[Number(btn.dataset.i)];
  if (!row) return;
  const verdict = btn.dataset.pv;
  let note = '';
  if (verdict === 'rejected') {
    note = prompt(`否决「${row.name.slice(0, 30)}…」\n\n为什么？（可留空，写了下次能看到）\n比如：库存只有200 / 广告佣金才1%`, '') ?? '';
  }
  try {
    await api('POST', '/api/products/verdicts', { name: row.name, verdict, note });
    row.verdict = verdict;
    row.verdictNote = note;
    row.verdictAt = new Date().toISOString().slice(0, 10);
    renderPickerResult({ ...pickerMeta, passed: pickerRows }, pickerMeta.fileName);
  } catch (err) {
    alert(err.message);
  }
});
