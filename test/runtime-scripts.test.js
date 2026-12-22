import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const XIAOAI_BRIDGE_PATH = join(homedir(), '.app-deck', 'xiaoai_bridge.js');
const PUSH_WECHAT_PATH = join(homedir(), '.app-deck', 'push_wechat.py');

test('xiaoai_bridge exports testable helpers without side effects and validates MQTT / prototype safety', {
  skip: !existsSync(XIAOAI_BRIDGE_PATH),
}, async () => {
  const mod = require(XIAOAI_BRIDGE_PATH);
  assert.equal(typeof mod.decodeRemainingLength, 'function');
  assert.equal(typeof mod.XiaoaiMqttBridge, 'function');

  // 4-byte max valid remaining length (268,435,455) should succeed
  const maxRem = mod.decodeRemainingLength(Buffer.from([0xff, 0xff, 0xff, 0x7f]), 0);
  assert.deepEqual(maxRem, { length: 268435455, bytesRead: 4 });

  // Malformed 4th continuation byte must throw
  assert.throws(
    () => mod.decodeRemainingLength(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x01]), 0),
    /Malformed Remaining Length/
  );
  assert.throws(
    () => mod.decodeRemainingLength(Buffer.from([0x80, 0x80, 0x80, 0x80]), 0),
    /Malformed Remaining Length/
  );

  // Prototype-key actions (e.g. toString / constructor) and unknown actions must be ignored
  const bridge = new mod.XiaoaiMqttBridge();
  await assert.doesNotReject(() => bridge.handleDeviceCommand('screen006', 'toString'));
  await assert.doesNotReject(() => bridge.handleDeviceCommand('toString', 'off'));

  // Malformed packet chunk must destroy socket without throwing uncaught error
  let destroyed = false;
  bridge.client = { destroyed: false, destroy: () => { destroyed = true; } };
  bridge.handleData(Buffer.from([0x30, 0x80, 0x80, 0x80, 0x80]));
  assert.equal(destroyed, true);
});

test('xiaoai_bridge ignores retained PUBLISH, handles PUBREL->PUBCOMP, variable SUBACK, and idle cancel', {
  skip: !existsSync(XIAOAI_BRIDGE_PATH),
}, async () => {
  const mod = require(XIAOAI_BRIDGE_PATH);
  assert.equal(typeof mod.makePubCompPacket, 'function');

  const bridge = new mod.XiaoaiMqttBridge();
  const written = [];
  bridge.client = {
    destroyed: false,
    write: (buf) => written.push(Buffer.from(buf)),
    destroy: () => {},
  };

  let dispatched = 0;
  bridge.handleDeviceCommand = async () => {
    dispatched += 1;
  };

  // Retained QoS 1 PUBLISH (first byte 0x33 = type 0x30 | QoS1 0x02 | RETAIN 0x01) must be ignored for execution
  const topic = Buffer.from('bt006', 'utf8');
  const pktId = Buffer.from([0x00, 0x2a]);
  const msg = Buffer.from('off', 'utf8');
  const retainedPayload = Buffer.concat([Buffer.from([0x00, topic.length]), topic, pktId, msg]);
  const retainedPacket = Buffer.concat([Buffer.from([0x33, retainedPayload.length]), retainedPayload]);
  await bridge.processMqttPacket(retainedPacket, { length: retainedPayload.length, bytesRead: 1 });
  assert.equal(dispatched, 0, 'retained PUBLISH must not trigger device command');
  assert.ok(written.some((b) => b[0] === 0x40 && b.readUInt16BE(2) === 0x002a), 'retained QoS 1 must still PUBACK');

  // QoS 2 PUBREL (0x62) must respond with PUBCOMP (0x70 0x02 <packetId>)
  written.length = 0;
  await bridge.processMqttPacket(Buffer.from([0x62, 0x02, 0x12, 0x34]), { length: 2, bytesRead: 1 });
  assert.equal(written.length, 1);
  assert.deepEqual(written[0], Buffer.from([0x70, 0x02, 0x12, 0x34]));

  // SUBACK with 2-byte Remaining Length and a failure code 0x80 must detect the rejection cleanly
  const subackErrs = [];
  const origErr = console.error;
  console.error = (...args) => subackErrs.push(args.join(' '));
  try {
    const suback2Byte = Buffer.from([0x90, 0x83, 0x01, 0x00, 0x05, 0x00, 0x80]);
    await bridge.processMqttPacket(suback2Byte, { length: 131, bytesRead: 2 });
  } finally {
    console.error = origErr;
  }
  assert.ok(subackErrs.some((s) => s.includes('拒绝')), 'SUBACK with 2-byte remaining length must inspect codes after bytesRead');

  // /cancel on idle service (both 200 alreadyStopped and 404 not running) must treat as success & sync peers
  const freshBridge = new mod.XiaoaiMqttBridge();
  const published = [];
  freshBridge.publishState = (t, s) => published.push({ t, s });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, alreadyStopped: true }),
    });
    await freshBridge.handleDeviceCommand('drama006', 'off');
    assert.ok(published.some((p) => p.t === 'drama006/up' && p.s === 'off'));
    assert.ok(published.some((p) => p.t === 'playdrama006/up' && p.s === 'off'));

    published.length = 0;
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      json: async () => ({ error: 'not running' }),
    });
    await freshBridge.handleDeviceCommand('drama006', 'off');
    assert.ok(published.some((p) => p.t === 'drama006/up' && p.s === 'off'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('xiaoai_bridge handles PINGRESP without blocking behind slow HTTP calls and skips publish on async exec failure', {
  skip: !existsSync(XIAOAI_BRIDGE_PATH),
}, async () => {
  const mod = require(XIAOAI_BRIDGE_PATH);
  const bridge = new mod.XiaoaiMqttBridge();
  const written = [];
  bridge.client = {
    destroyed: false,
    write: (buf) => written.push(Buffer.from(buf)),
    destroy: () => {},
  };

  let releaseSlowCmd;
  const slowCmdGate = new Promise((resolve) => { releaseSlowCmd = resolve; });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/run')) {
        await slowCmdGate;
        return { ok: true, status: 202, json: async () => ({ state: 'running', runId: 'r1' }) };
      }
      return { ok: true, status: 200, json: async () => ({ state: 'idle', lastResult: { success: true, exitCode: 0 } }) };
    };

    // Frame slow PUBLISH followed immediately by PINGRESP in one chunk
    const topic = Buffer.from('drama006', 'utf8');
    const msg = Buffer.from('on', 'utf8');
    const pubPayload = Buffer.concat([Buffer.from([0x00, topic.length]), topic, msg]);
    const pubPacket = Buffer.concat([Buffer.from([0x30, pubPayload.length]), pubPayload]);
    const pingResp = Buffer.from([0xd0, 0x00]);

    bridge.awaitingPong = true;
    bridge.handleData(Buffer.concat([pubPacket, pingResp]));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bridge.awaitingPong, false, 'PINGRESP must not block behind slow HTTP command queue');

    releaseSlowCmd();
    await bridge.packetQueue;

    // Exec button returning 202 followed by status exitCode=1 must NOT publish synced up-state
    const execBridge = new mod.XiaoaiMqttBridge();
    const published = [];
    execBridge.publishState = (t, s) => published.push({ t, s });
    globalThis.fetch = async (url) => {
      if (String(url).includes('/run')) {
        return { ok: true, status: 202, json: async () => ({ state: 'running', runId: 'rfail' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ state: 'idle', lastResult: { success: false, exitCode: 1 } }),
      };
    };
    await execBridge.handleDeviceCommand('bt006', 'off');
    assert.equal(published.length, 0, 'failed async exec run must not broadcast peer/up success state');

    // "already starting" must be treated cleanly like "already running"
    published.length = 0;
    globalThis.fetch = async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: 'already starting' }),
    });
    await execBridge.handleDeviceCommand('drama006', 'on');
    assert.ok(published.some((p) => p.t === 'drama006/up' && p.s === 'on'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('push_wechat splits oversized paragraphs so prefix + chunk never exceeds 1600 chars', {
  skip: !existsSync(PUSH_WECHAT_PATH),
}, () => {
  const out = execFileSync(
    'python3',
    [
      '-B',
      '-c',
      `import importlib.util, json
spec = importlib.util.spec_from_file_location('pw', ${JSON.stringify(PUSH_WECHAT_PATH)})
pw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pw)
assert hasattr(pw, 'split_message_chunks'), 'split_message_chunks helper missing'
chunks = pw.split_message_chunks('A' * 3500)
print(json.dumps({'count': len(chunks), 'maxLen': max(len(c) for c in chunks)}))
`,
    ],
    { encoding: 'utf8' }
  );
  const parsed = JSON.parse(out);
  assert.ok(parsed.count >= 3);
  assert.ok(parsed.maxLen <= 1575, `expected chunk <= 1575 to reserve prefix space, got ${parsed.maxLen}`);
});

test('push_wechat handles whitespace-only input, small max_len, and logs errors to stderr', {
  skip: !existsSync(PUSH_WECHAT_PATH),
}, () => {
  const out = execFileSync(
    'python3',
    [
      '-B',
      '-c',
      `import importlib.util, io, json, os, sys
from unittest.mock import MagicMock, patch
spec = importlib.util.spec_from_file_location('pw', ${JSON.stringify(PUSH_WECHAT_PATH)})
pw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pw)
empty_chunks = pw.split_message_chunks('   \\n\\n  \\t  ')
small_chunks = pw.split_message_chunks('B' * 60, max_len=20)
err_buf = io.StringIO()
out_buf = io.StringIO()
exit_code = None
fake_res = MagicMock(returncode=1, stderr='ssh failed', stdout='')
with patch.dict(os.environ, {'PARAM_MESSAGE': 'hello'}), patch.object(pw.subprocess, 'run', return_value=fake_res), patch('sys.stderr', err_buf), patch('sys.stdout', out_buf):
    try:
        pw.main()
    except SystemExit as e:
        exit_code = e.code
print(json.dumps({
  'empty': empty_chunks,
  'smallMax': max(len(c) for c in small_chunks),
  'smallCount': len(small_chunks),
  'exitCode': exit_code,
  'stderr': err_buf.getvalue(),
  'stdout': out_buf.getvalue(),
}))
`,
    ],
    { encoding: 'utf8' }
  );
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.empty, []);
  assert.ok(parsed.smallMax <= 10, `expected small max_len=20 chunk <= 10 chars, got ${parsed.smallMax}`);
  assert.ok(parsed.smallCount >= 6);
  assert.equal(parsed.exitCode, 1);
  assert.match(parsed.stderr, /ssh failed/);
  assert.equal(parsed.stdout, '');
});
