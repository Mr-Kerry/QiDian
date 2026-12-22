'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 极简 JSON 持久化：同步读写 + 原子落盘。
 * 桌面启动器的数据量很小，同步写入换来的是实现简单与稳定。
 */
function cloneData(value) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch (_) {
    try { return JSON.parse(JSON.stringify(value)); } catch (__) { return value; }
  }
}

class JsonStore {
  constructor(file, defaults = {}) {
    this.file = file;
    this.data = cloneData(defaults);
    this._load(defaults);
  }

  _load(defaults) {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.data = { ...cloneData(defaults), ...parsed };
          return;
        }
      }
    } catch (err) {
      console.error('[store] 读取失败:', this.file, err.message);
      try {
        fs.copyFileSync(this.file, `${this.file}.broken-${Date.now()}`);
      } catch (_) { /* ignore */ }
    }
    this.data = cloneData(defaults);
    this.save();
  }

  get(key, fallback) {
    if (key === undefined) return cloneData(this.data);
    const value = this.data[key];
    return value === undefined ? fallback : cloneData(value);
  }

  set(key, value) {
    this.assign({ [key]: value });
    return value;
  }

  assign(patch) {
    const previous = cloneData(this.data);
    this.data = { ...previous, ...cloneData(patch) };
    try { this.save(); } catch (err) { this.data = previous; throw err; }
    return this.data;
  }

  save() {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
      throw err;
    }
  }
}

module.exports = { JsonStore };
