'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 插件数据层（同步 API，兼容 qidian.dbStorage / qidian.db）。
 * 每个插件一个 JSON 文件，避免插件互相污染。
 */
class PluginStore {
  constructor({ pluginId, storageDir }) {
    const safe = String(pluginId || 'plugin').replace(/[\\/:*?"<>|]/g, '_');
    this.file = path.join(storageDir, `${safe}.json`);
    this.data = { storage: {}, docs: {}, attachments: {} };
    this._revSeq = 0;
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data.storage = raw.storage && typeof raw.storage === 'object' ? raw.storage : {};
        this.data.docs = raw.docs && typeof raw.docs === 'object' ? raw.docs : {};
        this.data.attachments = raw.attachments && typeof raw.attachments === 'object' ? raw.attachments : {};
      }
    } catch (err) {
      console.error('[plugin-store] 读取失败:', this.file, err.message);
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[plugin-store] 写入失败:', err.message);
    }
  }

  _nextRev() {
    this._revSeq += 1;
    return `${Date.now().toString(36)}-${this._revSeq}`;
  }

  // ---------- dbStorage ----------
  getItem(key) {
    const value = this.data.storage[String(key)];
    return value === undefined ? null : clone(value);
  }

  setItem(key, value) {
    if (value === undefined) delete this.data.storage[String(key)];
    else this.data.storage[String(key)] = clone(value);
    this._save();
    return true;
  }

  removeItem(key) {
    delete this.data.storage[String(key)];
    this._save();
    return true;
  }

  // ---------- db ----------
  dbGet(id) {
    const doc = this.data.docs[String(id)];
    return doc ? clone(doc) : null;
  }

  dbPut(doc) {
    if (!doc || typeof doc !== 'object' || !doc._id) return { ok: false, error: '文档必须包含 _id' };
    const id = String(doc._id);
    const existing = this.data.docs[id];
    if (existing && doc._rev && existing._rev !== doc._rev) {
      return { ok: false, error: 'conflict' };
    }
    const rev = this._nextRev();
    this.data.docs[id] = { ...clone(doc), _id: id, _rev: rev };
    this._save();
    return { ok: true, id, rev };
  }

  dbRemove(target) {
    const id = typeof target === 'string' ? target : target && target._id;
    if (!id) return { ok: false, error: '缺少 _id' };
    const existing = this.data.docs[String(id)];
    if (!existing) return { ok: true, id: String(id) };
    delete this.data.docs[String(id)];
    this._save();
    return { ok: true, id: String(id) };
  }

  dbBulkDocs(docs) {
    return (Array.isArray(docs) ? docs : []).map((doc) => this.dbPut(doc));
  }

  dbAllDocs(prefix) {
    const key = prefix ? String(prefix) : '';
    return Object.values(this.data.docs)
      .filter((doc) => !key || String(doc._id).startsWith(key))
      .map((doc) => clone(doc))
      .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  }

  getAttachment(id) {
    const att = this.data.attachments[String(id)];
    if (!att) return null;
    try {
      return Buffer.from(String(att.data || ''), 'base64');
    } catch (_) {
      return null;
    }
  }

  postAttachment(id, buffer) {
    if (!id) return { ok: false, error: '缺少附件 id' };
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    const rev = this._nextRev();
    this.data.attachments[String(id)] = { data: data.toString('base64'), rev };
    this._save();
    return { ok: true, id: String(id), rev };
  }

  removeAttachment(id) {
    delete this.data.attachments[String(id)];
    this._save();
    return { ok: true, id: String(id) };
  }
}

function clone(value) {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_) {
    return value;
  }
}

module.exports = { PluginStore };
