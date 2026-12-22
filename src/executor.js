import { spawn } from 'node:child_process';

const SUMMARY_LIMIT = 200;
const OUTPUT_LIMIT = 64 * 1024;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const gbkDecoder = new TextDecoder('gbk');

export function decodeBuffer(buffer) {
  if (typeof buffer === 'string') return buffer;
  try {
    return utf8Decoder.decode(buffer);
  } catch {
    try {
      return gbkDecoder.decode(buffer);
    } catch {
      return buffer.toString();
    }
  }
}

function splitIncompleteUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return [buf, Buffer.alloc(0)];
  // Check up to 3 trailing bytes for an incomplete UTF-8 multi-byte sequence
  for (let back = 1; back <= Math.min(3, len); back++) {
    const b = buf[len - back];
    if ((b & 0xc0) === 0x80) continue; // continuation byte 10xxxxxx
    let expectedLen = 1;
    if ((b & 0xe0) === 0xc0) expectedLen = 2;
    else if ((b & 0xf0) === 0xe0) expectedLen = 3;
    else if ((b & 0xf8) === 0xf0) expectedLen = 4;
    if (back < expectedLen) {
      return [buf.subarray(0, len - back), Buffer.from(buf.subarray(len - back))];
    }
    break;
  }
  return [buf, Buffer.alloc(0)];
}

function createStreamDecoder() {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const combined = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
      const [complete, nextPending] = splitIncompleteUtf8Tail(combined);
      try {
        const text = complete.length > 0 ? utf8Decoder.decode(complete) : '';
        pending = nextPending;
        return text;
      } catch {
        pending = Buffer.alloc(0);
        return decodeBuffer(combined);
      }
    },
    flush() {
      if (pending.length === 0) return '';
      const tail = pending;
      pending = Buffer.alloc(0);
      return decodeBuffer(tail);
    },
  };
}

function sliceTailSafe(str, limit) {
  if (str.length <= limit) return str;
  let start = str.length - limit;
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < str.length) {
    start += 1;
  }
  return str.slice(start);
}

export class Executor {
  constructor({ command, cwd, shell = true, env = {}, killTimeoutMs = 1500 }) {
    this.command = command;
    this.cwd = cwd;
    this.shell = shell;
    this.env = env;
    this.killTimeoutMs = killTimeoutMs;
    this.listeners = {};
    this.child = null;
    this.output = '';
    this.state = 'idle';
    this.cancelled = false;
    this.startedAt = 0;
    this.killTimer = null;
  }

  on(event, fn) {
    (this.listeners[event] ??= []).push(fn);
    return this;
  }

  off(event, fn) {
    if (!this.listeners[event]) return this;
    this.listeners[event] = this.listeners[event].filter((f) => f !== fn);
    return this;
  }

  emit(event, payload) {
    for (const fn of this.listeners[event] ?? []) fn(payload);
  }

  start() {
    if (this.state !== 'idle') throw new Error('executor already started');
    this.state = 'running';
    this.startedAt = Date.now();
    const options = {
      cwd: this.cwd ?? undefined,
      shell: this.shell,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        LANG: 'zh_CN.UTF-8',
        LC_ALL: 'zh_CN.UTF-8',
        ...this.env,
      },
    };
    if (process.platform !== 'win32') {
      options.detached = true;
    }

    const stdoutDecoder = createStreamDecoder();
    const stderrDecoder = createStreamDecoder();
    let settled = false;
    let errorTimer = null;
    let childExited = false;

    const finalize = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(this.killTimer);
      clearTimeout(errorTimer);
      const tail = stdoutDecoder.flush() + stderrDecoder.flush();
      if (tail) this.appendText(tail);
      const finishedAt = Date.now();
      const killed = this.cancelled && !childExited;
      const result = {
        exitCode: code,
        output: this.output,
        summary: sliceTailSafe(this.output, SUMMARY_LIMIT),
        success: !killed && code === 0,
        killed,
        startedAt: this.startedAt,
        finishedAt,
        durationMs: finishedAt - this.startedAt,
      };
      this.state = 'finished';
      this.emit('finished', result);
    };

    try {
      this.child = spawn(this.command, options);
    } catch (err) {
      this.emit('running', { startedAt: this.startedAt });
      this.appendText(`\n${err.message}\n`);
      queueMicrotask(() => finalize(1));
      return this;
    }

    this.emit('running', { startedAt: this.startedAt });
    this.child.stdout.on('data', (d) => this.appendText(stdoutDecoder.push(d)));
    this.child.stderr.on('data', (d) => this.appendText(stderrDecoder.push(d)));
    this.child.on('exit', () => {
      if (!this.cancelled) childExited = true;
    });
    this.child.on('error', (err) => {
      this.appendText(`\n${err.message}\n`);
      // Fallback in case Node emits 'error' without emitting 'close'
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => finalize(1), 20);
    });
    this.child.on('close', (code) => finalize(code));
    return this;
  }

  appendText(text) {
    if (!text) return;
    this.output += text;
    if (this.output.length > OUTPUT_LIMIT) {
      this.output = sliceTailSafe(this.output, OUTPUT_LIMIT);
    }
    this.emit('data', { chunk: text, fullOutput: this.output });
  }

  cancel() {
    if (!this.child || !this.child.pid || this.state !== 'running') return false;
    this.cancelled = true;
    const pid = this.child.pid;
    try {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        killer.on('error', () => {});
      } else {
        process.kill(-pid, 'SIGTERM');
        clearTimeout(this.killTimer);
        this.killTimer = setTimeout(() => {
          if (this.state === 'running') {
            try { process.kill(-pid, 'SIGKILL'); } catch {}
          }
        }, this.killTimeoutMs);
        this.killTimer.unref?.();
      }
      return true;
    } catch (err) {
      if (err && err.code === 'ESRCH') return true;
      return false;
    }
  }

  get running() {
    return this.state === 'running';
  }
}
