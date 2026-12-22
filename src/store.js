import { readFile, writeFile, chmod, mkdir, rename, copyFile, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const HISTORY_LIMIT = 50;

async function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  try {
    await rename(tmp, file);
  } catch (e) {
    try {
      if (e.code === 'EXDEV') {
        await copyFile(tmp, file);
        await chmod(file, 0o600);
      } else {
        throw e;
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
}

export class Store {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'apps.json');
    this.historyFile = join(dataDir, 'history.json');
    this.apps = [];
    this.history = {};
    this._writeQueues = new Map();
  }

  _enqueueWrite(target, fn) {
    const prev = this._writeQueues.get(target) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.catch(() => {}).finally(() => {
      if (this._writeQueues.get(target) === tracked) {
        this._writeQueues.delete(target);
      }
    });
    this._writeQueues.set(target, tracked);
    return next;
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await chmod(this.dataDir, 0o700).catch(() => {});
    let appsModified = false;
    try {
      await chmod(this.file, 0o600).catch(() => {});
      const rawApps = JSON.parse(await readFile(this.file, 'utf8'));
      const rawList = Array.isArray(rawApps?.apps) ? rawApps.apps : null;
      if (!rawList) appsModified = true;
      this.apps = (rawList || []).filter((a) => a && typeof a === 'object' && !Array.isArray(a));
      if (rawList && this.apps.length !== rawList.length) appsModified = true;
      // 数据结转与平滑升级 (Automatic data migration & carryover)
      for (const app of this.apps) {
        if (!Array.isArray(app.buttons)) {
          app.buttons = [];
          appsModified = true;
          continue;
        }
        const validBtns = [];
        for (const btn of app.buttons) {
          if (!btn || typeof btn !== 'object' || Array.isArray(btn)) {
            appsModified = true;
            continue;
          }
          if (!btn.outputFormat) {
            btn.outputFormat = 'text';
            appsModified = true;
          }
          if (!Array.isArray(btn.params)) {
            btn.params = [];
            appsModified = true;
          }
          validBtns.push(btn);
        }
        app.buttons = validBtns;
      }
      if (appsModified) {
        await this.save();
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.apps = [];
      await this.save();
    }

    let historyModified = false;
    try {
      await chmod(this.historyFile, 0o600).catch(() => {});
      const rawHist = JSON.parse(await readFile(this.historyFile, 'utf8'));
      if (!rawHist || typeof rawHist !== 'object' || Array.isArray(rawHist)) {
        this.history = {};
        historyModified = true;
      } else {
        this.history = rawHist;
      }
      // 历史日志数据结转
      for (const key in this.history) {
        if (Array.isArray(this.history[key])) {
          for (const entry of this.history[key]) {
            if (entry && typeof entry === 'object' && !entry.outputFormat) {
              entry.outputFormat = 'text';
              historyModified = true;
            }
          }
        }
      }
      if (historyModified) {
        await this.saveHistory();
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.history = {};
      await this.saveHistory();
    }
    return this;
  }

  async save() {
    return this._enqueueWrite(this.file, () =>
      atomicWrite(this.file, JSON.stringify({ apps: this.apps }, null, 2))
    );
  }

  async saveHistory() {
    return this._enqueueWrite(this.historyFile, () =>
      atomicWrite(this.historyFile, JSON.stringify(this.history))
    );
  }

  listApps() {
    return structuredClone(this.apps);
  }

  getApp(appId) {
    return structuredClone(this.apps.find((a) => a.id === appId) ?? null);
  }

  upsertApp(app) {
    const idx = this.apps.findIndex((a) => a.id === app.id);
    if (idx === -1) this.apps.push(app);
    else this.apps[idx] = app;
  }

  deleteApp(appId) {
    this.apps = this.apps.filter((a) => a.id !== appId);
  }

  getButton(appId, buttonId) {
    const app = this.apps.find((a) => a.id === appId);
    if (!app) return null;
    return structuredClone(app.buttons.find((b) => b.id === buttonId) ?? null);
  }

  upsertButton(appId, button) {
    const app = this.apps.find((a) => a.id === appId);
    if (!app) throw new Error('app not found');
    const idx = app.buttons.findIndex((b) => b.id === button.id);
    if (idx === -1) app.buttons.push(button);
    else app.buttons[idx] = button;
  }

  deleteButton(appId, buttonId) {
    const app = this.apps.find((a) => a.id === appId);
    if (!app) throw new Error('app not found');
    app.buttons = app.buttons.filter((b) => b.id !== buttonId);
  }

  addHistory(appId, buttonId, entry) {
    const key = `${appId}/${buttonId}`;
    if (!this.history[key]) this.history[key] = [];
    this.history[key].push(entry);
    if (this.history[key].length > HISTORY_LIMIT) {
      this.history[key] = this.history[key].slice(-HISTORY_LIMIT);
    }
  }

  listHistory(appId, buttonId) {
    return structuredClone((this.history[`${appId}/${buttonId}`] ?? []).slice().reverse());
  }

  deleteHistory(appId, buttonId) {
    delete this.history[`${appId}/${buttonId}`];
  }

  deleteAppHistory(appId) {
    for (const k of Object.keys(this.history)) {
      if (k.startsWith(`${appId}/`)) {
        delete this.history[k];
      }
    }
  }

  deleteHistoryEntry(appId, buttonId, entryId) {
    const key = `${appId}/${buttonId}`;
    if (!this.history[key]) return false;
    const initialLen = this.history[key].length;
    this.history[key] = this.history[key].filter((e) => e.id !== entryId);
    return this.history[key].length < initialLen;
  }
}

export { HISTORY_LIMIT };
