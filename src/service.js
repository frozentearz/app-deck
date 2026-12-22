import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeXml } from './shared.js';

export const SERVICE_LABEL = 'com.app-deck.server';
export const STARTUP_LABEL = 'com.app-deck.startup';
export const SYSTEMD_UNIT = 'app-deck.service';
export const WIN_TASK_NAME = 'AppDeck';

const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_MAC_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

/** Whether the current process was started as an OS-managed App-Deck daemon. */
export function isDaemonProcess(env = process.env) {
  return env.APP_DECK_DAEMON === '1';
}

function defaultRunCmd(cmd, args, { timeoutMs = 20000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`${cmd} timed out`));
    }, timeoutMs);
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`command failed (${cmd}): ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function defaultSpawnDetached(bin, args, opts) {
  const child = spawn(bin, args, opts);
  child.on('error', () => {});
  child.unref();
  return child;
}

async function unlinkQuiet(filePath) {
  try {
    await unlink(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function formatSystemdEnv(key, val) {
  const clean = String(val).replace(/[\r\n]/g, '').replace(/%/g, '%%');
  const escaped = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `Environment="${key}=${escaped}"`;
}

function escapeSystemdValue(val) {
  return String(val).replace(/[\r\n]/g, '').replace(/%/g, '%%');
}

/**
 * Create a cross-platform OS-native user service manager for App-Deck itself.
 * Handles macOS launchd, Linux systemd --user, and Windows schtasks/detached daemon.
 */
export function createServiceManager({
  platform = process.platform,
  home = homedir(),
  dataDir = join(home, '.app-deck'),
  projectRoot = DEFAULT_PROJECT_ROOT,
  nodeBin = process.execPath,
  port = 6969,
  host = '127.0.0.1',
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  env = process.env,
  runCmd = defaultRunCmd,
  spawnDetached = defaultSpawnDetached,
} = {}) {
  const entryScript = join(projectRoot, 'src', 'index.js');
  const logsDir = join(dataDir, 'logs');

  function buildServiceEnv(includeDaemonMarker) {
    const pathVal = env.PATH || env.Path || (platform === 'win32' ? '' : DEFAULT_MAC_PATH);
    const out = {
      APP_DECK_HOST: String(host),
      APP_DECK_PORT: String(port),
      APP_DECK_DATA_DIR: String(dataDir),
    };
    if (pathVal) out.PATH = pathVal;
    if (platform === 'win32') out.USERPROFILE = home;
    else out.HOME = home;
    if (env.PM2_HOME) out.PM2_HOME = env.PM2_HOME;
    if (includeDaemonMarker) out.APP_DECK_DAEMON = '1';
    return out;
  }

  function backend() {
    if (platform === 'darwin') return 'launchd';
    if (platform === 'linux') return 'systemd';
    if (platform === 'win32') return 'schtasks';
    return 'unsupported';
  }

  // --- macOS launchd ---
  const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
  const launchServerPlist = join(launchAgentsDir, `${SERVICE_LABEL}.plist`);
  const launchStartupPlist = join(launchAgentsDir, `${STARTUP_LABEL}.plist`);
  const localServerPlist = join(dataDir, `${SERVICE_LABEL}.plist`);

  function buildLaunchdPlist({ label, keepAlive, runAtLoad, daemonMarker }) {
    const svcEnv = buildServiceEnv(daemonMarker);
    const envLines = Object.entries(svcEnv)
      .map(([k, v]) => `      <key>${escapeXml(k)}</key>\n      <string>${escapeXml(v)}</string>`)
      .join('\n');
    const throttle = keepAlive ? '\n    <key>ThrottleInterval</key>\n    <integer>2</integer>' : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${escapeXml(nodeBin)}</string>
      <string>${escapeXml(entryScript)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${escapeXml(projectRoot)}</string>
    <key>RunAtLoad</key>
    <${runAtLoad ? 'true' : 'false'}/>
    <key>KeepAlive</key>
    <${keepAlive ? 'true' : 'false'}/>
    <key>AbandonProcessGroup</key>
    <true/>${throttle}
    <key>StandardOutPath</key>
    <string>${escapeXml(join(logsDir, 'server.out.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(join(logsDir, 'server.err.log'))}</string>
    <key>EnvironmentVariables</key>
    <dict>
${envLines}
    </dict>
  </dict>
</plist>
`;
  }

  async function bootoutLabel(label) {
    const target = `gui/${uid}/${label}`;
    const res = await runCmd('/bin/launchctl', ['bootout', target], { env });
    if (res.code === 0) return;
    const msg = `${res.stderr}\n${res.stdout}`;
    if (res.code === 3 || res.code === 113 || /Could not find|No such process|not loaded/i.test(msg)) return;
    throw new Error(msg.trim() || `launchctl bootout exited with code ${res.code}`);
  }

  async function bootstrapPlist(plistPath) {
    const res = await runCmd('/bin/launchctl', ['bootstrap', `gui/${uid}`, plistPath], { env });
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || '').trim() || `launchctl bootstrap exited with code ${res.code}`);
    }
  }

  async function macStatus() {
    const res = await runCmd('/bin/launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`], { env });
    const daemon = res.code === 0;
    const startup = existsSync(launchServerPlist) || existsSync(launchStartupPlist);
    return { daemon, startup, backend: 'launchd', supported: true };
  }

  // --- Linux systemd --user ---
  const systemdDir = join(home, '.config', 'systemd', 'user');
  const systemdUnitPath = join(systemdDir, SYSTEMD_UNIT);

  function buildSystemdUnit({ daemon = true } = {}) {
    const svcEnv = buildServiceEnv(daemon);
    if (!daemon) svcEnv.APP_DECK_UNIT = 'startup';
    const envLines = Object.entries(svcEnv).map(([k, v]) => formatSystemdEnv(k, v)).join('\n');
    const restartBlock = daemon ? 'Restart=always\nRestartSec=2' : 'Restart=no';
    return `[Unit]
Description=App-Deck Service
After=network.target

[Service]
Type=simple
WorkingDirectory=${escapeSystemdValue(projectRoot)}
ExecStart="${escapeSystemdValue(nodeBin)}" "${escapeSystemdValue(entryScript)}"
KillMode=process
${restartBlock}
${envLines}

[Install]
WantedBy=default.target
`;
  }

  function isBusUnavailable(res) {
    return /Failed to connect to bus|No medium found|not been booted with systemd|DBUS_SESSION_BUS_ADDRESS/i.test(
      `${res.stderr}\n${res.stdout}`
    );
  }

  async function runSystemctl(args) {
    return runCmd('systemctl', ['--user', ...args], { env });
  }

  function isSystemdUnitDaemon() {
    try {
      if (!existsSync(systemdUnitPath)) return false;
      const content = readFileSync(systemdUnitPath, 'utf8');
      return /^Restart=always$/m.test(content);
    } catch {
      return false;
    }
  }

  async function linuxStatus() {
    const [activeRes, enabledRes] = await Promise.all([
      runSystemctl(['is-active', SYSTEMD_UNIT]).catch(() => ({ code: 1 })),
      runSystemctl(['is-enabled', SYSTEMD_UNIT]).catch(() => ({ code: 1 })),
    ]);
    return {
      daemon: activeRes.code === 0 && isSystemdUnitDaemon(),
      startup: enabledRes.code === 0,
      backend: 'systemd',
      supported: true,
    };
  }

  // --- Windows schtasks + detached PID ---
  const winPidFile = join(dataDir, 'app-deck.pid');
  const winXmlPath = join(dataDir, 'app-deck-task.xml');

  function buildWindowsTaskXml({ daemon = false } = {}) {
    const argStr = daemon ? `"${entryScript}" --win-daemon` : `"${entryScript}"`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Hidden>true</Hidden>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(nodeBin)}</Command>
      <Arguments>${escapeXml(argStr)}</Arguments>
      <WorkingDirectory>${escapeXml(projectRoot)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  }

  async function registerWindowsTask(daemon) {
    await mkdir(dataDir, { recursive: true });
    await writeFile(winXmlPath, buildWindowsTaskXml({ daemon }));
    const res = await runCmd('schtasks', ['/Create', '/TN', WIN_TASK_NAME, '/XML', winXmlPath, '/F'], { env });
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || '').trim() || 'schtasks /Create failed');
    }
  }

  async function winStatus() {
    const qRes = await runCmd('schtasks', ['/Query', '/TN', WIN_TASK_NAME], { env }).catch(() => ({ code: 1 }));
    let daemon = false;
    if (existsSync(winPidFile)) {
      try {
        const pid = Number.parseInt(await readFile(winPidFile, 'utf8'), 10);
        daemon = isPidAlive(pid);
      } catch {}
    }
    return { daemon, startup: qRes.code === 0, backend: 'schtasks', supported: true };
  }

  async function status() {
    if (platform === 'darwin') return macStatus();
    if (platform === 'linux') return linuxStatus();
    if (platform === 'win32') return winStatus();
    return { daemon: false, startup: false, backend: 'unsupported', supported: false };
  }

  async function enableDaemon() {
    if (platform === 'darwin') {
      const st = await macStatus();
      await mkdir(logsDir, { recursive: true });
      await mkdir(launchAgentsDir, { recursive: true });
      await unlinkQuiet(launchStartupPlist);
      if (env.XPC_SERVICE_NAME !== STARTUP_LABEL) {
        await bootoutLabel(STARTUP_LABEL);
      }
      if (env.XPC_SERVICE_NAME !== SERVICE_LABEL) {
        await bootoutLabel(SERVICE_LABEL);
      }
      const xml = buildLaunchdPlist({ label: SERVICE_LABEL, keepAlive: true, runAtLoad: true, daemonMarker: true });
      const target = st.startup ? launchServerPlist : localServerPlist;
      const other = st.startup ? localServerPlist : launchServerPlist;
      await writeFile(target, xml);
      await unlinkQuiet(other);
      await bootstrapPlist(target);
      return { enabled: true, manual: null };
    }
    if (platform === 'linux') {
      const activeBefore = await runSystemctl(['is-active', SYSTEMD_UNIT]).catch(() => ({ code: 1 }));
      await mkdir(systemdDir, { recursive: true });
      await writeFile(systemdUnitPath, buildSystemdUnit({ daemon: true }));
      const reloadRes = await runSystemctl(['daemon-reload']);
      if (reloadRes.code !== 0) {
        throw new Error((reloadRes.stderr || reloadRes.stdout || '').trim() || 'systemctl daemon-reload failed');
      }
      const action = activeBefore.code === 0 ? 'restart' : 'start';
      const startRes = await runSystemctl([action, SYSTEMD_UNIT]);
      if (startRes.code !== 0) {
        throw new Error((startRes.stderr || startRes.stdout || '').trim() || `systemctl ${action} failed`);
      }
      return { enabled: true, manual: null };
    }
    if (platform === 'win32') {
      const st = await winStatus();
      await mkdir(dataDir, { recursive: true });
      const child = spawnDetached(nodeBin, [entryScript], {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...env, ...buildServiceEnv(true) },
      });
      await writeFile(winPidFile, String(child.pid));
      if (st.startup) {
        await registerWindowsTask(true);
      }
      return { enabled: true, manual: null };
    }
    throw new Error(`unsupported platform: ${platform}`);
  }

  async function disableDaemon() {
    if (platform === 'darwin') {
      const st = await macStatus();
      await bootoutLabel(SERVICE_LABEL);
      await unlinkQuiet(localServerPlist);
      await unlinkQuiet(launchServerPlist);
      if (st.startup) {
        await mkdir(logsDir, { recursive: true });
        await mkdir(launchAgentsDir, { recursive: true });
        const startupXml = buildLaunchdPlist({ label: STARTUP_LABEL, keepAlive: false, runAtLoad: true, daemonMarker: false });
        await writeFile(launchStartupPlist, startupXml);
      } else {
        await unlinkQuiet(launchStartupPlist);
      }
      return { enabled: false, manual: null };
    }
    if (platform === 'linux') {
      const st = await linuxStatus();
      const stopRes = await runSystemctl(['stop', SYSTEMD_UNIT]);
      if (stopRes.code !== 0 && !/not loaded/i.test(`${stopRes.stderr}\n${stopRes.stdout}`)) {
        throw new Error((stopRes.stderr || stopRes.stdout || '').trim() || 'systemctl stop failed');
      }
      if (st.startup) {
        await mkdir(systemdDir, { recursive: true });
        await writeFile(systemdUnitPath, buildSystemdUnit({ daemon: false }));
        await runSystemctl(['daemon-reload']).catch(() => {});
      }
      return { enabled: false, manual: null };
    }
    if (platform === 'win32') {
      const st = await winStatus();
      if (existsSync(winPidFile)) {
        try {
          const pid = Number.parseInt(await readFile(winPidFile, 'utf8'), 10);
          if (isPidAlive(pid) && pid !== process.pid) process.kill(pid, 'SIGTERM');
        } catch {}
        await unlinkQuiet(winPidFile);
      }
      if (st.startup) {
        await registerWindowsTask(false);
      }
      return { enabled: false, manual: null };
    }
    throw new Error(`unsupported platform: ${platform}`);
  }

  async function setStartup(enabled) {
    const flag = Boolean(enabled);
    if (platform === 'darwin') {
      const st = await macStatus();
      if (st.daemon) {
        // Keep the live launchd job untouched; only relocate/update the plist so next login reflects `flag`.
        const xml = buildLaunchdPlist({ label: SERVICE_LABEL, keepAlive: true, runAtLoad: true, daemonMarker: true });
        await mkdir(logsDir, { recursive: true });
        if (flag) {
          await mkdir(launchAgentsDir, { recursive: true });
          await writeFile(launchServerPlist, xml);
          await unlinkQuiet(localServerPlist);
        } else {
          await mkdir(dataDir, { recursive: true });
          await writeFile(localServerPlist, xml);
          await unlinkQuiet(launchServerPlist);
        }
        await unlinkQuiet(launchStartupPlist);
      } else {
        await unlinkQuiet(launchServerPlist);
        if (flag) {
          await mkdir(logsDir, { recursive: true });
          await mkdir(launchAgentsDir, { recursive: true });
          const xml = buildLaunchdPlist({ label: STARTUP_LABEL, keepAlive: false, runAtLoad: true, daemonMarker: false });
          await writeFile(launchStartupPlist, xml);
        } else {
          await unlinkQuiet(launchStartupPlist);
        }
      }
      return { enabled: flag, manual: null };
    }
    if (platform === 'linux') {
      const st = await linuxStatus();
      await mkdir(systemdDir, { recursive: true });
      await writeFile(systemdUnitPath, buildSystemdUnit({ daemon: st.daemon }));
      const reloadRes = await runSystemctl(['daemon-reload']);
      const cmdVerb = flag ? 'enable' : 'disable';
      if (reloadRes.code !== 0 && isBusUnavailable(reloadRes)) {
        return { enabled: flag, manual: `systemctl --user ${cmdVerb} ${SYSTEMD_UNIT}` };
      }
      const res = await runSystemctl([cmdVerb, SYSTEMD_UNIT]);
      if (res.code !== 0) {
        if (isBusUnavailable(res)) {
          return { enabled: flag, manual: `systemctl --user ${cmdVerb} ${SYSTEMD_UNIT}` };
        }
        throw new Error((res.stderr || res.stdout || '').trim() || `systemctl ${cmdVerb} failed`);
      }
      return { enabled: flag, manual: null };
    }
    if (platform === 'win32') {
      if (flag) {
        const st = await winStatus();
        await registerWindowsTask(st.daemon);
      } else {
        const res = await runCmd('schtasks', ['/Delete', '/TN', WIN_TASK_NAME, '/F'], { env });
        const msg = `${res.stderr}\n${res.stdout}`;
        if (res.code !== 0 && !/cannot find|不存在/i.test(msg)) {
          throw new Error(msg.trim() || 'schtasks /Delete failed');
        }
      }
      return { enabled: flag, manual: null };
    }
    throw new Error(`unsupported platform: ${platform}`);
  }

  return { backend, status, enableDaemon, disableDaemon, setStartup };
}
