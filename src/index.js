#!/usr/bin/env node
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, statSync, accessSync, writeFileSync, unlinkSync, constants as fsConstants } from 'node:fs';
import { readFile, realpath, stat, lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, normalize, resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Executor } from './executor.js';
import { Pm2, extractPm2Status, restoreManagedFromDump } from './pm2.js';
import { createServiceManager, isDaemonProcess } from './service.js';
import { Store } from './store.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createMcpServer } from './mcp.js';
import {
  MIME,
  MEDIA_MIME,
  isAllowedOrigin,
  classifyHostHeader,
  normalizeApp,
  normalizeButton,
  pm2Name,
  buttonChanged,
  resolveParamsAndCommand,
  redactParamsForHistory,
  probeTcp,
  aggregateAppLogs,
  startManagedButtonPm2,
  isEntryModule,
} from './shared.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_PORT = 6969;
const DEFAULT_DATA_DIR = join(homedir(), '.app-deck');
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MCP_SESSIONS = 32;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

function getAllowedMediaRoots(store) {
  const roots = [resolve(tmpdir()), resolve(projectRoot)];
  const homeNorm = resolve(homedir());
  const fsRoot = resolve('/');
  const dataDirNorm = store?.dataDir ? resolve(store.dataDir) : null;
  if (store && typeof store.listApps === 'function') {
    for (const app of store.listApps()) {
      if (!app.dir || typeof app.dir !== 'string') continue;
      const normDir = resolve(app.dir);
      // Exclude filesystem root, user home root, and internal App-Deck dataDir from broad media serving
      if (normDir === fsRoot || normDir === homeNorm || (dataDirNorm && isWithinRoot(normDir, dataDirNorm))) continue;
      roots.push(normDir);
    }
  }
  return roots;
}

function isWithinRoot(targetPath, rootPath) {
  const cleanRoot = resolve(rootPath);
  const cleanTarget = resolve(targetPath);
  const prefix = cleanRoot.endsWith(sep) ? cleanRoot : `${cleanRoot}${sep}`;
  return cleanTarget === cleanRoot || cleanTarget.startsWith(prefix);
}

export function isAllowedMediaPath(filePath, store) {
  if (!filePath || typeof filePath !== 'string') return false;
  const cleanPath = resolve(filePath);
  if (store?.dataDir && isWithinRoot(cleanPath, store.dataDir)) return false;
  return getAllowedMediaRoots(store).some((root) => isWithinRoot(cleanPath, root));
}

async function resolveRealMediaPath(filePath, store) {
  if (!isAllowedMediaPath(filePath, store)) return { allowed: false, exists: false, realPath: null };
  let realTarget;
  try {
    realTarget = await realpath(filePath);
  } catch (err) {
    try {
      const lst = await lstat(filePath);
      if (lst.isSymbolicLink()) return { allowed: false, exists: false, realPath: null };
    } catch {}
    return { allowed: true, exists: false, realPath: null, errCode: err?.code };
  }
  const realHome = await realpath(homedir()).catch(() => resolve(homedir()));
  const realFsRoot = await realpath('/').catch(() => resolve('/'));
  let realDataDir = null;
  if (store?.dataDir) {
    try {
      realDataDir = await realpath(store.dataDir);
      if (isWithinRoot(realTarget, realDataDir)) return { allowed: false, exists: true, realPath: null };
    } catch {}
  }
  const roots = getAllowedMediaRoots(store);
  for (const r of roots) {
    try {
      const realRoot = await realpath(r);
      // Block symlinks pointing directly to /, homedir, or internal dataDir
      if (realRoot === realFsRoot || realRoot === realHome || (realDataDir && isWithinRoot(realRoot, realDataDir))) {
        continue;
      }
      if (isWithinRoot(realTarget, realRoot)) return { allowed: true, exists: true, realPath: realTarget };
    } catch {}
  }
  return { allowed: false, exists: true, realPath: null };
}

function send(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) {
      try { res.end(); } catch {}
    }
    return;
  }
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const type = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json';
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(data);
}

function badRequest(res, msg) {
  send(res, 400, { error: msg });
}

function notFound(res) {
  send(res, 404, { error: 'not found' });
}

function methodNotAllowed(res, allow = 'POST') {
  send(res, 405, { error: 'Method not allowed' }, { Allow: allow });
}

async function readBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      const err = new Error('payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  if (totalBytes === 0) return {};
  const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON body must be an object');
  }
  return parsed;
}

async function teardownButton(pm2, runs, appId, button, withManagedLock = async (_key, fn) => fn()) {
  const key = `${appId}/${button.id}`;
  const run = runs[key];
  if (run?.executor) {
    run.executor._torndown = true;
    run.executor.cancel();
    delete runs[key];
  } else {
    delete runs[key];
  }
  if (button.type === 'managed') {
    await withManagedLock(key, async () => {
      try {
        await pm2.delete(pm2Name(appId, button.id));
      } catch {}
    });
  }
}

export function createServer({ store, pm2Path, publicDir = join(__dirname, '..', 'public'), port = DEFAULT_PORT, host = '127.0.0.1', selfExit = () => process.exit(0), elevate = true, startupHome = homedir(), openTerminal = openNativeTerminal, service } = {}) {
  const pm2 = new Pm2({ pm2Path });
  const serviceManager = service ?? createServiceManager({
    port,
    host,
    projectRoot,
    dataDir: store?.dataDir ?? DEFAULT_DATA_DIR,
  });
  const runs = {};
  const managedLocks = new Map();
  let historySaveChain = Promise.resolve();
  let servicePending = false;

  async function withManagedLock(key, fn) {
    const prev = managedLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {}).finally(() => {
      if (managedLocks.get(key) === tail) {
        managedLocks.delete(key);
      }
    });
    managedLocks.set(key, tail);
    return run;
  }

  async function persistHistory(appId, buttonId, entry) {
    store.addHistory(appId, buttonId, entry);
    const key = `${appId}/${buttonId}`;
    const next = historySaveChain
      .then(async () => {
        await store.saveHistory();
      })
      .catch((err) => {
        console.error(`[app-deck] persistHistory error for ${key}:`, err);
      });
    historySaveChain = next;
    return next;
  }

  function buildAppView(app, pm2List) {
    const buttons = [];
    for (const b of app.buttons) {
      const key = `${app.id}/${b.id}`;
      const v = { ...b, state: 'idle' };
      if (b.type === 'managed') {
        const status = extractPm2Status(pm2List, pm2Name(app.id, b.id));
        v.state = status.online ? 'running' : 'idle';
        if (status.online && status.uptime) {
          v.startedAt = status.uptime;
        }
      } else if (runs[key]) {
        v.state = runs[key].state;
        if (runs[key].startedAt) v.startedAt = runs[key].startedAt;
      }
      buttons.push(v);
    }
    return { ...app, buttons };
  }

  async function appView(app) {
    const hasManaged = app.buttons.some((b) => b.type === 'managed');
    const pm2List = hasManaged ? await pm2.list().catch(() => []) : [];
    return buildAppView(app, pm2List);
  }

  const mcpSessions = new Map();

  const server = http.createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin)) {
        return send(res, 403, { error: 'Forbidden: cross-origin access from external origin denied' });
      }
      const hostStatus = classifyHostHeader(req.headers.host);
      if (hostStatus === 'invalid') {
        return badRequest(res, 'invalid Host header');
      }
      if (hostStatus === 'forbidden') {
        return send(res, 403, { error: 'Forbidden: untrusted Host header' });
      }

      const rawUrl = req.url || '/';
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
        return badRequest(res, 'invalid request URL');
      }

      let url;
      try {
        url = new URL(rawUrl, `http://${req.headers.host ?? 'localhost'}`);
      } catch {
        return badRequest(res, 'invalid request URL');
      }

      const { pathname } = url;
      const parts = pathname.split('/').filter(Boolean);

      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      const referer = req.headers.referer;
      let refererAllowed = true;
      if (referer) {
        try {
          refererAllowed = isAllowedOrigin(new URL(referer).origin);
        } catch {
          refererAllowed = false;
        }
      }
      const isHealthEndpoint = pathname === '/api/health';
      if (!isHealthEndpoint && (pathname === '/sse' || pathname === '/messages' || pathname.startsWith('/api/'))) {
        if (secFetchSite === 'cross-site' || !refererAllowed) {
          return send(res, 403, { error: 'Forbidden: cross-site request denied' });
        }
      }

      if (pathname === '/sse' && req.method === 'GET') {
        if (mcpSessions.size >= MAX_MCP_SESSIONS) {
          return send(res, 503, { error: 'Too many active MCP SSE sessions' });
        }
        const sseTransport = new SSEServerTransport('/messages', res);
        const addr = server.address();
        let baseUrl;
        if (addr && typeof addr === 'object' && addr.port) {
          const h = addr.address === '0.0.0.0' || addr.address === '::' || !addr.address ? '127.0.0.1' : addr.address;
          const formattedHost = h.includes(':') ? `[${h}]` : h;
          baseUrl = `http://${formattedHost}:${addr.port}`;
        }
        const mcp = createMcpServer({ store, baseUrl, pm2Path });
        mcpSessions.set(sseTransport.sessionId, { transport: sseTransport, mcp });
        req.on('close', () => {
          mcpSessions.delete(sseTransport.sessionId);
          mcp.close().catch(() => {});
          sseTransport.close?.().catch?.(() => {});
        });
        try {
          await mcp.connect(sseTransport);
        } catch (err) {
          mcpSessions.delete(sseTransport.sessionId);
          mcp.close().catch(() => {});
          throw err;
        }
        return;
      }
      if (pathname === '/messages') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        const sessionId = url.searchParams.get('sessionId');
        const session = mcpSessions.get(sessionId);
        if (!session) {
          return send(res, 404, { error: 'Session not found' });
        }
        await session.transport.handlePostMessage(req, res);
        return;
      }
      if (pathname.startsWith('/api/')) {
        await route(parts, req, res, url);
      } else {
        await serveStatic(req, url, res);
      }
    } catch (err) {
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      if (err.status === 413) return send(res, 413, { error: err.message });
      if (err.message === 'invalid JSON body' || err.message === 'JSON body must be an object') {
        return badRequest(res, err.message);
      }
      console.error('[app-deck] request error:', err);
      send(res, 500, { error: err.message });
    }
  });

  server._cancelAllActiveRuns = () => {
    for (const key of Object.keys(runs)) {
      try { runs[key]?.executor?.cancel(); } catch {}
    }
  };

  async function route(parts, req, res, url) {
    const [prefix, resource, appId, subResource, buttonId, action] = parts;
    if (prefix !== 'api') return notFound(res);
    if (resource === 'health' && parts.length === 2) return handleHealth(req, res);
    if (resource === 'media' && parts.length === 2) return handleMedia(req, res, url);
    if (resource === 'system' && parts.length === 3) return handleSystem(appId, req, res, url);
    if (resource === 'export' && parts.length === 2) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return send(res, 200, { apps: store.listApps() });
    }
    if (resource === 'import' && parts.length === 2) return handleImport(req, res);
    if ((resource === 'agent-guide' || resource === 'aiusage') && parts.length === 2) return handleAgentGuide(req, res);
    if (resource !== 'apps') return notFound(res);

    if (appId === 'status' && parts.length === 3) return handleAllAppsStatus(req, res);
    if (appId === undefined) return handleApps(req, res);
    if (subResource === 'logs' && parts.length === 4) return handleAppLogs(req, res, appId, url);
    if (subResource === 'logs' && parts.length === 5) return handleAppLogEntry(req, res, appId, parts[4]);
    if (subResource === 'status' && parts.length === 4) return handleAppStatus(req, res, appId);
    if (subResource === 'open-terminal' && parts.length === 4) return handleOpenTerminal(req, res, appId);
    if (subResource === undefined) return handleApp(req, res, appId);
    if (subResource !== 'buttons') return notFound(res);
    if (buttonId === undefined) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      const app = store.getApp(appId);
      if (!app) return notFound(res);
      return send(res, 200, app.buttons);
    }
    if (action === undefined) return handleButton(req, res, appId, buttonId);
    if (action === 'run') return handleRun(req, res, appId, buttonId);
    if (action === 'cancel') return handleCancel(req, res, appId, buttonId);
    if (action === 'status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return handleStatus(res, appId, buttonId);
    }
    if (action === 'logs' && parts.length === 6) return handleLogs(req, res, appId, buttonId);
    if (action === 'logs' && parts.length === 7) return handleButtonLogEntry(req, res, appId, buttonId, parts[6]);
    if (action === 'stream') return handleStream(req, res, appId, buttonId);
    return notFound(res);
  }

  function handleHealth(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    send(res, 200, { status: 'ok', pid: process.pid, daemon: isDaemonProcess(process.env) });
  }

  async function handleMedia(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    const filePath = url.searchParams.get('path');
    if (!filePath) return badRequest(res, 'path parameter is required');
    const check = await resolveRealMediaPath(filePath, store);
    if (!check.allowed) {
      return send(res, 403, { error: 'Forbidden: access to path outside allowed directories is denied' });
    }
    if (!check.exists || !check.realPath) return notFound(res);

    const ext = extname(check.realPath).toLowerCase();
    const type = MEDIA_MIME[ext];
    if (!type) {
      return send(res, 403, { error: 'Forbidden: file extension is not an allowed media type' });
    }

    try {
      const stats = await stat(check.realPath);
      if (!stats.isFile()) return notFound(res);
      const baseHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      };
      if (ext === '.svg') {
        baseHeaders['Content-Disposition'] = 'attachment';
        baseHeaders['Content-Security-Policy'] = 'sandbox';
      }

      const rangeHeader = req.headers.range;
      let start = 0;
      let end = stats.size - 1;
      let statusCode = 200;

      if (rangeHeader) {
        if (stats.size === 0) {
          return send(res, 416, { error: 'Range Not Satisfiable' }, { 'Content-Range': 'bytes */0' });
        }
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!m) {
          return send(res, 416, { error: 'Invalid Range header' }, { 'Content-Range': `bytes */${stats.size}` });
        }
        if (m[1] === '' && m[2] === '') {
          return send(res, 416, { error: 'Invalid Range header' }, { 'Content-Range': `bytes */${stats.size}` });
        }
        if (m[1] === '') {
          const suffix = Number(m[2]);
          start = Math.max(0, stats.size - suffix);
          end = stats.size - 1;
        } else {
          start = Number(m[1]);
          end = m[2] !== '' ? Math.min(Number(m[2]), stats.size - 1) : stats.size - 1;
        }
        if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= stats.size) {
          return send(res, 416, { error: 'Range Not Satisfiable' }, { 'Content-Range': `bytes */${stats.size}` });
        }
        statusCode = 206;
        baseHeaders['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
        baseHeaders['Content-Length'] = end - start + 1;
      } else {
        baseHeaders['Content-Length'] = stats.size;
      }

      if (req.method === 'HEAD') {
        res.writeHead(statusCode, baseHeaders);
        res.end();
        return;
      }

      const streamOpts = stats.size === 0 ? undefined : { start, end };
      const stream = createReadStream(check.realPath, streamOpts);
      stream.once('open', () => {
        if (res.headersSent || res.destroyed) {
          stream.destroy();
          return;
        }
        res.writeHead(statusCode, baseHeaders);
        stream.pipe(res);
      });
      stream.on('error', (err) => {
        stream.destroy();
        if (!res.headersSent) {
          if (err?.code === 'EACCES' || err?.code === 'EPERM') send(res, 403, { error: 'Forbidden' });
          else if (err?.code === 'ENOENT') notFound(res);
          else send(res, 500, { error: 'Failed to read media file' });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      res.on('close', () => stream.destroy());
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') send(res, 403, { error: 'Forbidden' });
      else if (err?.code === 'ENOENT') notFound(res);
      else send(res, 500, { error: err?.message || 'Failed to read media file' });
    }
  }

  async function handleAgentGuide(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    try {
      const content = await readFile(join(projectRoot, 'docs', 'AGENT_GUIDE.md'), 'utf8');
      send(res, 200, { content });
    } catch (err) {
      if (err?.code === 'ENOENT') send(res, 404, { error: 'AGENT_GUIDE.md not found' });
      else send(res, 500, { error: err?.message || 'Failed to read AGENT_GUIDE.md' });
    }
  }

  function afterResponseFlush(res, fn) {
    let ran = false;
    const trigger = () => {
      if (ran) return;
      ran = true;
      setTimeout(fn, 80).unref();
    };
    res.once('finish', trigger);
    setTimeout(trigger, 300).unref();
  }

  async function handleSystem(action, req, res, url) {
    if (action === 'status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      const [svc, installed] = await Promise.all([
        serviceManager.status().catch(() => ({ daemon: false, startup: false, backend: 'unsupported', supported: false })),
        pm2.isInstalled().catch(() => false),
      ]);
      send(res, 200, {
        daemon: Boolean(svc.daemon),
        startup: Boolean(svc.startup),
        backend: svc.backend ?? 'unsupported',
        supported: Boolean(svc.supported),
        pm2Installed: installed,
      });
    } else if (action === 'daemon') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readBody(req);
      const enabled = body.enabled === true;
      if (serviceManager.backend() === 'unsupported') {
        return send(res, 503, { error: 'native service unsupported on this platform' });
      }
      if (servicePending) return send(res, 409, { error: 'service operation in progress' });
      servicePending = true;
      try {
        if (enabled) {
          if (isDaemonProcess(process.env)) {
            send(res, 200, { enabled: true, already: true, manual: null });
            return;
          }
          if (process.platform === 'linux' && process.env.APP_DECK_UNIT === 'startup') {
            // Booted via startup-only systemd unit; flush 200 first before systemctl restart replaces this process
            send(res, 200, { enabled: true, already: false, manual: null });
            afterResponseFlush(res, async () => {
              server.closeIdleConnections?.();
              server.closeAllConnections?.();
              try { server.close(() => {}); } catch {}
              await serviceManager.enableDaemon().catch(() => {});
              setTimeout(() => selfExit(), 200).unref();
            });
            return;
          }
          const result = await serviceManager.enableDaemon();
          send(res, 200, { enabled: true, already: false, manual: result?.manual ?? null });
          afterResponseFlush(res, () => {
            server.closeIdleConnections?.();
            server.closeAllConnections?.();
            selfExit();
          });
        } else if (isDaemonProcess(process.env)) {
          const childEnv = { ...process.env };
          delete childEnv.APP_DECK_DAEMON;
          delete childEnv.NODE_APP_INSTANCE;
          const child = spawn(process.execPath, [join(projectRoot, 'src/index.js')], {
            cwd: projectRoot,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: childEnv,
          });
          child.on('error', () => {});
          child.unref();
          send(res, 200, { enabled: false, manual: null });
          afterResponseFlush(res, async () => {
            server.closeIdleConnections?.();
            server.closeAllConnections?.();
            try { server.close(() => {}); } catch {}
            await serviceManager.disableDaemon().catch(() => {});
            setTimeout(() => selfExit(), 200).unref();
          });
        } else {
          const result = await serviceManager.disableDaemon();
          send(res, 200, { enabled: false, manual: result?.manual ?? null });
        }
      } catch (err) {
        send(res, 500, { error: err.message });
      } finally {
        servicePending = false;
      }
    } else if (action === 'startup') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readBody(req);
      const enabled = body.enabled === true;
      if (serviceManager.backend() === 'unsupported') {
        return send(res, 503, { error: 'native service unsupported on this platform' });
      }
      if (servicePending) return send(res, 409, { error: 'service operation in progress' });
      servicePending = true;
      try {
        const result = await serviceManager.setStartup(enabled);
        send(res, 200, { enabled, manual: result?.manual ?? null });
      } catch (err) {
        send(res, 500, { error: err.message });
      } finally {
        servicePending = false;
      }
    } else if (action === 'mcp-config') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      const mcpPath = join(projectRoot, 'src', 'mcp.js');
      const host = url.host || `127.0.0.1:${DEFAULT_PORT}`;
      const protocol = req.socket && req.socket.encrypted ? 'https' : 'http';
      const sseUrl = `${protocol}://${host}/sse`;
      send(res, 200, {
        mcpPath,
        nodePath: process.execPath,
        sseUrl,
        stdioConfig: {
          mcpServers: {
            'app-deck': {
              command: 'node',
              args: [mcpPath],
            },
          },
        },
        sseConfig: {
          mcpServers: {
            'app-deck': {
              url: sseUrl,
            },
          },
        },
      });
    } else {
      notFound(res);
    }
  }

  async function handleImport(req, res) {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readBody(req);
    if (!Array.isArray(body.apps)) return badRequest(res, 'apps must be an array');
    const apps = [];
    const seenIds = new Set();
    try {
      for (const a of body.apps) {
        const norm = normalizeApp(a, { id: a?.id });
        if (seenIds.has(norm.id)) {
          throw new Error(`duplicate app id "${norm.id}"`);
        }
        seenIds.add(norm.id);
        apps.push(norm);
      }
    } catch (err) {
      return badRequest(res, err.message);
    }
    for (const oldApp of store.listApps()) {
      for (const b of oldApp.buttons) {
        await teardownButton(pm2, runs, oldApp.id, b, withManagedLock);
      }
    }
    store.apps = apps;
    await store.save();
    send(res, 200, { apps: apps.length });
  }

  async function handleApps(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      let apps = store.listApps();
      // 置顶排序：pinned 在前（按 pinnedAt 倒序，最新置顶最前），非 pinned 保持原序
      const pinned = apps.filter((a) => a.pinned).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
      const unpinned = apps.filter((a) => !a.pinned);
      apps = [...pinned, ...unpinned];
      const hasAnyManaged = apps.some((a) => a.buttons.some((b) => b.type === 'managed'));
      const pm2List = hasAnyManaged ? await pm2.list().catch(() => []) : [];
      const views = apps.map((a) => buildAppView(a, pm2List));
      send(res, 200, views);
    } else if (req.method === 'POST') {
      const body = await readBody(req);
      let app;
      try {
        const customId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `app-${randomBytes(3).toString('hex')}`;
        app = normalizeApp(body, { id: customId });
      } catch (err) {
        return badRequest(res, err.message);
      }
      if (store.getApp(app.id)) return send(res, 409, { error: 'app already exists' });
      store.upsertApp(app);
      await store.save();
      send(res, 201, app);
    } else {
      methodNotAllowed(res, 'GET, HEAD, POST');
    }
  }

  async function reconcileAppButtons(existingApp, nextApp) {
    if (!existingApp) return false;
    let historyDirty = false;
    const dirChanged = (existingApp.dir ?? null) !== (nextApp.dir ?? null);
    for (const b of existingApp.buttons) {
      const newButton = nextApp.buttons.find((nb) => nb.id === b.id);
      const cwdInheritedAndChanged = Boolean(newButton && dirChanged && b.cwd === null && newButton.cwd === null && b.type === 'managed');
      if (!newButton || buttonChanged(b, newButton) || cwdInheritedAndChanged) {
        await teardownButton(pm2, runs, nextApp.id, b, withManagedLock);
      }
      if (!newButton) {
        store.deleteHistory(nextApp.id, b.id);
        historyDirty = true;
      }
    }
    return historyDirty;
  }

  async function handleApp(req, res, appId) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const app = store.getApp(appId);
      if (!app) return notFound(res);
      send(res, 200, await appView(app));
    } else if (req.method === 'PUT') {
      const body = await readBody(req);
      let app;
      try {
        app = normalizeApp(body, { id: appId });
      } catch (err) {
        return badRequest(res, err.message);
      }
      const existing = store.getApp(appId);
      const historyDirty = await reconcileAppButtons(existing, app);
      store.upsertApp(app);
      await store.save();
      if (historyDirty) await store.saveHistory();
      send(res, 200, app);
    } else if (req.method === 'PATCH') {
      const app = store.getApp(appId);
      if (!app) return notFound(res);
      const body = await readBody(req);
      let merged;
      try {
        merged = normalizeApp({ ...app, ...body, id: appId }, { id: appId });
      } catch (err) {
        return badRequest(res, err.message);
      }
      // 置顶/取消置顶：置顶时刷新 pinnedAt，取消置顶清空
      if ('pinned' in body) {
        merged.pinned = body.pinned === true;
        merged.pinnedAt = merged.pinned ? Date.now() : null;
      }
      const shouldReconcile = 'buttons' in body || (app.dir ?? null) !== (merged.dir ?? null);
      const historyDirty = shouldReconcile ? await reconcileAppButtons(app, merged) : false;
      store.upsertApp(merged);
      await store.save();
      if (historyDirty) await store.saveHistory();
      send(res, 200, merged);
    } else if (req.method === 'DELETE') {
      const app = store.getApp(appId);
      if (app) {
        for (const b of app.buttons) {
          await teardownButton(pm2, runs, appId, b, withManagedLock);
        }
        store.deleteAppHistory(appId);
        await store.saveHistory();
      }
      store.deleteApp(appId);
      await store.save();
      send(res, 200, { ok: true });
    } else {
      methodNotAllowed(res, 'GET, HEAD, PUT, PATCH, DELETE');
    }
  }

  async function handleButton(req, res, appId, buttonId) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const body = await readBody(req);
      let button;
      try {
        if (req.method === 'PUT') {
          button = normalizeButton(body, { id: buttonId });
        } else {
          const existing = store.getButton(appId, buttonId);
          if (!existing) return notFound(res);
          button = normalizeButton({ ...existing, ...body }, { id: buttonId });
        }
      } catch (err) {
        return badRequest(res, err.message);
      }
      const existingButton = store.getButton(appId, buttonId);
      if (existingButton && buttonChanged(existingButton, button)) {
        await teardownButton(pm2, runs, appId, existingButton, withManagedLock);
      }
      store.upsertButton(appId, button);
      await store.save();
      send(res, 200, button);
    } else if (req.method === 'DELETE') {
      const existing = store.getButton(appId, buttonId);
      if (!existing) return notFound(res);
      await teardownButton(pm2, runs, appId, existing, withManagedLock);
      store.deleteHistory(appId, buttonId);
      store.deleteButton(appId, buttonId);
      await store.save();
      await store.saveHistory();
      send(res, 200, { ok: true });
    } else {
      methodNotAllowed(res, 'PUT, PATCH, DELETE');
    }
  }

  async function handleRun(req, res, appId, buttonId) {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readBody(req);
    const passedParams = body.params ?? {};

    const initialApp = store.getApp(appId);
    if (!initialApp) return notFound(res);
    const initialButton = store.getButton(appId, buttonId);
    if (!initialButton) return notFound(res);

    const prepareRun = (targetApp, targetButton) => {
      if (!targetButton.command) {
        send(res, 400, { error: '请先配置项目路径与项目按钮的脚本' });
        return null;
      }
      const cwd = targetButton.cwd ?? targetApp.dir;
      if (!cwd) {
        send(res, 400, { error: '请先配置项目路径与项目按钮的脚本' });
        return null;
      }
      let resolvedCommand, resolvedParams, extraEnv;
      try {
        const resParams = resolveParamsAndCommand(targetButton.command, targetButton.params || [], passedParams);
        resolvedCommand = resParams.resolvedCommand;
        resolvedParams = resParams.resolvedParams;
        extraEnv = resParams.extraEnv;
      } catch (err) {
        badRequest(res, err.message);
        return null;
      }
      const historyParams = redactParamsForHistory(targetButton.params || [], resolvedParams);
      return { cwd, resolvedCommand, extraEnv, historyParams };
    };

    const key = `${appId}/${buttonId}`;
    const runId = `r${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

    if (initialButton.type === 'exec') {
      const prepared = prepareRun(initialApp, initialButton);
      if (!prepared) return;
      if (runs[key]?.state === 'running') {
        return send(res, 409, { error: 'already running' });
      }
      const run = { state: 'running', executor: null, startedAt: null, runId };
      runs[key] = run;
      const executor = new Executor({
        command: prepared.resolvedCommand,
        cwd: prepared.cwd,
        shell: initialButton.shell,
        env: prepared.extraEnv,
      });
      run.executor = executor;
      executor.on('running', ({ startedAt }) => {
        run.startedAt = startedAt;
      });
      executor.on('finished', (result) => {
        if (executor._torndown) return;
        const entry = {
          id: runId,
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
          exitCode: result.exitCode,
          success: result.success,
          killed: result.killed,
          summary: result.summary,
          output: result.output,
          outputFormat: initialButton.outputFormat ?? 'text',
          params: prepared.historyParams,
        };
        persistHistory(appId, buttonId, entry).catch(() => {});
        runs[key] = { state: 'idle', lastResult: result };
      });
      try {
        executor.start();
      } catch (err) {
        delete runs[key];
        return send(res, 500, { error: err.message });
      }
      send(res, 202, { state: 'running', runId });
    } else {
      if (managedLocks.has(key)) return send(res, 409, { error: 'already starting' });
      await withManagedLock(key, async () => {
        // Re-fetch inside lock to eliminate TOCTOU races with concurrent DELETE/PUT/PATCH
        const latestApp = store.getApp(appId);
        if (!latestApp) return notFound(res);
        const latestButton = store.getButton(appId, buttonId);
        if (!latestButton) return notFound(res);
        if (latestButton.type !== 'managed') return badRequest(res, 'button type changed');
        const prepared = prepareRun(latestApp, latestButton);
        if (!prepared) return;
        try {
          const resPm2 = await startManagedButtonPm2(pm2, {
            appId,
            buttonId,
            command: prepared.resolvedCommand,
            cwd: prepared.cwd,
            env: prepared.extraEnv,
          });
          if (resPm2.alreadyRunning) return send(res, 409, { error: 'already running' });
          const now = Date.now();
          persistHistory(appId, buttonId, {
            id: runId, startedAt: now, finishedAt: now,
            exitCode: 0, success: true, killed: false,
            summary: `pm2 start ${resPm2.name}`, output: '',
            outputFormat: latestButton.outputFormat ?? 'text',
            params: prepared.historyParams,
          }).catch(() => {});
          send(res, 202, { state: 'running', runId });
        } catch (err) {
          send(res, 500, { error: err.message });
        }
      });
    }
  }

  async function handleCancel(req, res, appId, buttonId) {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const button = store.getButton(appId, buttonId);
    if (!button) return notFound(res);
    const key = `${appId}/${buttonId}`;
    const name = pm2Name(appId, buttonId);

    if (button.type === 'managed') {
      await withManagedLock(key, async () => {
        try {
          const status = await pm2.status(name).catch(() => null);
          if (status && !status.online) {
            return send(res, 200, { ok: true, alreadyStopped: true });
          }
          await pm2.stop(name);
          const now = Date.now();
          persistHistory(appId, buttonId, {
            id: `r${Date.now().toString(36)}${randomBytes(2).toString('hex')}`,
            startedAt: now, finishedAt: now,
            exitCode: null, success: false, killed: true,
            summary: `pm2 stop ${name}`, output: '',
          }).catch(() => {});
          send(res, 200, { ok: true });
        } catch (err) {
          send(res, 500, { error: err.message });
        }
      });
    } else {
      const run = runs[key];
      if (!run || !run.executor || run.state !== 'running') return send(res, 409, { error: 'not running' });
      run.executor.cancel();
      send(res, 200, { ok: true });
    }
  }

  async function handleStatus(res, appId, buttonId) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const button = store.getButton(appId, buttonId);
    if (!button) return notFound(res);
    const key = `${appId}/${buttonId}`;

    if (button.type === 'managed') {
      const history = store.listHistory(appId, buttonId);
      const last = history[0] ?? null;
      const lastResult = last ? { exitCode: last.exitCode, success: last.success, killed: last.killed, finishedAt: last.finishedAt } : null;
      try {
        const status = await pm2.status(pm2Name(appId, buttonId));
        send(res, 200, {
          state: status.online ? 'running' : 'idle',
          startedAt: (status.online && status.uptime) ? status.uptime : (last?.startedAt ?? null),
          lastResult,
        });
      } catch {
        send(res, 200, { state: 'idle', startedAt: last?.startedAt ?? null, lastResult });
      }
    } else {
      const run = runs[key];
      send(res, 200, {
        state: run?.state ?? 'idle',
        startedAt: run?.startedAt ?? null,
        lastResult: run?.lastResult
          ? { exitCode: run.lastResult.exitCode, success: run.lastResult.success, killed: run.lastResult.killed, finishedAt: run.lastResult.finishedAt }
          : null,
      });
    }
  }

  async function handleLogs(req, res, appId, buttonId) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const button = store.getButton(appId, buttonId);
    if (!button) return notFound(res);
    if (req.method === 'GET' || req.method === 'HEAD') {
      send(res, 200, store.listHistory(appId, buttonId));
    } else if (req.method === 'DELETE') {
      store.deleteHistory(appId, buttonId);
      await store.saveHistory();
      send(res, 200, { ok: true });
    } else {
      methodNotAllowed(res, 'GET, HEAD, DELETE');
    }
  }

  async function handleButtonLogEntry(req, res, appId, buttonId, runId) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const button = store.getButton(appId, buttonId);
    if (!button) return notFound(res);
    if (req.method === 'DELETE') {
      const ok = store.deleteHistoryEntry(appId, buttonId, runId);
      await store.saveHistory();
      send(res, 200, { ok });
    } else {
      methodNotAllowed(res, 'DELETE');
    }
  }

  async function handleStream(req, res, appId, buttonId) {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const button = store.getButton(appId, buttonId);
    if (!button) return notFound(res);

    const key = `${appId}/${buttonId}`;
    const run = runs[key];

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    });
    res.on('error', () => {});

    if (run && run.state === 'running' && run.executor) {
      const executor = run.executor;
      res.write(`event: init\ndata: ${JSON.stringify({ running: true, output: executor.output, startedAt: run.startedAt, runId: run.runId })}\n\n`);

      const cleanup = () => {
        executor.off('data', onData);
        executor.off('finished', onFinished);
      };

      const onData = ({ chunk, fullOutput }) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: data\ndata: ${JSON.stringify({ chunk, fullOutput })}\n\n`);
      };

      const onFinished = (result) => {
        cleanup();
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: end\ndata: ${JSON.stringify(result)}\n\n`);
        res.end();
      };

      executor.on('data', onData);
      executor.on('finished', onFinished);
      req.on('close', cleanup);
    } else {
      const history = store.listHistory(appId, buttonId);
      const latest = history[0] || null;
      res.write(`event: end\ndata: ${JSON.stringify({ running: false, lastResult: latest })}\n\n`);
      res.end();
    }
  }

  async function handleAppLogs(req, res, appId, url) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    if (req.method === 'GET' || req.method === 'HEAD') {
      let limit = null;
      if (url?.searchParams?.has('limit')) {
        const rawLimit = url.searchParams.get('limit') ?? '';
        const parsed = Number(rawLimit);
        if (!rawLimit.trim() || !Number.isInteger(parsed) || parsed < 1) {
          return badRequest(res, 'limit must be a positive integer');
        }
        limit = Math.min(parsed, 200);
      }
      const { entries, total } = aggregateAppLogs(app, (aid, bid) => store.listHistory(aid, bid), { limit });
      send(res, 200, { entries, total });
    } else if (req.method === 'DELETE') {
      store.deleteAppHistory(appId);
      await store.saveHistory();
      send(res, 200, { ok: true });
    } else {
      methodNotAllowed(res, 'GET, HEAD, DELETE');
    }
  }

  async function handleAppLogEntry(req, res, appId, runId) {
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    if (req.method === 'DELETE') {
      let ok = false;
      for (const b of app.buttons) {
        if (store.deleteHistoryEntry(appId, b.id, runId)) {
          ok = true;
        }
      }
      await store.saveHistory();
      send(res, 200, { ok });
    } else {
      methodNotAllowed(res, 'DELETE');
    }
  }

  async function handleAppStatus(req, res, appId) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    const online = await probeTcp(app.port);
    send(res, 200, { online });
  }

  async function handleAllAppsStatus(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    const apps = store.listApps();
    const statuses = {};
    await Promise.all(
      apps.map(async (app) => {
        statuses[app.id] = await probeTcp(app.port);
      })
    );
    send(res, 200, { statuses });
  }

  async function handleOpenTerminal(req, res, appId) {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    const app = store.getApp(appId);
    if (!app) return notFound(res);
    if (!app.dir) return send(res, 400, { error: '项目未配置工作目录' });
    const dirStat = await stat(app.dir).catch(() => null);
    if (!dirStat || !dirStat.isDirectory()) return badRequest(res, 'directory does not exist');
    try {
      const ok = openTerminal(app.dir);
      if (!ok) return badRequest(res, 'invalid directory');
      send(res, 200, { ok: true, dir: app.dir });
    } catch (err) {
      send(res, 500, { error: err.message });
    }
  }

  async function serveStatic(req, url, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    let pathname = url.pathname;
    if (pathname === '/') pathname = '/index.html';
    if (!publicDir) return notFound(res);

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return badRequest(res, 'malformed path');
    }
    if (decoded.includes('\0')) {
      return badRequest(res, 'malformed path');
    }

    const rel = decoded.replace(/^\/+/, '');
    const filePath = resolve(publicDir, rel);
    const publicRoot = resolve(publicDir);
    const publicPrefix = publicRoot.endsWith(sep) ? publicRoot : `${publicRoot}${sep}`;
    if (!filePath.startsWith(publicPrefix)) return notFound(res);

    const ext = extname(filePath).toLowerCase();
    const type = MIME[ext];
    if (!type) return notFound(res);

    try {
      const realRoot = await realpath(publicRoot);
      const realFile = await realpath(filePath);
      const realPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
      if (!realFile.startsWith(realPrefix)) return notFound(res);

      const content = await readFile(realFile);
      const relFromRealRoot = realFile.slice(realPrefix.length).split(sep).join('/');
      const isVendor = relFromRealRoot.startsWith('vendor/');
      const cacheControl = isVendor
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, no-store, must-revalidate';
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Content-Length': content.length,
        'Cache-Control': cacheControl,
      };
      if (ext === '.html') {
        headers['Content-Security-Policy'] = HTML_CSP;
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') send(res, 403, { error: 'Forbidden' });
      else if (err?.code === 'ENOENT' || err?.code === 'EISDIR' || err?.code === 'ENOTDIR') notFound(res);
      else if (err?.code === 'ERR_INVALID_ARG_VALUE') badRequest(res, 'malformed path');
      else send(res, 500, { error: 'Failed to serve static file' });
    }
  }

  return server;
}

function findExecutableInPath(binName) {
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    try {
      const full = join(d, binName);
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {}
  }
  return null;
}

export function openNativeTerminal(dir) {
  if (!dir || typeof dir !== 'string') return false;
  const cleanDir = normalize(dir);
  if (/[\r\n\0]/.test(cleanDir)) return false;
  if (process.env.NODE_ENV === 'test') return true;
  try {
    if (!statSync(cleanDir).isDirectory()) return false;
  } catch {
    return false;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', ['-a', 'Terminal', cleanDir], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  }
  if (process.platform === 'win32') {
    const child = spawn('wt.exe', ['-d', cleanDir], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      const fallback = spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k'], { cwd: cleanDir, detached: true, stdio: 'ignore' });
      fallback.on('error', () => {});
      fallback.unref();
    });
    child.unref();
    return true;
  }
  // Linux
  const terminals = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'];
  for (const term of terminals) {
    const binPath = findExecutableInPath(term);
    if (!binPath) continue;
    try {
      const child = spawn(binPath, term === 'gnome-terminal' ? [`--working-directory=${cleanDir}`] : [], {
        cwd: cleanDir,
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch {}
  }
  return false;
}

if (isEntryModule(import.meta.url)) {
  if (process.argv.includes('--win-daemon')) {
    process.env.APP_DECK_DAEMON = '1';
  }
  const dataDir = process.env.APP_DECK_DATA_DIR ?? DEFAULT_DATA_DIR;
  const bindHost = process.env.APP_DECK_HOST ?? '127.0.0.1';
  const listenPort = Number(process.env.APP_DECK_PORT) || DEFAULT_PORT;
  const store = await new Store({ dataDir }).init();
  const winPidFile = process.platform === 'win32' && isDaemonProcess(process.env)
    ? join(dataDir, 'app-deck.pid')
    : null;
  if (winPidFile) {
    try { writeFileSync(winPidFile, String(process.pid)); } catch {}
  }
  const server = createServer({ store, port: listenPort, host: bindHost });

  const shutdown = () => {
    if (winPidFile) {
      try { unlinkSync(winPidFile); } catch {}
    }
    server._cancelAllActiveRuns?.();
    server.closeIdleConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const listenWithRetry = (triesLeft) => {
    const onListening = () => {
      server.off('error', onError);
      console.log(`[app-deck] listening on http://${bindHost}:${listenPort}`);
      if (!process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV !== 'test') {
        restoreManagedFromDump({ pm2: new Pm2() })
          .then((res) => {
            if (res.restored) {
              console.log(`[app-deck] restored ${res.count} managed pm2 process(es) from dump`);
            }
          })
          .catch((err) => {
            console.warn('[app-deck] pm2 restore skipped:', err?.message || err);
          });
      }
    };
    const onError = (err) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE' && triesLeft > 0) {
        console.log(`[app-deck] port ${listenPort} busy, retrying in 300ms (${triesLeft} left)`);
        setTimeout(() => listenWithRetry(triesLeft - 1), 300);
      } else {
        console.error(`[app-deck] cannot listen on ${bindHost}:${listenPort}:`, err.message);
        process.exit(1);
      }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, bindHost);
  };
  listenWithRetry(25);
}
