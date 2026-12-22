import { t, setLang, initI18n, currentLang } from './i18n.js?v=2.8';
import {
  escapeHtml,
  safeHttpUrl,
  renderSafeHtml,
  sanitizeSvgElement,
  parseBooleanParam,
  validatePortInput,
  redactSecretParams,
  maskSecretParams,
  formatJsonHtml,
} from './sanitize.js?v=2.8';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const UNSAFE_PARAM_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

const state = {
  apps: [],
  appStatus: {}, // Map of appId -> boolean | null (port alive status)
  latestActivity: {}, // Map of appId -> latest log entry | null
  searchQuery: '',
  system: { daemon: false, startup: false, pm2Installed: false },
  loading: true,
  pollTimer: null,
};

function closeTransientMenus({ exceptDropdown = null, keepPopover = false } = {}) {
  document.querySelectorAll('.card-dropdown-menu').forEach((m) => {
    if (m !== exceptDropdown) m.classList.add('hidden');
  });
  document.querySelectorAll('.more-trigger-btn[aria-expanded="true"]').forEach((btn) => {
    const wrap = btn.closest('.card-more-wrap');
    if (!exceptDropdown || !wrap?.contains(exceptDropdown)) {
      btn.setAttribute('aria-expanded', 'false');
    }
  });
  document.querySelectorAll('.card.menu-open').forEach((card) => {
    if (!exceptDropdown || !card.contains(exceptDropdown)) {
      card.classList.remove('menu-open');
    }
  });
  if (!keepPopover) {
    const pop = $('#enginePopover');
    pop?.classList.add('hidden');
    pop?.setAttribute('aria-hidden', 'true');
    $('#engineBtn')?.setAttribute('aria-expanded', 'false');
  }
}

function setBackgroundInert(isInert) {
  const topbar = $('header.topbar');
  const main = $('main.container');
  const dock = $('#dockPanel');
  if (topbar) topbar.inert = isInert;
  if (main) main.inert = isInert;
  if (dock && !dock.classList.contains('collapsed')) {
    dock.inert = isInert;
  }
}

function syncBackgroundInert() {
  const topModalOpen = Boolean(
    !$('#confirmModal')?.classList.contains('hidden') ||
    !$('#paramModal')?.classList.contains('hidden') ||
    !$('#aiModal')?.classList.contains('hidden')
  );
  const modalOpen = Boolean(drawerCleanup || topModalOpen);
  setBackgroundInert(modalOpen);
  const drawer = $('#drawer');
  if (drawer) {
    drawer.inert = Boolean(!drawerCleanup || topModalOpen);
  }
  const pop = $('#enginePopover');
  if (pop) {
    pop.inert = modalOpen;
  }
}

function trapFocusInContainer(container, e) {
  if (e.key !== 'Tab' || !container) return;
  const focusables = Array.from(
    container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!container.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

let elapsedTickerId = null;
function updateAllElapsedTimers() {
  if (typeof document === 'undefined' || document.hidden) return;
  const timers = document.querySelectorAll('.btn-trigger.is-running .elapsed-timer[data-started-at]');
  if (timers.length === 0) {
    clearInterval(elapsedTickerId);
    elapsedTickerId = null;
    return;
  }
  const now = Date.now();
  timers.forEach((el) => {
    const startTs = Number(el.dataset.startedAt);
    if (Number.isFinite(startTs) && startTs > 0) {
      el.textContent = `${Math.max(0, (now - startTs) / 1000).toFixed(1)}s`;
    }
  });
}

function ensureElapsedTicker() {
  updateAllElapsedTimers();
  if (!elapsedTickerId && document.querySelector('.btn-trigger.is-running .elapsed-timer[data-started-at]')) {
    elapsedTickerId = setInterval(updateAllElapsedTimers, 500);
  }
}

function makeKeyboardActivatable(el, handler) {
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  el.addEventListener('keydown', (e) => {
    if (e.target !== el && e.target.closest('button, a, input, select, textarea')) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handler(e);
    }
  });
}

initI18n();

/* ==========================================================================
   API Client & Utilities
   ========================================================================== */

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error ?? `${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function toast(msg, { error = false } = {}) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', error);
  el.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add('hidden'), 4000);
}

async function copyText(text, successMsg) {
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast(successMsg || t('copied'));
      return;
    }
  } catch {}

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(ta);
    if (successful) {
      toast(successMsg || t('copied'));
      return;
    }
  } catch {}

  toast(t('copyFailed'), { error: true });
}

function formatDateTime(timestamp) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${m}-${day} ${h}:${min}:${s}`;
}

function formatRelativeDir(dir) {
  if (!dir) return '';
  return dir.replace(/^\/Users\/[^/]+/, '~');
}

/* ==========================================================================
   Data Fetching & Polling
   ========================================================================== */

const pendingActivityFetches = new Set();
async function fetchLatestActivity(appId) {
  if (pendingActivityFetches.has(appId)) return;
  pendingActivityFetches.add(appId);
  try {
    const res = await api(`/api/apps/${encodeURIComponent(appId)}/logs?limit=1`);
    const latest = res.entries?.[0] ?? null;
    state.latestActivity[appId] = latest;
    updateCardActivityStripDOM(appId, latest);
  } catch {
  } finally {
    pendingActivityFetches.delete(appId);
  }
}

function updateCardActivityStripDOM(appId, latest) {
  const card = document.querySelector(`.card[data-app-id="${CSS.escape(appId)}"]`);
  if (!card) return;
  const tag = card.querySelector('.activity-tag');
  const time = card.querySelector('.activity-time');
  const text = card.querySelector('.activity-text');
  if (!tag || !time || !text) return;

  if (!latest) {
    tag.className = 'activity-tag hidden';
    tag.textContent = '';
    time.textContent = '';
    text.textContent = t('noHistory');
    return;
  }
  if (latest.killed) {
    tag.className = 'activity-tag fail';
    tag.textContent = t('killed');
  } else if (latest.success || (latest.exitCode === 0 && latest.success !== false)) {
    tag.className = 'activity-tag ok';
    tag.textContent = '✓ 0';
  } else {
    tag.className = 'activity-tag fail';
    tag.textContent = `✗ ${latest.exitCode ?? 1}`;
  }
  time.textContent = formatDateTime(latest.startedAt);
  text.textContent = `${latest.label || ''}: ${latest.summary || t('doneStatus')}`;
}

let loadAppsGen = 0;
async function loadApps() {
  const myGen = ++loadAppsGen;
  try {
    const apps = await api('/api/apps');
    if (myGen !== loadAppsGen) return;
    state.apps = apps;
    const validIds = new Set(state.apps.map((a) => a.id));
    for (const id of Object.keys(state.appStatus)) {
      if (!validIds.has(id)) delete state.appStatus[id];
    }
    for (const id of Object.keys(state.latestActivity)) {
      if (!validIds.has(id)) delete state.latestActivity[id];
    }
    state.loading = false;
    render();
    updateGlobalStats();
    probeAllAppsStatus().then(updateGlobalStats);
    Promise.allSettled(state.apps.map((a) => fetchLatestActivity(a.id)));
  } catch (err) {
    if (myGen !== loadAppsGen) return;
    state.loading = false;
    toast(t('requestFailed') + err.message, { error: true });
  }
}

async function loadSystem() {
  try {
    const sys = await api('/api/system/status');
    state.system = sys;
    updateEngineHubUI();
  } catch (err) {
    console.warn('system status unavailable:', err.message);
  }
}

let bgRefreshPromise = null;
async function refreshAppStatusBackground() {
  if (document.hidden) return;
  if (bgRefreshPromise) return bgRefreshPromise;
  bgRefreshPromise = (async () => {
    try {
      await probeAllAppsStatus();
      await syncRunningButtonsStatus();
      updateGlobalStats();
    } finally {
      bgRefreshPromise = null;
    }
  })();
  return bgRefreshPromise;
}

/** 兜底自愈：同步所有处于 running 状态的按钮及托管服务真实后端状态 */
async function syncRunningButtonsStatus() {
  const buttonsToSync = [];
  for (const app of state.apps) {
    for (const b of (app.buttons || [])) {
      if (b.state === 'running' || b.type === 'managed') {
        buttonsToSync.push({ app, button: b });
      }
    }
  }
  if (buttonsToSync.length === 0) return;

  let changed = false;
  await Promise.allSettled(
    buttonsToSync.map(async ({ app, button }) => {
      try {
        const res = await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/status`);
        if (res.state !== button.state) {
          button.state = res.state;
          button.startedAt = res.state === 'running' ? (res.startedAt || Date.now()) : null;
          changed = true;
          if (res.state === 'idle' && button.type === 'exec') {
            const runKey = `${app.id}/${button.id}`;
            if (activeRunStreams.has(runKey)) {
              try { activeRunStreams.get(runKey).close(); } catch {}
              activeRunStreams.delete(runKey);
            }
            const liveItem = activeLiveItems.get(runKey);
            if (liveItem) {
              liveItem.running = false;
              liveItem.exitCode = res.lastResult?.exitCode ?? null;
              liveItem.success = res.lastResult?.success ?? false;
              liveItem.killed = res.lastResult?.killed ?? false;
              if (!liveItem.output) {
                try {
                  const logRes = await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/logs?limit=1`);
                  const full = logRes.entries?.[0];
                  if (full?.output) liveItem.output = String(full.output).slice(-MAX_LIVE_OUTPUT);
                } catch {}
              }
              activeLiveItems.delete(runKey);
              if (dockState.appId === app.id) {
                renderDockHistoryList();
                if (dockState.selectedId === liveItem.id) renderDockOutput();
              }
            }
            fetchLatestActivity(app.id);
          }
        }
      } catch {}
    })
  );
  if (changed) {
    updateCardsTelemetry();
  }
}

/** 探活所有配置了端口的项目（TCP 真实探活，优先走批量接口） */
async function probeAllAppsStatus() {
  const targets = state.apps.filter((a) => a.port);
  for (const app of state.apps) {
    if (!app.port && app.id in state.appStatus) {
      delete state.appStatus[app.id];
    }
  }
  if (targets.length === 0) return;
  try {
    const res = await api('/api/apps/status');
    if (res && res.statuses) {
      for (const [appId, online] of Object.entries(res.statuses)) {
        state.appStatus[appId] = online;
        updateAppProbeUI(appId, online);
      }
      return;
    }
  } catch {}
  await Promise.allSettled(
    targets.map(async (app) => {
      try {
        const res = await api(`/api/apps/${encodeURIComponent(app.id)}/status`);
        state.appStatus[app.id] = res.online;
        updateAppProbeUI(app.id, res.online);
      } catch {
        // 静默失败，下次轮询重试
      }
    })
  );
}

function updateAppProbeUI(appId, online) {
  const chips = document.querySelectorAll(`.status-chip[data-probe-id="${CSS.escape(appId)}"]`);
  if (chips.length === 0) return;
  const isOnline = online === true;
  const isOffline = online === false;

  chips.forEach((chip) => {
    const ping = chip.querySelector('.status-ping');
    const text = chip.querySelector('.status-state-text');
    chip.classList.toggle('is-online', isOnline);
    chip.classList.toggle('is-offline', isOffline);

    if (ping) {
      ping.className = `status-ping ${isOnline ? 'online' : isOffline ? 'offline' : 'unknown'}`;
    }
    if (text) {
      text.className = `status-state-text ${isOnline ? 'online' : 'offline'}`;
      text.textContent = isOnline ? t('online') : t('offline');
    }
  });
}

function updateGlobalStats() {
  const totalApps = state.apps.length;
  let onlineServices = 0;

  for (const app of state.apps) {
    if (state.appStatus[app.id] === true) {
      onlineServices++;
    }
  }

  const statsEl = $('#globalStatsText');
  if (statsEl) {
    const onlinePart = onlineServices > 0 ? ` · ${onlineServices} ${t('onlineServices')}` : '';
    statsEl.textContent = `${totalApps} ${t('totalApps')}${onlinePart}`;
  }
}

function updateEngineHubUI() {
  const { daemon, startup, supported = true, pm2Installed } = state.system;
  const engineDot = $('#engineDot');
  const engineText = $('#engineStatusText');
  const daemonSwitch = $('#daemonSwitch');
  const startupSwitch = $('#startupSwitch');
  const pm2Diag = $('#pm2DiagStatus');

  if (daemonSwitch) {
    daemonSwitch.disabled = !supported;
    daemonSwitch.checked = Boolean(daemon);
  }
  if (startupSwitch) {
    startupSwitch.disabled = !supported;
    startupSwitch.checked = Boolean(startup);
  }

  if (pm2Diag) {
    pm2Diag.textContent = pm2Installed ? t('pm2Ready') : t('pm2NotInstalled');
    pm2Diag.style.color = pm2Installed ? 'var(--ok)' : 'var(--muted)';
  }

  if (!supported) {
    if (engineDot) engineDot.className = 'engine-indicator warning';
    if (engineText) engineText.textContent = t('engineMissing');
    return;
  }

  if (daemon) {
    if (engineDot) engineDot.className = 'engine-indicator online';
    if (engineText) engineText.textContent = t('engineRunning');
  } else {
    if (engineDot) engineDot.className = 'engine-indicator standalone';
    if (engineText) engineText.textContent = t('engineStandalone');
  }
}

/* ==========================================================================
   Incremental Card Telemetry Update
   ========================================================================== */

function updateCardsTelemetry() {
  for (const app of state.apps) {
    const card = document.querySelector(`.card[data-app-id="${CSS.escape(app.id)}"]`);
    if (!card) continue;

    // Update buttons safely preserving parameterized classes and click behavior via button.state
    const tiles = card.querySelectorAll('.action-tile');
    app.buttons.forEach((button, idx) => {
      const tile = tiles[idx];
      if (!tile) return;
      const isRunning = button.state === 'running';
      const hasParams = Array.isArray(button.params) && button.params.length > 0;

      tile.classList.toggle('is-running', isRunning);
      const dot = tile.querySelector('.tile-status-dot');
      if (dot) {
        dot.className = `tile-status-dot ${isRunning ? 'running' : 'idle'}`;
      }

      const triggerBtn = tile.querySelector('.btn-trigger');
      if (triggerBtn) {
        triggerBtn.className = `btn-trigger ${isRunning ? 'is-running' : ''} ${hasParams ? 'has-params' : ''}`.trim();
        if (isRunning && !triggerBtn.querySelector('.elapsed-timer')) {
          triggerBtn.title = t('cancelRun');
          const startTs = button.startedAt || Date.now();
          triggerBtn.innerHTML = `
            <span class="live-progress-fill"></span>
            <span class="btn-label-wrap default-label"><span>⏳</span> <span class="elapsed-timer" data-started-at="${startTs}">0.0s</span></span>
            <span class="btn-label-wrap hover-stop"><span>⏹</span> <span>${escapeHtml(t('stop'))}</span></span>
          `;
          ensureElapsedTicker();
        } else if (!isRunning) {
          triggerBtn.title = hasParams ? `${button.label} (${t('hasParamsBadge')})` : '';
          triggerBtn.innerHTML = `<span>▶</span> <span>${escapeHtml(t('run'))}</span>`;
        }
      }
    });
  }
}

/* ==========================================================================
   Main Render Function
   ========================================================================== */

function getFilteredApps() {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return state.apps;
  return state.apps.filter((app) => {
    if (app.name?.toLowerCase().includes(q)) return true;
    if (app.id?.toLowerCase().includes(q)) return true;
    if (app.description?.toLowerCase().includes(q)) return true;
    if (app.dir?.toLowerCase().includes(q)) return true;
    if (String(app.port || '').includes(q)) return true;
    if (app.url?.toLowerCase().includes(q)) return true;
    return app.buttons?.some((b) => b.label?.toLowerCase().includes(q) || b.command?.toLowerCase().includes(q));
  });
}

function render() {
  const list = $('#appList');
  const empty = $('#emptyState');
  const noSearch = $('#noSearchResults');
  list.innerHTML = '';

  if (state.loading) {
    empty.classList.add('hidden');
    noSearch.classList.add('hidden');
    list.innerHTML = `
      <div class="skeleton-card">
        <div class="skeleton-bar" style="width: 35%;"></div>
        <div class="skeleton-bar" style="width: 60%;"></div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px;">
          <div class="skeleton-bar" style="height: 48px;"></div>
          <div class="skeleton-bar" style="height: 48px;"></div>
        </div>
      </div>
      <div class="skeleton-card">
        <div class="skeleton-bar" style="width: 25%;"></div>
        <div class="skeleton-bar" style="width: 50%;"></div>
      </div>
    `;
    return;
  }

  if (state.apps.length === 0) {
    empty.classList.remove('hidden');
    noSearch.classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');

  const filtered = getFilteredApps();
  if (filtered.length === 0) {
    noSearch.classList.remove('hidden');
    return;
  }
  noSearch.classList.add('hidden');

  for (const app of filtered) {
    list.appendChild(createAppCard(app));
  }
}

/* ==========================================================================
   Card Component Builder
   ========================================================================== */

function createAppCard(app) {
  const card = document.createElement('section');
  const isFocused = dockState.appId === app.id && document.body.classList.contains('dock-open');
  card.className = `card ${app.pinned ? 'is-pinned' : ''} ${isFocused ? 'dock-focused' : ''}`;
  card.dataset.appId = app.id;

  // 1. Card Header
  const head = document.createElement('div');
  head.className = 'card-head';

  const info = document.createElement('div');
  info.className = 'card-main-info';

  const titleRow = document.createElement('div');
  titleRow.className = 'card-title-row';

  const name = document.createElement('h2');
  name.className = 'card-name';
  name.textContent = app.name;

  const idBadge = document.createElement('span');
  idBadge.className = 'card-id-badge';
  idBadge.textContent = app.id;
  idBadge.title = t('copyAppId');
  const copyIdHandler = () => copyText(app.id, `${t('copied')}: ${app.id}`);
  idBadge.addEventListener('click', copyIdHandler);
  makeKeyboardActivatable(idBadge, copyIdHandler);

  titleRow.append(name, idBadge);

  if (app.pinned) {
    const pinBadge = document.createElement('span');
    pinBadge.className = 'pinned-badge';
    pinBadge.title = t('pinned');
    pinBadge.innerHTML = `
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"></line><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"></path></svg>
      <span>${escapeHtml(t('pinned'))}</span>
    `;
    titleRow.appendChild(pinBadge);
  }

  info.appendChild(titleRow);

  if (app.description) {
    const desc = document.createElement('p');
    desc.className = 'card-desc';
    desc.textContent = app.description;
    info.appendChild(desc);
  }

  // Meta Chips: URL (with live status if port configured), Dir
  const chips = document.createElement('div');
  chips.className = 'card-meta-chips';

  const online = state.appStatus[app.id];
  const isOnline = online === true;
  const isOffline = online === false;
  const safeUrl = safeHttpUrl(app.url);

  if (safeUrl) {
    const chip = document.createElement('span');
    const a = document.createElement('a');
    a.href = safeUrl;
    a.target = '_blank';
    a.rel = 'noreferrer';
    const urlLabel = document.createElement('span');
    urlLabel.textContent = safeUrl.replace(/^https?:\/\//, '');
    const extIcon = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;

    if (app.port) {
      chip.className = `meta-chip status-chip ${isOnline ? 'is-online' : isOffline ? 'is-offline' : ''}`;
      chip.dataset.probeId = app.id;
      const ping = document.createElement('span');
      ping.className = `status-ping ${isOnline ? 'online' : isOffline ? 'offline' : 'unknown'}`;
      const stText = document.createElement('span');
      stText.className = `status-state-text ${isOnline ? 'online' : 'offline'}`;
      stText.textContent = isOnline ? t('online') : t('offline');
      a.append(urlLabel);
      a.insertAdjacentHTML('beforeend', extIcon);
      chip.append(ping, stText, a);
    } else {
      chip.className = 'meta-chip';
      a.insertAdjacentHTML('afterbegin', extIcon);
      a.append(urlLabel);
      chip.appendChild(a);
    }
    chips.appendChild(chip);
  }

  // Only show separate port badge if no URL is configured or URL doesn't contain this port
  if (app.port && (!safeUrl || !safeUrl.includes(String(app.port)))) {
    const portChip = document.createElement('span');
    portChip.className = `meta-chip status-chip clickable ${isOnline ? 'is-online' : isOffline ? 'is-offline' : ''}`;
    portChip.dataset.probeId = app.id;
    portChip.title = t('copyPort');
    const ping = document.createElement('span');
    ping.className = `status-ping ${isOnline ? 'online' : isOffline ? 'offline' : 'unknown'}`;
    const stText = document.createElement('span');
    stText.className = `status-state-text ${isOnline ? 'online' : 'offline'}`;
    stText.textContent = isOnline ? t('online') : t('offline');
    const portVal = document.createElement('span');
    portVal.textContent = `:${app.port}`;
    portChip.append(ping, stText, portVal);
    const copyPortHandler = () => copyText(String(app.port), `${t('copied')} :${app.port}`);
    portChip.addEventListener('click', copyPortHandler);
    makeKeyboardActivatable(portChip, copyPortHandler);
    chips.appendChild(portChip);
  }

  if (app.dir) {
    const dirChip = document.createElement('span');
    dirChip.className = 'meta-chip clickable';
    dirChip.title = `${t('copyDir')}: ${app.dir}`;
    dirChip.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
    const dirSpan = document.createElement('span');
    dirSpan.textContent = formatRelativeDir(app.dir);
    dirChip.appendChild(dirSpan);
    const copyDirHandler = () => copyText(app.dir, `${t('copied')}: ${app.dir}`);
    dirChip.addEventListener('click', copyDirHandler);
    makeKeyboardActivatable(dirChip, copyDirHandler);
    chips.appendChild(dirChip);
  }

  info.appendChild(chips);

  // Actions on right: Pin, Terminal, + Button, More Menu (⋯)
  const actions = document.createElement('div');
  actions.className = 'card-actions';

  // 1. Pin
  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = `icon-btn pin-btn ${app.pinned ? 'active' : ''}`;
  pinBtn.dataset.tooltip = app.pinned ? t('unpin') : t('pin');
  pinBtn.setAttribute('aria-label', pinBtn.dataset.tooltip);
  pinBtn.innerHTML = `
    <svg class="pin-svg" width="13" height="13" viewBox="0 0 24 24" fill="${app.pinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="12" y1="17" x2="12" y2="22"></line>
      <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"></path>
    </svg>
  `;
  pinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    togglePinApp(app);
  });

  // 2. Terminal
  const termBtn = document.createElement('button');
  termBtn.type = 'button';
  termBtn.className = 'icon-btn term-btn';
  const termPath = app.dir ? formatRelativeDir(app.dir) : '';
  termBtn.dataset.tooltip = termPath ? `${t('openTerminal')}: ${termPath}` : t('openTerminal');
  termBtn.dataset.tooltipPos = 'left';
  termBtn.setAttribute('aria-label', termBtn.dataset.tooltip);
  termBtn.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <polyline class="term-prompt" points="4 17 10 11 4 5"></polyline>
      <line x1="12" y1="19" x2="20" y2="19"></line>
    </svg>
  `;
  termBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    openAppTerminal(app);
  });

  // 3. Add Button
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'compact-add-btn';
  addBtn.dataset.tooltip = t('addButton');
  addBtn.innerHTML = `
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
    <span>${escapeHtml(t('addButton'))}</span>
  `;
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    openButtonForm(app, null);
  });

  // 4. More Menu (⋯)
  const moreWrap = document.createElement('div');
  moreWrap.className = 'card-more-wrap';

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'icon-btn more-trigger-btn';
  moreBtn.dataset.tooltip = t('more');
  moreBtn.dataset.tooltipPos = 'left';
  moreBtn.setAttribute('aria-label', t('more'));
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>
  `;

  const dropdown = document.createElement('div');
  dropdown.className = 'card-dropdown-menu hidden';

  const editItem = document.createElement('button');
  editItem.className = 'dropdown-item';
  editItem.innerHTML = `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
    <span>${escapeHtml(t('edit'))}</span>
  `;
  editItem.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    openAppForm(app, { returnFocusEl: moreBtn });
  });

  const delItem = document.createElement('button');
  delItem.className = 'dropdown-item danger';
  delItem.innerHTML = `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
    <span>${escapeHtml(t('delete'))}</span>
  `;
  delItem.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    deleteApp(app);
  });

  dropdown.append(editItem, delItem);

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus({ exceptDropdown: dropdown });
    const isNowOpen = !dropdown.classList.contains('hidden');
    dropdown.classList.toggle('hidden', isNowOpen);
    card.classList.toggle('menu-open', !isNowOpen);
    moreBtn.setAttribute('aria-expanded', String(!isNowOpen));
  });

  moreWrap.append(moreBtn, dropdown);

  actions.append(pinBtn, termBtn, addBtn, moreWrap);
  head.append(info, actions);
  card.appendChild(head);

  // 2. Action Tiles Section
  const btnSec = document.createElement('div');
  btnSec.className = 'card-buttons-section';

  const grid = document.createElement('div');
  grid.className = 'buttons-grid';

  for (const button of app.buttons) {
    grid.appendChild(createActionTile(app, button));
  }

  if (app.buttons.length === 0) {
    const addPrompt = document.createElement('button');
    addPrompt.className = 'add-tile-btn';
    addPrompt.textContent = `+ ${t('addButton')}`;
    addPrompt.addEventListener('click', () => openButtonForm(app, null));
    grid.appendChild(addPrompt);
  }

  btnSec.appendChild(grid);
  card.appendChild(btnSec);

  // 3. Activity Strip (Bottom)
  const strip = createCardActivityStrip(app);
  card.appendChild(strip);

  return card;
}

/* ==========================================================================
   Action Tile Builder
   ========================================================================== */

function createActionTile(app, button) {
  const tile = document.createElement('div');
  const isRunning = button.state === 'running';
  tile.className = `action-tile ${isRunning ? 'is-running' : ''}`;
  tile.dataset.buttonId = button.id;

  const hasParams = Array.isArray(button.params) && button.params.length > 0;
  if (hasParams) {
    tile.classList.add('is-parameterized');
  }

  const handleTileActivate = () => {
    if (button.state === 'running') {
      showDockForApp(app.id);
      return;
    }
    if (hasParams) {
      openParamModal(app, button);
    } else {
      runButton(app, button);
    }
  };
  tile.addEventListener('click', handleTileActivate);
  makeKeyboardActivatable(tile, handleTileActivate);

  const left = document.createElement('div');
  left.className = 'tile-left';

  const dot = document.createElement('span');
  dot.className = `tile-status-dot ${isRunning ? 'running' : 'idle'}`;
  left.appendChild(dot);

  const info = document.createElement('div');
  info.className = 'tile-info';

  const head = document.createElement('div');
  head.className = 'tile-head';

  const label = document.createElement('span');
  label.className = 'tile-label';
  label.textContent = button.label;
  label.title = button.label;

  const tag = document.createElement('span');
  tag.className = `type-tag ${button.type === 'managed' ? 'managed' : 'exec'}`;
  tag.textContent = button.type === 'managed' ? 'pm2' : 'exec';

  const format = button.outputFormat || 'text';
  const fmtTag = document.createElement('span');
  fmtTag.className = `format-badge format-${format}`;
  fmtTag.textContent = format === 'json' ? '{} JSON' : (format === 'markdown' ? '📋 MD' : '📄 LOG');

  head.appendChild(label);
  info.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'tile-meta';
  meta.append(tag, fmtTag);

  if (button.command) {
    const cmd = document.createElement('span');
    cmd.className = 'tile-command';
    cmd.textContent = button.command;
    cmd.title = `${t('copyCommand')}: ${button.command}`;
    cmd.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTransientMenus();
      copyText(button.command, `${t('copied')}: ${button.command}`);
    });
    meta.appendChild(cmd);
  }
  info.appendChild(meta);

  left.appendChild(info);
  tile.appendChild(left);

  // Controls (Trigger + Edit)
  const controls = document.createElement('div');
  controls.className = 'tile-controls';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = `btn-trigger ${isRunning ? 'is-running' : ''} ${hasParams ? 'has-params' : ''}`;
  if (hasParams && !isRunning) {
    trigger.title = `${button.label} (${t('hasParamsBadge')})`;
  }
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTransientMenus();
    if (button.state === 'running') {
      cancelRun(app, button);
    } else if (hasParams) {
      openParamModal(app, button);
    } else {
      runButton(app, button);
    }
  });

  if (isRunning) {
    const startTs = button.startedAt || Date.now();
    trigger.title = t('cancelRun');
    trigger.innerHTML = `
      <span class="live-progress-fill"></span>
      <span class="btn-label-wrap default-label"><span>⏳</span> <span class="elapsed-timer" data-started-at="${startTs}">0.0s</span></span>
      <span class="btn-label-wrap hover-stop"><span>⏹</span> <span>${escapeHtml(t('stop'))}</span></span>
    `;
    ensureElapsedTicker();
  } else {
    trigger.innerHTML = `<span>▶</span> <span>${escapeHtml(t('run'))}</span>`;
  }

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'btn-tile-edit';
  edit.title = t('editButton');
  edit.setAttribute('aria-label', t('editButton'));
  edit.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;
  edit.addEventListener('click', (e) => {
    e.stopPropagation();
    openButtonForm(app, button);
  });

  controls.append(trigger, edit);
  tile.appendChild(controls);

  return tile;
}

/* ==========================================================================
   Activity Strip & Tray Builders
   ========================================================================== */

function createCardActivityStrip(app) {
  const strip = document.createElement('div');
  strip.className = 'card-activity-strip';

  const summary = document.createElement('div');
  summary.className = 'activity-summary';
  summary.style.cursor = 'pointer';

  const tag = document.createElement('span');
  tag.className = 'activity-tag hidden';

  const time = document.createElement('span');
  time.className = 'activity-time';

  const text = document.createElement('span');
  text.className = 'activity-text';
  text.textContent = t('noHistory');

  const cachedLatest = state.latestActivity[app.id];
  if (cachedLatest) {
    if (cachedLatest.killed) {
      tag.className = 'activity-tag fail';
      tag.textContent = t('killed');
    } else if (cachedLatest.success || (cachedLatest.exitCode === 0 && cachedLatest.success !== false)) {
      tag.className = 'activity-tag ok';
      tag.textContent = '✓ 0';
    } else {
      tag.className = 'activity-tag fail';
      tag.textContent = `✗ ${cachedLatest.exitCode ?? 1}`;
    }
    time.textContent = formatDateTime(cachedLatest.startedAt);
    text.textContent = `${cachedLatest.label || ''}: ${cachedLatest.summary || t('doneStatus')}`;
  }

  summary.append(tag, time, text);
  strip.appendChild(summary);

  const openDockHandler = () => {
    const latest = state.latestActivity[app.id];
    showDockForApp(app.id, latest?.id);
  };
  summary.addEventListener('click', openDockHandler);
  makeKeyboardActivatable(summary, openDockHandler);

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.alignItems = 'center';
  actions.style.gap = '6px';

  const viewOutBtn = document.createElement('button');
  viewOutBtn.type = 'button';
  viewOutBtn.className = 'activity-btn';
  viewOutBtn.innerHTML = `<span>${escapeHtml(t('viewOutput'))} ↗</span>`;
  viewOutBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDockHandler();
  });

  actions.append(viewOutBtn);
  strip.appendChild(actions);

  if (!(app.id in state.latestActivity) && !pendingActivityFetches.has(app.id)) {
    fetchLatestActivity(app.id);
  }

  return strip;
}

/* ==========================================================================
   Output Formatter & Ansi Parser
   ========================================================================== */

function parseAnsi(text) {
  if (!text) return '';
  const colors = {
    30: 'ansi-black', 31: 'ansi-red', 32: 'ansi-green', 33: 'ansi-yellow',
    34: 'ansi-blue', 35: 'ansi-magenta', 36: 'ansi-cyan', 37: 'ansi-white',
    90: 'ansi-bright-black', 91: 'ansi-bright-red', 92: 'ansi-bright-green',
    93: 'ansi-bright-yellow', 94: 'ansi-bright-blue', 95: 'ansi-bright-magenta',
    96: 'ansi-bright-cyan', 97: 'ansi-bright-white',
  };
  
  const parts = text.split(/\x1b\[([0-9;]+)m/);
  let html = '';
  let currentClass = '';
  let isBold = false;

  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const codes = parts[i].split(';');
      for (const code of codes) {
        const c = parseInt(code, 10);
        if (c === 0) {
          currentClass = '';
          isBold = false;
        } else if (c === 1) {
          isBold = true;
        } else if (colors[c]) {
          currentClass = colors[c];
        }
      }
    } else {
      const escaped = escapeHtml(parts[i]);
      if (currentClass || isBold) {
        const classes = [currentClass, isBold ? 'ansi-bold' : ''].filter(Boolean).join(' ');
        html += `<span class="${classes}">${escaped}</span>`;
      } else {
        html += escaped;
      }
    }
  }
  return html;
}

function highlightLog(text) {
  if (!text) return '';
  const lines = text.split('\n');
  return lines.map((line) => {
    let lineHtml = parseAnsi(line);
    if (/\b(ERROR|SEVERE|FATAL|Exception|Error:)\b/i.test(line)) {
      return `<div class="log-line log-error">${lineHtml || '&nbsp;'}</div>`;
    }
    if (/\b(WARN|WARNING)\b/i.test(line)) {
      return `<div class="log-line log-warn">${lineHtml || '&nbsp;'}</div>`;
    }
    if (/\b(INFO)\b/.test(line)) {
      return `<div class="log-line log-info">${lineHtml || '&nbsp;'}</div>`;
    }
    if (/\b(DEBUG|TRACE)\b/.test(line)) {
      return `<div class="log-line log-debug">${lineHtml || '&nbsp;'}</div>`;
    }
    return `<div class="log-line">${lineHtml || '&nbsp;'}</div>`;
  }).join('');
}

function formatJsonTree(text) {
  if (!text) return null;
  try {
    let clean = typeof text === 'object' ? text : text;
    if (typeof clean === 'string') {
      // Strip ANSI codes
      clean = clean.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
      // If wrapped in markdown ```json ... ```, unwrap
      const matchFence = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (matchFence) clean = matchFence[1].trim();
      // If there is JSON embedded in text, try extracting substring
      if (!clean.startsWith('{') && !clean.startsWith('[')) {
        const firstBrace = clean.search(/[\{\[]/);
        const lastBrace = Math.max(clean.lastIndexOf('}'), clean.lastIndexOf(']'));
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          clean = clean.substring(firstBrace, lastBrace + 1);
        }
      }
    }
    const obj = typeof clean === 'object' ? clean : JSON.parse(clean);
    const jsonStr = JSON.stringify(obj, null, 2);
    return `<pre class="json-tree-pre">${formatJsonHtml(jsonStr)}</pre>`;
  } catch (e) {
    return null;
  }
}

let mermaidInstance = null;
let mermaidLoadPromise = null;
async function ensureMermaid() {
  try {
    if (!mermaidInstance) {
      if (window.mermaid && typeof window.mermaid.render === 'function') {
        mermaidInstance = window.mermaid;
      } else {
        if (!mermaidLoadPromise) {
          mermaidLoadPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'vendor/mermaid.min.js?v=11';
            script.onload = () => {
              const nmMermaid = window.__esbuild_esm_mermaid_nm?.mermaid;
              const candidate = window.mermaid || (nmMermaid?.render ? nmMermaid : nmMermaid?.default);
              if (candidate && typeof candidate.render === 'function') {
                mermaidInstance = candidate;
                resolve(mermaidInstance);
              } else {
                mermaidLoadPromise = null;
                reject(new Error('Mermaid API unavailable'));
              }
            };
            script.onerror = (err) => {
              mermaidLoadPromise = null;
              console.warn('Failed to load local vendor mermaid:', err);
              reject(err);
            };
            document.head.appendChild(script);
          });
        }
        await mermaidLoadPromise;
      }
    }
    if (mermaidInstance) {
      const isLight = document.documentElement.getAttribute('data-mode') === 'light';
      mermaidInstance.initialize({
        startOnLoad: false,
        theme: isLight ? 'default' : 'dark',
        securityLevel: 'strict',
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
      });
    }
    return mermaidInstance;
  } catch (e) {
    mermaidLoadPromise = null;
    console.warn('Failed to initialize local mermaid:', e);
    return null;
  }
}

let markedInstance = null;
let markedLoadPromise = null;
async function ensureMarked() {
  if (markedInstance) return markedInstance;
  if (window.marked && typeof window.marked.parse === 'function') {
    markedInstance = window.marked;
    return markedInstance;
  }
  try {
    if (!markedLoadPromise) {
      markedLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'vendor/marked.min.js?v=15.0.12';
        script.onload = () => {
          markedInstance = window.marked;
          resolve(markedInstance);
        };
        script.onerror = (err) => {
          markedLoadPromise = null;
          console.warn('Failed to load local vendor marked:', err);
          reject(err);
        };
        document.head.appendChild(script);
      });
    }
    await markedLoadPromise;
    return markedInstance;
  } catch (e) {
    console.warn('Failed to initialize local marked:', e);
    return null;
  }
}

let dockRenderGen = 0;

function stripSvgUnsafeNodes(el) {
  sanitizeSvgElement(el);
}

async function renderMarkdown(text, container, expectedGen = null) {
  const markedLib = await ensureMarked();
  if (expectedGen !== null && expectedGen !== dockRenderGen) return;

  let rawHtml = '';
  if (markedLib && typeof markedLib.parse === 'function') {
    try {
      markedLib.setOptions({
        gfm: true,
        breaks: true,
      });
    } catch {}
    rawHtml = markedLib.parse(text || '');
  } else {
    // Fallback parser if marked is unavailable (escape HTML before building tags)
    rawHtml = escapeHtml(text || '')
      .replace(/```([a-z0-9-]*)\n?([\s\S]*?)```/gim, (_, lang, body) => {
        const cls = lang ? ` class="language-${lang}"` : '';
        return `<pre><code${cls}>${body}</code></pre>`;
      })
      .replace(/^###### (.*$)/gim, '<h6>$1</h6>')
      .replace(/^##### (.*$)/gim, '<h5>$1</h5>')
      .replace(/^#### (.*$)/gim, '<h4>$1</h4>')
      .replace(/^### (.*$)/gim, '<h3>$1</h3>')
      .replace(/^## (.*$)/gim, '<h2>$1</h2>')
      .replace(/^# (.*$)/gim, '<h1>$1</h1>')
      .replace(/^(?:---|\*\*\*|___)\s*$/gim, '<hr/>')
      .replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/gim, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/`([^`]+)`/gim, '<code>$1</code>')
      .replace(/\n\n/gim, '<br/><br/>');
  }

  container.innerHTML = renderSafeHtml(rawHtml);

  const codeNodes = Array.from(container.querySelectorAll('pre > code.language-mermaid'));
  if (codeNodes.length === 0) return;

  const jobs = codeNodes.map((codeEl) => {
    const code = codeEl.textContent?.trim() || '';
    const wrapper = document.createElement('div');
    wrapper.className = 'mermaid-svg-container';
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = t('renderingDiagram');
    wrapper.appendChild(hint);
    codeEl.parentElement.replaceWith(wrapper);
    return { el: wrapper, code };
  });

  const mm = await ensureMermaid();
  if (expectedGen !== null && expectedGen !== dockRenderGen) return;
  if (!mm) return;

  for (const job of jobs) {
    if (expectedGen !== null && expectedGen !== dockRenderGen) return;
    try {
      const cleanId = 'mm_' + Math.random().toString(36).slice(2, 9);
      const { svg } = await mm.render(cleanId, job.code);
      if (expectedGen !== null && expectedGen !== dockRenderGen) return;
      const svgDoc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const svgRoot = svgDoc.documentElement;
      if (svgRoot && svgRoot.tagName.toLowerCase() === 'svg') {
        stripSvgUnsafeNodes(svgRoot);
        svgRoot.style.maxWidth = '100%';
        svgRoot.style.height = 'auto';
        const imported = document.importNode(svgRoot, true);
        job.el.textContent = '';
        const shadow = job.el.shadowRoot || job.el.attachShadow({ mode: 'open' });
        shadow.replaceChildren(imported);
      } else {
        throw new Error(t('syntaxError'));
      }
    } catch (err) {
      console.warn('Mermaid render error:', err);
      const errMsg = err?.message || String(err || t('syntaxError'));
      job.el.innerHTML = `
        <div class="mermaid-fallback-box">
          <div class="mermaid-fallback-header">
            <span class="mermaid-fallback-badge">${escapeHtml(t('mermaidSyntaxWarning'))}</span>
            <span class="mermaid-fallback-hint">${escapeHtml(errMsg)}</span>
          </div>
          <pre class="mermaid-fallback-code"><code>${escapeHtml(job.code)}</code></pre>
        </div>`;
    }
  }
}

/* ==========================================================================
   Master-Detail Workspace Dock Module (Bottom Split Panel)
   ========================================================================== */

const dockState = {
  appId: null,
  history: [],
  selectedId: null,
  autoScroll: true,
  filterQuery: ''
};

const activeRunStreams = new Map();
const activeLiveItems = new Map();

function initDockResize() {
  const handle = $('#dockResizeHandle');
  const dock = $('#dockPanel');
  if (!handle || !dock) return;

  const savedHeight = localStorage.getItem('appdeck-dock-height');
  if (savedHeight && Number(savedHeight) >= 180) {
    document.documentElement.style.setProperty('--dock-height', `${savedHeight}px`);
  }

  let isDragging = false;
  let startY = 0;
  let startHeight = 0;

  handle.addEventListener('mousedown', (e) => {
    if (dock.classList.contains('expanded')) return;
    isDragging = true;
    startY = e.clientY;
    startHeight = dock.offsetHeight;
    handle.classList.add('is-resizing');
    dock.classList.add('no-transition');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'ns-resize';
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const deltaY = startY - e.clientY;
    const minHeight = 180;
    const maxHeight = window.innerHeight - 52;
    const newHeight = Math.max(minHeight, Math.min(maxHeight, startHeight + deltaY));
    document.documentElement.style.setProperty('--dock-height', `${newHeight}px`);
    localStorage.setItem('appdeck-dock-height', String(newHeight));
  });

  window.addEventListener('mouseup', () => {
    if (!isDragging) return;
    isDragging = false;
    handle.classList.remove('is-resizing');
    dock.classList.remove('no-transition');
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  });
}

function initDock() {
  // Resize Handle
  initDockResize();

  // Copy
  $('#dockCopyBtn')?.addEventListener('click', () => {
    const entry = dockState.history.find(h => h.id === dockState.selectedId);
    copyText(entry?.output || $('#dockBody')?.innerText || '', t('outputCopied'));
  });

  // Fullscreen toggle button
  $('#btnFullscreen')?.addEventListener('click', toggleDockExpand);

  // Close dock button
  $('#btnCloseDock')?.addEventListener('click', () => toggleDock(false));

  // Clear all history for current project
  $('#dockClearHistoryBtn')?.addEventListener('click', clearCurrentAppHistory);

  // Filter / grep
  $('#dockSearchInput')?.addEventListener('input', (e) => {
    dockState.filterQuery = e.target.value.trim().toLowerCase();
    applyDockFilter();
  });

  // Keyboard shortcuts for F and Esc (never hijack Ctrl/Cmd/Alt+F or typing/modals)
  window.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName) || active?.isContentEditable) return;
    if (
      !$('#drawer')?.classList.contains('hidden') ||
      !$('#confirmModal')?.classList.contains('hidden') ||
      !$('#paramModal')?.classList.contains('hidden') ||
      !$('#aiModal')?.classList.contains('hidden')
    ) {
      return;
    }

    const dock = $('#dockPanel');
    const isOpen = dock && !dock.classList.contains('collapsed');

    if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      if (!isOpen) {
        const targetAppId = dockState.appId || state.apps[0]?.id;
        if (targetAppId) showDockForApp(targetAppId);
      } else {
        toggleDockExpand();
      }
    } else if (e.key === 'Escape') {
      if (dock && dock.classList.contains('expanded')) {
        toggleDockExpand();
      } else if (isOpen) {
        toggleDock(false);
      }
    }
  });
}

function highlightActiveCard(appId) {
  document.querySelectorAll('.card.dock-focused').forEach(c => {
    if (c.dataset.appId !== appId) c.classList.remove('dock-focused');
  });
  if (appId) {
    const targetCard = document.querySelector(`.card[data-app-id="${CSS.escape(appId)}"]`);
    if (targetCard) targetCard.classList.add('dock-focused');
  }
}

function ensureCardVisibleAboveDock(appId) {
  if (!appId) return;
  const dock = $('#dockPanel');
  if (dock && dock.classList.contains('expanded')) return;

  setTimeout(() => {
    const card = document.querySelector(`.card[data-app-id="${CSS.escape(appId)}"]`);
    if (!card) return;
    const dockEl = $('#dockPanel');
    const dockHeight = (dockEl && !dockEl.classList.contains('collapsed')) ? dockEl.offsetHeight : 340;
    const cardRect = card.getBoundingClientRect();
    const navbarHeight = 70;
    const safeBottom = window.innerHeight - dockHeight - 20;

    if (cardRect.bottom > safeBottom) {
      const scrollAmount = cardRect.bottom - safeBottom;
      window.scrollBy({ top: scrollAmount, behavior: 'smooth' });
    } else if (cardRect.top < navbarHeight) {
      const scrollAmount = cardRect.top - (navbarHeight + 16);
      window.scrollBy({ top: scrollAmount, behavior: 'smooth' });
    }
  }, 40);
}

function toggleDock(show) {
  const dock = $('#dockPanel');
  if (!dock) return;
  const isOpening = show === true || (show === undefined && dock.classList.contains('collapsed'));
  if (isOpening) {
    dock.classList.remove('collapsed');
    dock.inert = false;
    dock.setAttribute('aria-hidden', 'false');
    document.body.classList.add('dock-open');
  } else {
    if (dock.contains(document.activeElement)) {
      document.activeElement?.blur?.();
    }
    dock.classList.add('collapsed');
    dock.classList.remove('expanded');
    dock.inert = true;
    dock.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('dock-open');
    highlightActiveCard(null);
    const btn = $('#btnFullscreen');
    if (btn) btn.classList.remove('active');
    const text = $('#fsText');
    if (text) text.textContent = t('fullscreen');
    const hint = $('#fsKbdHint');
    if (hint) hint.textContent = 'F';
  }
}

function toggleDockExpand() {
  const dock = $('#dockPanel');
  if (!dock) return;
  dock.classList.toggle('expanded');
  const isExp = dock.classList.contains('expanded');
  const btn = $('#btnFullscreen');
  if (btn) btn.classList.toggle('active', isExp);
  const text = $('#fsText');
  if (text) text.textContent = isExp ? t('restore') : t('fullscreen');
  const hint = $('#fsKbdHint');
  if (hint) hint.textContent = 'F';
}

let dockShowGen = 0;
async function showDockForApp(appId, selectId = null) {
  const myGen = ++dockShowGen;
  dockState.appId = appId;
  highlightActiveCard(appId);
  const app = state.apps.find(a => a.id === appId) || { id: appId, name: appId };
  
  const leftTitle = $('#dockLeftTitle');
  if (leftTitle) {
    leftTitle.textContent = `${app.name || app.id}`;
  }

  toggleDock(true);
  ensureCardVisibleAboveDock(appId);

  try {
    const res = await api(`/api/apps/${encodeURIComponent(appId)}/logs`);
    if (myGen !== dockShowGen || dockState.appId !== appId) return;
    const entries = (res.entries || []).map(e => ({ ...e, appId }));
    // Re-attach live SSE streams if an exec button on this app is currently running
    for (const btn of (app.buttons || [])) {
      if (btn.type === 'exec' && btn.state === 'running' && !activeRunStreams.has(`${app.id}/${btn.id}`)) {
        attachRunStream(app, btn);
      }
    }
    const activeRuns = Array.from(activeLiveItems.values()).filter(it => it.appId === appId);
    const existingIds = new Set(entries.map(e => e.id));
    const unmergedLive = activeRuns.filter(it => !existingIds.has(it.id));
    dockState.history = [...unmergedLive, ...entries];
    if (selectId && dockState.history.some(h => h.id === selectId)) {
      dockState.selectedId = selectId;
    } else if (dockState.history.length > 0) {
      dockState.selectedId = dockState.history[0].id;
    } else {
      dockState.selectedId = null;
    }
    renderDockHistoryList();
    renderDockOutput();
  } catch (err) {
    if (myGen !== dockShowGen || dockState.appId !== appId) return;
    const activeRuns = Array.from(activeLiveItems.values()).filter(it => it.appId === appId);
    dockState.history = activeRuns;
    dockState.selectedId = activeRuns[0]?.id || null;
    renderDockHistoryList();
    renderDockOutput();
  }
}

function getFormatBadgeText(format) {
  if (format === 'json') return '{} JSON';
  if (format === 'markdown') return '📋 MD';
  return '📄 LOG';
}

function renderDockHistoryList() {
  const container = $('#dockHistoryList');
  if (!container) return;
  container.innerHTML = '';

  const currentAppId = dockState.appId;
  const filtered = dockState.history.filter((h) => !h.appId || h.appId === currentAppId);
  if (filtered.length !== dockState.history.length) {
    dockState.history = filtered;
  }
  const count = dockState.history.length;
  const app = state.apps.find(a => a.id === dockState.appId) || { id: dockState.appId, name: dockState.appId };
  const leftTitle = $('#dockLeftTitle');
  if (leftTitle) {
    leftTitle.textContent = `${app.name || app.id} (${count})`;
  }

  if (count === 0) {
    const empty = document.createElement('div');
    empty.style.color = 'var(--text-muted)';
    empty.style.padding = '16px';
    empty.style.fontSize = '11px';
    empty.style.textAlign = 'center';
    empty.textContent = t('noHistory');
    container.appendChild(empty);
    return;
  }

  dockState.history.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = `history-item-row ${item.id === dockState.selectedId ? 'active' : ''}`;
    const selectRow = () => {
      dockState.selectedId = item.id;
      renderDockHistoryList();
      renderDockOutput();
    };
    row.addEventListener('click', selectRow);
    makeKeyboardActivatable(row, selectRow);

    const left = document.createElement('div');
    left.className = 'history-item-left';

    const badge = document.createElement('span');
    if (item.running) {
      badge.className = 'activity-tag running';
      badge.textContent = '⏳';
    } else if (item.killed) {
      badge.className = 'activity-tag fail';
      badge.textContent = t('killed');
    } else if (item.success === true || (item.exitCode === 0 && item.success !== false)) {
      badge.className = 'activity-tag ok';
      badge.textContent = `✓ 0`;
    } else {
      badge.className = 'activity-tag fail';
      badge.textContent = `✗ ${item.exitCode ?? 1}`;
    }

    const info = document.createElement('div');
    info.className = 'history-item-info';

    const title = document.createElement('span');
    title.className = 'history-item-title';
    title.textContent = item.label || item.buttonId || t('viewOutput');

    const time = document.createElement('span');
    time.className = 'history-item-time';
    time.textContent = item.startedAt ? formatDateTime(item.startedAt) : (item.time || '');

    info.append(title, time);

    if (item.params && typeof item.params === 'object' && Object.keys(item.params).length > 0) {
      const paramsBadge = document.createElement('div');
      paramsBadge.className = 'history-params-badge';
      for (const [pk, pv] of Object.entries(item.params)) {
        if (pv === '' || pv === null || pv === undefined) continue;
        const pTag = document.createElement('span');
        pTag.className = 'history-param-tag';
        pTag.innerHTML = `<span class="history-param-key">${escapeHtml(pk)}:</span>${escapeHtml(String(pv))}`;
        paramsBadge.appendChild(pTag);
      }
      if (paramsBadge.children.length > 0) {
        info.appendChild(paramsBadge);
      }
    }

    const format = item.outputFormat || 'text';
    const fmtBadge = document.createElement('span');
    fmtBadge.className = `format-badge format-${format}`;
    fmtBadge.textContent = getFormatBadgeText(format);

    left.append(badge, info, fmtBadge);
    row.appendChild(left);

    if (!item.running) {
      const delBtn = document.createElement('button');
      delBtn.className = 'icon-btn';
      delBtn.style.padding = '2px';
      delBtn.style.width = '18px';
      delBtn.style.height = '18px';
      delBtn.dataset.tooltip = t('delete');
      delBtn.dataset.tooltipPos = idx === 0 ? 'bottom' : 'left';
      delBtn.setAttribute('aria-label', t('delete'));
      delBtn.innerHTML = `✕`;
      delBtn.addEventListener('keydown', (e) => e.stopPropagation());
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const itemAppId = item.appId || dockState.appId;
        try {
          await api(`/api/apps/${encodeURIComponent(itemAppId)}/logs/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          toast(t('logDeleted'));
          dockState.history = dockState.history.filter(h => h.id !== item.id);
          if (dockState.selectedId === item.id) {
            dockState.selectedId = dockState.history[0]?.id || null;
          }
          renderDockHistoryList();
          renderDockOutput();
          fetchLatestActivity(itemAppId);
        } catch (err) {
          toast(t('requestFailed') + err.message, { error: true });
        }
      });
      row.appendChild(delBtn);
    }

    container.appendChild(row);
  });
}

let lastRenderedDockItemId = null;

async function renderDockOutput() {
  const gen = ++dockRenderGen;
  const item = dockState.history.find(h => h.id === dockState.selectedId);
  const titleEl = $('#dockSessionTitle');
  const badgeEl = $('#dockFormatBadge');
  const paramsEl = $('#dockParamsChips');
  const bodyEl = $('#dockBody');
  const footLeft = $('#dockFooterLeft');
  const footRight = $('#dockFooterRight');

  if (!item) {
    lastRenderedDockItemId = null;
    if (titleEl) titleEl.textContent = `[${dockState.appId || ''} :: ${t('noHistory')}]`;
    if (badgeEl) {
      badgeEl.innerHTML = '';
      badgeEl.className = 'format-badge hidden';
    }
    if (paramsEl) paramsEl.innerHTML = '';
    if (bodyEl) bodyEl.innerHTML = `<span style="color:var(--text-muted); padding: 16px; display: block;">${escapeHtml(t('noHistory'))}</span>`;
    if (footLeft) footLeft.innerHTML = '';
    if (footRight) footRight.innerHTML = '';
    return;
  }

  const sameItemUpdate = Boolean(item.running && lastRenderedDockItemId === item.id);
  const prevScrollTop = bodyEl ? bodyEl.scrollTop : 0;
  lastRenderedDockItemId = item.id;

  const format = item.outputFormat || 'text';

  if (titleEl) {
    titleEl.textContent = `[${item.appId || dockState.appId} :: ${item.label || item.buttonId || ''}]`;
  }

  if (badgeEl) {
    badgeEl.className = `format-badge format-${format}`;
    badgeEl.textContent = getFormatBadgeText(format);
  }

  if (paramsEl) {
    paramsEl.innerHTML = '';
    if (item.params && typeof item.params === 'object' && Object.keys(item.params).length > 0) {
      for (const [pk, pv] of Object.entries(item.params)) {
        if (pv === '' || pv === null || pv === undefined) continue;
        const chip = document.createElement('span');
        chip.className = 'dock-param-chip';
        chip.innerHTML = `<span class="dock-param-chip-key">${escapeHtml(pk)}:</span><span class="dock-param-chip-val">${escapeHtml(String(pv))}</span>`;
        paramsEl.appendChild(chip);
      }
    }
  }

  // Footer controls (rendered synchronously so kill/scroll buttons stay responsive)
  if (footLeft) {
    footLeft.innerHTML = '';
    if (format === 'text') {
      const scrollToggle = document.createElement('button');
      scrollToggle.className = 'dock-footer-btn';
      scrollToggle.textContent = dockState.autoScroll ? t('pauseAutoScroll') : t('resumeAutoScroll');
      scrollToggle.addEventListener('click', () => {
        dockState.autoScroll = !dockState.autoScroll;
        scrollToggle.textContent = dockState.autoScroll ? t('pauseAutoScroll') : t('resumeAutoScroll');
        if (dockState.autoScroll) bodyEl.scrollTop = bodyEl.scrollHeight;
      });
      footLeft.appendChild(scrollToggle);
    }

    if (item.startedAt) {
      const timeTag = document.createElement('span');
      timeTag.className = 'dock-time-pill';
      timeTag.innerHTML = `
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.7; flex-shrink:0;">
          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
        </svg>
        <span>${escapeHtml(formatDateTime(item.startedAt))}</span>
      `;
      footLeft.appendChild(timeTag);
    }
  }

  if (footRight) {
    footRight.innerHTML = '';
    if (item.running) {
      const killBtn = document.createElement('button');
      killBtn.className = 'dock-footer-btn danger';
      killBtn.textContent = t('cancelRun');
      killBtn.addEventListener('click', async () => {
        const targetAppId = item.appId || dockState.appId;
        try {
          await api(`/api/apps/${encodeURIComponent(targetAppId)}/buttons/${encodeURIComponent(item.buttonId)}/cancel`, { method: 'POST' });
          toast(t('runCancelled'));
          item.running = false;
          item.killed = true;
          renderDockHistoryList();
          renderDockOutput();
        } catch (err) {
          toast(t('requestFailed') + err.message, { error: true });
        }
      });
      footRight.appendChild(killBtn);
    }
  }

  const text = item.output || '';
  if (format === 'json') {
    bodyEl.className = 'dock-body';
    const tree = formatJsonTree(text);
    if (tree) {
      bodyEl.innerHTML = tree;
    } else {
      bodyEl.innerHTML = `<div class="hint" style="padding: 16px;">${escapeHtml(t('invalidJsonOutput'))}</div>${highlightLog(text)}`;
    }
    applyDockFilter();
  } else if (format === 'markdown') {
    bodyEl.className = 'dock-body markdown-view-container';
    await renderMarkdown(text, bodyEl, gen);
    if (gen !== dockRenderGen) return;
    applyDockFilter();
  } else {
    bodyEl.className = 'dock-body';
    bodyEl.innerHTML = highlightLog(text) || `<div style="color: var(--text-muted); padding: 16px;">${escapeHtml(t('noOutputText'))}</div>`;
    applyDockFilter();
  }

  if (format === 'text') {
    if (dockState.autoScroll) {
      bodyEl.scrollTop = bodyEl.scrollHeight;
    }
  } else if (sameItemUpdate) {
    bodyEl.scrollTop = prevScrollTop;
  } else {
    bodyEl.scrollTop = 0;
  }
}

function applyDockFilter() {
  const query = dockState.filterQuery;
  const bodyEl = $('#dockBody');
  if (!bodyEl) return;
  const matchSel = '.log-line, p, li, tr, h1, h2, h3, h4, h5, h6, pre';
  if (!query) {
    bodyEl.querySelectorAll('.highlight-match').forEach((el) => el.classList.remove('highlight-match'));
    return;
  }
  bodyEl.querySelectorAll(matchSel).forEach((el) => {
    const match = el.textContent.toLowerCase().includes(query);
    el.classList.toggle('highlight-match', match);
  });
}

function showConfirmModal({ title, message, confirmText, cancelText, danger = true }) {
  return new Promise((resolve) => {
    const modal = $('#confirmModal');
    const titleEl = $('#confirmModalTitle');
    const descEl = $('#confirmModalDesc');
    const iconWrap = $('#confirmModalIconWrap');
    const confirmBtn = $('#confirmModalConfirmBtn');
    const cancelBtn = $('#confirmModalCancelBtn');

    if (!modal || !confirmBtn || !cancelBtn) {
      resolve(window.confirm(message || title || ''));
      return;
    }

    if (titleEl) titleEl.textContent = title || t('confirmTitle') || t('confirm');
    if (descEl) descEl.textContent = message || '';
    if (confirmBtn) {
      confirmBtn.textContent = confirmText || (danger ? t('delete') : t('confirm'));
      confirmBtn.className = danger ? 'danger-btn' : 'primary-btn';
    }
    if (cancelBtn) cancelBtn.textContent = cancelText || t('cancel');

    if (iconWrap) {
      iconWrap.className = `confirm-modal-icon-wrap ${danger ? 'danger' : 'warning'}`;
    }

    const prevFocus = document.activeElement;
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    syncBackgroundInert();
    requestAnimationFrame(() => (danger ? cancelBtn : confirmBtn).focus());

    let settled = false;
    let backdropMouseDown = false;

    function cleanup(result) {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('mousedown', onMousedown);
      modal.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKeydown, true);
      syncBackgroundInert();
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        prevFocus.focus();
      }
      resolve(result);
    }

    function onConfirm(e) { e.stopPropagation(); cleanup(true); }
    function onCancel(e) { e.stopPropagation(); cleanup(false); }
    function onMousedown(e) { backdropMouseDown = (e.target === modal); }
    function onOverlay(e) {
      if (e.target === modal && backdropMouseDown) cleanup(false);
      backdropMouseDown = false;
    }
    function onKeydown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cleanup(false);
      } else if (e.key === 'Enter' && document.activeElement !== cancelBtn) {
        e.preventDefault();
        e.stopImmediatePropagation();
        cleanup(true);
      } else if (e.key === 'Tab') {
        trapFocusInContainer(modal, e);
      }
    }

    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('mousedown', onMousedown);
    modal.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKeydown, true);
  });
}

function openParamModal(app, button) {
  return new Promise((resolve) => {
    const modal = $('#paramModal');
    const titleEl = $('#paramModalTitle');
    const descEl = $('#paramModalDesc');
    const fieldsEl = $('#paramModalFields');
    const formEl = $('#paramModalForm');
    const resetBtn = $('#paramModalResetBtn');
    const cancelBtn = $('#paramModalCancelBtn');
    const closeBtn = $('#paramModalCloseBtn');
    const runBtn = $('#paramModalRunBtn');

    if (!modal || !fieldsEl || !formEl) {
      runButton(app, button);
      resolve(true);
      return;
    }

    const appName = app.name || app.id;
    if (titleEl) titleEl.textContent = `${appName} :: ${button.label}`;
    if (descEl) descEl.textContent = t('paramModalDesc');

    const storageKey = `appdeck-params:${app.id}:${button.id}`;
    let savedParams = {};
    try {
      savedParams = JSON.parse(localStorage.getItem(storageKey)) || {};
    } catch {}

    const prevFocus = document.activeElement;
    closeTransientMenus();
    fieldsEl.innerHTML = '';
    const paramDefs = Array.isArray(button.params) ? button.params : [];

    paramDefs.forEach((p, idx) => {
      const group = document.createElement('div');
      group.className = 'param-field-group';

      const labelRow = document.createElement('div');
      labelRow.className = 'param-field-label-row';

      const lbl = document.createElement('label');
      lbl.className = 'param-field-label';
      const inputId = `param-field-${idx}-${p.name}`;
      lbl.htmlFor = inputId;
      lbl.innerHTML = `${escapeHtml(p.label || p.name)} ${p.required ? '<span class="param-field-req">*</span>' : ''}`;

      const typeTag = document.createElement('span');
      typeTag.className = 'param-field-type-tag';
      typeTag.textContent = p.type || 'string';

      labelRow.append(lbl, typeTag);
      group.appendChild(labelRow);

      let currentVal = savedParams[p.name];
      if (currentVal === undefined) {
        currentVal = p.default !== undefined ? p.default : '';
      }

      if (p.type === 'text') {
        const txt = document.createElement('textarea');
        txt.id = inputId;
        txt.className = 'param-field-input param-field-textarea';
        txt.name = p.name;
        txt.placeholder = p.placeholder || '';
        txt.value = currentVal ?? '';
        if (idx === 0) setTimeout(() => txt.focus(), 50);
        group.appendChild(txt);
      } else if (p.type === 'boolean') {
        const chkRow = document.createElement('label');
        chkRow.className = 'param-field-checkbox-row';
        const chk = document.createElement('input');
        chk.id = inputId;
        chk.type = 'checkbox';
        chk.name = p.name;
        chk.checked = parseBooleanParam(currentVal);
        const chkTxt = document.createElement('span');
        chkTxt.textContent = p.placeholder || p.label || p.name;
        chkRow.append(chk, chkTxt);
        group.appendChild(chkRow);
      } else if (p.type === 'select') {
        const sel = document.createElement('select');
        sel.id = inputId;
        sel.className = 'param-field-input';
        sel.name = p.name;
        const opts = Array.isArray(p.options) ? p.options : [];
        opts.forEach((opt) => {
          const optVal = typeof opt === 'object' ? opt.value : opt;
          const optLbl = typeof opt === 'object' ? opt.label : opt;
          const optEl = document.createElement('option');
          optEl.value = optVal;
          optEl.textContent = optLbl;
          if (String(optVal) === String(currentVal)) optEl.selected = true;
          sel.appendChild(optEl);
        });
        if (idx === 0) setTimeout(() => sel.focus(), 50);
        group.appendChild(sel);
      } else if (p.type === 'secret') {
        const wrap = document.createElement('div');
        wrap.className = 'param-field-secret-wrap';
        const inp = document.createElement('input');
        inp.id = inputId;
        inp.type = 'password';
        inp.className = 'param-field-input';
        inp.name = p.name;
        inp.placeholder = p.placeholder || '••••••••';
        inp.value = currentVal ?? '';
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'param-field-secret-toggle';
        toggleBtn.innerHTML = '👁️';
        toggleBtn.title = t('togglePassword');
        toggleBtn.setAttribute('aria-label', t('togglePassword'));
        toggleBtn.addEventListener('click', () => {
          inp.type = inp.type === 'password' ? 'text' : 'password';
        });
        wrap.append(inp, toggleBtn);
        if (idx === 0) setTimeout(() => inp.focus(), 50);
        group.appendChild(wrap);
      } else if (p.type === 'file' || p.type === 'directory') {
        const wrap = document.createElement('div');
        wrap.className = 'param-field-file-wrap';
        const inp = document.createElement('input');
        inp.id = inputId;
        inp.type = 'text';
        inp.className = 'param-field-input';
        inp.name = p.name;
        inp.placeholder = p.placeholder || (p.type === 'directory' ? t('dirPlaceholder') : t('filePlaceholder'));
        inp.value = currentVal ?? '';

        wrap.addEventListener('dragover', (e) => {
          e.preventDefault();
          wrap.classList.add('drag-over');
        });
        wrap.addEventListener('dragleave', () => {
          wrap.classList.remove('drag-over');
        });
        wrap.addEventListener('drop', (e) => {
          e.preventDefault();
          wrap.classList.remove('drag-over');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const f = e.dataTransfer.files[0];
            inp.value = f.path || f.name;
          }
        });

        wrap.appendChild(inp);
        if (idx === 0) setTimeout(() => inp.focus(), 50);
        group.appendChild(wrap);
      } else {
        const inp = document.createElement('input');
        inp.id = inputId;
        inp.type = p.type === 'number' ? 'number' : 'text';
        inp.className = 'param-field-input';
        inp.name = p.name;
        inp.placeholder = p.placeholder || '';
        inp.value = currentVal ?? '';
        if (idx === 0) setTimeout(() => inp.focus(), 50);
        group.appendChild(inp);
      }

      fieldsEl.appendChild(group);
    });

    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    syncBackgroundInert();
    requestAnimationFrame(() => {
      const firstControl = fieldsEl.querySelector('input, select, textarea, button') || runBtn;
      firstControl?.focus();
    });

    let settled = false;
    let backdropMouseDown = false;

    function cleanup(result) {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
      runBtn.removeEventListener('click', onSubmit);
      formEl.removeEventListener('submit', onSubmit);
      if (resetBtn) resetBtn.removeEventListener('click', onReset);
      if (cancelBtn) cancelBtn.removeEventListener('click', onCancel);
      if (closeBtn) closeBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('mousedown', onMousedown);
      modal.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKeydown, true);
      syncBackgroundInert();
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        prevFocus.focus();
      }
      resolve(result);
    }

    function collectValues() {
      const result = {};
      for (const p of paramDefs) {
        const el = formEl.querySelector(`[name="${CSS.escape(p.name)}"]`);
        if (!el) continue;
        if (p.type === 'number' && el.validity && !el.validity.valid) {
          if (el.focus) el.focus();
          toast(t('invalidNumberInput').replace('{name}', p.label || p.name), { error: true });
          return null;
        }
        let val;
        if (p.type === 'boolean') {
          val = el.checked;
        } else if (p.type === 'number') {
          const trimmed = el.value.trim();
          if (trimmed !== '') {
            val = Number(trimmed);
            if (!Number.isFinite(val)) {
              if (el.focus) el.focus();
              toast(t('invalidNumberInput').replace('{name}', p.label || p.name), { error: true });
              return null;
            }
          } else {
            val = null;
          }
        } else {
          val = el.value;
        }

        const isMissing = val === undefined || val === null || (typeof val === 'string' && val.trim() === '');
        if (p.required && isMissing) {
          if (el.focus) el.focus();
          toast(t('paramRequiredError').replace('{name}', p.label || p.name), { error: true });
          return null;
        }
        result[p.name] = val === null && p.default !== undefined && p.default !== null ? p.default : val;
      }
      return result;
    }

    function onSubmit(e) {
      if (e) e.preventDefault();
      if (settled) return;
      const params = collectValues();
      if (!params) return;
      try {
        localStorage.setItem(storageKey, JSON.stringify(redactSecretParams(paramDefs, params)));
      } catch {}
      cleanup(true);
      runButton(app, button, { params });
    }

    function onReset() {
      for (const p of paramDefs) {
        const el = formEl.querySelector(`[name="${CSS.escape(p.name)}"]`);
        if (!el) continue;
        if (p.type === 'boolean') {
          el.checked = parseBooleanParam(p.default);
        } else if (p.type === 'select') {
          el.value = p.default !== undefined && p.default !== null ? p.default : '';
          if (el.selectedIndex === -1 && el.options.length > 0) el.selectedIndex = 0;
        } else {
          el.value = p.default !== undefined && p.default !== null ? p.default : '';
        }
      }
    }

    function onCancel(e) {
      if (e) e.preventDefault();
      cleanup(false);
    }

    function onMousedown(e) {
      backdropMouseDown = (e.target === modal);
    }

    function onOverlay(e) {
      if (e.target === modal && backdropMouseDown) cleanup(false);
      backdropMouseDown = false;
    }

    function onKeydown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cleanup(false);
      } else if (e.key === 'Enter' && !['TEXTAREA', 'SELECT', 'BUTTON'].includes(e.target?.tagName)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onSubmit();
      } else if (e.key === 'Tab') {
        trapFocusInContainer(modal, e);
      }
    }

    runBtn.addEventListener('click', onSubmit);
    formEl.addEventListener('submit', onSubmit);
    if (resetBtn) resetBtn.addEventListener('click', onReset);
    if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
    if (closeBtn) closeBtn.addEventListener('click', onCancel);
    modal.addEventListener('mousedown', onMousedown);
    modal.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKeydown, true);
  });
}

async function clearCurrentAppHistory() {
  if (!dockState.appId) return;
  const targetAppId = dockState.appId;
  const ok = await showConfirmModal({
    title: t('clearLogsTitle'),
    message: t('confirmClearLogs'),
    confirmText: t('clearLogs'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/apps/${encodeURIComponent(targetAppId)}/logs`, { method: 'DELETE' });
    toast(t('logsCleared'));
    for (const [k, es] of activeRunStreams.entries()) {
      if (k.startsWith(`${targetAppId}/`) && !activeLiveItems.get(k)?.running) {
        try { es.close(); } catch {}
        activeRunStreams.delete(k);
      }
    }
    for (const [k, v] of activeLiveItems.entries()) {
      if (v.appId === targetAppId && !v.running) activeLiveItems.delete(k);
    }
    state.latestActivity[targetAppId] = null;
    updateCardActivityStripDOM(targetAppId, null);
    if (dockState.appId === targetAppId) {
      dockState.history = dockState.history.filter((h) => h.running);
      dockState.selectedId = dockState.history[0]?.id || null;
      renderDockHistoryList();
      renderDockOutput();
    }
  } catch (err) {
    toast(t('requestFailed') + err.message, { error: true });
  }
}

/* ==========================================================================
   Drawer Form Management (App & Button Forms)
   ========================================================================== */

let drawerCleanup = null;

function openDrawer({ title, body, foot, returnFocusEl = null }) {
  const drawer = $('#drawer');
  const overlay = $('#overlay');
  closeTransientMenus();
  drawer.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'drawer-head';
  const titleEl = document.createElement('div');
  titleEl.className = 'drawer-title';
  titleEl.textContent = title;

  const closeBtn = document.createElement('button');
  closeBtn.className = 'popover-close-btn';
  closeBtn.setAttribute('aria-label', t('cancel'));
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', closeDrawer);

  head.append(titleEl, closeBtn);
  drawer.appendChild(head);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'drawer-body';
  bodyEl.appendChild(body);
  drawer.appendChild(bodyEl);

  if (foot) {
    const footEl = document.createElement('div');
    footEl.className = 'drawer-foot';
    footEl.append(...foot);
    drawer.appendChild(footEl);
  }

  if (drawerCleanup) drawerCleanup();
  const prevFocus = returnFocusEl || document.activeElement;
  function onDrawerKeydown(e) {
    if (!drawerCleanup) return;
    if (
      !$('#confirmModal')?.classList.contains('hidden') ||
      !$('#paramModal')?.classList.contains('hidden') ||
      !$('#aiModal')?.classList.contains('hidden')
    ) {
      return;
    }
    if (e.key === 'Tab') {
      trapFocusInContainer(drawer, e);
    }
  }
  document.addEventListener('keydown', onDrawerKeydown, true);

  drawerCleanup = () => {
    document.removeEventListener('keydown', onDrawerKeydown, true);
    drawer.classList.add('hidden');
    overlay.classList.add('hidden');
    drawer.inert = true;
    drawer.setAttribute('aria-hidden', 'true');
    drawerCleanup = null;
    syncBackgroundInert();
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      prevFocus.focus();
    }
  };

  drawer.classList.remove('hidden');
  overlay.classList.remove('hidden');
  drawer.inert = false;
  drawer.setAttribute('aria-hidden', 'false');
  syncBackgroundInert();
  requestAnimationFrame(() => {
    const target = drawer.querySelector('input:not([type="hidden"]), textarea, select, button:not(.popover-close-btn)') || closeBtn;
    target?.focus();
  });
}

function closeDrawer() {
  if (drawerCleanup) drawerCleanup();
}

function formField(labelKey, inputEl, hintKey) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const label = document.createElement('label');
  label.textContent = t(labelKey);
  wrap.appendChild(label);
  wrap.appendChild(inputEl);
  if (hintKey) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = t(hintKey);
    wrap.appendChild(hint);
  }
  return wrap;
}

function textInput(value = '', placeholder = '') {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = value ?? '';
  input.placeholder = placeholder;
  return input;
}

function textArea(value = '') {
  const textarea = document.createElement('textarea');
  textarea.value = value ?? '';
  return textarea;
}

/* App Create / Edit Form */
function openAppForm(app = null, { returnFocusEl = null } = {}) {
  const isEdit = !!app;
  const body = document.createElement('div');
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '14px';

  const nameInput = textInput(app?.name, t('appNamePlaceholder'));
  body.appendChild(formField('appName', nameInput));

  const idInput = textInput(app?.id, t('appIdPlaceholder'));
  idInput.disabled = isEdit;
  body.appendChild(formField('appId', idInput, 'appIdHint'));

  const descInput = textArea(app?.description);
  body.appendChild(formField('appDesc', descInput));

  const dirInput = textInput(app?.dir, t('appDirPlaceholder'));
  body.appendChild(formField('appDir', dirInput, 'appDirHint'));

  const urlInput = textInput(app?.url, 'http://localhost:3000');
  body.appendChild(formField('appUrl', urlInput));

  const portInput = textInput(app?.port ?? '', '3000');
  portInput.inputMode = 'numeric';
  body.appendChild(formField('appPort', portInput, 'appPortHint'));

  const saveBtn = document.createElement('button');
  saveBtn.className = 'primary-btn';
  saveBtn.textContent = t('save');
  saveBtn.addEventListener('click', async () => {
    const id = isEdit ? app.id : (idInput.value.trim() || `app-${Math.random().toString(36).slice(2, 8)}`);
    if (!isEdit && (!/^[a-z0-9-]+$/.test(id) || id === 'status')) {
      return toast(t('invalidAppId'), { error: true });
    }
    const portCheck = validatePortInput(portInput.value);
    if (!portCheck.valid) {
      return toast(t('invalidPort'), { error: true });
    }
    const rawUrl = urlInput.value.trim();
    if (rawUrl && !safeHttpUrl(rawUrl)) {
      return toast(t('invalidUrl'), { error: true });
    }

    const payload = {
      name: nameInput.value.trim(),
      description: descInput.value.trim(),
      dir: dirInput.value.trim() || null,
      url: rawUrl || null,
      port: portCheck.value,
    };
    if (!isEdit) payload.id = id;
    if (!payload.name) return toast(t('nameRequired'), { error: true });

    try {
      if (isEdit) {
        await api(`/api/apps/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        await api('/api/apps', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      }
      toast(t('saveOk'));
      closeDrawer();
      loadApps();
    } catch (err) {
      toast(t('requestFailed') + err.message, { error: true });
    }
  });

  openDrawer({ title: t(isEdit ? 'editApp' : 'addApp'), body, foot: [saveBtn], returnFocusEl });
}

/* Button Create / Edit Form */
function openButtonForm(app, button = null) {
  const isEdit = !!button;
  const body = document.createElement('div');
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '14px';

  const labelInput = textInput(button?.label, t('btnLabelPlaceholder'));
  body.appendChild(formField('buttonLabel', labelInput));

  const idInput = textInput(button?.id, t('btnIdPlaceholder'));
  idInput.disabled = isEdit;
  body.appendChild(formField('buttonId', idInput, 'appIdHint'));

  // Type selector (managed / exec)
  const typeSelect = document.createElement('select');
  typeSelect.innerHTML = `
    <option value="exec" ${button?.type !== 'managed' ? 'selected' : ''}>${t('execBadge')} ${t('execBadgeDesc')}</option>
    <option value="managed" ${button?.type === 'managed' ? 'selected' : ''}>${t('managedBadge')} ${t('managedBadgeDesc')}</option>
  `;
  body.appendChild(formField('buttonType', typeSelect));

  // Output Format selector (text / json / markdown)
  const formatSelect = document.createElement('select');
  formatSelect.innerHTML = `
    <option value="text" ${(!button?.outputFormat || button?.outputFormat === 'text') ? 'selected' : ''}>${t('formatText')}</option>
    <option value="json" ${button?.outputFormat === 'json' ? 'selected' : ''}>${t('formatJson')}</option>
    <option value="markdown" ${button?.outputFormat === 'markdown' ? 'selected' : ''}>${t('formatMarkdown')}</option>
  `;
  body.appendChild(formField('outputFormat', formatSelect, 'outputFormatHint'));

  // Command input + Copy button + 4 Script Modes Presets
  const commandInput = textArea(button?.command);
  commandInput.rows = 3;
  commandInput.style.fontFamily = 'var(--font-mono, "SF Mono", Menlo, Consolas, monospace)';
  commandInput.style.fontSize = '12px';
  commandInput.style.lineHeight = '1.45';
  commandInput.style.resize = 'vertical';
  commandInput.style.minHeight = '72px';
  commandInput.placeholder = t('commandPlaceholder');

  const cmdField = document.createElement('div');
  cmdField.className = 'field';

  const cmdHeader = document.createElement('div');
  cmdHeader.style.display = 'flex';
  cmdHeader.style.justifyContent = 'space-between';
  cmdHeader.style.alignItems = 'center';
  cmdHeader.style.marginBottom = '6px';

  const cmdLabel = document.createElement('label');
  cmdLabel.textContent = t('buttonCommand');
  cmdLabel.style.margin = '0';

  const copyCmdBtn = document.createElement('button');
  copyCmdBtn.type = 'button';
  copyCmdBtn.className = 'ghost-btn';
  copyCmdBtn.style.padding = '2px 8px';
  copyCmdBtn.style.fontSize = '11px';
  copyCmdBtn.style.display = 'inline-flex';
  copyCmdBtn.style.alignItems = 'center';
  copyCmdBtn.style.gap = '4px';
  copyCmdBtn.title = t('copyCommand');
  copyCmdBtn.innerHTML = `
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
    </svg>
    <span>${t('copyCommand')}</span>
  `;
  copyCmdBtn.addEventListener('click', () => {
    const cmdVal = commandInput.value.trim();
    if (!cmdVal) return toast(t('noCommandToCopy'), { error: true });
    copyText(cmdVal, t('commandCopied'));
  });

  cmdHeader.append(cmdLabel, copyCmdBtn);
  cmdField.append(cmdHeader, commandInput);

  // 4 Script Modes Templates
  const tplSection = document.createElement('div');
  tplSection.className = 'script-modes-wrapper';

  const tplTitle = document.createElement('div');
  tplTitle.style.fontSize = '12px';
  tplTitle.style.fontWeight = '600';
  tplTitle.style.color = 'var(--text-secondary)';
  tplTitle.style.display = 'flex';
  tplTitle.style.alignItems = 'center';
  tplTitle.style.gap = '5px';
  tplTitle.innerHTML = `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
    </svg>
    <span>${t('scriptModesHint')}</span>
  `;
  tplSection.appendChild(tplTitle);

  const scriptModes = [
    {
      group: t('modeSingle'),
      items: [
        { label: 'npm run dev', cmd: 'npm run dev' },
        { label: 'python3 server.py', cmd: 'python3 server.py' },
        { label: 'tail -n 20 logs', cmd: 'tail -n 20 logs/catalina.log' }
      ]
    },
    {
      group: t('modeChained'),
      items: [
        { label: 'git pull && build', cmd: 'git pull && npm run build' },
        { label: t('tplPsGrep'), cmd: 'ps aux | grep node' }
      ]
    },
    {
      group: t('modeInlinePy'),
      items: [
        { label: t('tplPyCountdown'), cmd: 'python3 -c "import time; print(\'准备备份...\'); time.sleep(1); print(\'完成\')"' },
        { label: t('tplPyHealth'), cmd: 'python3 -c "import urllib.request; print(urllib.request.urlopen(\'http://localhost:6969/api/health\').read().decode())"' }
      ]
    },
    {
      group: t('modeInlineBash'),
      items: [
        { label: t('tplBashLoop'), cmd: "bash -c 'for i in 1 2 3 4 5; do echo \"进度: $i\"; sleep 1; done'" },
        { label: t('tplBashSnapshot'), cmd: "bash -c 'echo \"== 负载 ==\"; uptime; echo \"\\n== 磁盘 ==\"; df -h'" }
      ]
    }
  ];

  for (const mode of scriptModes) {
    const row = document.createElement('div');
    row.className = 'tpl-group-row';

    const tag = document.createElement('span');
    tag.className = 'tpl-group-tag';
    tag.textContent = mode.group + ':';
    row.appendChild(tag);

    for (const item of mode.items) {
      const chip = document.createElement('span');
      chip.className = 'tpl-chip';
      chip.textContent = item.label;
      chip.title = item.cmd;
      chip.addEventListener('click', () => {
        commandInput.value = item.cmd;
        commandInput.focus();
      });
      row.appendChild(chip);
    }
    tplSection.appendChild(row);
  }

  cmdField.appendChild(tplSection);
  body.appendChild(cmdField);

  // Dynamic Parameters Configuration Section
  let paramsState = Array.isArray(button?.params) ? JSON.parse(JSON.stringify(button.params)) : [];

  const paramsSection = document.createElement('div');
  paramsSection.className = 'params-editor-section';

  const paramsHeader = document.createElement('div');
  paramsHeader.className = 'params-editor-header';

  const paramsTitle = document.createElement('div');
  paramsTitle.className = 'params-editor-title';
  paramsTitle.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
    </svg>
    <span>${t('paramConfig')}</span>
  `;

  const addParamBtn = document.createElement('button');
  addParamBtn.type = 'button';
  addParamBtn.className = 'ghost-btn';
  addParamBtn.style.padding = '3px 8px';
  addParamBtn.style.fontSize = '11px';
  addParamBtn.textContent = t('addParam');
  addParamBtn.addEventListener('click', () => {
    paramsState.push({
      name: `param_${paramsState.length + 1}`,
      label: t('paramDefaultLabel').replace('{n}', String(paramsState.length + 1)),
      type: 'string',
      required: false,
      default: '',
      placeholder: ''
    });
    renderParamsList();
    renderChips();
  });

  paramsHeader.append(paramsTitle, addParamBtn);
  paramsSection.appendChild(paramsHeader);

  const paramsHint = document.createElement('p');
  paramsHint.className = 'hint';
  paramsHint.style.margin = '0';
  paramsHint.textContent = t('paramConfigHint');
  paramsSection.appendChild(paramsHint);

  const paramsListContainer = document.createElement('div');
  paramsListContainer.className = 'params-list-container';
  paramsSection.appendChild(paramsListContainer);

  const chipsBar = document.createElement('div');
  chipsBar.className = 'param-chips-bar';
  cmdField.appendChild(chipsBar);

  function renderChips() {
    chipsBar.innerHTML = '';
    if (paramsState.length === 0) return;
    const chipsLabel = document.createElement('span');
    chipsLabel.style.fontSize = '11px';
    chipsLabel.style.color = 'var(--text-muted)';
    chipsLabel.textContent = t('paramTemplateHint');
    chipsBar.appendChild(chipsLabel);

    paramsState.forEach((p) => {
      if (!p.name) return;
      const chip = document.createElement('span');
      chip.className = 'param-chip';
      chip.textContent = `{{${p.name}}}`;
      chip.title = t('clickInsertParam').replace('{name}', p.name);
      chip.addEventListener('click', () => {
        const insertText = `{{${p.name}}}`;
        const start = commandInput.selectionStart ?? commandInput.value.length;
        const end = commandInput.selectionEnd ?? commandInput.value.length;
        const before = commandInput.value.substring(0, start);
        const after = commandInput.value.substring(end);
        commandInput.value = before + insertText + after;
        commandInput.selectionStart = commandInput.selectionEnd = start + insertText.length;
        commandInput.focus();
      });
      chipsBar.appendChild(chip);
    });
  }

  function renderParamsList() {
    paramsListContainer.innerHTML = '';
    if (paramsState.length === 0) {
      const emptyNote = document.createElement('div');
      emptyNote.style.fontSize = '11px';
      emptyNote.style.color = 'var(--text-muted)';
      emptyNote.style.fontStyle = 'italic';
      emptyNote.style.padding = '4px 0';
      emptyNote.textContent = t('noParamsConfigured');
      paramsListContainer.appendChild(emptyNote);
      return;
    }

    paramsState.forEach((p, idx) => {
      const row = document.createElement('div');
      row.className = 'param-card-row';

      const topRow = document.createElement('div');
      topRow.className = 'param-card-row-top';

      const nameInp = textInput(p.name, t('paramName'));
      nameInp.className = 'param-field-input';
      nameInp.style.fontSize = '11px';
      nameInp.addEventListener('input', (e) => {
        p.name = e.target.value.trim().replace(/[^a-zA-Z0-9_]/g, '');
        e.target.value = p.name;
        renderChips();
      });

      const labelInp = textInput(p.label, t('paramLabel'));
      labelInp.className = 'param-field-input';
      labelInp.style.fontSize = '11px';
      labelInp.addEventListener('input', (e) => {
        p.label = e.target.value;
      });

      const typeSel = document.createElement('select');
      typeSel.className = 'param-field-input';
      typeSel.style.fontSize = '11px';
      typeSel.innerHTML = `
        <option value="string" ${p.type === 'string' ? 'selected' : ''}>${escapeHtml(t('typeString'))}</option>
        <option value="number" ${p.type === 'number' ? 'selected' : ''}>${escapeHtml(t('typeNumber'))}</option>
        <option value="text" ${p.type === 'text' ? 'selected' : ''}>${escapeHtml(t('typeText'))}</option>
        <option value="boolean" ${p.type === 'boolean' ? 'selected' : ''}>${escapeHtml(t('typeBoolean'))}</option>
        <option value="select" ${p.type === 'select' ? 'selected' : ''}>${escapeHtml(t('typeSelect'))}</option>
        <option value="secret" ${p.type === 'secret' ? 'selected' : ''}>${escapeHtml(t('typeSecret'))}</option>
        <option value="file" ${p.type === 'file' ? 'selected' : ''}>${escapeHtml(t('typeFile'))}</option>
        <option value="directory" ${p.type === 'directory' ? 'selected' : ''}>${escapeHtml(t('typeDirectory'))}</option>
      `;
      typeSel.addEventListener('change', (e) => {
        p.type = e.target.value;
        if (p.type === 'number') {
          if (typeof p.default === 'boolean' || (p.default !== '' && p.default !== null && !Number.isFinite(Number(p.default)))) {
            p.default = '';
          }
        } else if (p.type === 'boolean') {
          p.default = parseBooleanParam(p.default);
        }
        renderParamsList();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'param-del-btn';
      delBtn.title = t('delete');
      delBtn.innerHTML = `✕`;
      delBtn.addEventListener('click', () => {
        paramsState.splice(idx, 1);
        renderParamsList();
        renderChips();
      });

      topRow.append(nameInp, labelInp, typeSel, delBtn);

      const botRow = document.createElement('div');
      botRow.className = 'param-card-row-bottom';

      const defInp = textInput(p.default ?? '', t('paramDefault'));
      defInp.className = 'param-field-input';
      defInp.style.fontSize = '11px';
      defInp.addEventListener('input', (e) => {
        if (p.type === 'number') {
          const s = e.target.value.trim();
          const n = Number(s);
          p.default = s !== '' && Number.isFinite(n) ? n : s;
        } else {
          p.default = e.target.value;
        }
      });

      const placeholderInp = textInput(p.placeholder ?? '', t('paramPlaceholder'));
      placeholderInp.className = 'param-field-input';
      placeholderInp.style.fontSize = '11px';
      placeholderInp.addEventListener('input', (e) => {
        p.placeholder = e.target.value;
      });

      const reqLabel = document.createElement('label');
      reqLabel.className = 'param-field-checkbox-row';
      reqLabel.style.fontSize = '11px';
      const reqChk = document.createElement('input');
      reqChk.type = 'checkbox';
      reqChk.checked = Boolean(p.required);
      reqChk.addEventListener('change', (e) => {
        p.required = e.target.checked;
      });
      const reqText = document.createElement('span');
      reqText.textContent = t('paramRequired');
      reqLabel.append(reqChk, reqText);

      botRow.append(defInp, placeholderInp, reqLabel);

      row.append(topRow, botRow);

      if (p.type === 'select') {
        const optRow = document.createElement('div');
        optRow.style.marginTop = '4px';
        const formattedOptions = Array.isArray(p.options)
          ? p.options
              .map((o) =>
                typeof o === 'object' && o !== null
                  ? (o.label && o.label !== o.value ? `${o.value}:${o.label}` : String(o.value ?? ''))
                  : String(o ?? '')
              )
              .join(', ')
          : '';
        const optInp = textInput(formattedOptions, t('paramOptions'));
        optInp.className = 'param-field-input';
        optInp.style.fontSize = '11px';
        optInp.addEventListener('input', (e) => {
          p.options = e.target.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((item) => {
              const colonIdx = item.indexOf(':');
              if (colonIdx > 0 && colonIdx < item.length - 1) {
                return { value: item.slice(0, colonIdx).trim(), label: item.slice(colonIdx + 1).trim() };
              }
              return item;
            });
        });
        optRow.appendChild(optInp);
        row.appendChild(optRow);
      }

      paramsListContainer.appendChild(row);
    });
  }

  renderParamsList();
  renderChips();
  body.appendChild(paramsSection);

  const cwdInput = textInput(button?.cwd ?? '', app.dir ?? '');
  body.appendChild(formField('buttonCwd', cwdInput, 'buttonCwdHint'));

  const saveBtn = document.createElement('button');
  saveBtn.className = 'primary-btn';
  saveBtn.textContent = t('save');
  saveBtn.addEventListener('click', async () => {
    const id = isEdit ? button.id : (idInput.value.trim() || `btn-${Math.random().toString(36).slice(2, 8)}`);
    if (!isEdit && !/^[a-z0-9-]+$/.test(id)) {
      return toast(t('invalidButtonId'), { error: true });
    }
    const validParams = [];
    const seenParamNames = new Set();
    for (const rawParam of paramsState) {
      const pName = String(rawParam?.name || '').trim();
      if (!pName) continue;
      if (UNSAFE_PARAM_NAMES.has(pName)) {
        return toast(t('unsafeParamName').replace('{name}', pName), { error: true });
      }
      if (seenParamNames.has(pName)) {
        return toast(t('duplicateParamName').replace('{name}', pName), { error: true });
      }
      seenParamNames.add(pName);
      if (rawParam.type === 'select' && (!Array.isArray(rawParam.options) || rawParam.options.length === 0)) {
        return toast(t('selectOptionsRequired').replace('{name}', rawParam.label || pName), { error: true });
      }
      if (rawParam.type === 'number' && rawParam.default !== '' && rawParam.default !== null && rawParam.default !== undefined && !Number.isFinite(Number(rawParam.default))) {
        return toast(t('invalidNumberDefault').replace('{name}', rawParam.label || pName), { error: true });
      }
      validParams.push({ ...rawParam, name: pName });
    }
    const payload = {
      label: labelInput.value.trim(),
      type: typeSelect.value,
      outputFormat: formatSelect.value,
      command: commandInput.value.trim() || null,
      cwd: cwdInput.value.trim() || null,
      params: validParams,
    };
    if (!payload.label || !payload.command) return toast(t('fieldsRequired'), { error: true });

    const method = isEdit ? 'PATCH' : 'PUT';
    try {
      await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(id)}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      toast(t('saveOk'));
      closeDrawer();
      loadApps();
    } catch (err) {
      toast(t('requestFailed') + err.message, { error: true });
    }
  });

  let foot = [saveBtn];
  if (isEdit) {
    const delBtn = document.createElement('button');
    delBtn.className = 'ghost-btn danger';
    delBtn.textContent = t('delete');
    delBtn.addEventListener('click', async () => {
      const ok = await showConfirmModal({
        title: t('deleteButtonTitle'),
        message: t('confirmDeleteButton').replace('{label}', button.label),
        confirmText: t('delete'),
        danger: true
      });
      if (!ok) return;
      try {
        await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}`, { method: 'DELETE' });
        const runKey = `${app.id}/${button.id}`;
        if (activeRunStreams.has(runKey)) {
          try { activeRunStreams.get(runKey).close(); } catch {}
          activeRunStreams.delete(runKey);
        }
        activeLiveItems.delete(runKey);
        toast(t('deleteOk'));
        closeDrawer();
        loadApps();
        if (dockState.appId === app.id) showDockForApp(app.id);
      } catch (err) {
        toast(t('requestFailed') + err.message, { error: true });
      }
    });
    foot = [delBtn, saveBtn];
  }

  openDrawer({ title: t(isEdit ? 'editButton' : 'addButton'), body, foot });
}

/* Open Native Terminal Handler */
async function openAppTerminal(app) {
  if (!app.dir) {
    toast(t('noDirConfigured'), { error: true });
    return;
  }
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/open-terminal`, { method: 'POST' });
    toast(t('terminalOpened'));
  } catch (err) {
    toast(t('requestFailed') + err.message, { error: true });
  }
}

/* Pin / Unpin App Handler */
async function togglePinApp(app) {
  const nextPinned = !app.pinned;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: nextPinned }),
    });
    toast(nextPinned ? t('pinSuccess') : t('unpinSuccess'));
    loadApps();
  } catch (err) {
    toast(t('requestFailed') + err.message, { error: true });
  }
}

/* Delete App Handler */
async function deleteApp(app) {
  const ok = await showConfirmModal({
    title: t('deleteAppTitle'),
    message: t('confirmDeleteApp').replace('{name}', app.name),
    confirmText: t('delete'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}`, { method: 'DELETE' });
    for (const [k, es] of activeRunStreams.entries()) {
      if (k.startsWith(`${app.id}/`)) {
        try { es.close(); } catch {}
        activeRunStreams.delete(k);
      }
    }
    for (const [k, v] of activeLiveItems.entries()) {
      if (v.appId === app.id) activeLiveItems.delete(k);
    }
    delete state.latestActivity[app.id];
    if (dockState.appId === app.id) {
      dockState.appId = null;
      dockState.history = [];
      dockState.selectedId = null;
      toggleDock(false);
    }
    toast(t('deleteOk'));
    loadApps();
  } catch (err) {
    toast(t('requestFailed') + err.message, { error: true });
  }
}

const MAX_LIVE_OUTPUT = 65536;

function attachRunStream(app, button, liveItem = null) {
  const runKey = `${app.id}/${button.id}`;
  if (!liveItem) {
    liveItem = activeLiveItems.get(runKey) || {
      id: 'live-' + Date.now(),
      appId: app.id,
      buttonId: button.id,
      label: button.label,
      outputFormat: button.outputFormat || 'text',
      running: true,
      output: '',
      startedAt: button.startedAt || Date.now()
    };
    activeLiveItems.set(runKey, liveItem);
    if (dockState.appId === app.id && !dockState.history.some(h => h.id === liveItem.id)) {
      dockState.history.unshift(liveItem);
    }
  }

  if (activeRunStreams.has(runKey)) {
    try { activeRunStreams.get(runKey).close(); } catch {}
    activeRunStreams.delete(runKey);
  }
  const streamUrl = `/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/stream`;
  const es = new EventSource(streamUrl);
  activeRunStreams.set(runKey, es);

  let rafPending = false;
  let richThrottleTimer = null;
  const scheduleOutputRender = () => {
    const fmt = liveItem.outputFormat || 'text';
    if (fmt === 'markdown' || fmt === 'json') {
      if (richThrottleTimer) return;
      richThrottleTimer = setTimeout(() => {
        richThrottleTimer = null;
        if (dockState.appId === app.id && dockState.selectedId === liveItem.id) {
          renderDockOutput();
        }
      }, 250);
      return;
    }
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (dockState.appId === app.id && dockState.selectedId === liveItem.id) {
        renderDockOutput();
      }
    });
  };

  es.addEventListener('init', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.runId && data.runId !== liveItem.id) {
        const oldId = liveItem.id;
        liveItem.id = data.runId;
        if (dockState.selectedId === oldId) dockState.selectedId = data.runId;
        if (dockState.appId === app.id) renderDockHistoryList();
      }
      if (data.output) {
        liveItem.output = String(data.output).slice(-MAX_LIVE_OUTPUT);
        if (dockState.appId === app.id && dockState.selectedId === liveItem.id) renderDockOutput();
      }
    } catch {}
  });

  es.addEventListener('data', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.chunk) {
        liveItem.output = (liveItem.output + data.chunk).slice(-MAX_LIVE_OUTPUT);
        scheduleOutputRender();
      }
    } catch {}
  });

  const finishStream = (exitCode, success, killed) => {
    if (richThrottleTimer) {
      clearTimeout(richThrottleTimer);
      richThrottleTimer = null;
    }
    liveItem.running = false;
    liveItem.exitCode = exitCode ?? null;
    liveItem.success = success ?? (exitCode === 0);
    liveItem.killed = killed ?? false;
    activeLiveItems.delete(runKey);
    if (dockState.appId === app.id) {
      renderDockHistoryList();
      if (dockState.selectedId === liveItem.id) renderDockOutput();
    }
    try { es.close(); } catch {}
    if (activeRunStreams.get(runKey) === es) activeRunStreams.delete(runKey);
    const liveApp = state.apps.find((a) => a.id === app.id);
    const liveBtn = liveApp?.buttons?.find((b) => b.id === button.id) || button;
    liveBtn.startedAt = null;
    liveBtn.state = 'idle';
    button.startedAt = null;
    button.state = 'idle';
    updateCardsTelemetry();
    updateGlobalStats();
    fetchLatestActivity(app.id);
    loadApps();
  };

  es.addEventListener('end', (e) => {
    try {
      const data = JSON.parse(e.data);
      const src = data.lastResult || data;
      if (!liveItem.output && src.output) {
        liveItem.output = String(src.output).slice(-MAX_LIVE_OUTPUT);
      }
      finishStream(src.exitCode, src.success, src.killed);
    } catch {
      finishStream(null, false, false);
    }
  });

  es.onerror = async () => {
    try { es.close(); } catch {}
    if (activeRunStreams.get(runKey) === es) activeRunStreams.delete(runKey);
    if (!activeLiveItems.has(runKey)) return;
    try {
      const statusRes = await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/status`);
      if (statusRes?.state === 'running') {
        return; // Command continues running in background; syncRunningButtonsStatus polls completion
      }
      const res = statusRes?.lastResult;
      if (res) {
        if (!liveItem.output && res.output) {
          liveItem.output = String(res.output).slice(-MAX_LIVE_OUTPUT);
        }
        finishStream(res.exitCode, res.success, res.killed);
        return;
      }
    } catch {}
    finishStream(null, false, false);
  };
}

/* Run / Cancel Handlers */
async function runButton(app, button, { params } = {}) {
  try {
    const payload = params ? { params } : {};
    const runRes = await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    toast(button.type === 'managed' ? t('started') : t('executed'));
    button.state = 'running';
    button.startedAt = Date.now();
    updateCardsTelemetry();
    updateGlobalStats();

    if (button.type === 'exec') {
      const isSwitchingApp = dockState.appId !== app.id;
      dockState.appId = app.id;
      highlightActiveCard(app.id);
      toggleDock(true);
      ensureCardVisibleAboveDock(app.id);

      const runKey = `${app.id}/${button.id}`;
      const runId = runRes?.runId || ('live-' + Date.now());
      const liveItem = {
        id: runId,
        appId: app.id,
        buttonId: button.id,
        label: button.label,
        outputFormat: button.outputFormat || 'text',
        params: params ? maskSecretParams(button.params || [], params) : undefined,
        running: true,
        output: '',
        startedAt: Date.now()
      };
      activeLiveItems.set(runKey, liveItem);

      if (isSwitchingApp) {
        dockState.history = [liveItem];
        dockState.selectedId = runId;
        renderDockHistoryList();
        renderDockOutput();

        api(`/api/apps/${encodeURIComponent(app.id)}/logs`).then((res) => {
          if (dockState.appId !== app.id) return;
          const entries = (res.entries || []).map(e => ({ ...e, appId: app.id }));
          const activeRuns = Array.from(activeLiveItems.values()).filter(it => it.appId === app.id);
          const existingIds = new Set(entries.map(e => e.id));
          const unmergedLive = activeRuns.filter(it => !existingIds.has(it.id));
          const keepFinishedLive = !existingIds.has(liveItem.id) && !unmergedLive.some(it => it.id === liveItem.id);
          dockState.history = keepFinishedLive
            ? [liveItem, ...unmergedLive, ...entries]
            : [...unmergedLive, ...entries];
          if (!dockState.selectedId || !dockState.history.some(h => h.id === dockState.selectedId)) {
            dockState.selectedId = liveItem.id;
          }
          renderDockHistoryList();
          renderDockOutput();
        }).catch(() => {});
      } else {
        dockState.history = dockState.history.filter(h => !h.appId || h.appId === app.id);
        dockState.history.unshift(liveItem);
        dockState.selectedId = runId;
        renderDockHistoryList();
        renderDockOutput();
      }

      attachRunStream(app, button, liveItem);
    }
  } catch (err) {
    button.startedAt = null;
    button.state = 'idle';
    if (err.status === 409) toast(t('busy'), { error: true });
    else toast(t('requestFailed') + err.message, { error: true });
    loadApps();
  }
}

async function cancelRun(app, button) {
  const ok = await showConfirmModal({
    title: t('cancelRunTitle'),
    message: t('confirmCancelRun'),
    confirmText: t('stop'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/buttons/${encodeURIComponent(button.id)}/cancel`, { method: 'POST' });
    toast(t('cancelOk'));
    loadApps();
  } catch (err) {
    toast(t('requestFailed') + err.message, { error: true });
  }
}

/* ==========================================================================
   Engine Hub Popover & System Toggles
   ========================================================================== */

function toggleEnginePopover() {
  closeTransientMenus({ keepPopover: true });
  const pop = $('#enginePopover');
  const btn = $('#engineBtn');
  if (!pop) return;
  const isNowHidden = pop.classList.toggle('hidden');
  pop.setAttribute('aria-hidden', String(isNowHidden));
  if (btn) btn.setAttribute('aria-expanded', String(!isNowHidden));
}

$('#engineBtn').addEventListener('click', toggleEnginePopover);
$('#closeEnginePopoverBtn').addEventListener('click', () => {
  const pop = $('#enginePopover');
  pop?.classList.add('hidden');
  pop?.setAttribute('aria-hidden', 'true');
  $('#engineBtn')?.setAttribute('aria-expanded', 'false');
});

async function waitForServer(maxSeconds = 15, { previousPid = null, expectedDaemon = null } = {}) {
  const attempts = maxSeconds * 2;
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const response = await fetch('/api/health');
      if (!response.ok) continue;
      const health = await response.json().catch(() => null);
      if (previousPid !== null && health?.pid === previousPid) continue;
      if (expectedDaemon !== null && typeof health?.daemon === 'boolean' && health.daemon !== expectedDaemon) continue;
      return true;
    } catch {}
  }
  return false;
}

$('#daemonSwitch').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  e.target.disabled = true;
  try {
    const health = await fetch('/api/health').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const previousPid = health?.pid ?? null;
    const res = await api('/api/system/daemon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (res.already) {
      toast(t('daemonOn'));
      await loadSystem();
      return;
    }
    toast(t('switching'));
    const recovered = await waitForServer(15, { previousPid, expectedDaemon: enabled });
    if (recovered) {
      toast(enabled ? t('daemonOn') : t('daemonOff'));
      await loadSystem();
      await loadApps();
    } else {
      toast(t('recoverTimeout'), { error: true });
    }
  } catch (err) {
    e.target.checked = !enabled;
    toast(t('requestFailed') + err.message, { error: true });
  } finally {
    e.target.disabled = false;
  }
});

$('#startupSwitch').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  e.target.disabled = true;
  try {
    const res = await api('/api/system/startup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (res.manual) {
      showManualStartupDialog(res.manual, enabled);
      e.target.checked = false;
    } else {
      toast(enabled ? t('startupOn') : t('startupOff'));
    }
    await loadSystem();
  } catch (err) {
    e.target.checked = !enabled;
    toast(t('requestFailed') + err.message, { error: true });
  } finally {
    e.target.disabled = false;
  }
});

function showManualStartupDialog(command, enabled) {
  const body = document.createElement('div');
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '10px';

  const text = document.createElement('p');
  text.textContent = t(enabled ? 'manualStartup' : 'manualUnstartup');

  const pre = document.createElement('pre');
  pre.className = 'tray-output-block';
  pre.textContent = command;

  const copyBtn = document.createElement('button');
  copyBtn.className = 'ghost-btn';
  copyBtn.textContent = t('copy');
  copyBtn.addEventListener('click', async () => {
    await copyText(command, t('copied'));
    copyBtn.textContent = t('copied');
  });

  body.append(text, pre, copyBtn);
  openDrawer({ title: t('startup'), body });
}

/* ==========================================================================
   Global Search, Shortcuts & Listeners
   ========================================================================== */

const searchInput = $('#searchInput');
const clearSearchBtn = $('#clearSearchBtn');
let searchDebounceTimer = null;

searchInput.addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  clearSearchBtn.classList.toggle('hidden', !state.searchQuery);
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(render, 120);
});

clearSearchBtn.addEventListener('click', () => {
  clearTimeout(searchDebounceTimer);
  searchInput.value = '';
  state.searchQuery = '';
  clearSearchBtn.classList.add('hidden');
  render();
  searchInput.focus();
});

$('#resetSearchBtn').addEventListener('click', () => {
  clearTimeout(searchDebounceTimer);
  searchInput.value = '';
  state.searchQuery = '';
  clearSearchBtn.classList.add('hidden');
  render();
});

// Lang switcher
$('#langBtn').addEventListener('click', () => {
  const next = currentLang === 'zh' ? 'en' : 'zh';
  setLang(next);
  $('#langBtn').textContent = t('langName');
  const fsText = $('#fsText');
  if (fsText) {
    fsText.textContent = $('#dockPanel')?.classList.contains('expanded') ? t('restore') : t('fullscreen');
  }
  updateEngineHubUI();
  updateGlobalStats();
  render();
  if (dockState.appId && !$('#dockPanel')?.classList.contains('collapsed')) {
    renderDockHistoryList();
    renderDockOutput();
  }
});
$('#langBtn').textContent = t('langName');

// AI Integration Modal
let mcpConfigCache = null;
let mcpConfigError = null;
let currentMcpTab = 'stdio';

async function openAiModal() {
  const modal = $('#aiModal');
  const codeBlock = $('#aiMcpCodeBlock');
  const tipEl = $('#aiMcpTip');
  const tabStdio = $('#aiTabStdio');
  const tabSse = $('#aiTabSse');
  const copyMcpBtn = $('#aiCopyMcpBtn');
  const copyDocBtn = $('#aiCopyDocBtn');
  const closeBtn = $('#aiModalCloseBtn');

  const prevFocus = document.activeElement;
  closeTransientMenus();
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  syncBackgroundInert();
  setTimeout(() => closeBtn?.focus(), 20);

  function renderMcpCode() {
    if (tipEl) {
      tipEl.innerHTML = renderSafeHtml(currentMcpTab === 'stdio' ? t('aiTipStdio') : t('aiTipSse'));
    }
    if (!mcpConfigCache) {
      codeBlock.textContent = mcpConfigError
        ? `// ${t('requestFailed')}${mcpConfigError}`
        : t('loadingText');
      return;
    }
    const config = currentMcpTab === 'stdio' ? mcpConfigCache.stdioConfig : mcpConfigCache.sseConfig;
    codeBlock.textContent = JSON.stringify(config, null, 2);
  }

  tabStdio.onclick = () => {
    currentMcpTab = 'stdio';
    tabStdio.classList.add('active');
    tabSse.classList.remove('active');
    renderMcpCode();
  };

  tabSse.onclick = () => {
    currentMcpTab = 'sse';
    tabSse.classList.add('active');
    tabStdio.classList.remove('active');
    renderMcpCode();
  };

  copyMcpBtn.onclick = async () => {
    if (!mcpConfigCache) return;
    const config = currentMcpTab === 'stdio' ? mcpConfigCache.stdioConfig : mcpConfigCache.sseConfig;
    await copyText(JSON.stringify(config, null, 2), t('mcpConfigCopied'));
  };

  copyDocBtn.onclick = async () => {
    try {
      const res = await api('/api/agent-guide');
      await copyText(res.content, t('aiUsageCopied'));
    } catch (err) {
      toast(t('requestFailed') + err.message, { error: true });
    }
  };

  let backdropMouseDown = false;
  function onAiMousedown(e) {
    backdropMouseDown = (e.target === modal);
  }
  function onAiTabKeydown(e) {
    if (!modal.classList.contains('hidden') && e.key === 'Tab') {
      trapFocusInContainer(modal, e);
    }
  }
  document.addEventListener('keydown', onAiTabKeydown, true);

  function closeModal() {
    document.removeEventListener('keydown', onAiTabKeydown, true);
    modal.removeEventListener('mousedown', onAiMousedown);
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    aiModalCloseHandler = null;
    syncBackgroundInert();
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      prevFocus.focus();
    }
  }

  aiModalCloseHandler = closeModal;
  closeBtn.onclick = closeModal;
  modal.addEventListener('mousedown', onAiMousedown);
  modal.onclick = (e) => {
    if (e.target === modal && backdropMouseDown) closeModal();
    backdropMouseDown = false;
  };

  if (!mcpConfigCache) {
    mcpConfigError = null;
    renderMcpCode();
    try {
      mcpConfigCache = await api('/api/system/mcp-config');
    } catch (err) {
      mcpConfigError = err.message || 'Unknown error';
      console.error('Failed to load MCP config:', err);
    }
  }
  renderMcpCode();
}

$('#copyAiUsageBtn').addEventListener('click', openAiModal);

// App Add Action
$('#addAppBtn').addEventListener('click', () => openAppForm());
document.querySelector('[data-action="add-app"]').addEventListener('click', () => openAppForm());
$('#overlay').addEventListener('click', closeDrawer);

let aiModalCloseHandler = null;

// Keyboard Shortcuts (close top-most open layer on Escape before Dock)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const aiModal = $('#aiModal');
    if (aiModal && !aiModal.classList.contains('hidden')) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (aiModalCloseHandler) {
        aiModalCloseHandler();
      } else {
        aiModal.classList.add('hidden');
        aiModal.setAttribute('aria-hidden', 'true');
        syncBackgroundInert();
      }
      return;
    }
    const dock = $('#dockPanel');
    const dockSearchInput = $('#dockSearchInput');
    if (document.activeElement === dockSearchInput) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      dockSearchInput?.blur();
      return;
    }
    if (dock && dock.classList.contains('expanded')) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggleDockExpand();
      return;
    }
    if (drawerCleanup) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeDrawer();
      return;
    }
    const pop = $('#enginePopover');
    if (pop && !pop.classList.contains('hidden')) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      pop.classList.add('hidden');
      pop.setAttribute('aria-hidden', 'true');
      const engineBtn = $('#engineBtn');
      engineBtn?.setAttribute('aria-expanded', 'false');
      engineBtn?.focus?.();
      return;
    }
    if (document.querySelector('.card-dropdown-menu:not(.hidden)')) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeTransientMenus({ keepPopover: true });
      return;
    }
    if (document.activeElement === searchInput) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      searchInput.blur();
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
});

// Close popover when clicked outside
document.addEventListener('click', (e) => {
  const pop = $('#enginePopover');
  const btn = $('#engineBtn');
  if (pop && btn && !pop.classList.contains('hidden') && !pop.contains(e.target) && !btn.contains(e.target)) {
    pop.classList.add('hidden');
    pop.setAttribute('aria-hidden', 'true');
    btn.setAttribute('aria-expanded', 'false');
  }
});

// Dark / Light Mode Switcher
function setMode(mode) {
  document.documentElement.setAttribute('data-mode', mode);
  localStorage.setItem('appdeck-mode', mode);
  const moon = $('#modeIconMoon');
  const sun = $('#modeIconSun');
  if (moon && sun) {
    moon.classList.toggle('hidden', mode === 'light');
    sun.classList.toggle('hidden', mode === 'dark');
  }
  if (mermaidInstance && dockState.appId && !$('#dockPanel')?.classList.contains('collapsed')) {
    renderDockOutput();
  }
}

function initMode() {
  const saved = localStorage.getItem('appdeck-mode') || 'dark';
  setMode(saved);
  $('#modeToggleBtn')?.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-mode') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    setMode(next);
  });
}

// Theme Palette Switcher
function setTheme(theme) {
  if (theme === 'indigo') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
  localStorage.setItem('appdeck-theme', theme);
  $$('.theme-dot').forEach((dot) => {
    dot.classList.toggle('active', dot.dataset.theme === theme);
  });
}

function initTheme() {
  const saved = localStorage.getItem('appdeck-theme') || 'indigo';
  setTheme(saved);
  $$('.theme-dot').forEach((dot) => {
    dot.addEventListener('click', () => setTheme(dot.dataset.theme));
  });
}

window.addEventListener('click', (e) => {
  if (!e.target.closest('.card-more-wrap')) {
    closeTransientMenus({ keepPopover: true });
  }
});

/* ==========================================================================
   Bootstrap Initialization
   ========================================================================== */

initMode();
initTheme();
initDock();
loadApps();
loadSystem();
clearInterval(state.pollTimer);
state.pollTimer = setInterval(refreshAppStatusBackground, 8000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    ensureElapsedTicker();
    refreshAppStatusBackground();
  }
});

