import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
