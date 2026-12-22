import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Store } from '../src/store.js';
import { createServer } from '../src/index.js';
import { createMcpServer } from '../src/mcp.js';

const SAMPLE_APP = {
  id: 'mcp-demo',
  name: 'MCP Demo App',
  description: 'App for MCP integration tests',
  dir: tmpdir(),
  url: 'http://localhost:8080',
  port: null,
  buttons: [
    {
      id: 'echo-btn',
      label: 'Echo Param Test',
      type: 'exec',
      command: 'echo "RESULT: {{message}} count={{count}}"',
      shell: true,
      outputFormat: 'text',
      params: [
        { name: 'message', label: 'Message', type: 'string', required: true, default: 'hello' },
        { name: 'count', label: 'Count', type: 'number', required: false, default: 1 },
      ],
    },
    {
      id: 'sleep-btn',
      label: 'Long Running Sleep',
      type: 'exec',
      command: 'node -e "setTimeout(() => console.log(\'done\'), 5000)"',
      shell: true,
    },
  ],
};

async function setupMcpTest(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-test-'));
  const store = await new Store({ dataDir }).init();
  await store.upsertApp(SAMPLE_APP);

  const server = await createServer({
    store,
    publicDir: null,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const mcpServer = createMcpServer({ store, baseUrl });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: {} }
  );

  await Promise.all([
    mcpServer.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  t.after(async () => {
    try { await client.close(); } catch {}
    try { await mcpServer.close(); } catch {}
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  });

  return { client, store, baseUrl, mcpServer };
}

test('MCP Server lists all 5 tools', async (t) => {
  const { client } = await setupMcpTest(t);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);

  assert.ok(names.includes('list_apps'), 'includes list_apps');
  assert.ok(names.includes('run_button'), 'includes run_button');
  assert.ok(names.includes('get_app_logs'), 'includes get_app_logs');
  assert.ok(names.includes('get_app_status'), 'includes get_app_status');
  assert.ok(names.includes('stop_button'), 'includes stop_button');
});

test('MCP tool: list_apps returns registered apps and parameter schemas', async (t) => {
  const { client } = await setupMcpTest(t);
  const res = await client.callTool({
    name: 'list_apps',
    arguments: {},
  });

  assert.ok(!res.isError);
  const data = JSON.parse(res.content[0].text);
  assert.ok(Array.isArray(data));
  assert.equal(data.length, 1);
  assert.equal(data[0].id, 'mcp-demo');
  assert.equal(data[0].buttons[0].id, 'echo-btn');
  assert.equal(data[0].buttons[0].params[0].name, 'message');
});

test('MCP tool: run_button executes button with dynamic params and returns output', async (t) => {
  const { client } = await setupMcpTest(t);
  const res = await client.callTool({
    name: 'run_button',
    arguments: {
      app_id: 'mcp-demo',
      button_id: 'echo-btn',
      params: { message: 'AI-Invoked-Test', count: 42 },
      wait_timeout_ms: 10000,
    },
  });

  assert.ok(!res.isError);
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.exitCode, 0);
  assert.equal(data.success, true);
  assert.match(data.output, /RESULT: AI-Invoked-Test count=42/);
  assert.deepEqual(data.params, { message: 'AI-Invoked-Test', count: 42 });
});

test('MCP tool: get_app_logs returns execution history', async (t) => {
  const { client } = await setupMcpTest(t);

  // Run first
  await client.callTool({
    name: 'run_button',
    arguments: {
      app_id: 'mcp-demo',
      button_id: 'echo-btn',
      params: { message: 'History-Check' },
      wait_timeout_ms: 5000,
    },
  });

  const res = await client.callTool({
    name: 'get_app_logs',
    arguments: { app_id: 'mcp-demo' },
  });

  assert.ok(!res.isError);
  const logs = JSON.parse(res.content[0].text);
  assert.ok(Array.isArray(logs));
  assert.ok(logs.length > 0);
  assert.match(logs[0].output, /RESULT: History-Check/);
});

test('MCP tool: get_app_status checks application status', async (t) => {
  const { client } = await setupMcpTest(t);
  const res = await client.callTool({
    name: 'get_app_status',
    arguments: { app_id: 'mcp-demo' },
  });

  assert.ok(!res.isError);
  const status = JSON.parse(res.content[0].text);
  assert.equal(status.id, 'mcp-demo');
  assert.equal(status.online, null); // port is null
});

test('MCP tool: stop_button cancels a running task', async (t) => {
  const { client } = await setupMcpTest(t);

  // Trigger sleep button asynchronously (wait_timeout_ms = 0)
  const runRes = await client.callTool({
    name: 'run_button',
    arguments: {
      app_id: 'mcp-demo',
      button_id: 'sleep-btn',
      wait_timeout_ms: 0,
    },
  });
  assert.ok(!runRes.isError);

  // Stop button
  const stopRes = await client.callTool({
    name: 'stop_button',
    arguments: {
      app_id: 'mcp-demo',
      button_id: 'sleep-btn',
    },
  });

  assert.ok(!stopRes.isError);
  const data = JSON.parse(stopRes.content[0].text);
  assert.equal(data.ok, true);
});

test('MCP tool errors on non-existent app or button', async (t) => {
  const { client } = await setupMcpTest(t);
  const res = await client.callTool({
    name: 'run_button',
    arguments: {
      app_id: 'non-existent',
      button_id: 'invalid-btn',
    },
  });

  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /not found/i);
});

test('MCP Server connects and executes tools over HTTP/SSE transport', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-sse-'));
  const store = await new Store({ dataDir }).init();
  await store.upsertApp(SAMPLE_APP);

  const server = await createServer({
    store,
    publicDir: null,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const sseUrl = new URL(`http://127.0.0.1:${port}/sse`);

  const sseClientTransport = new SSEClientTransport(sseUrl);
  const client = new Client(
    { name: 'sse-test-client', version: '1.0.0' },
    { capabilities: {} }
  );

  await client.connect(sseClientTransport);

  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);

  const res = await client.callTool({
    name: 'list_apps',
    arguments: {},
  });
  assert.ok(!res.isError);
  const apps = JSON.parse(res.content[0].text);
  assert.equal(apps[0].id, 'mcp-demo');

  await client.close();
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(resolve));
});

test('MCP Server works in standalone offline mode without HTTP server', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-offline-'));
  const store = await new Store({ dataDir }).init();
  await store.upsertApp(SAMPLE_APP);

  // Point to non-existent port to simulate offline mode
  const mcpServer = createMcpServer({ store, baseUrl: 'http://127.0.0.1:59999' });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'offline-test-client', version: '1.0.0' },
    { capabilities: {} }
  );

  await Promise.all([
    mcpServer.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  t.after(async () => {
    try { await client.close(); } catch {}
    try { await mcpServer.close(); } catch {}
  });

  // 1. list_apps in offline mode
  const listRes = await client.callTool({
    name: 'list_apps',
    arguments: {},
  });
  assert.ok(!listRes.isError);
  const apps = JSON.parse(listRes.content[0].text);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].id, 'mcp-demo');
  assert.equal(apps[0].online, null);

  // 2. run_button in offline mode
  const runRes = await client.callTool({
    name: 'run_button',
    arguments: {
      app_id: 'mcp-demo',
      button_id: 'echo-btn',
      params: { message: 'Offline-Invocation', count: 99 },
      wait_timeout_ms: 5000,
    },
  });
  assert.ok(!runRes.isError);
  const runData = JSON.parse(runRes.content[0].text);
  assert.equal(runData.exitCode, 0);
  assert.match(runData.output, /RESULT: Offline-Invocation count=99/);

  // 3. get_app_logs in offline mode
  const logsRes = await client.callTool({
    name: 'get_app_logs',
    arguments: { app_id: 'mcp-demo' },
  });
  assert.ok(!logsRes.isError);
  const logsData = JSON.parse(logsRes.content[0].text);
  assert.ok(logsData.length > 0);
  assert.match(logsData[0].output, /Offline-Invocation/);

  // 4. get_app_status in offline mode
  const statusRes = await client.callTool({
    name: 'get_app_status',
    arguments: { app_id: 'mcp-demo' },
  });
  assert.ok(!statusRes.isError);
  const statusData = JSON.parse(statusRes.content[0].text);
  assert.equal(statusData.id, 'mcp-demo');
  assert.equal(statusData.online, null);
});

test('MCP Server provides appdeck://apps, appdeck://apps/{appId} and appdeck://guide resources with instructions', async (t) => {
  const { client, mcpServer } = await setupMcpTest(t);

  // 0. Verify server instructions
  assert.ok(mcpServer.server._instructions);
  assert.match(mcpServer.server._instructions, /App-Deck is a lightweight local application dashboard/);
  assert.match(mcpServer.server._instructions, /Mermaid v11/);

  // 1. List static resources
  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === 'appdeck://apps'));
  assert.ok(resources.some((r) => r.uri === 'appdeck://guide'));

  // 2. List resource templates
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.ok(resourceTemplates.some((rt) => rt.uriTemplate === 'appdeck://apps/{appId}'));

  // 3. Read appdeck://apps
  const allRes = await client.readResource({ uri: 'appdeck://apps' });
  assert.equal(allRes.contents[0].uri, 'appdeck://apps');
  assert.equal(allRes.contents[0].mimeType, 'application/json');
  const allApps = JSON.parse(allRes.contents[0].text);
  assert.equal(allApps.length, 1);
  assert.equal(allApps[0].id, 'mcp-demo');

  // 4. Read single app resource appdeck://apps/mcp-demo
  const singleRes = await client.readResource({ uri: 'appdeck://apps/mcp-demo' });
  assert.equal(singleRes.contents[0].uri, 'appdeck://apps/mcp-demo');
  const singleApp = JSON.parse(singleRes.contents[0].text);
  assert.equal(singleApp.id, 'mcp-demo');
  assert.equal(singleApp.buttons[0].id, 'echo-btn');

  // 5. Read appdeck://guide
  const guideRes = await client.readResource({ uri: 'appdeck://guide' });
  assert.equal(guideRes.contents[0].uri, 'appdeck://guide');
  assert.equal(guideRes.contents[0].mimeType, 'text/markdown');
  assert.match(guideRes.contents[0].text, /Multi-Format I\/O/);
  assert.match(guideRes.contents[0].text, /outputFormat/);

  // 6. Read non-existent app throws
  await assert.rejects(
    () => client.readResource({ uri: 'appdeck://apps/non-existent' }),
    /not found/i
  );
});

test('MCP offline run_button enforces wait_timeout_ms and masks secret params', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-timeout-'));
  const store = await new Store({ dataDir }).init();
  store.upsertApp({
    ...SAMPLE_APP,
    buttons: [
      ...SAMPLE_APP.buttons,
      {
        id: 'secret-btn',
        label: 'Secret Btn',
        type: 'exec',
        command: 'echo "$PARAM_TOK"',
        params: [{ name: 'tok', label: 'Token', type: 'secret', required: true }],
      },
    ],
  });

  const mcpServer = createMcpServer({ store, baseUrl: 'http://127.0.0.1:59998' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'timeout-client', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([mcpServer.connect(st), client.connect(ct)]);
  t.after(async () => {
    try { await client.close(); } catch {}
    try { await mcpServer.close(); } catch {}
  });

  // 1. Timeout returns error quickly instead of waiting 5s
  const t0 = Date.now();
  const timeoutRes = await client.callTool({
    name: 'run_button',
    arguments: { app_id: 'mcp-demo', button_id: 'sleep-btn', wait_timeout_ms: 150 },
  });
  assert.equal(timeoutRes.isError, true);
  assert.match(timeoutRes.content[0].text, /timeout|running/i);
  assert.ok(Date.now() - t0 < 2000);

  // Stop the lingering offline child by running wait=0 or ensure secret masks cleanly
  const secRes = await client.callTool({
    name: 'run_button',
    arguments: { app_id: 'mcp-demo', button_id: 'secret-btn', params: { tok: 'hidden-val-99' }, wait_timeout_ms: 3000 },
  });
  assert.ok(!secRes.isError);
  const secData = JSON.parse(secRes.content[0].text);
  assert.equal(secData.params.tok, '***');

  // 2. Negative limit or invalid button_id in get_app_logs
  const badBtnLogs = await client.callTool({
    name: 'get_app_logs',
    arguments: { app_id: 'mcp-demo', button_id: 'does-not-exist' },
  });
  assert.equal(badBtnLogs.isError, true);
});

test('Importing src/mcp.js or running it does not boot HTTP server under NODE_APP_INSTANCE', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['-e', `import('./src/mcp.js').then(() => console.log('IMPORT_OK'))`],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, NODE_APP_INSTANCE: '0' },
      timeout: 12000,
    }
  );
  assert.equal(stdout.trim(), 'IMPORT_OK');
  assert.equal(stderr.trim(), '');
});

test('MCP online TimeoutError does not trigger offline double execution and large wait_timeout_ms clamps safely', async (t) => {
  const http = await import('node:http');
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-clamp-'));
  const store = await new Store({ dataDir }).init();
  store.upsertApp({
    id: 'clamp-app',
    name: 'Clamp',
    dir: tmpdir(),
    buttons: [{ id: 'fast', label: 'Fast', type: 'exec', command: 'echo clamp-ok' }],
  });
  await store.save();

  // Offline wait_timeout_ms > 2^31 - 1 must wait normally instead of overflowing Node timer to 1ms
  const client = new Client({ name: 'test-clamp', version: '1.0.0' });
  const mcpServer = createMcpServer({ store, baseUrl: 'http://127.0.0.1:1' });
  const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(sTrans), client.connect(cTrans)]);
  t.after(() => Promise.allSettled([client.close(), mcpServer.close()]));

  const hugeTimeoutRes = await client.callTool({
    name: 'run_button',
    arguments: { app_id: 'clamp-app', button_id: 'fast', wait_timeout_ms: 9999999999 },
  });
  assert.equal(hugeTimeoutRes.isError, false);
  const parsed = JSON.parse(hugeTimeoutRes.content[0].text);
  assert.equal(parsed.exitCode, 0);

  // Slow HTTP response exceeding timeout must NOT fall back to offline store execution
  let slowServer;
  slowServer = http.createServer((req, res) => {
    if (req.url.endsWith('/run')) {
      setTimeout(() => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'running', runId: 'r_slow' }));
      }, 250);
    }
  });
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { slowServer.closeAllConnections?.(); slowServer.close(); });

  let markerRunCount = 0;
  const storeSpy = await new Store({ dataDir: await mkdtemp(join(tmpdir(), 'appdeck-mcp-spy-')) }).init();
  storeSpy.upsertApp({
    id: 'double-app',
    name: 'Double',
    dir: tmpdir(),
    buttons: [{ id: 'srv', label: 'Srv', type: 'exec', command: 'echo SHOULD_NOT_RUN_OFFLINE' }],
  });
  await storeSpy.save();
  const origAddHistory = storeSpy.addHistory.bind(storeSpy);
  storeSpy.addHistory = (...args) => { markerRunCount++; return origAddHistory(...args); };

  const client2 = new Client({ name: 'test-timeout', version: '1.0.0' });
  const mcp2 = createMcpServer({
    store: storeSpy,
    baseUrl: `http://127.0.0.1:${slowServer.address().port}`,
    httpTimeoutMs: 80,
  });
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp2.connect(s2), client2.connect(c2)]);
  t.after(() => Promise.allSettled([client2.close(), mcp2.close()]));

  const timeoutCall = await client2.callTool({
    name: 'run_button',
    arguments: { app_id: 'double-app', button_id: 'srv' },
  });
  assert.equal(timeoutCall.isError, true);
  assert.equal(markerRunCount, 0);
});

test('MCP online get_app_logs queries button logs directly (>200 newer logs) and errors on missing button', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-mcp-logs-'));
  const store = await new Store({ dataDir }).init();
  store.upsertApp({
    id: 'logapp',
    name: 'LogApp',
    dir: tmpdir(),
    buttons: [
      { id: 'oldbtn', label: 'Old', type: 'exec', command: 'echo old' },
      { id: 'newbtn', label: 'New', type: 'exec', command: 'echo new' },
    ],
  });
  for (let i = 0; i < 5; i++) {
    store.addHistory('logapp', 'oldbtn', { id: `ro${i}`, startedAt: 1000 + i, exitCode: 0, success: true, summary: `o${i}`, output: `o${i}` });
  }
  for (let i = 0; i < 205; i++) {
    store.addHistory('logapp', 'newbtn', { id: `rn${i}`, startedAt: 10000 + i, exitCode: 0, success: true, summary: `n${i}`, output: `n${i}` });
  }
  await store.save();
  await store.saveHistory();

  const httpServer = createServer({ store });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  t.after(() => { httpServer.closeAllConnections?.(); httpServer.close(); });

  const client = new Client({ name: 'test-logs', version: '1.0.0' });
  const mcp = createMcpServer({ store, baseUrl });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(s), client.connect(c)]);
  t.after(() => Promise.allSettled([client.close(), mcp.close()]));

  const oldLogs = await client.callTool({
    name: 'get_app_logs',
    arguments: { app_id: 'logapp', button_id: 'oldbtn', limit: 10 },
  });
  assert.equal(oldLogs.isError, false);
  const parsed = JSON.parse(oldLogs.content[0].text);
  assert.equal(parsed.length, 5);

  const missingBtn = await client.callTool({
    name: 'get_app_logs',
    arguments: { app_id: 'logapp', button_id: 'missing', limit: 10 },
  });
  assert.equal(missingBtn.isError, true);
});
