'use strict';

const path = require('path');
const { spawn } = require('child_process');
const { app } = require('electron');

function overlayPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'overlay.exe')
    : path.join(app.getAppPath(), 'native', 'overlay', 'overlay.exe');
}

class NativeOverlay {
  /** 预热：创建一次覆盖层并渲染一帧后立即退出，避免首次抓屏闪一下 */
  warm() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        resolve(result);
      };
      let proc;
      try {
        proc = spawn(overlayPath(), ['--warm'], {
          cwd: path.dirname(overlayPath()),
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch (err) {
        finish({ ok: false, error: err.message });
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) { /* ignore */ }
        finish({ ok: true, timeout: true });
      }, 4000);
      proc.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message }); });
      proc.on('exit', () => { clearTimeout(timer); finish({ ok: true }); });
    });
  }

  select() {
    return new Promise((resolve, reject) => {
      const proc = spawn(overlayPath(), [], {
        cwd: path.dirname(overlayPath()),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let buffer = '';
      let stderrTail = '';
      let settled = false;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { proc.kill(); } catch (_) { /* ignore */ }
          reject(err);
        } else {
          resolve(result);
        }
      };
      const timer = setTimeout(() => finish(new Error('原生选区超时')), 120000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim().startsWith('{')) continue;
          try { finish(null, JSON.parse(line)); } catch (err) {
            console.error('[overlay] parse failed', err.message, JSON.stringify(line));
          }
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-1024);
        const text = String(chunk || '').trim();
        if (text) console.error('[overlay]', text.slice(0, 300));
      });
      proc.on('error', (err) => finish(err));
      proc.on('exit', (code) => {
        // Windows 上 stdout 的 data 事件可能晚于 exit，先给管道一点时间。
        setTimeout(() => {
          if (settled) return;
          const text = buffer.trim();
          if (text) {
            const line = text.split(/\r?\n/).find((item) => item.trim().startsWith('{'));
            if (line) {
              try { finish(null, JSON.parse(line)); return; } catch (_) { /* fall through */ }
            }
          }
          finish(new Error(`原生选区已退出 (${code})${stderrTail.trim() ? " " + stderrTail.trim() : ""}`));
        }, 80);
      });
    });
  }
}

module.exports = { NativeOverlay };
