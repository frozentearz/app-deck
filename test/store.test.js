import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, HISTORY_LIMIT } from '../src/store.js';

async function makeTempDir(t, prefix = 'appdeck-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}

async function makeStore(t) {
  const dataDir = await makeTempDir(t);
  return new Store({ dataDir });
}

test('listApps returns empty array on fresh store', async (t) => {
  const store = await makeStore(t);
  assert.deepEqual(store.listApps(), []);
});

test('upsertApp persists across restart (idempotent upsert)', async (t) => {
  const dataDir = await makeTempDir(t);
  const app = { id: 'blog', name: '博客系统', description: '', dir: null, url: null, port: null, buttons: [] };

  const store1 = await new Store({ dataDir }).init();
  store1.upsertApp(structuredClone(app));
  await store1.save();
  store1.upsertApp(structuredClone(app));
  await store1.save();

  const store2 = await new Store({ dataDir }).init();
  assert.deepEqual(store2.listApps(), [app]);
});

test('addHistory persists across restart, independent of app data', async (t) => {
  const dataDir = await makeTempDir(t);
  const app = { id: 'blog', name: '博客', description: '', dir: null, url: null, port: null, buttons: [{ id: 'deploy', label: '部署', type: 'exec', command: 'echo hi', cwd: null, shell: true }] };

  const store1 = await new Store({ dataDir }).init();
  store1.upsertApp(structuredClone(app));
  await store1.save();
  store1.addHistory('blog', 'deploy', { id: 'h1', startedAt: 1, finishedAt: 2, exitCode: 0, success: true, summary: 'hi\n', output: 'hi\n' });
  await store1.saveHistory();
  store1.upsertApp(structuredClone(app));
  await store1.save();

  const store2 = await new Store({ dataDir }).init();
  const history = store2.listHistory('blog', 'deploy');
  assert.equal(history.length, 1);
  assert.equal(history[0].exitCode, 0);
  assert.equal(history[0].summary, 'hi\n');
});

test('history capped at HISTORY_LIMIT, oldest dropped', async (t) => {
  const store = await makeStore(t);
  for (let i = 1; i <= HISTORY_LIMIT + 10; i++) {
    store.addHistory('a', 'b', { id: `h${i}`, startedAt: i, finishedAt: i, exitCode: 0, success: true, summary: '', output: '' });
  }
  assert.equal(store.listHistory('a', 'b').length, HISTORY_LIMIT);
  assert.equal(store.listHistory('a', 'b')[0].id, `h${HISTORY_LIMIT + 10}`);
  assert.equal(store.listHistory('a', 'b').at(-1).id, `h${11}`);
});

test('deleteApp removes app; deleteButton removes button', async (t) => {
  const dataDir = await makeTempDir(t);
  const app = { id: 'x', name: 'X', description: '', dir: null, url: null, port: null, buttons: [{ id: 'b1', label: 'B1', type: 'exec', command: 'true', cwd: null, shell: true }] };
  const store = await new Store({ dataDir }).init();
  store.upsertApp(structuredClone(app));
  await store.save();
  store.deleteButton('x', 'b1');
  await store.save();
  store.deleteApp('x');
  await store.save();

  const store2 = await new Store({ dataDir }).init();
  assert.deepEqual(store2.listApps(), []);
});

test('listApps returns clones, not internal references', async (t) => {
  const store = await makeStore(t);
  store.upsertApp({ id: 'x', name: 'X', description: '', dir: null, url: null, port: null, buttons: [] });
  const listed = store.listApps();
  listed[0].name = 'Y';
  assert.equal(store.listApps()[0].name, 'X');
});

test('concurrent save() and saveHistory() do not collide on temp files', async (t) => {
  const dataDir = await makeTempDir(t, 'appdeck-race-');
  const store = await new Store({ dataDir }).init();
  store.upsertApp({ id: 'a', name: 'A', description: '', dir: null, url: null, port: null, buttons: [] });

  await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      store.addHistory('a', `b${i % 4}`, { id: `h${i}`, startedAt: i, finishedAt: i, exitCode: 0, success: true, summary: '', output: `out-${i}` });
      return Promise.all([store.save(), store.saveHistory()]);
    })
  );

  const reloaded = await new Store({ dataDir }).init();
  const total = [0, 1, 2, 3].reduce((acc, idx) => acc + reloaded.listHistory('a', `b${idx}`).length, 0);
  assert.equal(total, 20);
});

test('init normalizes missing app.buttons and button operations work', async (t) => {
  const dataDir = await makeTempDir(t, 'appdeck-legacy-');
  await writeFile(join(dataDir, 'apps.json'), JSON.stringify({ apps: [{ id: 'legacy', name: 'Legacy' }] }));
  const store = await new Store({ dataDir }).init();

  assert.equal(store.getButton('legacy', 'none'), null);
  store.upsertButton('legacy', { id: 'b1', label: 'Run', type: 'exec', command: 'echo 1' });
  assert.equal(store.getButton('legacy', 'b1')?.label, 'Run');

  store.addHistory('legacy', 'b1', { id: 'e1', startedAt: 1, finishedAt: 2, exitCode: 0, success: true, summary: '', output: '' });
  store.addHistory('legacy', 'b1', { id: 'e2', startedAt: 2, finishedAt: 3, exitCode: 0, success: true, summary: '', output: '' });
  assert.equal(store.deleteHistoryEntry('legacy', 'b1', 'e1'), true);
  assert.equal(store.listHistory('legacy', 'b1').length, 1);

  store.deleteAppHistory('legacy');
  assert.equal(store.listHistory('legacy', 'b1').length, 0);
});

test('Store enforces 0600 file permissions and does not emit unhandledRejection when save fails', async (t) => {
  const store = await makeStore(t);
  store.upsertApp({ id: 'p', name: 'P', description: '', dir: null, url: null, port: null, buttons: [] });
  await store.save();
  await store.saveHistory();

  if (process.platform !== 'win32') {
    const appsStat = await stat(store.file);
    const histStat = await stat(store.historyFile);
    assert.equal(appsStat.mode & 0o777, 0o600);
    assert.equal(histStat.mode & 0o777, 0o600);
  }

  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const badStore = new Store({ dataDir: '/nonexistent-appdeck-parent-9999/nested' });
  await assert.rejects(() => badStore.save());
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(unhandled, null);
});

test('Store.init sets 0700 dataDir, tightens legacy 0644 files to 0600, and survives malformed structures', async (t) => {
  const dir = join(await mkdtemp(join(tmpdir(), 'appdeck-store-perm-')), 'data');
  const first = await new Store({ dataDir: dir }).init();
  first.upsertApp({ id: 'a1', name: 'A1', buttons: [] });
  await first.save();
  await first.saveHistory();

  if (process.platform !== 'win32') {
    const dirStat = await stat(dir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const { chmod } = await import('node:fs/promises');
    await chmod(first.file, 0o644);
    await chmod(first.historyFile, 0o644);
    await new Store({ dataDir: dir }).init();
    assert.equal((await stat(first.file)).mode & 0o777, 0o600);
    assert.equal((await stat(first.historyFile)).mode & 0o777, 0o600);
  }

  const malformedDir = await mkdtemp(join(tmpdir(), 'appdeck-store-bad-'));
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(malformedDir, 'apps.json'), JSON.stringify({ apps: 'invalid' }));
  await writeFile(join(malformedDir, 'history.json'), JSON.stringify(['not-an-object']));
  const recovered = await new Store({ dataDir: malformedDir }).init();
  assert.deepEqual(recovered.apps, []);
  assert.deepEqual(recovered.history, {});
});
