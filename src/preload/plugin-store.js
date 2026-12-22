'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 插件数据层（同步 API，兼容 qidian.dbStorage / qidian.db）。
 * 每个插件一个 JSON 文件，避免插件互相污染。
 */
const unsafe = key => ['__proto__', 'constructor', 'prototype'].includes(String(key));
function validate(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(unsafe)) throw new Error('插件数据格式错误');
}

class PluginStore {
  constructor({ pluginId, storageDir }) {
    const safe = String(pluginId || 'plugin').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_') || 'plugin';
    this.file = path.join(storageDir, `${safe}.json`);
    this.data = { storage: {}, docs: {}, attachments: {} };
    this._revSeq = 0;
    this._load();
    this.snapshot = JSON.stringify(this.data);
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      validate(raw);
      const parsed = {};
      for (const key of Object.keys(this.data)) {
        const group = Object.hasOwn(raw, key) ? raw[key] : {};
        validate(group);
        parsed[key] = group;
      }
      this.data = parsed;
    } catch (err) {
      try {
        fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now());
      } catch (_) { /* ignore */ }
      console.error('[plugin-store] 读取失败:', this.file, err.message);
    }
  }

  _save() {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const snapshot = JSON.stringify(this.data);
      fs.writeFileSync(tmp, snapshot, 'utf8');
      fs.renameSync(tmp, this.file);
      this.snapshot = snapshot;
      return true;
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
      this.data = JSON.parse(this.snapshot);
      console.error('[plugin-store] 写入失败:', err.message);
      return false;
    }
  }

  _nextRev() {
    this._revSeq += 1;
    return `${Date.now().toString(36)}-${this._revSeq}`;
  }

  // ---------- dbStorage ----------
  getItem(key) {
    if (unsafe(key)) return null;
    if (!Object.hasOwn(this.data.storage, String(key))) return null;
    const value = this.data.storage[String(key)];
    return value === undefined ? null : clone(value);
  }

  setItem(key, value) {
    if (unsafe(key)) return false;
    if (value === undefined) delete this.data.storage[String(key)];
    else this.data.storage[String(key)] = clone(value);
    return this._save();
  }

  removeItem(key) {
    if (unsafe(key)) return false;
    delete this.data.storage[String(key)];
    return this._save();
  }

  // ---------- db ----------
  dbGet(id) {
    if (unsafe(id)) return null;
    if (!Object.hasOwn(this.data.docs, String(id))) return null;
    const doc = this.data.docs[String(id)];
    return doc ? clone(doc) : null;
  }

  dbPut(doc) {
    if (!doc || typeof doc !== 'object' || !doc._id) return { ok: false, error: '文档必须包含 _id' };
    const id = String(doc._id);
    if (unsafe(id)) return { ok: false, error: '非法键' };
    const existing = this.data.docs[id];
    if (existing && doc._rev && existing._rev !== doc._rev) {
      return { ok: false, error: 'conflict' };
    }
    const rev = this._nextRev();
    this.data.docs[id] = { ...clone(doc), _id: id, _rev: rev };
    if (!this._save()) return { ok: false, error: '写入失败' };
    return { ok: true, id, rev };
  }

  dbRemove(target) {
    const id = typeof target === 'string' ? target : target && target._id;
    if (!id) return { ok: false, error: '缺少 _id' };
    if (unsafe(id)) return { ok: false, error: '非法键' };
    const existing = this.data.docs[String(id)];
    if (!existing) return { ok: true, id: String(id) };
    delete this.data.docs[String(id)];
    if (!this._save()) return { ok: false, error: '写入失败' };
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
    if (unsafe(id)) return null;
    const att = this.data.attachments[String(id)];
    if (!att) return null;
    try {
      return Buffer.from(String(att.data || ''), 'base64');
    } catch (_) {
      return null;
    }
  }

  postAttachment(id, buffer) {
    if (unsafe(id)) return { ok: false, error: '非法键' };
    if (!id) return { ok: false, error: '缺少附件 id' };
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    const rev = this._nextRev();
    this.data.attachments[String(id)] = { data: data.toString('base64'), rev };
    if (!this._save()) return { ok: false, error: '写入失败' };
    return { ok: true, id: String(id), rev };
  }

  removeAttachment(id) {
    if (unsafe(id)) return { ok: false, error: '非法键' };
    delete this.data.attachments[String(id)];
    if (!this._save()) return { ok: false, error: '写入失败' };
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
