import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createServer } from '../src/index.js';

function makeFakeService(overrides = {}) {
  let daemon = false;
  let startup = false;
  const calls = [];
  return {
    calls,
    backend: () => overrides.backend ?? 'launchd',
    status: async () => ({ daemon, startup, backend: overrides.backend ?? 'launchd', supported: overrides.supported ?? true }),
    enableDaemon: async () => {
      calls.push(['enableDaemon']);
      if (overrides.onEnableDaemon) return overrides.onEnableDaemon();
      daemon = true;
      return { enabled: true, manual: null };
    },
    disableDaemon: async () => {
      calls.push(['disableDaemon']);
      if (overrides.onDisableDaemon) return overrides.onDisableDaemon();
      daemon = false;
      return { enabled: false, manual: null };
    },
    setStartup: async (enabled) => {
      calls.push(['setStartup', enabled]);
      if (overrides.onSetStartup) return overrides.onSetStartup(enabled);
      startup = Boolean(enabled);
      return { enabled: startup, manual: null };
    },
    ...overrides,
  };
}

async function makeApi(t, { pm2Path, selfExit, openTerminal, service } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-api-'));
  const store = await new Store({ dataDir }).init();
  const server = await createServer({
    store,
    pm2Path: pm2Path ?? join(tmpdir(), 'no-pm2'),
    publicDir: null,
    selfExit: selfExit ?? (() => {}),
    elevate: false,
    startupHome: join(tmpdir(), 'no-such-home'),
    openTerminal: openTerminal ?? (() => true),
    service: service ?? makeFakeService(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const api = {
    base,
    close: () => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      return new Promise((resolve) => server.close(resolve));
    },
    fetch: (path, options) => fetch(base + path, options),
  };
  t.after(() => api.close());
  return api;
}

async function fakePm2(body) {
  const dir = await mkdtemp(join(tmpdir(), 'appdeck-fakepm2-'));
  await mkdir(join(dir, 'bin'));
  const script = join(dir, 'bin', 'pm2');
  await writeFile(script, body);
  await chmod(script, 0o755);
  return script;
}

const SAMPLE_APP = {
  name: '博客系统',
  description: '',
  dir: null,
  url: null,
  port: null,
  buttons: [],
};

test('GET /api/health returns ok with pid and daemon flag', async (t) => {
  const api = await makeApi(t);
  const res = await api.fetch('/api/health');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.pid, 'number');
  assert.equal(typeof body.daemon, 'boolean');
});

test('PUT /api/apps/:id is idempotent upsert, GET lists it', async (t) => {
  const api = await makeApi(t);
  for (let i = 0; i < 2; i++) {
    const res = await api.fetch('/api/apps/blog', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(SAMPLE_APP),
    });
    assert.equal(res.status, 200);
  }
  const res = await api.fetch('/api/apps');
  const apps = await res.json();
  assert.equal(apps.length, 1);
  assert.equal(apps[0].id, 'blog');
  assert.equal(apps[0].name, '博客系统');
});

test('POST /api/apps generates unique server ids', async (t) => {
  const api = await makeApi(t);
  const res1 = await api.fetch('/api/apps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  assert.equal(res1.status, 201);
  const created = await res1.json();
  assert.ok(/^app-[0-9a-f]{6}$/.test(created.id));

  const res2 = await api.fetch('/api/apps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, name: '另一个' }),
  });
  assert.equal(res2.status, 201);
  assert.notEqual((await res2.json()).id, created.id);
  const apps = await (await api.fetch('/api/apps')).json();
  assert.equal(apps.length, 2);
});

test('GET /api/apps/:id/logs merges all buttons history, newest first', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/a', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'A', type: 'exec', command: 'true', shell: true }),
  });
  await api.fetch('/api/apps/blog/buttons/b', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'B', type: 'exec', command: 'sleep 1', shell: true }),
  });
  await api.fetch('/api/apps/blog/buttons/a/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 300));
  await api.fetch('/api/apps/blog/buttons/b/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 1500));
  const res = await api.fetch('/api/apps/blog/logs');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entries.length, 2);
  assert.equal(body.entries[0].label, 'B');
  assert.equal(body.entries[1].label, 'A');
  assert.ok(body.entries[0].startedAt >= body.entries[1].startedAt);
});

test('GET /api/apps/:id/status probes port for online state', async (t) => {
  const net = await import('node:net');
  const tempServer = net.createServer();
  await new Promise((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
  const { port } = tempServer.address();

  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, port }),
  });

  const online = await (await api.fetch('/api/apps/blog/status')).json();
  assert.equal(online.online, true);

  await new Promise((resolve) => tempServer.close(resolve));
  const offline = await (await api.fetch('/api/apps/blog/status')).json();
  assert.equal(offline.online, false);
});

test('GET /api/apps/:id/status without port returns online: null', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const res = await (await api.fetch('/api/apps/blog/status')).json();
  assert.equal(res.online, null);
});

test('GET /api/apps: pinned first ordered by pin time desc (latest pin on top)', async (t) => {
  const api = await makeApi(t);
  const base = { ...SAMPLE_APP };
  await api.fetch('/api/apps/a', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base, name: 'A' }) });
  await api.fetch('/api/apps/b', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base, name: 'B' }) });
  await api.fetch('/api/apps/c', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base, name: 'C' }) });

  // 初始顺序 a, b, c
  let apps = await (await api.fetch('/api/apps')).json();
  assert.deepEqual(apps.map((x) => x.id), ['a', 'b', 'c']);

  // 先置顶 c，再置顶 a（a 更新，应排 c 前）
  await api.fetch('/api/apps/c', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
  await new Promise((r) => setTimeout(r, 30));
  await api.fetch('/api/apps/a', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }) });

  apps = await (await api.fetch('/api/apps')).json();
  const ids = apps.map((x) => x.id);
  // a 最新置顶 → 最前；c 次之；b 未置顶在最后
  assert.deepEqual(ids, ['a', 'c', 'b']);

  // 重新置顶 c → c 排到最前
  await new Promise((r) => setTimeout(r, 30));
  await api.fetch('/api/apps/c', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
  apps = await (await api.fetch('/api/apps')).json();
  assert.deepEqual(apps.map((x) => x.id), ['c', 'a', 'b']);

  // 取消置顶 a → 非置顶组末尾
  await api.fetch('/api/apps/a', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: false }) });
  apps = await (await api.fetch('/api/apps')).json();
  assert.deepEqual(apps.map((x) => x.id), ['c', 'a', 'b']);
});

test('PATCH app supports pinned field', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SAMPLE_APP) });
  const res = await api.fetch('/api/apps/blog', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
  assert.equal(res.status, 200);
  const app = await (await api.fetch('/api/apps/blog')).json();
  assert.equal(app.pinned, true);
});

test('GET /api/apps/:id returns app, 404 when missing', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const found = await api.fetch('/api/apps/blog');
  assert.equal(found.status, 200);
  assert.equal((await found.json()).name, '博客系统');
  const missing = await api.fetch('/api/apps/nope');
  assert.equal(missing.status, 404);
});

test('PATCH partially updates app', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const res = await api.fetch('/api/apps/blog', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '新名字' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).name, '新名字');
  const after = await (await api.fetch('/api/apps/blog')).json();
  assert.equal(after.name, '新名字');
});

test('PUT app rejects invalid id', async (t) => {
  const api = await makeApi(t);
  const res = await api.fetch('/api/apps/Bad Id', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  assert.equal(res.status, 400);
});

test('DELETE /api/apps/:id removes app', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  assert.equal((await api.fetch('/api/apps/blog', { method: 'DELETE' })).status, 200);
  assert.equal((await api.fetch('/api/apps/blog')).status, 404);
});

test('PUT button is idempotent upsert', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const button = { label: '部署', type: 'exec', command: 'echo hi', shell: true };
  for (let i = 0; i < 2; i++) {
    const res = await api.fetch('/api/apps/blog/buttons/deploy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(button),
    });
    assert.equal(res.status, 200);
  }
  const app = await (await api.fetch('/api/apps/blog')).json();
  assert.equal(app.buttons.length, 1);
  assert.equal(app.buttons[0].id, 'deploy');
  assert.equal(app.buttons[0].shell, true);
});

test('PUT button rejects bad type, allows empty command', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const badType = await api.fetch('/api/apps/blog/buttons/x', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'x', type: 'weird', command: 'ls', shell: true }),
  });
  assert.equal(badType.status, 400);
  const noCommand = await api.fetch('/api/apps/blog/buttons/y', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'y', type: 'exec', shell: true }),
  });
  assert.equal(noCommand.status, 200);
  assert.equal((await noCommand.json()).command, null);
});

test('run returns 400 when command or dir missing', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  await api.fetch('/api/apps/blog/buttons/start', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '启动', type: 'exec', shell: true }),
  });
  const res = await api.fetch('/api/apps/blog/buttons/start/run', { method: 'POST' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /请先配置/);
});

test('PATCH and DELETE button work', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  await api.fetch('/api/apps/blog/buttons/b', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '备份', type: 'exec', command: 'echo b', shell: true }),
  });
  const patch = await api.fetch('/api/apps/blog/buttons/b', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '备份数据库' }),
  });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).label, '备份数据库');
  assert.equal((await api.fetch('/api/apps/blog/buttons/b', { method: 'DELETE' })).status, 200);
  const app = await (await api.fetch('/api/apps/blog')).json();
  assert.equal(app.buttons.length, 0);
});

async function poll(fn, { timeoutMs = 10000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('poll timeout');
}

test('exec run: 202 accepted, logs get output+exitCode persisted', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/hello', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '你好', type: 'exec', command: 'node -e "console.log(\'你好世界\')"', shell: true }),
  });
  const run = await api.fetch('/api/apps/blog/buttons/hello/run', { method: 'POST' });
  assert.equal(run.status, 202);
  const accepted = await run.json();
  assert.equal(accepted.state, 'running');
  assert.ok(accepted.runId);

  const entry = await poll(async () => {
    const logs = await (await api.fetch('/api/apps/blog/buttons/hello/logs')).json();
    return logs[0] ?? null;
  });
  assert.equal(entry.exitCode, 0);
  assert.equal(entry.success, true);
  assert.match(entry.output, /你好世界/);
});

test('run concurrent returns 409, then works after finish', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/slow', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '慢', type: 'exec', command: 'sleep 1', shell: true }),
  });
  const first = api.fetch('/api/apps/blog/buttons/slow/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 100));
  const second = await api.fetch('/api/apps/blog/buttons/slow/run', { method: 'POST' });
  assert.equal(second.status, 409);
  assert.equal((await first).status, 202);
  await poll(async () => {
    const logs = await (await api.fetch('/api/apps/blog/buttons/slow/logs')).json();
    return logs[0] ?? null;
  });
  const status = await (await api.fetch('/api/apps/blog/buttons/slow/status')).json();
  assert.equal(status.state, 'idle');
  assert.equal(status.lastResult.exitCode, 0);
});

test('cancel stops a running exec', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/long', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '长任务', type: 'exec', command: 'sleep 60', shell: true }),
  });
  const run = api.fetch('/api/apps/blog/buttons/long/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 200));
  const status = await (await api.fetch('/api/apps/blog/buttons/long/status')).json();
  assert.equal(status.state, 'running');
  const cancel = await api.fetch('/api/apps/blog/buttons/long/cancel', { method: 'POST' });
  assert.equal(cancel.status, 200);
  assert.equal((await run).status, 202);
  const entry = await poll(async () => {
    const logs = await (await api.fetch('/api/apps/blog/buttons/long/logs')).json();
    return logs[0] ?? null;
  });
  assert.equal(entry.killed, true);
});

test('export and import roundtrip', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });
  const exported = await (await api.fetch('/api/export')).json();
  assert.equal(exported.apps.length, 1);
  assert.equal((await api.fetch('/api/apps/blog', { method: 'DELETE' })).status, 200);
  const imported = await api.fetch('/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(exported),
  });
  assert.equal(imported.status, 200);
  assert.equal((await (await api.fetch('/api/apps')).json()).length, 1);
});

test('GET /api/system/status reports native service status independently of pm2', async (t) => {
  const svc = makeFakeService({ status: async () => ({ daemon: true, startup: false, backend: 'launchd', supported: true }) });
  const api = await makeApi(t, { service: svc });
  const res = await (await api.fetch('/api/system/status')).json();
  assert.equal(res.daemon, true);
  assert.equal(res.startup, false);
  assert.equal(res.backend, 'launchd');
  assert.equal(res.supported, true);
  assert.equal(res.pm2Installed, false);
});

test('POST /api/system/daemon and /startup return 503 when OS service backend is unsupported', async (t) => {
  const svc = makeFakeService({ backend: () => 'unsupported', supported: false });
  const api = await makeApi(t, { service: svc });
  for (const path of ['/api/system/daemon', '/api/system/startup']) {
    const res = await api.fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 503);
  }
});

test('POST /api/system/daemon works without pm2: enable calls service.enableDaemon then self-exits, disable calls service.disableDaemon', async (t) => {
  let exited = false;
  const svc = makeFakeService();
  const api = await makeApi(t, { service: svc, selfExit: () => (exited = true) });

  const enRes = await api.fetch('/api/system/daemon', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enRes.status, 200);
  const enBody = await enRes.json();
  assert.equal(enBody.enabled, true);
  assert.equal(enBody.already, false);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(exited, true);

  const disRes = await api.fetch('/api/system/daemon', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disRes.status, 200);
  assert.equal((await disRes.json()).enabled, false);
  assert.deepEqual(svc.calls, [['enableDaemon'], ['disableDaemon']]);
});

test('POST /api/system/daemon and /startup share servicePending lock and return 409 on concurrent calls', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const svc = makeFakeService({ onSetStartup: async (enabled) => { await gate; return { enabled, manual: null }; } });
  const api = await makeApi(t, { service: svc });

  const first = api.fetch('/api/system/startup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  await new Promise((r) => setTimeout(r, 30));
  const second = await api.fetch('/api/system/daemon', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(second.status, 409);
  release();
  assert.equal((await first).status, 200);
});

test('POST /api/system/startup delegates to service.setStartup and surfaces manual fallback', async (t) => {
  const svc = makeFakeService({ onSetStartup: async (enabled) => ({ enabled, manual: 'systemctl --user enable app-deck.service' }) });
  const api = await makeApi(t, { service: svc });
  const res = await api.fetch('/api/system/startup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.enabled, true);
  assert.match(body.manual, /^systemctl --user/);
});

test('GET /api/system/mcp-config returns dynamic mcp server configuration', async (t) => {
  const api = await makeApi(t);
  const res = await api.fetch('/api/system/mcp-config');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.mcpPath);
  assert.ok(data.mcpPath.endsWith('src/mcp.js'));
  assert.ok(data.stdioConfig.mcpServers['app-deck']);
  assert.equal(data.stdioConfig.mcpServers['app-deck'].command, 'node');
  assert.equal(data.stdioConfig.mcpServers['app-deck'].args[0], data.mcpPath);
  assert.ok(data.sseConfig.mcpServers['app-deck']);
  assert.match(data.sseConfig.mcpServers['app-deck'].url, /\/sse$/);
});

test('POST /api/apps/:id/open-terminal opens terminal in app dir', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: '/tmp' }),
  });

  const res = await api.fetch('/api/apps/blog/open-terminal', { method: 'POST' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.dir, '/tmp');
});

test('POST /api/apps/:id/open-terminal returns 400 when dir is missing', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/nodir', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, id: 'nodir', dir: null }),
  });

  const res = await api.fetch('/api/apps/nodir/open-terminal', { method: 'POST' });
  assert.equal(res.status, 400);
});

test('POST /api/apps/:id/open-terminal returns 404 when app does not exist', async (t) => {
  const api = await makeApi(t);
  const res = await api.fetch('/api/apps/missing/open-terminal', { method: 'POST' });
  assert.equal(res.status, 404);
});

test('GET /api/apps/:id/buttons/:btn/stream returns SSE stream', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/streamtest', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '流式', type: 'exec', command: 'node -e "console.log(\'line1\'); setTimeout(() => console.log(\'line2\'), 100)"', shell: true }),
  });

  // Start run
  await api.fetch('/api/apps/blog/buttons/streamtest/run', { method: 'POST' });

  // Connect to stream
  const res = await api.fetch('/api/apps/blog/buttons/streamtest/stream');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /line1|line2/);
});

test('DELETE /api/apps/:id/logs clears all app logs', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/b1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'b1', type: 'exec', command: 'node -e "console.log(\'b1\')"', shell: true }),
  });
  await api.fetch('/api/apps/blog/buttons/b1/run', { method: 'POST' });

  let before = { entries: [] };
  for (let i = 0; i < 30; i++) {
    before = await (await api.fetch('/api/apps/blog/logs')).json();
    if (before.entries.length > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(before.entries.length > 0);

  const del = await api.fetch('/api/apps/blog/logs', { method: 'DELETE' });
  assert.equal(del.status, 200);

  const after = await (await api.fetch('/api/apps/blog/logs')).json();
  assert.equal(after.entries.length, 0);
});

test('GET /api/agent-guide returns agent guide document', async (t) => {
  const api = await makeApi(t);
  const res = await api.fetch('/api/agent-guide');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.content.includes('# AI 接入指南'));
  assert.ok(body.content.includes('outputFormat'));
});

test('PUT button supports outputFormat (text/json/markdown) and rejects invalid format', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });

  // Valid formats
  for (const fmt of ['text', 'json', 'markdown']) {
    const res = await api.fetch(`/api/apps/blog/buttons/btn-${fmt}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: fmt, type: 'exec', outputFormat: fmt, command: 'echo 1', shell: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.outputFormat, fmt);
  }

  // Default format is text
  const resDef = await api.fetch('/api/apps/blog/buttons/btn-default', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'default', type: 'exec', command: 'echo 1', shell: true }),
  });
  assert.equal(resDef.status, 200);
  assert.equal((await resDef.json()).outputFormat, 'text');

  // Invalid format rejected
  const resBad = await api.fetch('/api/apps/blog/buttons/btn-bad', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'bad', type: 'exec', outputFormat: 'invalid_format', command: 'echo 1', shell: true }),
  });
  assert.equal(resBad.status, 400);
});

test('exec run persists outputFormat in logs history', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/json-btn', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'JSON Probe', type: 'exec', outputFormat: 'json', command: 'echo "{\\"ok\\":true}"', shell: true }),
  });

  await api.fetch('/api/apps/blog/buttons/json-btn/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 200));

  const logs = await (await api.fetch('/api/apps/blog/logs')).json();
  assert.ok(logs.entries.length > 0);
  const entry = logs.entries.find((e) => e.buttonId === 'json-btn');
  assert.ok(entry);
  assert.equal(entry.outputFormat, 'json');
});

test('Store.init automatically carries over legacy apps and history without outputFormat', async () => {
  const { Store } = await import('../src/store.js');
  const { writeFile, mkdir } = await import('node:fs/promises');
  const testDir = join(tmpdir(), `appdeck-migration-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await mkdir(testDir, { recursive: true });

  // Write legacy apps.json (missing outputFormat and pinned)
  const legacyApps = {
    apps: [
      {
        id: 'legacy-app',
        name: '老项目',
        buttons: [
          { id: 'b1', label: '老按钮', type: 'exec', command: 'echo 1' }
        ]
      }
    ]
  };
  await writeFile(join(testDir, 'apps.json'), JSON.stringify(legacyApps));

  // Write legacy history.json (missing outputFormat)
  const legacyHistory = {
    'legacy-app/b1': [
      { id: 'r1', startedAt: 1000, finishedAt: 1001, exitCode: 0, output: 'hello' }
    ]
  };
  await writeFile(join(testDir, 'history.json'), JSON.stringify(legacyHistory));

  const store = new Store({ dataDir: testDir });
  await store.init();

  const apps = store.listApps();
  assert.equal(apps[0].buttons[0].outputFormat, 'text');

  const history = store.listHistory('legacy-app', 'b1');
  assert.equal(history[0].outputFormat, 'text');
});

test('PUT button supports params schema validation', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SAMPLE_APP),
  });

  // Valid params
  const resOk = await api.fetch('/api/apps/blog/buttons/param-btn', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: '动态搜索',
      type: 'exec',
      command: 'echo "q={{query}}, top={{top_k}}"',
      params: [
        { name: 'query', label: '关键词', type: 'string', required: true, default: '' },
        { name: 'top_k', label: '条数', type: 'number', required: false, default: 5 }
      ]
    }),
  });
  assert.equal(resOk.status, 200);
  const created = await resOk.json();
  assert.equal(created.params.length, 2);
  assert.equal(created.params[0].name, 'query');
  assert.equal(created.params[1].default, 5);

  // Invalid param name rejected
  const resBadName = await api.fetch('/api/apps/blog/buttons/bad-param-name', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'bad',
      type: 'exec',
      command: 'echo 1',
      params: [{ name: 'invalid-name!', label: 'bad' }]
    }),
  });
  assert.equal(resBadName.status, 400);

  // file, directory, secret types accepted
  const resNewTypes = await api.fetch('/api/apps/blog/buttons/new-types-btn', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: '多媒体参数',
      type: 'exec',
      command: 'echo "file={{inputFile}}, token={{token}}"',
      params: [
        { name: 'inputFile', label: '待处理文件', type: 'file', required: true },
        { name: 'outDir', label: '输出目录', type: 'directory', required: false, default: '/tmp' },
        { name: 'token', label: '密钥', type: 'secret', required: false, default: 'secret123' },
      ]
    }),
  });
  assert.equal(resNewTypes.status, 200);
  const newTypesData = await resNewTypes.json();
  assert.equal(newTypesData.params.length, 3);
  assert.equal(newTypesData.params[0].type, 'file');
  assert.equal(newTypesData.params[1].type, 'directory');
  assert.equal(newTypesData.params[2].type, 'secret');

  // Invalid param type rejected
  const resBadType = await api.fetch('/api/apps/blog/buttons/bad-param-type', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'bad',
      type: 'exec',
      command: 'echo 1',
      params: [{ name: 'val', label: 'bad', type: 'unknown_type' }]
    }),
  });
  assert.equal(resBadType.status, 400);
});

test('GET /api/media streams local file with correct MIME type and handles errors', async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const api = await makeApi(t);
  const tempImg = join(tmpdir(), `test-img-${Date.now()}.png`);
  await writeFile(tempImg, Buffer.from([0x89, 0x50, 0x4e, 0x47])); // PNG magic header

  // 1. Valid file request
  const res = await api.fetch(`/api/media?path=${encodeURIComponent(tempImg)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const buf = await res.arrayBuffer();
  assert.equal(buf.byteLength, 4);

  // 2. Missing path param -> 400
  const resMissing = await api.fetch('/api/media');
  assert.equal(resMissing.status, 400);

  // 3. Non-existent file -> 404
  const res404 = await api.fetch(`/api/media?path=${encodeURIComponent(join(tmpdir(), 'non-existent-file-12345.mp4'))}`);
  assert.equal(res404.status, 404);
});

test('POST run with params executes template substitution, injects env and persists params snapshot', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/blog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir() }),
  });
  await api.fetch('/api/apps/blog/buttons/search', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: '搜索',
      type: 'exec',
      command: 'echo "OUTPUT: Q={{query}} ENV_Q=$PARAM_QUERY LIMIT={{limit}}"',
      params: [
        { name: 'query', label: '关键词', type: 'string', required: true },
        { name: 'limit', label: '数量', type: 'number', required: false, default: 10 }
      ]
    }),
  });

  // Missing required param -> 400
  const resMissing = await api.fetch('/api/apps/blog/buttons/search/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: {} }),
  });
  assert.equal(resMissing.status, 400);

  // Valid params execution
  const resRun = await api.fetch('/api/apps/blog/buttons/search/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { query: 'test_keyword' } }),
  });
  assert.equal(resRun.status, 202);

  await new Promise((r) => setTimeout(r, 250));

  const logsRes = await api.fetch('/api/apps/blog/buttons/search/logs');
  const logs = await logsRes.json();
  assert.ok(logs.length > 0);
  const entry = logs[0];
  assert.equal(entry.params?.query, 'test_keyword');
  assert.equal(entry.params?.limit, 10);
  assert.ok(entry.output.includes('OUTPUT: Q=test_keyword'));
  assert.ok(entry.output.includes('ENV_Q=test_keyword'));
  assert.ok(entry.output.includes('LIMIT=10'));
});

test('GET /api/media enforces sandbox and rejects files outside allowed directories with 403', async (t) => {
  const api = await makeApi(t);
  const resForbidden = await api.fetch(`/api/media?path=${encodeURIComponent('/etc/hosts')}`);
  assert.equal(resForbidden.status, 403);
  const err = await resForbidden.json();
  assert.ok(err.error.includes('Forbidden'));
});

test('Origin verification allows LAN/localhost and blocks external origins with 403', async (t) => {
  const api = await makeApi(t);

  // 1. Localhost origin -> allowed
  const resLocal = await api.fetch('/api/health', {
    headers: { Origin: 'http://localhost:6969' },
  });
  assert.equal(resLocal.status, 200);

  // 2. Private LAN origin -> allowed
  const resLan = await api.fetch('/api/health', {
    headers: { Origin: 'http://192.168.1.150:6969' },
  });
  assert.equal(resLan.status, 200);

  // 3. mDNS .local origin -> allowed
  const resMdns = await api.fetch('/api/health', {
    headers: { Origin: 'http://my-studio.local:6969' },
  });
  assert.equal(resMdns.status, 200);

  // 4. External public origin -> 403 Forbidden
  const resExternal = await api.fetch('/api/health', {
    headers: { Origin: 'https://malicious-website.com' },
  });
  assert.equal(resExternal.status, 403);
});

test('persistHistory queues concurrent saves and persists all completed entries', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/concurrent-test', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '并发落盘测试',
      dir: tmpdir(),
      buttons: [
        { id: 'fast-task', label: '任务1', type: 'exec', command: 'echo "hello1"' },
        { id: 'fast-task-2', label: '任务2', type: 'exec', command: 'echo "hello2"' },
      ]
    })
  });

  // Trigger two different buttons simultaneously to stress history.json write serialization
  const [res1, resParallel] = await Promise.all([
    api.fetch('/api/apps/concurrent-test/buttons/fast-task/run', { method: 'POST' }),
    api.fetch('/api/apps/concurrent-test/buttons/fast-task-2/run', { method: 'POST' }),
  ]);
  assert.equal(res1.status, 202);
  assert.equal(resParallel.status, 202);

  for (let i = 0; i < 40; i++) {
    const st = await (await api.fetch('/api/apps/concurrent-test/buttons/fast-task/status')).json();
    if (st.state === 'idle') break;
    await new Promise((r) => setTimeout(r, 40));
  }

  const res2 = await api.fetch('/api/apps/concurrent-test/buttons/fast-task/run', { method: 'POST' });
  assert.equal(res2.status, 202);

  for (let i = 0; i < 40; i++) {
    const appLogs = await (await api.fetch('/api/apps/concurrent-test/logs')).json();
    if (appLogs.entries.length === 3) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  const logsRes = await api.fetch('/api/apps/concurrent-test/buttons/fast-task/logs');
  const logs = await logsRes.json();
  assert.equal(logs.length, 2);
  const allLogs = await (await api.fetch('/api/apps/concurrent-test/logs')).json();
  assert.equal(allLogs.entries.length, 3);
});

test('openNativeTerminal rejects paths with newlines', async () => {
  const { openNativeTerminal } = await import('../src/index.js');
  assert.equal(openNativeTerminal('bad\ndir'), false);
  assert.equal(openNativeTerminal('bad\r\ndir'), false);
});

test('GET /api/apps/status returns batch statuses for all apps in one roundtrip', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/app1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '应用1', port: null })
  });
  await api.fetch('/api/apps/app2', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '应用2', port: 59997 })
  });

  const res = await api.fetch('/api/apps/status');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.statuses);
  assert.equal(data.statuses.app1, null);
  assert.equal(data.statuses.app2, false);
});

test('serveStatic sets immutable long cache on /vendor/ and no-cache on regular files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'appdeck-pub-'));
  await mkdir(join(dir, 'vendor'), { recursive: true });
  await writeFile(join(dir, 'vendor', 'lib.js'), 'console.log("lib")');
  await writeFile(join(dir, 'index.html'), '<h1>app</h1>');

  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-api-'));
  const store = await new Store({ dataDir }).init();
  const server = await createServer({
    store,
    publicDir: dir,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  // 1. Vendor asset -> immutable cache
  const resVendor = await fetch(`${base}/vendor/lib.js`);
  assert.equal(resVendor.status, 200);
  assert.equal(resVendor.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // 2. Regular asset -> no-cache
  const resIndex = await fetch(`${base}/index.html`);
  assert.equal(resIndex.status, 200);
  assert.equal(resIndex.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(resIndex.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(resIndex.headers.get('x-frame-options'), 'DENY');
});

test('Security: isAllowedOrigin blocks fc*/fd*/fe80* domains and allows bracketed IPv6 ULA/link-local', async (t) => {
  const api = await makeApi(t);
  for (const origin of ['https://fc2.com', 'https://fdic.gov', 'https://fe80-evil.com']) {
    const res = await api.fetch('/api/health', { headers: { Origin: origin } });
    assert.equal(res.status, 403, `Expected 403 for ${origin}`);
  }
  for (const origin of ['http://[::1]:6969', 'http://[fd00::1]:6969', 'http://[fe80::1]:6969']) {
    const res = await api.fetch('/api/health', { headers: { Origin: origin } });
    assert.equal(res.status, 200, `Expected 200 for ${origin}`);
  }
});

test('Security: malformed or untrusted Host returns 400/403 without crashing and is not reflected in mcp-config', async (t) => {
  const net = await import('node:net');
  const api = await makeApi(t);
  const port = new URL(api.base).port;

  // Raw TCP socket because fetch rejects invalid Host header client-side
  const rawResp = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: Number(port) }, () => {
      sock.write('GET /api/health HTTP/1.1\r\nHost: evil host\r\nConnection: close\r\n\r\n');
    });
    let out = '';
    sock.setTimeout(2500, () => {
      sock.destroy();
      reject(new Error('Request hung on malformed Host header'));
    });
    sock.on('data', (d) => (out += d));
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  assert.match(rawResp, /^HTTP\/1\.1 (400|403) /);

  const rebindRes = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: Number(port) }, () => {
      sock.write('GET /api/system/mcp-config HTTP/1.1\r\nHost: evil.com:6969\r\nConnection: close\r\n\r\n');
    });
    let out = '';
    sock.setTimeout(2500, () => {
      sock.destroy();
      reject(new Error('Request hung'));
    });
    sock.on('data', (d) => (out += d));
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  assert.match(rebindRes, /^HTTP\/1\.1 403 /);
  assert.ok(!rebindRes.includes('evil.com'));
});

test('Security: mutating endpoints reject GET and invalid JSON/non-object bodies return 400', async (t) => {
  const api = await makeApi(t);
  assert.equal((await api.fetch('/api/system/daemon')).status, 405);
  assert.equal((await api.fetch('/api/system/startup')).status, 405);
  assert.equal((await api.fetch('/api/import')).status, 405);
  assert.equal((await api.fetch('/api/apps/x/buttons/b/cancel')).status, 405);

  const nonObj = await api.fetch('/api/apps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['not-an-object']),
  });
  assert.equal(nonObj.status, 400);

  await api.fetch('/api/apps/testapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: tmpdir(), buttons: [{ id: 'b', label: 'B', type: 'exec', command: 'echo 1' }] }),
  });
  const badRunJson = await api.fetch('/api/apps/testapp/buttons/b/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{broken-json',
  });
  assert.equal(badRunJson.status, 400);
});

test('Security: /api/media enforces realpath, MIME whitelist, rejects dataDir & symlinks, and supports Range', async (t) => {
  const { symlink, writeFile } = await import('node:fs/promises');
  const api = await makeApi(t);
  const workDir = await mkdtemp(join(tmpdir(), 'appdeck-media-'));
  await api.fetch('/api/apps/mapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, dir: workDir }),
  });

  // 1. Disallow non-media files inside allowed dir
  const txtFile = join(workDir, 'secret.json');
  await writeFile(txtFile, '{"secret":1}');
  assert.equal((await api.fetch(`/api/media?path=${encodeURIComponent(txtFile)}`)).status, 403);

  // 2. Disallow symlink escaping allowed dir
  const linkImg = join(workDir, 'escape.png');
  await symlink('/etc/hosts', linkImg);
  assert.equal((await api.fetch(`/api/media?path=${encodeURIComponent(linkImg)}`)).status, 403);

  // 3. Support HTTP Range on valid media file
  const mp4File = join(workDir, 'clip.mp4');
  await writeFile(mp4File, Buffer.from('0123456789'));
  const rangeRes = await api.fetch(`/api/media?path=${encodeURIComponent(mp4File)}`, {
    headers: { Range: 'bytes=2-5' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await rangeRes.text(), '2345');
});

test('Security & validation: secret params masked in history, bad url/port rejected, openNativeTerminal rejects newlines even when NODE_ENV=test', async (t) => {
  const api = await makeApi(t);
  const badPort = await api.fetch('/api/apps/badport', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, port: 'abc' }),
  });
  assert.equal(badPort.status, 400);

  const badUrl = await api.fetch('/api/apps/badurl', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...SAMPLE_APP, url: 'javascript:alert(1)' }),
  });
  assert.equal(badUrl.status, 400);

  await api.fetch('/api/apps/secapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...SAMPLE_APP,
      dir: tmpdir(),
      buttons: [{
        id: 'sec',
        label: 'Sec',
        type: 'exec',
        command: 'echo "$PARAM_API_TOKEN"',
        params: [
          { name: 'api_token', label: 'Token', type: 'secret', required: true },
          { name: 'flag', label: 'Flag', type: 'boolean', required: false, default: false },
        ],
      }],
    }),
  });

  const runRes = await api.fetch('/api/apps/secapp/buttons/sec/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { api_token: 'super-secret-xyz', flag: 'false' } }),
  });
  assert.equal(runRes.status, 202);
  await new Promise((r) => setTimeout(r, 200));

  const logs = await (await api.fetch('/api/apps/secapp/buttons/sec/logs')).json();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].params.api_token, '***');
  assert.equal(logs[0].params.flag, false);

  const { openNativeTerminal } = await import('../src/index.js');
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    assert.equal(openNativeTerminal('bad\ndir'), false);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test('GET /api/apps/:id/logs supports ?limit pagination and PUT cleans removed button history', async (t) => {
  const api = await makeApi(t);
  await api.fetch('/api/apps/limapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...SAMPLE_APP,
      dir: tmpdir(),
      buttons: [
        { id: 'b1', label: 'B1', type: 'exec', command: 'echo 1' },
        { id: 'b2', label: 'B2', type: 'exec', command: 'echo 2' },
      ],
    }),
  });
  await api.fetch('/api/apps/limapp/buttons/b1/run', { method: 'POST' });
  await api.fetch('/api/apps/limapp/buttons/b2/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 200));

  const limited = await (await api.fetch('/api/apps/limapp/logs?limit=1')).json();
  assert.equal(limited.entries.length, 1);

  // Removing b2 via PUT removes its orphaned history
  await api.fetch('/api/apps/limapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...SAMPLE_APP,
      dir: tmpdir(),
      buttons: [{ id: 'b1', label: 'B1', type: 'exec', command: 'echo 1' }],
    }),
  });
  const afterPut = await (await api.fetch('/api/apps/limapp/logs')).json();
  assert.equal(afterPut.entries.length, 1);
  assert.equal(afterPut.entries[0].buttonId, 'b1');
});

test('isEntryModule detects PM2 ProcessContainerFork boot while ignoring inherited child env', async () => {
  const { isEntryModule } = await import('../src/shared.js');
  const indexUrl = new URL('../src/index.js', import.meta.url).href;
  const indexPath = fileURLToPath(indexUrl);

  assert.equal(
    isEntryModule(indexUrl, {
      argv1: '/opt/homebrew/lib/node_modules/pm2/lib/ProcessContainerFork.js',
      pmExecPath: indexPath,
    }),
    true
  );
  assert.equal(
    isEntryModule(indexUrl, {
      argv1: '/some/child-script.js',
      pmExecPath: indexPath,
    }),
    false
  );
});

test('Security batch A: //host bypass, trailing slash & symlink media bypass, 0-byte Range, vendor decode, IPv6 edges', async (t) => {
  const api = await makeApi(t);
  const { symlink, rm } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const http = await import('node:http');

  // 1. Protocol-relative //evil.com request target must be rejected with 400 and not poison sseUrl
  const port = new URL(api.base).port;
  const { isAllowedOrigin } = await import('../src/shared.js');
  const netMod = await import('node:net');
  const rawRes = await new Promise((resolve, reject) => {
    const sock = netMod.createConnection(Number(port), '127.0.0.1', () => {
      sock.write('GET //evil.com:1337/api/system/mcp-config HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nConnection: close\r\n\r\n');
    });
    let out = '';
    sock.on('data', (c) => { out += c.toString('utf8'); });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  assert.match(rawRes, /^HTTP\/1\.1 400 /);

  // 2. IPv6 validation: IPv4-mapped loopback allowed, non-ULA/non-link-local short prefixes blocked
  assert.equal(isAllowedOrigin('http://[::ffff:127.0.0.1]:6969'), true);
  assert.equal(isAllowedOrigin('http://[fc::1]:6969'), false);
  assert.equal(isAllowedOrigin('http://[fe8::1]:6969'), false);

  // 3. /api/media trailing slash and symlink-to-home/root must be blocked
  const linkDir = join(tmpdir(), `appdeck-homelink-${Date.now()}`);
  await symlink(homedir(), linkDir);
  t.after(() => rm(linkDir, { force: true }).catch(() => {}));

  await api.fetch('/api/apps/home-slash', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'HomeSlash', dir: `${homedir()}/` }),
  });
  await api.fetch('/api/apps/home-link', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'HomeLink', dir: linkDir }),
  });
  const privCandidate = join(homedir(), '.app-deck-test-media-dummy.png');
  await writeFile(privCandidate, 'pngdata');
  t.after(() => rm(privCandidate, { force: true }).catch(() => {}));

  const slashRes = await api.fetch(`/api/media?path=${encodeURIComponent(privCandidate)}`);
  assert.equal(slashRes.status, 403);
  const linkRes = await api.fetch(`/api/media?path=${encodeURIComponent(join(linkDir, '.app-deck-test-media-dummy.png'))}`);
  assert.equal(linkRes.status, 403);

  // 4. 0-byte Range on valid media returns 416
  const zeroDir = await mkdtemp(join(tmpdir(), 'appdeck-zero-'));
  t.after(() => rm(zeroDir, { recursive: true, force: true }).catch(() => {}));
  const zeroFile = join(zeroDir, 'empty.png');
  await writeFile(zeroFile, '');
  await api.fetch('/api/apps/zero-app', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Zero', dir: zeroDir }),
  });
  const zeroRange = await api.fetch(`/api/media?path=${encodeURIComponent(zeroFile)}`, {
    headers: { Range: 'bytes=0-0' },
  });
  assert.equal(zeroRange.status, 416);

  // 5. serveStatic evaluates /vendor/ after URI decoding
  const pubDir = await mkdtemp(join(tmpdir(), 'appdeck-static-'));
  t.after(() => rm(pubDir, { recursive: true, force: true }).catch(() => {}));
  await mkdir(join(pubDir, 'vendor'), { recursive: true });
  await writeFile(join(pubDir, 'app.js'), 'console.log(1);');
  const sStore = await new Store({ dataDir: await mkdtemp(join(tmpdir(), 'appdeck-s2-')) }).init();
  const sSrv = await createServer({ store: sStore, publicDir: pubDir });
  await new Promise((resolve) => sSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => { sSrv.closeAllConnections?.(); sSrv.close(); });
  const decRes = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${sSrv.address().port}/vendor/%2e%2e/app.js`, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject);
  });
  assert.doesNotMatch(decRes.headers['cache-control'] || '', /immutable/);
});

test('Lifecycle & API contracts batch A: teardown prevents finished resurrection, PATCH cleans buttons, /api/aiusage, 405s, type checks, idempotent cancel', async (t) => {
  const api = await makeApi(t);

  // 1. /api/aiusage alias
  const guideAlias = await api.fetch('/api/aiusage');
  assert.equal(guideAlias.status, 200);
  const guideJson = await guideAlias.json();
  assert.ok(guideJson.content.includes('App-Deck'));

  // 2. Method guards on /buttons and /status + type validation + duplicate button id + invalid limit
  await api.fetch('/api/apps/vapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'VApp',
      dir: tmpdir(),
      buttons: [{ id: 'b1', label: 'B1', type: 'exec', command: 'echo ok' }],
    }),
  });
  assert.equal((await api.fetch('/api/apps/vapp/buttons', { method: 'POST' })).status, 405);
  assert.equal((await api.fetch('/api/apps/vapp/buttons/b1/status', { method: 'POST' })).status, 405);
  assert.equal((await api.fetch('/api/apps/vapp/logs?limit=0')).status, 400);
  assert.equal((await api.fetch('/api/apps/vapp/logs?limit=0.5')).status, 400);
  assert.equal((await api.fetch('/api/apps/vapp/logs?limit=abc')).status, 400);

  const badTypeApp = await api.fetch('/api/apps/vapp', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: 123 }),
  });
  assert.equal(badTypeApp.status, 400);

  const badBtnCmd = await api.fetch('/api/apps/vapp/buttons/b1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'B1', type: 'exec', command: 123 }),
  });
  assert.equal(badBtnCmd.status, 400);

  const dupBtn = await api.fetch('/api/apps/dupapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Dup',
      buttons: [
        { id: 'same', label: 'A', type: 'exec', command: 'echo a' },
        { id: 'same', label: 'B', type: 'exec', command: 'echo b' },
      ],
    }),
  });
  assert.equal(dupBtn.status, 400);

  // 3. PATCH /api/apps/:id replacing buttons cleans old button history
  await api.fetch('/api/apps/vapp/buttons/b1/run', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 150));
  await api.fetch('/api/apps/vapp', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      buttons: [{ id: 'b2', label: 'B2', type: 'exec', command: 'echo 2' }],
    }),
  });
  const logsAfterPatch = await (await api.fetch('/api/apps/vapp/logs')).json();
  assert.equal(logsAfterPatch.entries.length, 0);

  // 4. Delete running exec button trapping SIGTERM must not resurrect history when child dies later
  await api.fetch('/api/apps/raceapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'RaceApp',
      dir: tmpdir(),
      buttons: [{
        id: 'slow',
        label: 'Slow',
        type: 'exec',
        command: `exec node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"`,
      }],
    }),
  });
  const runSlow = await api.fetch('/api/apps/raceapp/buttons/slow/run', { method: 'POST' });
  assert.equal(runSlow.status, 202);
  await new Promise((r) => setTimeout(r, 100));
  const delSlow = await api.fetch('/api/apps/raceapp/buttons/slow', { method: 'DELETE' });
  assert.equal(delSlow.status, 200);
  // Wait long enough for SIGKILL escalation + finished event if not guarded
  await new Promise((r) => setTimeout(r, 2000));
  const raceLogs = await (await api.fetch('/api/apps/raceapp/logs')).json();
  assert.equal(raceLogs.entries.length, 0);

  // 5. Idempotent managed cancel when already stopped / absent
  const scriptDir = await mkdtemp(join(tmpdir(), 'appdeck-pm2-idem-'));
  const fakePm2Path = join(scriptDir, 'pm2');
  await writeFile(fakePm2Path, '#!/bin/sh\nif [ "$1" = "jlist" ]; then echo "[]"; exit 0; fi\nif [ "$1" = "stop" ]; then echo "Process not found" >&2; exit 1; fi\nexit 0\n', { mode: 0o755 });
  const apiPm2 = await makeApi(t, { pm2Path: fakePm2Path });
  await apiPm2.fetch('/api/apps/mapp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'MApp',
      dir: tmpdir(),
      buttons: [{ id: 'srv', label: 'Srv', type: 'managed', command: 'node -e "setInterval(()=>{},1000)"' }],
    }),
  });
  const cancelRes = await apiPm2.fetch('/api/apps/mapp/buttons/srv/cancel', { method: 'POST' });
  assert.equal(cancelRes.status, 200);
  const cancelData = await cancelRes.json();
  assert.equal(cancelData.ok, true);
});

test('Security & validation batch 2: cross-site GET guard, reserved status id, static NUL byte 400, param coercion & HEAD media', async (t) => {
  const api = await makeApi(t);

  // 1. Cross-site GET without Origin (Sec-Fetch-Site: cross-site or external Referer) blocked on /sse & /api/* (except /api/health)
  const crossSse = await api.fetch('/sse', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSse.status, 403);
  const crossRefMedia = await api.fetch('/api/media?path=/tmp/x.png', { headers: { Referer: 'https://evil.com/page' } });
  assert.equal(crossRefMedia.status, 403);
  const crossApps = await api.fetch('/api/apps', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossApps.status, 403);
  const health = await api.fetch('/api/health', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cross-origin-resource-policy'), 'same-origin');

  // 2. Reserved id "status" must be rejected so /api/apps/status cannot be shadowed
  const reservedPost = await api.fetch('/api/apps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'status', name: 'Shadow' }),
  });
  assert.equal(reservedPost.status, 400);
  const reservedPut = await api.fetch('/api/apps/status', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Shadow' }),
  });
  assert.ok(reservedPut.status === 400 || reservedPut.status === 405);

  // 3. Static NUL byte must return 400 without exposing local paths
  const pubDir = await mkdtemp(join(tmpdir(), 'appdeck-static-nul-'));
  t.after(() => rm(pubDir, { recursive: true, force: true }));
  await writeFile(join(pubDir, 'index.html'), '<h1>ok</h1>');
  const sStore = await new Store({ dataDir: await mkdtemp(join(tmpdir(), 'appdeck-s3-')) }).init();
  const sSrv = await createServer({ store: sStore, publicDir: pubDir });
  await new Promise((resolve) => sSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => { sSrv.closeAllConnections?.(); sSrv.close(); });
  const nulRes = await fetch(`http://127.0.0.1:${sSrv.address().port}/foo%00.html`);
  assert.equal(nulRes.status, 400);
  const nulBody = await nulRes.json();
  assert.doesNotMatch(nulBody.error, /\/Users\//);

  // 4. HEAD /api/media and dangling symlink outside root
  const mediaDir = await mkdtemp(join(tmpdir(), 'appdeck-media2-'));
  t.after(() => rm(mediaDir, { recursive: true, force: true }));
  const imgFile = join(mediaDir, 'ok.png');
  await writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const headMedia = await api.fetch(`/api/media?path=${encodeURIComponent(imgFile)}`, { method: 'HEAD' });
  assert.equal(headMedia.status, 200);

  const danglingOutside = join(mediaDir, 'leak.png');
  await symlink('/nonexistent-outside-9999/secret.png', danglingOutside);
  const leakRes = await api.fetch(`/api/media?path=${encodeURIComponent(danglingOutside)}`);
  assert.equal(leakRes.status, 403);

  // 5. Reject object param coercion, __proto__ param schema, boolean required without default, blank port spaces
  const protoBtn = await api.fetch('/api/apps/papp', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'PApp',
      dir: tmpdir(),
      port: '   ',
      buttons: [{
        id: 'b1',
        label: 'B1',
        type: 'exec',
        command: 'echo hi',
        params: [{ name: '__proto__', type: 'string' }],
      }],
    }),
  });
  assert.equal(protoBtn.status, 400);

  await api.fetch('/api/apps/papp2', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'PApp2',
      dir: tmpdir(),
      port: '   ',
      buttons: [{
        id: 'b1',
        label: 'B1',
        type: 'exec',
        command: 'echo {{q}}',
        params: [
          { name: 'q', type: 'string' },
          { name: 'flag', type: 'boolean', required: true },
        ],
      }],
    }),
  });
  const missingFlagRun = await api.fetch('/api/apps/papp2/buttons/b1/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { q: 'ok' } }),
  });
  assert.equal(missingFlagRun.status, 400);

  const badObjRun = await api.fetch('/api/apps/papp2/buttons/b1/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { flag: true, q: { toString: null } } }),
  });
  assert.equal(badObjRun.status, 400);
  const badObjErr = await badObjRun.json();
  assert.doesNotMatch(badObjErr.error, /Cannot convert object to primitive/);

  // 6. IPv6 zone ID Host & Origin accepted for link-local
  const zoneRes = await api.fetch('/api/health', {
    headers: { Origin: 'http://[fe80::1%25en0]:6969' },
  });
  assert.equal(zoneRes.status, 200);
});

test('serveStatic supports .png and .webmanifest MIME types for PWA icons', async (t) => {
  const pubDir = await mkdtemp(join(tmpdir(), 'appdeck-static-mime-'));
  await writeFile(join(pubDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(pubDir, 'site.webmanifest'), JSON.stringify({ name: 'App-Deck' }));
  await writeFile(join(pubDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-api-mime-'));
  const store = await new Store({ dataDir }).init();
  const server = createServer({ store, publicDir: pubDir, service: makeFakeService() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));

  const pngRes = await fetch(`http://127.0.0.1:${port}/icon.png`);
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');

  const mfRes = await fetch(`http://127.0.0.1:${port}/site.webmanifest`);
  assert.equal(mfRes.status, 200);
  assert.match(mfRes.headers.get('content-type'), /^application\/manifest\+json/);

  const svgRes = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
});




