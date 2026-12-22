import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Executor } from '../src/executor.js';

function runOnce(command, { cwd, shell = true } = {}) {
  return new Promise((resolve) => {
    const ex = new Executor({ command, cwd, shell });
    ex.on('finished', (result) => resolve(result));
    ex.start();
  });
}

test('collects stdout and exit code', async () => {
  const result = await runOnce('node -e "console.log(\'hello\'); process.exit(3)"');
  assert.equal(result.exitCode, 3);
  assert.match(result.output, /hello/);
  assert.equal(result.success, false);
});

test('success when exit code 0', async () => {
  const result = await runOnce('node -e "console.log(\'ok\')"');
  assert.equal(result.exitCode, 0);
  assert.equal(result.success, true);
});

test('cancel kills process tree quickly', async () => {
  const ex = new Executor({ command: 'sh -c "sleep 30 & sleep 30 & wait"', shell: true });
  const finished = new Promise((resolve) => ex.on('finished', resolve));
  ex.start();
  await new Promise((r) => setTimeout(r, 300));
  ex.cancel();
  const result = await finished;
  assert.equal(result.killed, true);
  assert.ok(result.durationMs < 8000);
});

test('emits data event on stdout chunk', async () => {
  const ex = new Executor({ command: 'node -e "process.stdout.write(\'chunk1\'); process.stdout.write(\'chunk2\')"', shell: true });
  const chunks = [];
  ex.on('data', ({ chunk }) => chunks.push(chunk));
  const finished = new Promise((resolve) => ex.on('finished', resolve));
  ex.start();
  const res = await finished;
  assert.equal(res.exitCode, 0);
  assert.equal(chunks.join(''), 'chunk1chunk2');
});

test('decodes split multibyte UTF-8 characters across chunks without GBK corruption', async () => {
  const ex = new Executor({
    command: `node -e "const b = Buffer.from('你好世界✅', 'utf8'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => { process.stdout.write(b.subarray(2, 5)); setTimeout(() => process.stdout.write(b.subarray(5)), 20); }, 20);"`,
    shell: true,
  });
  const finished = new Promise((resolve) => ex.on('finished', resolve));
  ex.start();
  const res = await finished;
  assert.equal(res.exitCode, 0);
  assert.equal(res.output, '你好世界✅');
});

test('spawn error (missing cwd) emits finished cleanly and clears running state', async () => {
  const ex = new Executor({
    command: process.execPath,
    cwd: '/nonexistent-appdeck-dir-999999',
    shell: false,
  });
  const res = await new Promise((resolve) => {
    ex.on('finished', resolve);
    ex.start();
  });
  assert.equal(ex.running, false);
  assert.equal(res.success, false);
});

test('cancel escalates to SIGKILL when child traps SIGTERM', async () => {
  const ex = new Executor({
    command: `exec node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"`,
    shell: true,
    killTimeoutMs: 250,
  });
  const finished = new Promise((resolve) => ex.on('finished', resolve));
  ex.start();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ex.cancel(), true);
  const res = await finished;
  assert.equal(res.killed, true);
  assert.ok(res.durationMs < 5000);
});

test('cancel without pid returns false cleanly and sliceTailSafe preserves surrogate pairs at 64KB cap', async () => {
  const ex = new Executor({ command: 'echo hi', shell: true });
  ex.state = 'running';
  ex.child = { pid: undefined };
  assert.equal(ex.cancel(), false);

  // Truncation over 65536 chars with high-byte emoji should never yield a lone trailing/leading surrogate
  const chunk = '🎉'.repeat(40000); // 80000 UTF-16 code units
  const ex2 = new Executor({ command: 'echo ok', shell: true });
  ex2.appendText(chunk);
  assert.ok(ex2.output.length <= 65536);
  const firstCode = ex2.output.charCodeAt(0);
  assert.ok(firstCode < 0xdc00 || firstCode > 0xdfff, 'must not start with orphan low surrogate');
});
