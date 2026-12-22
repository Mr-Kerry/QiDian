'use strict';

// 轻量自更新：从配置的更新源读取 latest.json，比较版本、下载安装包、校验 SHA256 后调用安装器。
// 不依赖 electron-updater，也不要求私有服务端；把 latest.json 和安装包放到任意静态目录即可。
//
// latest.json 格式：
//   { "version": "1.1.0", "url": "https://example.com/QiDian-Setup-1.1.0.exe",
//     "sha256": "必填，64 位十六进制", "notes": "可选更新说明" }

const fs = require('fs');
const path = require('path');
const os = require('os');
const { pipeline } = require('stream/promises');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { app } = require('electron');
const { writableTempDir } = require('./paths');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function compareVersion(a, b) {
  const parse = v => String(v).split('+')[0].match(/^([^-]+)(?:-(.*))?$/);
  const [, x, preX] = parse(a) || [];
  const [, y, preY] = parse(b) || [];
  function compare(left, right) {
    const l = left.split('.');
    const r = right.split('.');
    for (let i = 0; i < Math.min(l.length, r.length); i++) {
      if (l[i] === r[i]) continue;
      const n = /^\d+$/.test(l[i]);
      const m = /^\d+$/.test(r[i]);
      if (n !== m) return n ? -1 : 1;
      return (n ? BigInt(l[i]) < BigInt(r[i]) : l[i] < r[i]) ? -1 : 1;
    }
    return l.length - r.length;
  }
  return compare(x || '0', y || '0') || (preX && preY ? compare(preX, preY) : Number(!!preY) - Number(!!preX));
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
    if (parsed.protocol !== 'https:') return reject(new Error('更新地址必须使用 HTTPS'));
    const req = https.get(parsed, { timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, parsed).toString(); } catch (err) { return reject(err); }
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
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    if ((size += chunk.length) > 1024 ** 2) throw new Error('更新清单超过 1MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class Updater {
  constructor({ settings, notify } = {}) {
    this.settings = settings;
    this.notify = typeof notify === 'function' ? notify : () => {};
    this.checking = null;
    this.downloading = false;
    this.installing = false;
    this.last = null;
    this.downloaded = null;
  }

  feed() {
    return String(this.settings.get('updateUrl', '') || '').trim().replace(/\/+$/, '');
  }

  setFeed(url) {
    this.last = this.downloaded = null;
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
        if (base !== this.feed()) throw new Error('更新源已变更');
        const manifest = JSON.parse(text);
        const latest = String(manifest.version || '').trim();
        if (!latest) throw new Error('latest.json 缺少 version');
        if (!SEMVER_RE.test(latest)) throw new Error('版本号无效');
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
    if (this.downloading) throw new Error('正在下载更新');
    const { latest, sha256, url } = info;
    if (typeof latest !== 'string' || !SEMVER_RE.test(latest)) throw new Error('版本号无效');
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error('缺少有效 SHA256');
    const file = path.join(writableTempDir('qidian-update'), 'qidian-update-' + crypto.randomUUID() + '.exe');
    const base = this.settings ? this.feed() : '';
    this.downloading = true;
    this.downloaded = null;
    try {
      const hash = crypto.createHash('sha256');
      const res = await request(url, { timeout: 30000 });
      await pipeline(res, async function* (source) {
        let size = 0;
        for await (const chunk of source) {
          if ((size += chunk.length) > 500 * 1024 ** 2) throw new Error('安装包超过 500MB');
          hash.update(chunk);
          yield chunk;
        }
      }, fs.createWriteStream(file, { flags: 'wx' }));
      const expected = sha256.toLowerCase();
      if (hash.digest('hex') !== expected) throw new Error('安装包校验失败');
      if (this.settings && this.feed() !== base) throw new Error('更新源已变更');
      this.downloaded = { file, version: latest, sha256: expected };
      return { ok: true, ...this.downloaded };
    } catch (err) {
      fs.rmSync(file, { force: true });
      throw err;
    } finally {
      this.downloading = false;
    }
  }

  async install() {
    if (this.installing) return { ok: false, error: '正在安装更新' };
    if (!this.downloaded || !fs.existsSync(this.downloaded.file)) {
      return { ok: false, error: '安装包不存在' };
    }
    const { file, sha256 } = this.downloaded;
    this.installing = true;
    let launched = false;
    try {
      if (sha256) {
        const verify = crypto.createHash('sha256');
        await pipeline(fs.createReadStream(file), async function* (source) {
          for await (const chunk of source) verify.update(chunk);
        });
        if (verify.digest('hex') !== sha256) throw new Error('安装包完整性校验失败');
      }
      if (!this.downloaded || this.downloaded.file !== file || this.downloaded.sha256 !== sha256) {
        throw new Error('更新状态已变更，请重新检查');
      }
      return await new Promise((resolve) => {
        const fail = (err) => resolve({ ok: false, error: err.message });
        try {
          const child = spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: false });
          child.once('error', fail);
          child.once('spawn', () => {
            launched = true;
            child.unref();
            resolve({ ok: true, file });
            setTimeout(() => app.quit(), 400);
          });
        } catch (err) { fail(err); }
      });
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      if (!launched) this.installing = false;
    }
  }
}

module.exports = { Updater, compareVersion };
