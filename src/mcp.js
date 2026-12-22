#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Store } from './store.js';
import { Executor } from './executor.js';
import { Pm2, extractPm2Status } from './pm2.js';
import {
  probeTcp,
  pm2Name,
  resolveParamsAndCommand,
  redactParamsForHistory,
  clampPositiveTimeoutMs,
  aggregateAppLogs,
  startManagedButtonPm2,
  isEntryModule,
} from './shared.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

export function createMcpServer({ store, baseUrl, pm2Path, httpTimeoutMs = 25000 } = {}) {
  const server = new McpServer(
    {
      name: 'app-deck',
      version: '0.1.0',
    },
    {
      instructions: `App-Deck is a lightweight local application dashboard and automation execution engine for developers.
It manages local web servers, background daemons (pm2/node/python), and automation scripts.
- Use resource "appdeck://apps" or tool "list_apps" to discover registered applications, ports, live statuses, and buttons.
- Use tool "run_button" to execute any application button (supports one-click executions and dynamic parameters).
- Use tool "get_app_logs" and "get_app_status" to inspect button execution history, exit codes, and probe TCP ports.
- Supports rich multi-format I/O: typed inputs (strings, numbers, files, secrets) and expressive outputs (Markdown with Mermaid v11 architecture & topology diagrams, local media streaming, JSON syntax tree, and ANSI terminal logs).`,
    }
  );

  const getBaseUrl = () => baseUrl || process.env.APP_DECK_URL || 'http://127.0.0.1:6969';
  const pm2 = new Pm2({ pm2Path });
  const offlineRuns = new Map();
  const offlineManagedLocks = new Map();

  async function fetchHttp(endpoint, options = {}) {
    try {
      const url = getBaseUrl();
      const timeoutMs = clampPositiveTimeoutMs(httpTimeoutMs, 25000);
      const res = await fetch(`${url}${endpoint}`, {
        signal: AbortSignal.timeout(timeoutMs),
        ...options,
      });
      const text = await res.text();
      if (res.ok) {
        try {
          return { ok: true, data: text ? JSON.parse(text) : {} };
        } catch {
          return { ok: false, error: 'Invalid JSON response from server', status: res.status };
        }
      }
      let error = text;
      try { error = JSON.parse(text).error || text; } catch {}
      return { ok: false, error, status: res.status };
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return { ok: false, timedOut: true, error: err.message };
      }
      return { ok: false, error: err.message, networkError: true };
    }
  }

  async function getEnrichedApps() {
    let apps = null;
    const httpRes = await fetchHttp('/api/apps');
    if (httpRes.ok) {
      apps = httpRes.data;
    } else if (httpRes.networkError && store) {
      const list = store.listApps();
      const pinned = list.filter((a) => a.pinned).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
      const unpinned = list.filter((a) => !a.pinned);
      apps = [...pinned, ...unpinned];
    }
    if (!apps) return null;

    return Promise.all(
      apps.map(async (app) => ({
        ...app,
        online: await probeTcp(app.port),
      }))
    );
  }

  async function getAppById(appId) {
    const httpRes = await fetchHttp(`/api/apps/${encodeURIComponent(appId)}`);
    if (httpRes.ok) {
      const app = httpRes.data;
      return { ...app, online: await probeTcp(app.port) };
    }
    if (!httpRes.networkError) return null;
    if (store) {
      const app = store.getApp(appId);
      if (app) {
        return { ...app, online: await probeTcp(app.port) };
      }
    }
    return null;
  }

  // Resource 1: appdeck://apps
  server.resource(
    'apps-inventory',
    'appdeck://apps',
    {
      name: 'App-Deck Registered Applications Inventory',
      description: 'Complete inventory of all registered applications, ports, online statuses, and buttons with parameter schemas.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const apps = await getEnrichedApps();
      if (!apps) {
        throw new Error('Failed to retrieve applications inventory');
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(apps, null, 2),
          },
        ],
      };
    }
  );

  // Resource 2: appdeck://apps/{appId}
  server.resource(
    'app-detail',
    new ResourceTemplate('appdeck://apps/{appId}', { list: undefined }),
    {
      name: 'App Details and Button Schema',
      description: 'Detailed configuration, buttons, and parameter schemas for a specific application in App-Deck.',
      mimeType: 'application/json',
    },
    async (uri, { appId }) => {
      const app = await getAppById(appId);
      if (!app) {
        throw new Error(`Application "${appId}" not found`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(app, null, 2),
          },
        ],
      };
    }
  );

  // Resource 3: appdeck://guide
  server.resource(
    'agent-guide',
    'appdeck://guide',
    {
      name: 'App-Deck Agent Guide and Specifications',
      description: 'Comprehensive specifications on parameter schemas (strings, files, secrets, numbers), Mermaid diagrams, and media streaming.',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      let guideContent = '';
      const httpRes = await fetchHttp('/api/agent-guide');
      if (httpRes.ok && httpRes.data && httpRes.data.content) {
        guideContent = httpRes.data.content;
      } else {
        try {
          guideContent = await readFile(join(projectRoot, 'docs', 'AGENT_GUIDE.md'), 'utf8');
        } catch {
          guideContent = '# App-Deck Guide\n\nRefer to repository documentation.';
        }
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: guideContent,
          },
        ],
      };
    }
  );

  // Tool 1: list_apps
  server.tool(
    'list_apps',
    'List all registered applications in App-Deck, including metadata, URLs, ports, buttons with parameter schemas, and online status. Refer to resource appdeck://apps for static inventory.',
    {},
    async () => {
      const enriched = await getEnrichedApps();
      if (!enriched) {
        return { isError: true, content: [{ type: 'text', text: 'Failed to list apps' }] };
      }
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(enriched, null, 2) }] };
    }
  );

  // Tool 2: run_button
  server.tool(
    'run_button',
    'Execute a specific button for an application in App-Deck. Supports passing dynamic parameters (params) substituted into {{key}} templates (raw unescaped string replacement — avoid untrusted input) and injected as $PARAM_<KEY> environment variables (preferred for untrusted input).',
    {
      app_id: z.string().describe('The ID of the application (e.g. "tomcat", "arkcn")'),
      button_id: z.string().describe('The ID of the button to run (e.g. "logs", "start")'),
      params: z.record(z.string(), z.any()).optional().describe('Dynamic parameters dictionary to pass to the button'),
      wait_timeout_ms: z.number().optional().default(30000).describe('Max milliseconds to wait for execution to complete (default: 30000). Set to 0 for immediate async return.'),
    },
    async ({ app_id, button_id, params = {}, wait_timeout_ms = 30000 }) => {
      const payload = { params };
      const httpRes = await fetchHttp(`/api/apps/${encodeURIComponent(app_id)}/buttons/${encodeURIComponent(button_id)}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (httpRes.ok) {
        const runInfo = httpRes.data;
        const runId = runInfo.runId;

        if (!Number.isFinite(wait_timeout_ms) || wait_timeout_ms <= 0 || !runId) {
          return { isError: false, content: [{ type: 'text', text: JSON.stringify(runInfo, null, 2) }] };
        }

        const waitMs = clampPositiveTimeoutMs(wait_timeout_ms, 30000);
        const start = Date.now();
        while (Date.now() - start < waitMs) {
          await new Promise((r) => setTimeout(r, 100));
          const logsRes = await fetchHttp(`/api/apps/${encodeURIComponent(app_id)}/buttons/${encodeURIComponent(button_id)}/logs`);
          if (logsRes.ok && Array.isArray(logsRes.data)) {
            const entry = logsRes.data.find((l) => l.id === runId);
            if (entry) {
              return { isError: false, content: [{ type: 'text', text: JSON.stringify(entry, null, 2) }] };
            }
          } else if (!logsRes.networkError && !logsRes.timedOut) {
            return { isError: true, content: [{ type: 'text', text: `Failed to poll logs: ${logsRes.error}` }] };
          }
        }

        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({ ...runInfo, error: `Command still running after ${waitMs}ms timeout.` }, null, 2),
          }],
        };
      }

      // If HTTP failed due to non-network error (e.g. 400, 404, 409, or timeout), return error without re-executing
      if (!httpRes.networkError || !store) {
        return { isError: true, content: [{ type: 'text', text: `Failed to run button: ${httpRes.error}` }] };
      }

      // Offline standalone execution fallback via store + executor
      const app = store.getApp(app_id);
      if (!app) return { isError: true, content: [{ type: 'text', text: `App "${app_id}" not found` }] };
      const button = store.getButton(app_id, button_id);
      if (!button) return { isError: true, content: [{ type: 'text', text: `Button "${button_id}" not found on app "${app_id}"` }] };
      if (!button.command) return { isError: true, content: [{ type: 'text', text: 'Button command is empty' }] };

      const cwd = button.cwd ?? app.dir;
      if (!cwd) return { isError: true, content: [{ type: 'text', text: 'Button cwd and app dir are not configured' }] };

      let resolvedCommand, resolvedParams, extraEnv;
      try {
        const resParams = resolveParamsAndCommand(button.command, button.params || [], params);
        resolvedCommand = resParams.resolvedCommand;
        resolvedParams = resParams.resolvedParams;
        extraEnv = resParams.extraEnv;
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }

      const historyParams = redactParamsForHistory(button.params || [], resolvedParams);
      const runId = `r${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
      if (button.type === 'managed') {
        const runKey = `${app_id}/${button_id}`;
        const prevLock = offlineManagedLocks.get(runKey) || Promise.resolve();
        const op = prevLock.catch(() => {}).then(async () => {
          try {
            const resPm2 = await startManagedButtonPm2(pm2, {
              appId: app_id,
              buttonId: button_id,
              command: resolvedCommand,
              cwd,
              env: extraEnv,
            });
            if (resPm2.alreadyRunning) {
              return { isError: true, content: [{ type: 'text', text: `Button "${button_id}" is already running` }] };
            }
            const now = Date.now();
            const entry = {
              id: runId, startedAt: now, finishedAt: now,
              exitCode: 0, success: true, killed: false,
              summary: `pm2 start ${resPm2.name}`, output: '',
              outputFormat: button.outputFormat ?? 'text',
              params: historyParams,
            };
            store.addHistory(app_id, button_id, entry);
            await store.saveHistory().catch(() => {});
            return { isError: false, content: [{ type: 'text', text: JSON.stringify(entry, null, 2) }] };
          } catch (err) {
            return { isError: true, content: [{ type: 'text', text: `pm2 start failed: ${err.message}` }] };
          }
        });
        offlineManagedLocks.set(runKey, op);
        try {
          return await op;
        } finally {
          if (offlineManagedLocks.get(runKey) === op) offlineManagedLocks.delete(runKey);
        }
      }

      const runKey = `${app_id}/${button_id}`;
      if (offlineRuns.get(runKey)?.running) {
        return { isError: true, content: [{ type: 'text', text: `Button "${button_id}" is already running` }] };
      }

      const executor = new Executor({ command: resolvedCommand, cwd, shell: button.shell, env: extraEnv });
      offlineRuns.set(runKey, executor);

      const completionPromise = new Promise((resolve) => {
        executor.on('finished', async (result) => {
          offlineRuns.delete(runKey);
          const entry = {
            id: runId,
            startedAt: result.startedAt,
            finishedAt: result.finishedAt,
            exitCode: result.exitCode,
            success: result.success,
            killed: result.killed,
            summary: result.summary,
            output: result.output,
            outputFormat: button.outputFormat ?? 'text',
            params: historyParams,
          };
          store.addHistory(app_id, button_id, entry);
          await store.saveHistory().catch(() => {});
          resolve(entry);
        });
      });

      try {
        executor.start();
      } catch (err) {
        offlineRuns.delete(runKey);
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }

      if (!Number.isFinite(wait_timeout_ms) || wait_timeout_ms <= 0) {
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ state: 'running', runId }, null, 2) }] };
      }

      const clampedTimeout = clampPositiveTimeoutMs(wait_timeout_ms, 30000);
      let timeoutHandle;
      const timeoutPromise = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ timedOut: true }), clampedTimeout);
      });
      const outcome = await Promise.race([completionPromise, timeoutPromise]);
      clearTimeout(timeoutHandle);

      if (outcome && outcome.timedOut) {
        executor.cancel();
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({ state: 'running', runId, error: `Command timed out after ${clampedTimeout}ms and cancellation was requested.` }, null, 2),
          }],
        };
      }

      return { isError: false, content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }] };
    }
  );

  // Tool 3: get_app_logs
  server.tool(
    'get_app_logs',
    'Get recent execution logs and history for an application or specific button in App-Deck.',
    {
      app_id: z.string().describe('The ID of the application'),
      button_id: z.string().optional().describe('Optional button ID to filter logs for'),
      limit: z.number().optional().default(10).describe('Number of recent entries to return (default: 10)'),
    },
    async ({ app_id, button_id, limit = 10 }) => {
      const parsedLimit = Number(limit);
      const safeLimit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(200, Math.floor(parsedLimit)))
        : 10;
      const endpoint = button_id
        ? `/api/apps/${encodeURIComponent(app_id)}/buttons/${encodeURIComponent(button_id)}/logs`
        : `/api/apps/${encodeURIComponent(app_id)}/logs?limit=${safeLimit}`;
      const httpRes = await fetchHttp(endpoint);
      if (httpRes.ok) {
        const entries = Array.isArray(httpRes.data) ? httpRes.data : (httpRes.data.entries || []);
        return { isError: false, content: [{ type: 'text', text: JSON.stringify(entries.slice(0, safeLimit), null, 2) }] };
      }

      if (!httpRes.networkError || !store) {
        return { isError: true, content: [{ type: 'text', text: `Failed to get logs: ${httpRes.error}` }] };
      }

      const app = store.getApp(app_id);
      if (!app) return { isError: true, content: [{ type: 'text', text: `App "${app_id}" not found` }] };
      if (button_id && !app.buttons.some((b) => b.id === button_id)) {
        return { isError: true, content: [{ type: 'text', text: `Button "${button_id}" not found on app "${app_id}"` }] };
      }

      const { entries } = aggregateAppLogs(app, (aid, bid) => store.listHistory(aid, bid), {
        buttonId: button_id || null,
        limit: safeLimit,
      });
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(entries, null, 2) }] };
    }
  );

  // Tool 4: get_app_status
  server.tool(
    'get_app_status',
    'Check the live port/TCP connectivity status and button/process state for an application.',
    {
      app_id: z.string().describe('The ID of the application'),
    },
    async ({ app_id }) => {
      const [appRes, statusRes] = await Promise.all([
        fetchHttp(`/api/apps/${encodeURIComponent(app_id)}`),
        fetchHttp(`/api/apps/${encodeURIComponent(app_id)}/status`),
      ]);

      if (appRes.ok) {
        const appData = appRes.data;
        const online = statusRes.ok ? statusRes.data.online : await probeTcp(appData.port);
        return {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: appData.id,
              name: appData.name,
              port: appData.port,
              url: appData.url,
              online,
              buttons: (appData.buttons || []).map((b) => ({
                id: b.id,
                label: b.label,
                type: b.type,
                state: b.state,
                startedAt: b.startedAt ?? null,
              })),
            }, null, 2),
          }],
        };
      }

      if (!appRes.networkError || !store) {
        const msg = appRes.status === 404 ? `App "${app_id}" not found` : `Failed to get app status: ${appRes.error}`;
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }

      const app = store.getApp(app_id);
      if (!app) return { isError: true, content: [{ type: 'text', text: `App "${app_id}" not found` }] };

      const [online, pm2List] = await Promise.all([
        probeTcp(app.port),
        app.buttons.some((b) => b.type === 'managed') ? pm2.list().catch(() => []) : Promise.resolve([]),
      ]);
      const buttons = app.buttons.map((b) => {
        if (b.type === 'managed') {
          const st = extractPm2Status(pm2List, pm2Name(app_id, b.id));
          return { id: b.id, label: b.label, type: b.type, state: st.online ? 'running' : 'idle', startedAt: st.online ? (st.uptime ?? null) : null };
        }
        const activeExec = offlineRuns.get(`${app_id}/${b.id}`);
        return { id: b.id, label: b.label, type: b.type, state: activeExec?.running ? 'running' : 'idle', startedAt: activeExec?.startedAt ?? null };
      });
      return {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            id: app.id,
            name: app.name,
            port: app.port,
            url: app.url,
            online,
            buttons,
          }, null, 2),
        }],
      };
    }
  );

  // Tool 5: stop_button
  server.tool(
    'stop_button',
    'Stop a running execution process tree or stop a pm2-managed background service.',
    {
      app_id: z.string().describe('The ID of the application'),
      button_id: z.string().describe('The ID of the button to stop/cancel'),
    },
    async ({ app_id, button_id }) => {
      const httpRes = await fetchHttp(`/api/apps/${encodeURIComponent(app_id)}/buttons/${encodeURIComponent(button_id)}/cancel`, {
        method: 'POST',
      });

      if (httpRes.ok) {
        return { isError: false, content: [{ type: 'text', text: JSON.stringify(httpRes.data, null, 2) }] };
      }

      if (!httpRes.networkError || !store) {
        return { isError: true, content: [{ type: 'text', text: `Failed to stop button: ${httpRes.error}` }] };
      }

      const app = store.getApp(app_id);
      if (!app) return { isError: true, content: [{ type: 'text', text: `App "${app_id}" not found` }] };
      const button = store.getButton(app_id, button_id);
      if (!button) return { isError: true, content: [{ type: 'text', text: `Button "${button_id}" not found` }] };

      if (button.type === 'managed') {
        const name = pm2Name(app_id, button_id);
        try {
          const st = await pm2.status(name).catch(() => null);
          if (st && !st.online) {
            return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, alreadyStopped: true }, null, 2) }] };
          }
          await pm2.stop(name);
          const now = Date.now();
          store.addHistory(app_id, button_id, {
            id: `r${Date.now().toString(36)}${randomBytes(2).toString('hex')}`,
            startedAt: now, finishedAt: now,
            exitCode: null, success: false, killed: true,
            summary: `pm2 stop ${name}`, output: '',
          });
          await store.saveHistory().catch(() => {});
          return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true }, null, 2) }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: `pm2 stop failed: ${err.message}` }] };
        }
      }

      const runKey = `${app_id}/${button_id}`;
      const exec = offlineRuns.get(runKey);
      if (exec && exec.running) {
        exec.cancel();
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true }, null, 2) }] };
      }

      return { isError: true, content: [{ type: 'text', text: 'Cannot cancel unmanaged button in offline mode when server is not running' }] };
    }
  );

  return server;
}

// Standalone CLI Stdio Entry Point
const isCliMain =
  isEntryModule(import.meta.url) ||
  Boolean(process.argv[1] && process.argv[1].endsWith('app-deck-mcp'));

if (isCliMain) {
  const dataDir = process.env.APP_DECK_DATA_DIR || join(homedir(), '.app-deck');
  const store = await new Store({ dataDir }).init();
  const server = createMcpServer({ store });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
