'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 极简 JSON 持久化：同步读写 + 原子落盘。
 * 桌面启动器的数据量很小，同步写入换来的是实现简单与稳定。
 */
class JsonStore {
  constructor(file, defaults = {}) {
    this.file = file;
    this.data = { ...defaults };
    this._load(defaults);
  }

  _load(defaults) {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.data = { ...defaults, ...parsed };
          return;
        }
      }
    } catch (err) {
      console.error('[store] 读取失败:', this.file, err.message);
      try {
        fs.copyFileSync(this.file, `${this.file}.broken-${Date.now()}`);
      } catch (_) { /* ignore */ }
    }
    this.data = { ...defaults };
    this.save();
  }

  get(key, fallback) {
    if (key === undefined) return this.data;
    const value = this.data[key];
    return value === undefined ? fallback : value;
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
    return value;
  }

  assign(patch) {
    Object.assign(this.data, patch);
    this.save();
    return this.data;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[store] 写入失败:', this.file, err.message);
    }
  }
}

module.exports = { JsonStore };
