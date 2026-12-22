import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createServiceManager,
  isDaemonProcess,
  SERVICE_LABEL,
  STARTUP_LABEL,
  SYSTEMD_UNIT,
  WIN_TASK_NAME,
} from '../src/service.js';

function createRunner(responder) {
  const calls = [];
  const runCmd = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (responder) return responder(cmd, args, opts);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, runCmd };
}

test('isDaemonProcess detects APP_DECK_DAEMON=1 only (INVOCATION_ID alone is not daemon)', () => {
  assert.equal(isDaemonProcess({}), false);
  assert.equal(isDaemonProcess({ INVOCATION_ID: 'abc123' }), false);
  assert.equal(isDaemonProcess({ APP_DECK_DAEMON: '0', INVOCATION_ID: 'abc123' }), false);
  assert.equal(isDaemonProcess({ APP_DECK_DAEMON: '1' }), true);
});

test('macOS launchd lifecycle separates daemon and startup labels cleanly', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appdeck-svc-mac-home-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-svc-mac-data-'));
  let serverLoaded = false;
  const { calls, runCmd } = createRunner((cmd, args) => {
    if (cmd === '/bin/launchctl' && args[0] === 'print') {
      return serverLoaded
        ? { code: 0, stdout: 'state = running', stderr: '' }
        : { code: 113, stdout: '', stderr: 'Could not find service' };
    }
    if (cmd === '/bin/launchctl' && args[0] === 'bootstrap') {
      if (args[2]?.includes(SERVICE_LABEL)) serverLoaded = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === '/bin/launchctl' && args[0] === 'bootout') {
      if (args[1]?.endsWith(SERVICE_LABEL)) {
        if (!serverLoaded) return { code: 3, stdout: '', stderr: 'No such process' };
        serverLoaded = false;
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const svc = createServiceManager({
    platform: 'darwin',
    home,
    dataDir,
    projectRoot: '/Users/test/app-deck',
    nodeBin: '/opt/homebrew/bin/node',
    port: 6969,
    host: '127.0.0.1',
    uid: 501,
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', HOME: home, PM2_HOME: join(home, '.pm2') },
    runCmd,
  });

  assert.equal(svc.backend(), 'launchd');
  assert.deepEqual(await svc.status(), {
    daemon: false,
    startup: false,
    backend: 'launchd',
    supported: true,
  });

  // 1. Enable daemon while startup=false -> local plist only, NOT in LaunchAgents
  await svc.enableDaemon();
  const localPlist = join(dataDir, `${SERVICE_LABEL}.plist`);
  const launchServerPlist = join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
  const launchStartupPlist = join(home, 'Library', 'LaunchAgents', `${STARTUP_LABEL}.plist`);
  assert.equal(existsSync(localPlist), true);
  assert.equal(existsSync(launchServerPlist), false);
  assert.equal(existsSync(join(dataDir, 'logs')), true);
  const localXml = await readFile(localPlist, 'utf8');
  assert.match(localXml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(localXml, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(localXml, /<key>ThrottleInterval<\/key>\s*<integer>2<\/integer>/);
  assert.match(localXml, /<key>APP_DECK_DAEMON<\/key>\s*<string>1<\/string>/);
  assert.match(localXml, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.deepEqual(await svc.status(), {
    daemon: true,
    startup: false,
    backend: 'launchd',
    supported: true,
  });

  // 2. Enable startup while daemon=true -> moves plist to LaunchAgents WITHOUT bootout/bootstrap
  const callsBeforeStartup = calls.length;
  await svc.setStartup(true);
  const launchctlMutating = calls
    .slice(callsBeforeStartup)
    .filter((c) => c.cmd === '/bin/launchctl' && (c.args[0] === 'bootout' || c.args[0] === 'bootstrap'));
  assert.equal(launchctlMutating.length, 0);
  assert.equal(existsSync(launchServerPlist), true);
  assert.equal(existsSync(localPlist), false);
  assert.equal((await svc.status()).startup, true);

  // 3. Disable startup while daemon=true -> moves plist back to dataDir WITHOUT bootout/bootstrap
  const callsBeforeUnstartup = calls.length;
  await svc.setStartup(false);
  const launchctlMutating2 = calls
    .slice(callsBeforeUnstartup)
    .filter((c) => c.cmd === '/bin/launchctl' && (c.args[0] === 'bootout' || c.args[0] === 'bootstrap'));
  assert.equal(launchctlMutating2.length, 0);
  assert.equal(existsSync(launchServerPlist), false);
  assert.equal(existsSync(localPlist), true);

  // 4. Enable startup, then disableDaemon -> boots out server, writes separate STARTUP_LABEL plist without APP_DECK_DAEMON
  await svc.setStartup(true);
  await svc.disableDaemon();
  assert.equal(existsSync(launchServerPlist), false);
  assert.equal(existsSync(launchStartupPlist), true);
  const startupXml = await readFile(launchStartupPlist, 'utf8');
  assert.match(startupXml, /<key>KeepAlive<\/key>\s*<false\/>/);
  assert.match(startupXml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(startupXml, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.doesNotMatch(startupXml, /APP_DECK_DAEMON/);
  assert.deepEqual(await svc.status(), {
    daemon: false,
    startup: true,
    backend: 'launchd',
    supported: true,
  });

  // 5. Disable startup when daemon=false -> removes startup plist cleanly
  await svc.setStartup(false);
  assert.equal(existsSync(launchStartupPlist), false);
  assert.deepEqual(await svc.status(), {
    daemon: false,
    startup: false,
    backend: 'launchd',
    supported: true,
  });

  // 6. Booted via STARTUP_LABEL (XPC_SERVICE_NAME=com.app-deck.startup) -> enableDaemon must NOT bootout itself mid-request
  const bootCalls = [];
  const svcFromStartup = createServiceManager({
    platform: 'darwin',
    home,
    dataDir,
    projectRoot: '/Users/test/app-deck',
    nodeBin: '/opt/homebrew/bin/node',
    env: { PATH: '/usr/bin:/bin', HOME: home, XPC_SERVICE_NAME: STARTUP_LABEL },
    runCmd: async (cmd, args) => {
      bootCalls.push({ cmd, args });
      if (args[0] === 'print') return { code: 113, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await svcFromStartup.enableDaemon();
  assert.equal(
    bootCalls.some((c) => c.args[0] === 'bootout' && c.args[1]?.endsWith(STARTUP_LABEL)),
    false
  );
  assert.equal(
    bootCalls.some((c) => c.args[0] === 'bootstrap' && c.args[2]?.includes(SERVICE_LABEL)),
    true
  );
});

test('Linux systemd user unit uses KillMode=process, Restart=always, and handles bus errors gracefully', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appdeck-svc-lin-home-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-svc-lin-data-'));
  let active = false;
  let enabled = false;
  const { calls, runCmd } = createRunner((cmd, args) => {
    if (cmd === 'systemctl') {
      if (args.includes('is-active')) return { code: active ? 0 : 3, stdout: active ? 'active\n' : 'inactive\n', stderr: '' };
      if (args.includes('is-enabled')) return { code: enabled ? 0 : 1, stdout: enabled ? 'enabled\n' : 'disabled\n', stderr: '' };
      if (args.includes('start')) { active = true; return { code: 0, stdout: '', stderr: '' }; }
      if (args.includes('stop')) { active = false; return { code: 0, stdout: '', stderr: '' }; }
      if (args.includes('enable')) { enabled = true; return { code: 0, stdout: '', stderr: '' }; }
      if (args.includes('disable')) { enabled = false; return { code: 0, stdout: '', stderr: '' }; }
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const svc = createServiceManager({
    platform: 'linux',
    home,
    dataDir,
    projectRoot: '/srv/app-deck',
    nodeBin: '/usr/bin/node',
    port: 6969,
    host: '127.0.0.1',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home },
    runCmd,
  });

  assert.equal(svc.backend(), 'systemd');
  await svc.enableDaemon();
  const unitPath = join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  assert.equal(existsSync(unitPath), true);
  const unitText = await readFile(unitPath, 'utf8');
  assert.match(unitText, /KillMode=process/);
  assert.match(unitText, /Restart=always/);
  assert.match(unitText, /APP_DECK_DAEMON=1/);
  assert.doesNotMatch(unitText, /APP_DECK_UNIT=startup/);
  assert.deepEqual(await svc.status(), {
    daemon: true,
    startup: false,
    backend: 'systemd',
    supported: true,
  });

  await svc.setStartup(true);
  assert.equal((await svc.status()).startup, true);
  await svc.disableDaemon();
  assert.equal((await svc.status()).daemon, false);
  assert.ok(calls.some((c) => c.cmd === 'systemctl' && c.args.includes('stop')));
  const unitAfterDisable = await readFile(unitPath, 'utf8');
  assert.match(unitAfterDisable, /Restart=no/);
  assert.doesNotMatch(unitAfterDisable, /APP_DECK_DAEMON/);
  assert.match(unitAfterDisable, /APP_DECK_UNIT=startup/);

  // Booted via startup-only unit (active=true, Restart=no) -> status.daemon must be false
  active = true;
  assert.equal((await svc.status()).daemon, false);
  assert.equal((await svc.status()).startup, true);

  // Bus error fallback on setStartup returns manual command instead of crashing
  const svcNoBus = createServiceManager({
    platform: 'linux',
    home,
    dataDir,
    projectRoot: '/srv/app-deck',
    nodeBin: '/usr/bin/node',
    runCmd: async (_cmd, args) => {
      if (args.includes('enable')) return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const manualRes = await svcNoBus.setStartup(true);
  assert.equal(manualRes.enabled, true);
  assert.match(manualRes.manual, /systemctl --user enable/);
  const st = await stat(unitPath);
  assert.ok(st.isFile());
});

test('Windows schtasks uses ExecutionTimeLimit=PT0S and Hidden=true, and daemon tracks detached PID', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appdeck-svc-win-home-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'appdeck-svc-win-data-'));
  let taskExists = false;
  let spawned = null;
  const { runCmd } = createRunner((cmd, args) => {
    if (cmd === 'schtasks') {
      if (args.includes('/Query')) return taskExists ? { code: 0, stdout: 'Ready', stderr: '' } : { code: 1, stdout: '', stderr: 'ERROR' };
      if (args.includes('/Create')) { taskExists = true; return { code: 0, stdout: '', stderr: '' }; }
      if (args.includes('/Delete')) { taskExists = false; return { code: 0, stdout: '', stderr: '' }; }
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const svc = createServiceManager({
    platform: 'win32',
    home,
    dataDir,
    projectRoot: 'C:\\app-deck',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    port: 6969,
    host: '127.0.0.1',
    env: { PATH: 'C:\\Windows\\System32', USERPROFILE: home },
    runCmd,
    spawnDetached: (bin, args, opts) => {
      spawned = { bin, args, opts };
      return { pid: process.pid, unref: () => {} };
    },
  });

  assert.equal(svc.backend(), 'schtasks');
  await svc.setStartup(true);
  const xmlPath = join(dataDir, 'app-deck-task.xml');
  const xml = await readFile(xmlPath, 'utf8');
  assert.match(xml, /encoding="UTF-8"/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<Hidden>true<\/Hidden>/);
  assert.match(xml, /<LogonTrigger>/);
  assert.doesNotMatch(xml, /--win-daemon/);
  assert.equal((await svc.status()).startup, true);

  await svc.enableDaemon();
  assert.ok(spawned);
  assert.equal(spawned.opts.windowsHide, true);
  assert.equal(spawned.opts.detached, true);
  assert.equal(spawned.opts.env.APP_DECK_DAEMON, '1');
  assert.equal(existsSync(join(dataDir, 'app-deck.pid')), true);
  assert.equal((await svc.status()).daemon, true);
  // Startup XML should now include --win-daemon so reboot preserves daemon mode
  assert.match(await readFile(xmlPath, 'utf8'), /--win-daemon/);

  await svc.setStartup(false);
  assert.equal((await svc.status()).startup, false);
  assert.ok(WIN_TASK_NAME);
});
