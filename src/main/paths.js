'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const writableTempCache = new Map();

function canWriteDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(probe, '', { flag: 'wx' });
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

/** 应用根目录（开发时为项目目录，打包后为 app.asar） */
function appRoot() {
  return app.getAppPath();
}

function userDataDir() {
  return app.getPath('userData');
}

/**
 * 插件目录：
 * - 开发模式直接使用项目里的 plugins/，方便边写边调；
 * - 打包后使用 %APPDATA%/QiDian/plugins，保证可写、可安装。
 */
function pluginsDir() {
  if (process.argv.includes('--self-test')) return path.join(userDataDir(), 'plugins');
  if (!app.isPackaged) return path.join(appRoot(), 'plugins');
  return path.join(userDataDir(), 'plugins');
}

/** 内置插件种子目录（打包后位于 resources/plugins-seed） */
function seedPluginsDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'plugins-seed')
    : path.join(appRoot(), 'plugins');
}

/** 可选插件（插件市场里的推荐安装包） */
function optionalPluginsDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'optional-plugins')
    : path.join(appRoot(), 'optional-plugins');
}

function assetsDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(appRoot(), 'assets');
}

function rapidOcrDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'rapidocr')
    : path.join(appRoot(), 'vendor', 'rapidocr');
}

function settingsFile() {
  return path.join(userDataDir(), 'settings.json');
}

function appIndexFile() {
  return path.join(userDataDir(), 'apps-index.json');
}

function iconCacheDir() {
  return path.join(userDataDir(), 'icon-cache');
}

function storageDir() {
  return path.join(userDataDir(), 'plugin-storage');
}

function isWritableDir(dir) {
  try {
    return fs.statSync(dir).isDirectory() && canWriteDir(dir);
  } catch (_) {
    return false;
  }
}

function writableTempDir(subdir = '') {
  const key = String(subdir || '');
  const cached = writableTempCache.get(key);
  if (cached && isWritableDir(cached)) return cached;
  writableTempCache.delete(key);
  const candidates = [];
  try {
    const sysTemp = app && typeof app.getPath === 'function' ? app.getPath('temp') : os.tmpdir();
    candidates.push(key ? path.join(sysTemp, key) : sysTemp);
  } catch (_) {
    candidates.push(key ? path.join(os.tmpdir(), key) : os.tmpdir());
  }
  try {
    const ud = userDataDir();
    if (ud) candidates.push(key ? path.join(ud, 'tmp', key) : path.join(ud, 'tmp'));
  } catch (_) { /* ignore */ }
  for (const dir of candidates) {
    if (canWriteDir(dir)) {
      writableTempCache.set(key, dir);
      return dir;
    }
  }
  throw new Error(`无法创建可写临时目录 (${key || 'temp'})`);
}

function screenshotTempDir() {
  return writableTempDir('qidian-shots');
}

module.exports = {
  appRoot,
  userDataDir,
  pluginsDir,
  seedPluginsDir,
  optionalPluginsDir,
  assetsDir,
  rapidOcrDir,
  settingsFile,
  appIndexFile,
  iconCacheDir,
  storageDir,
  writableTempDir,
  screenshotTempDir,
};


