import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { escapeXml } from './shared.js';

const PM2_NAME = 'app-deck';

function runCli(pm2Path, args, { timeoutMs = 20000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(pm2Path) || (process.platform === 'win32' && pm2Path === 'pm2');
    const child = spawn(pm2Path, args, { shell: useShell, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('pm2 command timed out'));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`command failed (${pm2Path}): ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ code, stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `${pm2Path} exited with code ${code}`));
      }
    });
  });
}

export function extractPm2Status(list, name) {
  const procs = (Array.isArray(list) ? list : []).filter((p) => p.name === name);
  if (procs.length === 0) return { online: false, exists: false, restarts: 0, uptime: null, name };
  const onlineProc = procs.find((p) => p.pm2_env?.status === 'online');
  const proc = onlineProc || procs[procs.length - 1];
  const online = proc.pm2_env?.status === 'online';
  return {
    online,
    exists: true,
    restarts: proc.pm2_env?.restart_time ?? 0,
    uptime: online ? (proc.pm2_env?.pm_uptime ?? null) : null,
    name,
  };
}

export class Pm2 {
  constructor({ pm2Path = 'pm2' } = {}) {
    this.pm2Path = pm2Path;
  }

  async isInstalled() {
    try {
      await runCli(this.pm2Path, ['--version']);
      return true;
    } catch {
      return false;
    }
  }

  _spawn(args) {
    return runCli(this.pm2Path, args);
  }

  async start({ name = PM2_NAME, script = 'src/index.js', cwd = process.cwd(), args = [], env = {}, noAutorestart = true, noTreekill = true } = {}) {
    const cliArgs = ['start', script, '--name', name, '--cwd', cwd];
    if (noAutorestart) cliArgs.push('--no-autorestart');
    if (noTreekill) cliArgs.push('--no-treekill');
    if (args.length > 0) cliArgs.push('--', ...args);
    await runCli(this.pm2Path, cliArgs, { env: { ...process.env, ...env } });
  }

  async stop(name = PM2_NAME) {
    await this._spawn(['stop', name]);
  }

  async delete(name = PM2_NAME) {
    await this._spawn(['delete', name]);
  }

  async save() {
    await this._spawn(['save']);
  }

  async resurrect() {
    await this._spawn(['resurrect']);
  }

  async list() {
    const { stdout } = await this._spawn(['jlist']);
    try {
      const parsed = JSON.parse(stdout);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async status(name) {
    const list = await this.list();
    return extractPm2Status(list, name);
  }

  async startup() {
    const { stdout, stderr } = await this._spawn(['startup']);
    const text = stdout + stderr;
    const manual = text.split('\n').find((l) => /^sudo /.test(l.trim()))?.trim() ?? null;
    return { ok: true, manual };
  }

  async unstartup() {
    const { stdout, stderr } = await this._spawn(['unstartup']);
    const text = stdout + stderr;
    const manual = text.split('\n').find((l) => /^sudo /.test(l.trim()))?.trim() ?? null;
    return { ok: true, manual };
  }

  /** macOS：pm2 强制要求 root 才执行 startup，绕过它：自己写 launchd plist + launchctl load（用户级，无需 sudo） */
  async startupElevated() {
    if (process.platform !== 'darwin') {
      const { manual } = await this.startup();
      return { ok: false, manual };
    }
    const pm2Bin = await this._resolvePm2Bin();
    const user = userInfo().username;
    const home = homedir();
    const plistPath = join(home, 'Library', 'LaunchAgents', `pm2.${user}.plist`);
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>pm2.${escapeXml(user)}</string>
    <key>UserName</key>
    <string>${escapeXml(user)}</string>
    <key>KeepAlive</key>
    <false/>
    <key>ProgramArguments</key>
    <array>
      <string>${escapeXml(pm2Bin)}</string>
      <string>resurrect</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${escapeXml(process.env.PATH || '')}</string>
      <key>PM2_HOME</key>
      <string>${escapeXml(home)}/.pm2</string>
    </dict>
  </dict>
</plist>
`;
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(plistPath, plist);
    await runCli('/bin/launchctl', ['load', '-w', plistPath], { timeoutMs: 30000 });
    return { ok: true, manual: null };
  }

  /** macOS：launchctl unload + 删 plist（用户级，无需 sudo） */
  async unstartupElevated() {
    if (process.platform !== 'darwin') {
      const { manual } = await this.unstartup();
      return { ok: false, manual };
    }
    const user = userInfo().username;
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', `pm2.${user}.plist`);
    if (existsSync(plistPath)) {
      await runCli('/bin/launchctl', ['unload', '-w', plistPath], { timeoutMs: 30000 });
      await unlink(plistPath);
    }
    return { ok: true, manual: null };
  }

  async _resolvePm2Bin() {
    if (this.pm2Path !== 'pm2') return this.pm2Path;
    try {
      const { stdout } = await runCli('/usr/bin/which', ['pm2']);
      return stdout.trim() || 'pm2';
    } catch {
      return 'pm2';
    }
  }

  startupStatus({ home = homedir(), user = userInfo().username, platform = process.platform } = {}) {
    if (platform === 'darwin') {
      return existsSync(join(home, 'Library', 'LaunchAgents', `pm2.${user}.plist`));
    }
    return false;
  }
}

/** Restore saved non-app-deck PM2 processes on boot only when PM2 has no active entries. */
export async function restoreManagedFromDump({
  pm2 = new Pm2(),
  pm2Home = process.env.PM2_HOME || join(homedir(), '.pm2'),
} = {}) {
  const dumpPath = join(pm2Home, 'dump.pm2');
  if (!existsSync(dumpPath)) return { restored: false, reason: 'no-dump' };
  let entries;
  try {
    entries = JSON.parse(await readFile(dumpPath, 'utf8'));
  } catch {
    return { restored: false, reason: 'invalid-dump' };
  }
  if (!Array.isArray(entries)) return { restored: false, reason: 'invalid-dump' };
  const otherEntries = entries.filter((p) => p && typeof p.name === 'string' && p.name !== PM2_NAME);
  if (otherEntries.length === 0) return { restored: false, reason: 'no-managed-entries' };
  if (!(await pm2.isInstalled().catch(() => false))) return { restored: false, reason: 'pm2-missing' };
  const current = await pm2.list().catch(() => []);
  if (current.length > 0) return { restored: false, reason: 'already-populated' };
  await pm2.resurrect();
  if (entries.some((p) => p?.name === PM2_NAME)) {
    await pm2.delete(PM2_NAME).catch(() => {});
    await pm2.save().catch(() => {});
  }
  return { restored: true, count: otherEntries.length };
}

export { PM2_NAME };
