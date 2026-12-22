'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, nativeImage, screen } = require('electron');
const { screenshotTempDir } = require('./paths');

/**
 * 内置截图：抓取光标所在屏幕 → 全屏选区窗口 → 复制/保存。
 * 只做选区，不做标注；截图插件提供完整的标注与钉图能力。
 */
class ScreenCapture {
  constructor() {
    this.active = null;
    this.registered = false;
  }

  registerIpc() {
    if (this.registered) return;
    ipcMain.on('overlay:ready', (event) => {
      const session = this.active;
      if (!session || event.sender !== session.win?.webContents) return;
      if (!session.win.isVisible()) {
        session.win.showInactive();
        session.win.focus();
      }
    });
    ipcMain.on('overlay:action', async (event, payload) => {
      const session = this.active;
      if (!session) return;
      if (event.sender !== session.win?.webContents) return;
      if (!payload || !payload.action) return;
      if (payload.action === 'cancel') {
        session.finish(null);
        return;
      }
      const dataURL = typeof payload.dataURL === 'string' ? payload.dataURL : '';
      if (!/^data:image\/png;base64,/.test(dataURL)) {
        session.finish(null);
        return;
      }
      try {
        if (payload.action === 'copy') {
          const img = nativeImage.createFromDataURL(dataURL);
          if (session.writeClipboard !== false) clipboard.writeImage(img);
          session.finish({ dataURL, action: 'copy', width: img.getSize().width, height: img.getSize().height });
          return;
        }
        if (payload.action === 'save') {
          const stamp = new Date();
          const name = `QiDian_${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}-${pad(stamp.getMinutes())}-${pad(stamp.getSeconds())}.png`;
          const defaultDir = (() => {
            try { return path.join(require('electron').app.getPath('pictures'), name); } catch (_) { return name; }
          })();
          // 覆盖层是 kiosk + alwaysOnTop，必须先隐藏，否则会把保存对话框挡在后面
          try { session.win.hide(); } catch (_) { /* ignore */ }
          const result = await dialog.showSaveDialog({
            title: '保存截图',
            defaultPath: defaultDir,
            filters: [{ name: 'PNG 图片', extensions: ['png'] }],
          });
          if (result.canceled || !result.filePath) {
            session.finish({ dataURL, action: 'save-canceled' });
            return;
          }
          const img = nativeImage.createFromDataURL(dataURL);
          fs.writeFileSync(result.filePath, img.toPNG());
          session.finish({ dataURL, action: 'save', path: result.filePath, width: img.getSize().width, height: img.getSize().height });
          return;
        }
      } catch (err) {
        console.error('[capture] 处理截图失败:', err.message);
        session.finish(null);
      }
    });
    this.registered = true;
  }

  async captureFull({ hideWindow, writeClipboard = true } = {}) {
    if (typeof hideWindow === 'function') {
      hideWindow();
      await sleep(160);
    }
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
    const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height },
        fetchWindowIcons: false,
      });
      const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
      if (!source || !source.thumbnail || source.thumbnail.isEmpty()) return null;
      const image = source.thumbnail;
      if (writeClipboard !== false) clipboard.writeImage(image);
      return {
        dataURL: image.toDataURL(),
        action: 'copy',
        width: image.getSize().width,
        height: image.getSize().height,
      };
    } catch (err) {
      console.error('[capture] 全屏截图失败:', err.message);
      return null;
    }
  }

  async capture({ hideWindow, writeClipboard = true } = {}) {
    if (this.active) return null;
    const pending = { writeClipboard: writeClipboard !== false };
    this.active = pending;
    try { return await this.selectScreen(hideWindow, pending.writeClipboard); }
    finally { if (this.active === pending) this.active = null; }
  }

  async selectScreen(hideWindow, writeClipboard = true) {
    if (typeof hideWindow === 'function') {
      hideWindow();
      await sleep(160);
    }
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
    const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
    let sources = [];
    try {
      sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height }, fetchWindowIcons: false });
    } catch (err) {
      console.error('[capture] 屏幕抓取失败:', err.message);
      return null;
    }
    let source = sources.find((s) => String(s.display_id) === String(display.id));
    if (!source) source = sources[0];
    if (!source) return null;
    const image = source.thumbnail;
    if (!image || image.isEmpty()) return null;
    const size = image.getSize();
    fs.mkdirSync(screenshotTempDir(), { recursive: true });
    const imgFile = path.join(screenshotTempDir(), `shot-${Date.now()}.png`);
    fs.writeFileSync(imgFile, image.toPNG());

    this.registerIpc();
    const overlay = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      show: false,
      frame: false,
      backgroundColor: '#000000',
      // Windows 上给 kiosk 窗口设置 resizable:false 会把窗口压回工作区，
      // 导致任务栏区域无法框选；这里保持默认可调整大小，kiosk 本身会锁住交互。
      fullscreenable: true,
      fullscreen: true,
      kiosk: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'overlay.js'),
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    return new Promise((resolve) => {
      const finish = (result) => {
        if (!this.active || this.active.win !== overlay) return;
        this.active = null;
        try { overlay.destroy(); } catch (_) { /* ignore */ }
        try { fs.rmSync(imgFile, { force: true }); } catch (_) { /* ignore */ }
        resolve(result);
      };
      this.active = { win: overlay, finish, writeClipboard };

      overlay.on('closed', () => {
        try { fs.rmSync(imgFile, { force: true }); } catch (_) { /* ignore */ }
        if (this.active && this.active.win === overlay) {
          this.active = null;
          resolve(null);
        }
      });
      const fallbackShow = setTimeout(() => {
        if (!overlay.isDestroyed() && !overlay.isVisible()) {
          overlay.showInactive();
          overlay.focus();
        }
      }, 900);
      overlay.once('closed', () => clearTimeout(fallbackShow));
      overlay.webContents.on('did-finish-load', () => {
        overlay.webContents.send('overlay:init', {
          file: imgFile,
          fileURL: require('url').pathToFileURL(imgFile).href,
          width: size.width,
          height: size.height,
          displayWidth: display.bounds.width,
          displayHeight: display.bounds.height,
          scaleFactor: display.scaleFactor,
        });
      });
      overlay.loadFile(path.join(__dirname, '..', 'renderer', 'overlay', 'index.html')).catch((err) => {
        console.error('[capture] 选区窗口加载失败:', err.message);
        finish(null);
      });
    });
  }
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { ScreenCapture };
