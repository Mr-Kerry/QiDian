'use strict';

const path = require('path');
const { app } = require('electron');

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

function screenshotTempDir() {
  return path.join(app.getPath('temp'), 'qidian-shots');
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
  screenshotTempDir,
};


