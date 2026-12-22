import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pm2, restoreManagedFromDump } from '../src/pm2.js';

async function fakePm2(body) {
  const dir = await mkdtemp(join(tmpdir(), 'appdeck-fakepm2-'));
  await mkdir(join(dir, 'bin'));
  const script = join(dir, 'bin', 'pm2');
  await writeFile(script, body);
  await chmod(script, 0o755);
  return { script, dir };
}

const RECORD_ARGS = `#!/bin/sh
printf '%s\\n' "$@" > "$(dirname "$0")/args.txt"
`;

test('isInstalled false when pm2 missing from PATH', async () => {
  const pm2 = new Pm2({ pm2Path: join(tmpdir(), 'definitely-not-exists', 'pm2') });
  assert.equal(await pm2.isInstalled(), false);
});

test('start passes script name and args to pm2 CLI', async () => {
  const { script, dir } = await fakePm2(RECORD_ARGS);
  const pm2 = new Pm2({ pm2Path: script });
  await pm2.start({ name: 'app-deck', script: 'src/index.js', cwd: '/x' });
  const args = await readFile(join(dir, 'bin', 'args.txt'), 'utf8');
  assert.ok(args.includes('start'));
  assert.ok(args.includes('src/index.js'));
  assert.ok(args.includes('--name'));
  assert.ok(args.includes('app-deck'));
});

test('status parses jlist into online/offline', async () => {
  const { script } = await fakePm2(`#!/bin/sh
echo '[{"name":"dup","pm2_env":{"status":"stopped","pm_id":0,"restart_time":1}},{"name":"dup","pm2_env":{"status":"online","pm_id":1,"restart_time":2}},{"name":"blog","pm2_env":{"status":"online","pm_id":2,"restart_time":2}},{"name":"gone","pm2_env":{"status":"stopped","pm_id":3,"restart_time":5}}]'
`);
  const pm2 = new Pm2({ pm2Path: script });
  const dup = await pm2.status('dup');
  assert.equal(dup.online, true);
  assert.equal(dup.restarts, 2);
  const status = await pm2.status('blog');
  assert.equal(status.online, true);
  assert.equal(status.restarts, 2);
  const offline = await pm2.status('gone');
  assert.equal(offline.online, false);
  const missing = await pm2.status('nope');
  assert.equal(missing.online, false);
});

test('startup returns manual sudo command from text output', async () => {
  const { script } = await fakePm2(`#!/bin/sh
echo "[PM2] Init System found: launchd"
echo "sudo env PATH=\\$PATH:/opt/homebrew/bin pm2 startup launchd -u testuser --hp /tmp/home"
`);
  const pm2 = new Pm2({ pm2Path: script });
  const res = await pm2.startup();
  assert.equal(res.ok, true);
  assert.match(res.manual, /^sudo /);
});

test('start passes --no-autorestart and --no-treekill to pm2 CLI', async () => {
  const { script, dir } = await fakePm2(RECORD_ARGS);
  const pm2 = new Pm2({ pm2Path: script });
  await pm2.start({ name: 'app-deck', script: 'src/index.js', cwd: '/x' });
  const args = await readFile(join(dir, 'bin', 'args.txt'), 'utf8');
  assert.ok(args.includes('--no-autorestart'));
  assert.ok(args.includes('--no-treekill'));
});

test('stop/delete/save call the right subcommands', async () => {
  const { script, dir } = await fakePm2(RECORD_ARGS);
  const pm2 = new Pm2({ pm2Path: script });
  for (const [method, arg] of [['stop', 'blog'], ['delete', 'blog']]) {
    await pm2[method](arg);
    const args = await readFile(join(dir, 'bin', 'args.txt'), 'utf8');
    assert.ok(args.trim().startsWith(method), `${method}: ${args}`);
  }
  await pm2.save();
  assert.equal((await readFile(join(dir, 'bin', 'args.txt'), 'utf8')).trim(), 'save');
});

test('unstartup surfaces manual sudo command from output', async () => {
  const { script } = await fakePm2(`#!/bin/sh
echo "[PM2] Init System found: systemd"
echo "sudo env PATH=\\$PATH pm2 unstartup systemd -u root --hp /root"
`);
  const pm2 = new Pm2({ pm2Path: script });
  const res = await pm2.unstartup();
  assert.equal(res.ok, true);
  assert.match(res.manual, /^sudo /);
});

test('startupStatus detects launchd plist on macOS (no side effects)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appdeck-home-'));
  const pm2 = new Pm2({ pm2Path: join(tmpdir(), 'no-pm2') });
  assert.equal(pm2.startupStatus({ home, user: 'testuser', platform: 'darwin' }), false);
  const agentsDir = join(home, 'Library', 'LaunchAgents');
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(agentsDir, 'pm2.testuser.plist'), '<plist/>');
  assert.equal(pm2.startupStatus({ home, user: 'testuser', platform: 'darwin' }), true);
});

test('start passes env variables to spawn', async () => {
  const RECORD_ENV = `#!/bin/sh
echo "$PARAM_TEST_KEY" > "$(dirname "$0")/env.txt"
`;
  const { script, dir } = await fakePm2(RECORD_ENV);
  const pm2 = new Pm2({ pm2Path: script });
  await pm2.start({ name: 'app-deck', script: 'src/index.js', cwd: '/x', env: { PARAM_TEST_KEY: 'INJECTED_VALUE_123' } });
  const envOut = await readFile(join(dir, 'bin', 'env.txt'), 'utf8');
  assert.equal(envOut.trim(), 'INJECTED_VALUE_123');
});

test('non-zero exit codes make isInstalled false and reject start/stop/delete/save', async () => {
  const { script } = await fakePm2(`#!/bin/sh
echo "boom stderr" >&2
exit 2
`);
  const pm2 = new Pm2({ pm2Path: script });
  assert.equal(await pm2.isInstalled(), false);
  await assert.rejects(() => pm2.start({ name: 'x' }), /boom stderr/);
  await assert.rejects(() => pm2.stop('x'), /boom stderr/);
  await assert.rejects(() => pm2.delete('x'), /boom stderr/);
  await assert.rejects(() => pm2.save(), /boom stderr/);
});

test('status reports exists=true even when stopped, and invalid jlist returns []', async () => {
  const { script } = await fakePm2(`#!/bin/sh
echo '[{"name":"stopped-app","pm2_env":{"status":"stopped","pm_id":1,"restart_time":0}}]'
`);
  const pm2 = new Pm2({ pm2Path: script });
  const st = await pm2.status('stopped-app');
  assert.equal(st.online, false);
  assert.equal(st.exists, true);
  assert.equal((await pm2.status('missing')).exists, false);

  const bad = await fakePm2(`#!/bin/sh\necho 'not-json'\n`);
  assert.deepEqual(await new Pm2({ pm2Path: bad.script }).list(), []);
});

test('restoreManagedFromDump resurrects only when dump has non-app-deck entries and pm2 list is empty, cleaning app-deck if present', async () => {
  const pm2Home = await mkdtemp(join(tmpdir(), 'appdeck-pm2home-'));
  const { script, dir } = await fakePm2(`#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls.txt"
if [ "$1" = "jlist" ]; then echo "[]"; fi
`);
  const pm2 = new Pm2({ pm2Path: script });

  // 1. Missing dump -> skipped
  assert.deepEqual(await restoreManagedFromDump({ pm2, pm2Home }), { restored: false, reason: 'no-dump' });

  // 2. Only app-deck in dump -> skipped
  await writeFile(join(pm2Home, 'dump.pm2'), JSON.stringify([{ name: 'app-deck' }]));
  assert.deepEqual(await restoreManagedFromDump({ pm2, pm2Home }), { restored: false, reason: 'no-managed-entries' });

  // 3. Managed entry + stale app-deck in dump -> resurrects and cleans app-deck
  await writeFile(join(pm2Home, 'dump.pm2'), JSON.stringify([{ name: 'app-deck' }, { name: 'short-drama-start' }]));
  const res = await restoreManagedFromDump({ pm2, pm2Home });
  assert.deepEqual(res, { restored: true, count: 1 });
  const calls = await readFile(join(dir, 'bin', 'calls.txt'), 'utf8');
  assert.match(calls, /resurrect/);
  assert.match(calls, /delete app-deck/);
  assert.match(calls, /save/);
});
