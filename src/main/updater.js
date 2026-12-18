'use strict';

// 轻量自更新：从配置的更新源读取 latest.json，比较版本、下载安装包、校验 SHA256 后调用安装器。
// 不依赖 electron-updater，也不要求私有服务端；把 latest.json 和安装包放到任意静态目录即可。
//
// latest.json 格式：
//   { "version": "1.1.0", "url": "https://example.com/QiDian-Setup-1.1.0.exe",
//     "sha256": "可选", "notes": "可选更新说明" }

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { app } = require('electron');

function compareVersion(a, b) {
  const pa = String(a || '').split(/[.+-]/).map((v) => parseInt(v, 10) || 0);
  const pb = String(b || '').split(/[.+-]/).map((v) => parseInt(v, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

function request(url, { redirects = 3, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new Error('更新地址无效'));
      return;
    }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(parsed, { timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, parsed).toString();
        request(next, { redirects: redirects - 1, timeout }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`更新源返回 ${res.statusCode}`));
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('更新检查超时')));
    req.on('error', reject);
  });
}

async function fetchText(url) {
  const res = await request(url);
  return new Promise((resolve, reject) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => resolve(data));
    res.on('error', reject);
  });
}

class Updater {
  constructor({ settings, notify } = {}) {
    this.settings = settings;
    this.notify = typeof notify === 'function' ? notify : () => {};
    this.checking = null;
    this.last = null;
    this.downloaded = null;
  }

  feed() {
    return String(this.settings.get('updateUrl', '') || '').trim().replace(/\/+$/, '');
  }

  setFeed(url) {
    this.settings.set('updateUrl', String(url || '').trim());
    return { ok: true, url: this.feed() };
  }

  async check({ silent = false } = {}) {
    const base = this.feed();
    if (!base) {
      if (!silent) this.notify('未配置更新地址');
      return { ok: false, error: '未配置更新地址' };
    }
    if (this.checking) return this.checking;
    this.checking = (async () => {
      try {
        const text = await fetchText(`${base}/latest.json?_=${Date.now()}`);
        const manifest = JSON.parse(text);
        const latest = String(manifest.version || '').trim();
        if (!latest) throw new Error('latest.json 缺少 version');
        const current = app.getVersion();
        const hasUpdate = compareVersion(latest, current) > 0;
        this.last = {
          ok: true,
          current,
          latest,
          hasUpdate,
          url: String(manifest.url || ''),
          sha256: String(manifest.sha256 || ''),
          notes: String(manifest.notes || ''),
        };
        if (hasUpdate && !silent) this.notify(`发现新版本 ${latest}`);
        if (!hasUpdate && !silent) this.notify(`已是最新版本 ${current}`);
        return this.last;
      } catch (err) {
        if (!silent) this.notify(`检查更新失败：${err.message}`);
        return { ok: false, error: err.message };
      }
    })().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  async download(info) {
    if (!info || !info.url) throw new Error('缺少安装包地址');
    const file = path.join(os.tmpdir(), `qidian-update-${info.latest || 'latest'}.exe`);
    const res = await request(info.url, { timeout: 30000 });
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(file);
      res.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      res.on('error', reject);
    });
    if (info.sha256) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (hash.toLowerCase() !== String(info.sha256).toLowerCase()) {
        try { fs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
        throw new Error('安装包校验失败');
      }
    }
    this.downloaded = { file, version: info.latest };
    return { ok: true, file, version: info.latest };
  }

  install() {
    if (!this.downloaded || !fs.existsSync(this.downloaded.file)) {
      return Promise.resolve({ ok: false, error: '安装包不存在' });
    }
    const file = this.downloaded.file;
    const child = spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    setTimeout(() => {
      try { app.quit(); } catch (_) { /* ignore */ }
    }, 400);
    return Promise.resolve({ ok: true, file });
  }
}

module.exports = { Updater, compareVersion };
