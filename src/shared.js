import net from 'node:net';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ID_RE = /^[a-z0-9-]+$/;
export const BUTTON_TYPES = ['managed', 'exec'];
export const BUTTON_OUTPUT_FORMATS = ['text', 'json', 'markdown'];
export const PARAM_TYPES = ['string', 'text', 'number', 'select', 'boolean', 'file', 'directory', 'secret'];
export const PARAM_NAME_RE = /^[a-zA-Z0-9_]+$/;

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico': 'image/x-icon',
};

export const MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
};

function stripBrackets(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

export const RESERVED_APP_IDS = new Set(['status']);

function stripIpv6Zone(hostname) {
  return hostname.replace(/%[a-z0-9._-]+$/i, '');
}

export function isLocalOrLanHostname(hostname) {
  if (!hostname || typeof hostname !== 'string') return false;
  const lower = hostname.toLowerCase();
  const bare = stripIpv6Zone(stripBrackets(lower));
  if (bare === 'localhost' || bare === '127.0.0.1' || bare === '::1') {
    return true;
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(lower)) {
    return true;
  }
  if (net.isIPv4(bare)) {
    const [a, b] = bare.split('.').map(Number);
    if (a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (net.isIPv6(bare)) {
    // ::1 (loopback), fc00::/7 (ULA), fe80::/10 (link-local), or IPv4-mapped loopback/private
    if (bare === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(bare)) return true;
    if (/^fe[89ab][0-9a-f]:/i.test(bare)) return true;
    if (bare.startsWith('::ffff:')) {
      const mapped = bare.slice(7);
      if (net.isIPv4(mapped)) return isLocalOrLanHostname(mapped);
      const mHex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
      if (mHex) {
        const hi = parseInt(mHex[1], 16);
        const lo = parseInt(mHex[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isLocalOrLanHostname(ipv4);
      }
    }
    return false;
  }
  return false;
}

export function isAllowedOrigin(originStr) {
  if (!originStr) return true;
  try {
    const normalized = String(originStr).replace(/(^https?:\/\/\[[^\]%]+)(?:%25|%)[^\]/]+(\])/i, '$1$2');
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isLocalOrLanHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function classifyHostHeader(hostHeader) {
  if (hostHeader === undefined) return 'ok';
  if (!hostHeader || typeof hostHeader !== 'string' || /[\x00-\x1f\x7f\s@\\/?#]/.test(hostHeader)) {
    return 'invalid';
  }
  try {
    const normalized = hostHeader.replace(/(^\[[^\]%]+)(?:%25|%)[^\]/]+(\])/i, '$1$2');
    const parsed = new URL(`http://${normalized}`);
    return isLocalOrLanHostname(parsed.hostname) ? 'ok' : 'forbidden';
  } catch {
    return 'invalid';
  }
}

export function normalizePort(port) {
  if (port === null || port === undefined || port === '') return null;
  if (typeof port === 'boolean' || typeof port === 'object') {
    throw new Error('port must be an integer between 1 and 65535');
  }
  if (typeof port === 'string' && port.trim() === '') return null;
  const num = typeof port === 'number' ? port : Number(String(port).trim());
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('port must be an integer between 1 and 65535');
  }
  return num;
}

export function normalizeUrl(url) {
  if (url === null || url === undefined || url === '') return null;
  if (typeof url !== 'string') throw new Error('url must be a string');
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('url must be a valid http:// or https:// URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('url must use http:// or https://');
  }
  return trimmed;
}

export function normalizeParam(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('param must be an object');
  const name = p.name;
  if (!name || typeof name !== 'string' || !PARAM_NAME_RE.test(name)) {
    throw new Error(`param name "${name}" invalid (a-zA-Z0-9_)`);
  }
  if (UNSAFE_PARAM_KEYS.has(name)) {
    throw new Error(`param name "${name}" is reserved`);
  }
  const label = p.label && typeof p.label === 'string' ? p.label : name;
  const type = p.type ?? 'string';
  if (!PARAM_TYPES.includes(type)) {
    throw new Error(`param type must be one of ${PARAM_TYPES.join(',')}`);
  }
  const required = Boolean(p.required);
  let def = p.default;
  if (def === undefined) {
    def = type === 'boolean' ? (required ? undefined : false) : (type === 'number' ? null : '');
  }
  const placeholder = p.placeholder ? String(p.placeholder) : '';
  const options = Array.isArray(p.options) ? p.options : [];
  return {
    name,
    label,
    type,
    required,
    default: def,
    placeholder,
    options,
  };
}

export function normalizeButton(input, { id } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('button must be an object');
  }
  const buttonId = id ?? input.id;
  if (!buttonId || typeof buttonId !== 'string' || !APP_ID_RE.test(buttonId)) {
    throw new Error(`button id "${buttonId}" invalid (a-z0-9-)`);
  }
  if (!input.label || typeof input.label !== 'string') throw new Error('label is required');
  if (!BUTTON_TYPES.includes(input.type)) throw new Error(`type must be one of ${BUTTON_TYPES.join(',')}`);
  const outputFormat = input.outputFormat ?? 'text';
  if (!BUTTON_OUTPUT_FORMATS.includes(outputFormat)) {
    throw new Error(`outputFormat must be one of ${BUTTON_OUTPUT_FORMATS.join(',')}`);
  }
  const params = [];
  if (Array.isArray(input.params)) {
    const seenParamNames = new Set();
    for (const p of input.params) {
      const normalized = normalizeParam(p);
      if (seenParamNames.has(normalized.name)) {
        throw new Error(`duplicate param name "${normalized.name}"`);
      }
      seenParamNames.add(normalized.name);
      params.push(normalized);
    }
  }
  if (input.command !== undefined && input.command !== null && typeof input.command !== 'string') {
    throw new Error('command must be a string or null');
  }
  if (input.cwd !== undefined && input.cwd !== null && typeof input.cwd !== 'string') {
    throw new Error('cwd must be a string or null');
  }
  if (input.shell !== undefined && typeof input.shell !== 'boolean') {
    throw new Error('shell must be a boolean');
  }
  return {
    id: buttonId,
    label: input.label,
    type: input.type,
    command: input.command ?? null,
    cwd: input.cwd ?? null,
    shell: input.shell ?? true,
    outputFormat,
    params,
  };
}

export function normalizeApp(input, { id } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('app must be an object');
  }
  const appId = id ?? input.id;
  if (!appId || typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
    throw new Error(`app id "${appId}" invalid (a-z0-9-)`);
  }
  if (RESERVED_APP_IDS.has(appId)) {
    throw new Error(`app id "${appId}" is reserved`);
  }
  if (!input.name || typeof input.name !== 'string') throw new Error('name is required');
  if (input.dir !== undefined && input.dir !== null && typeof input.dir !== 'string') {
    throw new Error('dir must be a string or null');
  }
  if (!Array.isArray(input.buttons ?? [])) {
    throw new Error('buttons must be an array');
  }
  const app = {
    id: appId,
    name: input.name,
    description: typeof input.description === 'string' ? input.description : String(input.description ?? ''),
    dir: input.dir ?? null,
    url: normalizeUrl(input.url),
    port: normalizePort(input.port),
    pinned: Boolean(input.pinned),
    pinnedAt: typeof input.pinnedAt === 'number' && Number.isFinite(input.pinnedAt) ? input.pinnedAt : null,
    buttons: [],
  };
  const seenButtonIds = new Set();
  for (const b of input.buttons ?? []) {
    const nb = normalizeButton(b);
    if (seenButtonIds.has(nb.id)) {
      throw new Error(`duplicate button id "${nb.id}"`);
    }
    seenButtonIds.add(nb.id);
    app.buttons.push(nb);
  }
  return app;
}

export function pm2Name(appId, buttonId) {
  return `${appId}-${buttonId}`;
}

export function buttonChanged(a, b) {
  return (
    a.type !== b.type ||
    a.command !== b.command ||
    a.cwd !== b.cwd ||
    a.shell !== b.shell ||
    a.outputFormat !== b.outputFormat ||
    JSON.stringify(a.params || []) !== JSON.stringify(b.params || [])
  );
}

function parseBoolParam(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === '' || s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  }
  return Boolean(val);
}

const UNSAFE_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertPrimitiveParam(label, val) {
  if (typeof val === 'object' && val !== null) {
    throw new Error(`参数 [${label}] 必须为基本类型值`);
  }
  if (typeof val === 'symbol' || typeof val === 'function') {
    throw new Error(`参数 [${label}] 值类型无效`);
  }
}

export function resolveParamsAndCommand(command, declaredParams = [], passedParams = {}) {
  if (passedParams !== undefined && passedParams !== null && (typeof passedParams !== 'object' || Array.isArray(passedParams))) {
    throw new Error('params must be an object');
  }
  const safePassed = passedParams || {};
  const resolvedParams = {};
  const extraEnv = {};

  if (declaredParams && declaredParams.length > 0) {
    for (const p of declaredParams) {
      if (UNSAFE_PARAM_KEYS.has(p.name)) continue;
      let val = Object.hasOwn(safePassed, p.name) ? safePassed[p.name] : undefined;
      if (val !== undefined && val !== null) {
        assertPrimitiveParam(p.label || p.name, val);
      }
      const isValMissing = val === undefined || val === null || (typeof val === 'string' && val.trim() === '');
      if (isValMissing) {
        const hasDefault = p.default !== undefined && p.default !== null && p.default !== '';
        if (p.required && !hasDefault) {
          throw new Error(`参数 [${p.label || p.name}] 为必填项`);
        }
        val = p.default !== undefined ? p.default : '';
      }
      if (p.type === 'number' && val !== '' && val !== null && val !== undefined) {
        if (typeof val === 'boolean' || typeof val === 'object') {
          throw new Error(`参数 [${p.label || p.name}] 必须为有效数字`);
        }
        val = Number(val);
        if (!Number.isFinite(val)) throw new Error(`参数 [${p.label || p.name}] 必须为有效数字`);
      } else if (p.type === 'boolean') {
        val = parseBoolParam(val);
      } else if (p.type === 'select' && Array.isArray(p.options) && p.options.length > 0 && val !== '') {
        const allowed = p.options.map((opt) => (typeof opt === 'object' && opt !== null ? String(opt.value) : String(opt)));
        if (!allowed.includes(String(val))) {
          throw new Error(`参数 [${p.label || p.name}] 取值不在允许列表中`);
        }
      }
      resolvedParams[p.name] = val;
      extraEnv[`PARAM_${p.name.toUpperCase()}`] = val === null || val === undefined ? '' : String(val);
    }
    for (const [k, v] of Object.entries(safePassed)) {
      if (!UNSAFE_PARAM_KEYS.has(k) && Object.hasOwn(safePassed, k) && !Object.hasOwn(resolvedParams, k) && PARAM_NAME_RE.test(k) && v !== undefined && v !== null) {
        assertPrimitiveParam(k, v);
        resolvedParams[k] = v;
        extraEnv[`PARAM_${k.toUpperCase()}`] = String(v);
      }
    }
  } else {
    for (const [k, v] of Object.entries(safePassed)) {
      if (!UNSAFE_PARAM_KEYS.has(k) && Object.hasOwn(safePassed, k) && PARAM_NAME_RE.test(k) && v !== undefined && v !== null) {
        assertPrimitiveParam(k, v);
        resolvedParams[k] = v;
        extraEnv[`PARAM_${k.toUpperCase()}`] = String(v);
      }
    }
  }

  const resolvedCommand = (command || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    if (UNSAFE_PARAM_KEYS.has(key)) return '';
    const v = Object.hasOwn(resolvedParams, key)
      ? resolvedParams[key]
      : (Object.hasOwn(safePassed, key) ? safePassed[key] : '');
    if (typeof v === 'object' && v !== null) return '';
    return String(v ?? '');
  });

  return { resolvedCommand, resolvedParams, extraEnv };
}

export function clampPositiveTimeoutMs(ms, fallback = 30000) {
  const num = Number(ms);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(1, Math.floor(num)), 2147483647);
}

export function aggregateAppLogs(app, listHistoryFn, { buttonId = null, limit = null } = {}) {
  let buttonsToCheck = app.buttons || [];
  if (buttonId) {
    buttonsToCheck = buttonsToCheck.filter((b) => b.id === buttonId);
  }
  const entries = [];
  for (const b of buttonsToCheck) {
    for (const e of listHistoryFn(app.id, b.id)) {
      entries.push({
        ...e,
        appId: app.id,
        buttonId: b.id,
        label: b.label,
        outputFormat: b.outputFormat || e.outputFormat || 'text',
        params: e.params || undefined,
      });
    }
  }
  entries.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const total = entries.length;
  const sliced = limit && Number.isInteger(limit) && limit > 0 ? entries.slice(0, limit) : entries;
  return { entries: sliced, total };
}

export async function startManagedButtonPm2(pm2, { appId, buttonId, command, cwd, env = {} }) {
  const name = pm2Name(appId, buttonId);
  const status = await pm2.status(name).catch(() => ({ online: false, exists: false }));
  if (status.online) {
    return { alreadyRunning: true, name };
  }
  if (status.exists) {
    await pm2.delete(name).catch(() => {});
  }
  const shell = process.platform === 'win32' ? 'cmd' : 'bash';
  const flag = process.platform === 'win32' ? '/c' : '-c';
  await pm2.start({ name, script: shell, cwd, args: [flag, command], env });
  return { alreadyRunning: false, name };
}

export function redactParamsForHistory(declaredParams = [], resolvedParams = {}) {
  if (!resolvedParams || Object.keys(resolvedParams).length === 0) return undefined;
  const secretKeys = new Set(
    (declaredParams || []).filter((p) => p.type === 'secret').map((p) => p.name)
  );
  if (secretKeys.size === 0) return resolvedParams;
  const masked = {};
  for (const [k, v] of Object.entries(resolvedParams)) {
    masked[k] = secretKeys.has(k) && v !== '' && v !== null && v !== undefined ? '***' : v;
  }
  return masked;
}

export function probeTcp(port, host = '127.0.0.1', timeoutMs = 2000) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function isEntryModule(
  importMetaUrl,
  { argv1 = process.argv[1], pmExecPath = process.env.pm_exec_path } = {}
) {
  if (!argv1) return false;
  const candidate =
    pmExecPath && /(?:^|[\\/])ProcessContainer(?:Fork)?\.js$/.test(argv1)
      ? pmExecPath
      : argv1;
  try {
    return realpathSync(resolve(candidate)) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
