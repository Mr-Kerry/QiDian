'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * 无交互自检：启动 → 截取启动器/插件管理/设置/插件窗口 → 校验插件 API → 退出。
 * 仅用于开发验证，不影响正常运行。
 */
async function runSelfTest(ctx) {
  const { app, showLauncher, launcherWin, pluginManager, pluginWindows, appIndex, capture, appRoot, featureHotkeys } = ctx;
  const outDir = app.isPackaged
    ? path.join(app.getPath('temp'), 'qidian-selftest')
    : path.join(appRoot, '.scratch', 'selftest');
  fs.mkdirSync(outDir, { recursive: true });
  const meta = { startedAt: new Date().toISOString(), steps: [], errors: [], screenshots: [] };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const log = (step, extra = {}) => {
    meta.steps.push({ step, at: new Date().toISOString(), ...extra });
    console.log(`[selftest] ${step}`, extra.error || '');
  };

  const captureWindow = async (win, name) => {
    if (!win || win.isDestroyed()) throw new Error(`窗口不存在: ${name}`);
    const image = await win.webContents.capturePage();
    const file = path.join(outDir, name);
    fs.writeFileSync(file, image.toPNG());
    meta.screenshots.push({ file: name, width: image.getSize().width, height: image.getSize().height });
    log(`capture ${name}`);
  };

  try {
    showLauncher();
    launcherWin.show();
    launcherWin.focus();
    await wait(1200);
    if (launcherWin.webContents.isLoading()) {
      await new Promise((resolve) => launcherWin.webContents.once('did-finish-load', resolve));
      await wait(600);
    }
    try { await appIndex.refresh(); } catch (err) { log('app index refresh failed', { error: err.message }); }
    await wait(300);
    await captureWindow(launcherWin, '01-launcher-empty.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('snip')");
    await wait(500);
    await captureWindow(launcherWin, '02-launcher-search.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('微信')");
    await wait(700);
    meta.wechatSearch = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      const img = item ? item.querySelector('img') : null;
      return { title: item ? item.querySelector('.item-title').textContent : null, iconLoaded: !!(img && img.complete && img.naturalWidth > 0), iconSrc: img ? img.getAttribute('src').slice(0, 80) : null };
    })()`);
    log('app icon check', meta.wechatSearch);
    await captureWindow(launcherWin, '02b-app-icon.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('wx')");
    await wait(600);
    meta.pinyinSearch = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      const img = item ? item.querySelector('img') : null;
      return { title: item ? item.querySelector('.item-title').textContent : null, iconLoaded: !!(img && img.complete && img.naturalWidth > 0) };
    })()`);
    log('pinyin search', meta.pinyinSearch);
    await captureWindow(launcherWin, '02c-pinyin-search.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('jt')");
    await wait(500);
    meta.pluginPinyin = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      return item ? { title: item.querySelector('.item-title').textContent, sub: item.querySelector('.item-sub').textContent } : null;
    })()`);
    log('plugin pinyin search', meta.pluginPinyin);

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('计算器')");
    await wait(600);
    meta.uwpIcon = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      const img = item ? item.querySelector('img') : null;
      return { title: item ? item.querySelector('.item-title').textContent : null, iconLoaded: !!(img && img.complete && img.naturalWidth > 0), iconSrc: img ? img.getAttribute('src').slice(0, 80) : null };
    })()`);
    log('uwp icon check', meta.uwpIcon);
    await captureWindow(launcherWin, '02d-uwp-icon.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('1+2*3')");
    await wait(500);
    meta.calculator = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      return item ? { title: item.querySelector('.item-title').textContent, sub: item.querySelector('.item-sub').textContent } : null;
    })()`);
    log('calculator check', meta.calculator);

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('')");
    await wait(200);
    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('market')");
    await wait(900);
    await captureWindow(launcherWin, '03-market.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('settings')");
    await wait(500);
    await captureWindow(launcherWin, '04-settings.png');

    // 插件功能快捷键：设置 / 冲突 / 清除
    try {
      if (!featureHotkeys) throw new Error('快捷键管理器不存在');
      const list = featureHotkeys.list();
      meta.hotkeyFeatures = list.items.map((item) => ({ key: item.key, title: item.title, accelerator: item.accelerator }));
      const accelerator = 'Ctrl+Alt+F10';
      const setResult = featureHotkeys.set('screenshot:snip', accelerator);
      meta.hotkeySet = setResult;
      meta.hotkeyRegistered = require('electron').globalShortcut.isRegistered(accelerator);
      meta.hotkeyConflict = featureHotkeys.set('screenshot:snip-clip', accelerator);
      await launcherWin.webContents.executeJavaScript("window.__test && window.__test.refresh()");
      await wait(300);
      await launcherWin.webContents.executeJavaScript("const list=document.querySelector('.hotkey-list'); if(list) list.parentElement.scrollIntoView({block:'start'})");
      await wait(300);
      await captureWindow(launcherWin, '04b-hotkeys.png');
      log('plugin hotkeys', { registered: meta.hotkeyRegistered, conflict: meta.hotkeyConflict && meta.hotkeyConflict.error });
      featureHotkeys.clear('screenshot:snip-clip');
      featureHotkeys.clear('screenshot:snip');

      // 通过设置页录制快捷键（模拟点击 + 按键）
      await launcherWin.webContents.executeJavaScript("document.querySelector('[data-action=\\\"record-hotkey\\\"]') && document.querySelector('[data-action=\\\"record-hotkey\\\"]').click()");
      await wait(200);
      launcherWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F11', modifiers: ['control', 'alt'] });
      launcherWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F11', modifiers: ['control', 'alt'] });
      await wait(800);
      meta.hotkeyUiSet = featureHotkeys.list().items.find((item) => item.key === 'screenshot:snip');
      log('hotkey recorded from ui', { accelerator: meta.hotkeyUiSet && meta.hotkeyUiSet.accelerator });
      featureHotkeys.clear('screenshot:snip');
    } catch (err) {
      meta.hotkeyError = err.message;
      log('plugin hotkeys failed', { error: err.message });
    }

    // 模拟托盘右键菜单打开设置 / 插件管理，验证视图与窗口高度
    try {
      showLauncher({ view: 'settings' });
      await wait(900);
      meta.traySettings = {
        height: launcherWin.getBounds().height,
        title: await launcherWin.webContents.executeJavaScript("document.querySelector('.view-title') ? document.querySelector('.view-title').textContent : ''"),
        cards: await launcherWin.webContents.executeJavaScript("document.querySelectorAll('.settings-card').length"),
      };
      await captureWindow(launcherWin, '04c-tray-settings.png');
      showLauncher({ view: 'market' });
      await wait(900);
      meta.trayMarket = {
        height: launcherWin.getBounds().height,
        title: await launcherWin.webContents.executeJavaScript("document.querySelector('.view-title') ? document.querySelector('.view-title').textContent : ''"),
        rows: await launcherWin.webContents.executeJavaScript("document.querySelectorAll('.plugin-row').length"),
      };
      await captureWindow(launcherWin, '04d-tray-market.png');
      log('tray views', { settings: meta.traySettings, market: meta.trayMarket });
    } catch (err) {
      meta.trayViewError = err.message;
      log('tray views failed', { error: err.message });
    }

    // 设置页打开时按截图快捷键：界面不应消失，截图结束后仍保持并重新聚焦
    try {
      showLauncher({ view: 'settings' });
      await wait(900);
      featureHotkeys.invoke('screenshot:snip');
      const shotWin = pluginWindows.wins.get('screenshot');
      for (let i = 0; i < 100; i += 1) {
        if (shotWin && !shotWin.isDestroyed() && shotWin.isVisible()) break;
        await wait(30);
      }
      await wait(350);
      if (shotWin && !shotWin.isDestroyed()) {
        shotWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        shotWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      }
      await wait(1200);
      meta.captureKeepLauncher = {
        visible: launcherWin.isVisible(),
        title: await launcherWin.webContents.executeJavaScript("document.querySelector('.view-title') ? document.querySelector('.view-title').textContent : ''"),
      };
      log('capture keeps launcher', meta.captureKeepLauncher);
    } catch (err) {
      meta.captureKeepLauncher = { error: err.message };
      log('capture keep launcher failed', { error: err.message });
    }

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('search')");
    await wait(300);

    const appInfo = await launcherWin.webContents.executeJavaScript(`(() => {
      const el = document.querySelector('.search-input');
      return { title: document.title, hasInput: !!el, version: window.__test ? window.__test.version : null };
    })()`);

    const snip = pluginManager.plugins.find((p) => /screenshot|截图/i.test(`${p.id} ${p.name}`)) || pluginManager.plugins[0];
    if (!snip) throw new Error('没有可用插件');

    // 原生截图覆盖层：--selftest 跑一遍「选区 → 标注 → 导出」，不依赖键鼠
    try {
      const overlayExe = app.isPackaged
        ? path.join(process.resourcesPath, 'native', 'overlay.exe')
        : path.join(appRoot, 'native', 'overlay', 'overlay.exe');
      if (!fs.existsSync(overlayExe)) throw new Error('未找到 native/overlay/overlay.exe');
      const result = await new Promise((resolve) => {
        let output = '';
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        const proc = spawn(overlayExe, ['--selftest'], {
          cwd: path.dirname(overlayExe),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const timer = setTimeout(() => {
          try { proc.kill(); } catch (_) { /* ignore */ }
          finish({ ok: false, error: '覆盖层自检超时' });
        }, 20000);
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => { output += chunk; });
        proc.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message }); });
        proc.on('exit', () => {
          clearTimeout(timer);
          const line = output.split(/\r?\n/).map((item) => item.trim()).filter((item) => item.startsWith('{')).pop();
          let parsed = null;
          try { parsed = line ? JSON.parse(line) : null; } catch (_) { parsed = null; }
          finish(parsed || { ok: false, error: '覆盖层没有返回结果' });
        });
      });
      meta.nativeOverlay = {
        ok: !!result.ok,
        width: result.width,
        height: result.height,
      };
      if (result.path && fs.existsSync(result.path)) {
        meta.nativeOverlay.bytes = fs.statSync(result.path).size;
        fs.copyFileSync(result.path, path.join(outDir, '05j-native-overlay-export.bmp'));
        try { fs.rmSync(result.path, { force: true }); } catch (_) { /* ignore */ }
      }
      if (!meta.nativeOverlay.ok) meta.errors.push({ step: 'nativeOverlay', error: result.error || '导出失败' });
      log('native overlay', meta.nativeOverlay);
    } catch (err) {
      meta.nativeOverlay = { error: err.message };
      meta.errors.push({ step: 'nativeOverlay', error: err.message });
      log('native overlay failed', { error: err.message });
    }

    const pluginWin = pluginWindows.open(snip, null, { code: '__test', type: 'none', payload: null, from: 'selftest' });
    await wait(1200);
    if (!pluginWin || pluginWin.isDestroyed()) {
      // 截图插件进入后立刻交给原生覆盖层并关闭插件页，这里只记录跳过
      meta.pluginApi = { skipped: '截图插件已交给原生覆盖层，页面自动关闭' };
      log('plugin api skipped', meta.pluginApi);
    } else {
      const apiCheck = await pluginWin.webContents.executeJavaScript(`(() => {
        try {
          const u = window.qidian;
          u.dbStorage.setItem('selftest', { at: Date.now() });
          return {
            hasQidian: !!u,
            globals: { test: typeof window.__test, screenshot: typeof window.screenshot },
            appVersion: u.getAppVersion(),
            appName: u.getAppName(),
            userData: u.getPath('userData'),
            storageRoundTrip: u.dbStorage.getItem('selftest'),
            enterAction: u.getEnterAction(),
            bodyText: document.body.innerText.slice(0, 180)
          };
        } catch (e) { return { error: e.message }; }
      })()`);
      meta.pluginApi = apiCheck;
      log('plugin api', { apiCheck });
    }

    // 截图插件已改为原生覆盖层：页面不再提供 __test 截图 API 时跳过这些旧用例
    const pluginTestApi = (!pluginWin || pluginWin.isDestroyed())
      ? false
      : await pluginWin.webContents.executeJavaScript('!!(window.__test && window.__test.startCapture)').catch(() => false);
    const skipStep = () => {
      const err = new Error('skipped');
      err.skip = true;
      return err;
    };

    // 截图插件：进入全屏截图态 → 拖拽选区 → Enter 复制 → 校验剪贴板
    try {
      if (!pluginTestApi) throw skipStep();
      await pluginWin.webContents.executeJavaScript('window.__test.setKeepOpen(true)');
      launcherWin.hide();
      pluginWin.hide();
      await wait(120);
      const startPromise = pluginWin.webContents.executeJavaScript("window.__test.startCapture('snip')");
      let firstFrame = null;
      for (let i = 0; i < 160; i += 1) {
        if (pluginWin.isVisible()) {
          await wait(20);
          firstFrame = await pluginWin.webContents.capturePage();
          break;
        }
        await wait(10);
      }
      if (firstFrame && !firstFrame.isEmpty()) {
        fs.writeFileSync(path.join(outDir, '05a-first-visible.png'), firstFrame.toPNG());
        meta.firstVisible = { width: firstFrame.getSize().width, height: firstFrame.getSize().height };
      }
      const started = await startPromise;
      await wait(600);
      meta.pluginCaptureStart = { started, state: await pluginWin.webContents.executeJavaScript('window.__test.state()') };
      await captureWindow(pluginWin, '05b-plugin-capture.png');
      const sendInput = (payload) => pluginWin.webContents.sendInputEvent(payload);
      sendInput({ type: 'mouseDown', x: 300, y: 250, button: 'left', clickCount: 1 });
      sendInput({ type: 'mouseMove', x: 800, y: 600, moved: true });
      sendInput({ type: 'mouseUp', x: 800, y: 600, button: 'left', clickCount: 1 });
      await wait(500);
      meta.pluginSelection = await pluginWin.webContents.executeJavaScript('window.__test.state()');
      await captureWindow(pluginWin, '05c-plugin-selection.png');

      // 文字工具：点击选区内应弹出输入框并获得焦点
      await pluginWin.webContents.executeJavaScript("window.__test.setTool('text')");
      sendInput({ type: 'mouseDown', x: 600, y: 400, button: 'left', clickCount: 1 });
      sendInput({ type: 'mouseUp', x: 600, y: 400, button: 'left', clickCount: 1 });
      await wait(350);
      meta.textEditor = await pluginWin.webContents.executeJavaScript(`(() => {
        const box = document.getElementById('textEditor');
        return {
          visible: box && !box.classList.contains('hidden'),
          active: document.activeElement ? document.activeElement.id : '',
          value: document.getElementById('textInput') ? document.getElementById('textInput').value : '',
        };
      })()`);
      await captureWindow(pluginWin, '05d-text-editor.png');
      if (meta.textEditor.visible) {
        await pluginWin.webContents.executeJavaScript(`(() => {
          const input = document.getElementById('textInput');
          input.value = 'Hello 启点';
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        })()`);
        await wait(250);
        meta.textAdded = await pluginWin.webContents.executeJavaScript('window.__test.state()');
        await pluginWin.webContents.executeJavaScript('window.__test.applyPreset([])');
      }
      log('text tool', { editor: meta.textEditor, added: meta.textAdded && meta.textAdded.ops });

      // 箭头标注 → 导出时合成
      await pluginWin.webContents.executeJavaScript("window.__test.setTool('arrow')");
      sendInput({ type: 'mouseDown', x: 360, y: 320, button: 'left', clickCount: 1 });
      sendInput({ type: 'mouseMove', x: 640, y: 500, moved: true });
      sendInput({ type: 'mouseUp', x: 640, y: 500, button: 'left', clickCount: 1 });
      await wait(500);
      meta.pluginOps = await pluginWin.webContents.executeJavaScript('window.__test.state()');
      await captureWindow(pluginWin, '05c2-plugin-annotated.png');

      sendInput({ type: 'keyDown', keyCode: 'Enter' });
      sendInput({ type: 'keyUp', keyCode: 'Enter' });
      await wait(1400);
      meta.pluginAfterCopy = await pluginWin.webContents.executeJavaScript('window.__test.state()');
      const copied = require('electron').clipboard.readImage();
      meta.pluginClipboard = { empty: copied.isEmpty(), size: copied.getSize() };
      if (!copied.isEmpty()) fs.writeFileSync(path.join(outDir, '05f-annotated.png'), copied.toPNG());
      if (!copied.isEmpty()) {
        const captureUrl = copied.toDataURL();
        const captureOcr = await pluginWin.webContents.executeJavaScript(`window.__test.ocrDataURL(${JSON.stringify(captureUrl)})`);
        meta.pluginCaptureOcr = { ok: !!(captureOcr && captureOcr.ok), text: captureOcr && captureOcr.text, ms: captureOcr && captureOcr.ms };
      }
      // 截图过程中打开 OCR，关闭 OCR 结果应连同截图覆盖层一起退出
      await pluginWin.webContents.executeJavaScript("window.__test.startCapture('__test')");
      await wait(1000);
      await pluginWin.webContents.executeJavaScript("window.__test.showOcr({ text: 'test', lines: [], lang: 'test' })");
      await wait(300);
      await pluginWin.webContents.executeJavaScript("document.getElementById('ocrClose').click()");
      await wait(900);
      meta.captureOcrClose = await pluginWin.webContents.executeJavaScript('window.__test.state()');
      log('plugin capture flow', { selection: meta.pluginSelection.selection, clipboard: meta.pluginClipboard, ocrClosedCapture: meta.captureOcrClose.capture === false });
    } catch (err) {
      if (err && err.skip) {
        meta.pluginCapture = { skipped: true };
        log('plugin capture flow skipped', {});
      } else {
        meta.pluginCaptureError = err.message;
        log('plugin capture flow failed', { error: err.message });
      }
    }

    // OCR：优先用插件自带的示例图片
    try {
      if (!pluginTestApi) throw skipStep();
      const sample = path.join(pluginManager.get(snip.id).base, 'ocr-sample.png');
      if (!fs.existsSync(sample)) throw new Error('OCR 示例图片不存在');
      const ocr = await pluginWin.webContents.executeJavaScript(`window.__test.ocrFile(${JSON.stringify(sample)})`);
      meta.pluginOcr = {
        ok: !!(ocr && ocr.ok),
        lang: ocr && ocr.lang,
        text: ocr && ocr.text,
        passes: ocr && ocr.passes,
        variant: ocr && ocr.variant,
        filtered: ocr && ocr.filtered,
        ms: ocr && ocr.ms,
      };
      log('plugin ocr', { lang: ocr && ocr.lang, ms: ocr && ocr.ms, sample: String(ocr && ocr.text || '').slice(0, 60) });
      if (ocr && ocr.ok) {
        const sampleImage = require('electron').nativeImage.createFromPath(sample).toDataURL();
        await pluginWin.webContents.executeJavaScript(`window.__test.showOcr(${JSON.stringify(ocr)}, ${JSON.stringify(sampleImage)})`);
        await wait(500);
        await captureWindow(pluginWin, '05g-plugin-ocr.png');
        await pluginWin.webContents.executeJavaScript("document.getElementById('ocrClose').click()");
      }

      // 小型/低分辨率样本回归（仅开发目录存在时）
      const benchDir = path.join(appRoot, '.scratch', 'ocrbench');
      if (fs.existsSync(benchDir)) {
        meta.ocrBench = [];
        for (const name of ['mixed-small.png', 'cn-small.png', 'en-small.png', 'dark-ui.png', 'two-col.png', 'filetype.png']) {
          const file = path.join(benchDir, name);
          if (!fs.existsSync(file)) continue;
          const result = await pluginWin.webContents.executeJavaScript(`window.__test.ocrFile(${JSON.stringify(file)})`);
          meta.ocrBench.push({ name, text: result && result.text, ms: result && result.ms, passes: result && result.passes, variant: result && result.variant, filtered: result && result.filtered });
        }
        log('ocr benchmark', { count: meta.ocrBench.length });
      }
    } catch (err) {
      if (err && err.skip) {
        meta.pluginOcr = { skipped: true };
        log('plugin ocr skipped', {});
      } else {
        meta.pluginOcrError = err.message;
        log('plugin ocr failed', { error: err.message });
      }
    }

    // 钉图窗口
    try {
      if (!pluginTestApi) throw skipStep();
      const img = require('electron').clipboard.readImage();
      if (!img.isEmpty()) {
        const dataURL = img.toDataURL();
        const pin = await pluginWin.webContents.executeJavaScript(`window.__test.pin(${JSON.stringify(dataURL)}, { x: 180, y: 180, width: 300, height: 200 })`);
        await wait(800);
        const pinWin = require('electron').BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/pin/'));
        if (pinWin) {
          await captureWindow(pinWin, '05e-plugin-pin.png');
          meta.pinToolbarHidden = await pinWin.webContents.executeJavaScript("document.querySelector('.bar') === null");
          const dragBefore = pinWin.getBounds();
          await pinWin.webContents.executeJavaScript(`window.pinAPI.moveTo(${dragBefore.x + 60}, ${dragBefore.y + 40})`);
          await wait(450);
          const dragAfter = pinWin.getBounds();
          meta.pinDrag = {
            before: dragBefore,
            after: dragAfter,
            sizeChanged: dragBefore.width !== dragAfter.width || dragBefore.height !== dragAfter.height,
            moved: dragBefore.x !== dragAfter.x || dragBefore.y !== dragAfter.y,
          };
          const beforeZoom = dragAfter;
          pinWin.webContents.sendInputEvent({ type: 'mouseWheel', x: 150, y: 100, deltaY: -120, deltaX: 0, canScroll: true });
          await wait(350);
          const afterZoom = pinWin.getBounds();
          meta.pinZoom = { before: beforeZoom, after: afterZoom };

          await pinWin.webContents.executeJavaScript('window.pinAPI.ocr()');
          await wait(1800);
          const ocrWin = require('electron').BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/ocr.html'));
          if (ocrWin) {
            await captureWindow(ocrWin, '05h-pin-ocr.png');
            meta.pinOcr = await ocrWin.webContents.executeJavaScript("({ text: document.getElementById('text').value, meta: document.getElementById('meta').textContent })");
            ocrWin.close();
            await wait(500);
            meta.pinOcrClosedPin = pinWin.isDestroyed();
          } else {
            meta.pinOcr = { error: 'OCR 窗口未打开' };
          }

          if (!pinWin.isDestroyed()) {
            await pinWin.webContents.executeJavaScript("document.getElementById('image').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
            await wait(500);
            meta.pinDblClickClosed = pinWin.isDestroyed();
          } else {
            meta.pinDblClickClosed = true;
          }
          meta.pluginPin = { ok: !!(pin && pin.ok), bounds: pin && pin.bounds };
          log('plugin pin', { ...meta.pluginPin, zoom: meta.pinZoom, ocr: meta.pinOcr, dblclick: meta.pinDblClickClosed });
        } else {
          throw new Error('未找到钉图窗口');
        }
      }
    } catch (err) {
      if (err && err.skip) {
        meta.pluginPin = { skipped: true };
        log('plugin pin skipped', {});
      } else {
        meta.pluginPinError = err.message;
        log('plugin pin failed', { error: err.message });
      }
    }

    const uninstallProbe = null;
    void uninstallProbe;
    if (pluginWin && !pluginWin.isDestroyed()) pluginWin.destroy();

    // 真实打开流程：无面板，直接进入截图；Esc 取消后插件窗口自动关闭
    try {
      const directWin = pluginWindows.open(snip, null, { code: 'snip-clip', type: 'none', payload: null, from: 'selftest' });
      meta.pluginVisibleAtOpen = directWin.isVisible();
      await wait(1600);
      if (directWin && !directWin.isDestroyed()) {
        directWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        directWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      }
      await wait(900);
      meta.pluginAutoClose = !!(directWin && (directWin.isDestroyed() || !directWin.isVisible()));
      meta.pluginHiddenAfterCancel = meta.pluginAutoClose;
      log('plugin auto close', { hidden: meta.pluginAutoClose, visibleAtOpen: meta.pluginVisibleAtOpen });
    } catch (err) {
      meta.pluginAutoCloseError = err.message;
      log('plugin auto close failed', { error: err.message });
    }

    // 隐藏复用后第二次截图：验证状态已复位、窗口无需重新加载
    try {
      const startedAt = Date.now();
      const secondWin = pluginWindows.open(snip, null, { code: 'snip-clip', type: 'none', payload: null, from: 'selftest' });
      let visible = false;
      for (let i = 0; i < 160; i += 1) {
        if (secondWin && !secondWin.isDestroyed() && secondWin.isVisible()) { visible = true; break; }
        await wait(10);
      }
      meta.pluginSecondCapture = {
        visible,
        ms: Date.now() - startedAt,
        bounds: secondWin && !secondWin.isDestroyed() ? secondWin.getBounds() : null,
      };
      if (secondWin && !secondWin.isDestroyed()) {
        secondWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        secondWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      }
      await wait(900);
      meta.pluginSecondHidden = !!(secondWin && (secondWin.isDestroyed() || !secondWin.isVisible()));
      log('plugin second capture', meta.pluginSecondCapture);
    } catch (err) {
      meta.pluginSecondCaptureError = err.message;
      log('plugin second capture failed', { error: err.message });
    }

    // 可选插件安装/卸载回归
    const optional = pluginManager.optionalList();
    meta.optionalPlugins = optional.map((p) => ({ id: p.id, name: p.name, installed: p.installed }));
    const target = optional.find((p) => p.id === 'textkit' && !p.installed) || optional.find((p) => !p.installed);
    if (target) {
      await pluginManager.install(target.source, { force: true });
      const installed = pluginManager.get(target.id);
      meta.installTest = { id: target.id, installed: !!installed, features: installed ? installed.features.length : 0 };
      log('install optional', meta.installTest);
      await new Promise((r) => setTimeout(r, 300));
      if (launcherWin && !launcherWin.isDestroyed()) {
        launcherWin.webContents.executeJavaScript("window.__test && window.__test.refresh()").catch(() => {});
        await wait(500);
        await captureWindow(launcherWin, '06-market-installed.png');
      }
      if (installed) {
        const feature = installed.features.find((f) => f.code === 'json') || installed.features[0];
        const testWin = pluginWindows.open(installed, feature, { code: feature.code, type: 'text', payload: '{"hello":"qidian","plugins":[1,2,3]}', from: 'selftest' });
        await wait(1200);
        await captureWindow(testWin, '07-plugin-textkit.png');
        meta.textkitOutput = await testWin.webContents.executeJavaScript("document.getElementById('output').value");
        testWin.destroy();
        log('textkit output', { sample: String(meta.textkitOutput || '').slice(0, 80) });
      }
      pluginManager.uninstall(target.id);
      log('uninstall optional', { id: target.id });

      // .upx / .asar 安装格式回归
      try {
        const AdmZip = require('adm-zip');
        const entry = pluginManager.optionalList().find((p) => p.id === 'textkit');
        if (!entry) throw new Error('未找到 textkit 示例插件');
        const upxPath = path.join(outDir, 'textkit-test.upx');
        const zip = new AdmZip();
        zip.addLocalFolder(entry.source);
        zip.writeZip(upxPath);
        const upxPlugin = await pluginManager.install(upxPath, { force: true });
        meta.upxInstall = { id: upxPlugin.id, name: upxPlugin.name };
        log('upx install', meta.upxInstall);
        pluginManager.uninstall(upxPlugin.id);
      } catch (err) {
        meta.upxInstall = { error: err.message };
        log('upx install failed', { error: err.message });
      }
      try {
        const asarLib = require('@electron/asar');
        const entry = pluginManager.optionalList().find((p) => p.id === 'sysbox');
        if (!entry) throw new Error('未找到 sysbox 示例插件');
        const asarPath = path.join(outDir, 'sysbox-test.asar');
        await asarLib.createPackage(entry.source, asarPath);
        const asarPlugin = await pluginManager.install(asarPath, { force: true });
        meta.asarInstall = { id: asarPlugin.id, name: asarPlugin.name, packaged: asarPlugin.packaged };
        log('asar install', meta.asarInstall);
        pluginManager.uninstall(asarPlugin.id);
      } catch (err) {
        meta.asarInstall = { error: err.message };
        log('asar install failed', { error: err.message });
      }
    }

    // 内置全屏截图
    const full = await capture.captureFull({ hideWindow: () => launcherWin.hide() });
    meta.fullCapture = full ? { width: full.width, height: full.height, bytes: String(full.dataURL || '').length } : null;
    log('full capture', meta.fullCapture || {});

    // 内置选区截图：模拟拖拽 → 截图 → Esc 取消
    launcherWin.hide();
    const shotPromise = capture.capture({ hideWindow: () => launcherWin.hide() });
    await wait(1100);
    if (capture.active && capture.active.win && !capture.active.win.isDestroyed()) {
      const overlayWin = capture.active.win;
      await captureWindow(overlayWin, '08-overlay-empty.png');
      const send = (event) => overlayWin.webContents.sendInputEvent(event);
      send({ type: 'mouseDown', x: 320, y: 260, button: 'left', clickCount: 1 });
      send({ type: 'mouseMove', x: 820, y: 560, moved: true });
      send({ type: 'mouseUp', x: 820, y: 560, button: 'left', clickCount: 1 });
      await wait(500);
      await captureWindow(overlayWin, '09-overlay-selection.png');
      send({ type: 'keyDown', keyCode: 'Enter' });
      send({ type: 'keyUp', keyCode: 'Enter' });
    }
    const shot = await Promise.race([shotPromise, wait(3000).then(() => null)]);
    meta.selectionCapture = shot ? { width: shot.width, height: shot.height, bytes: String(shot.dataURL || '').length } : null;
    meta.captureCanceled = shot === null;
    log('selection capture', meta.selectionCapture || { canceled: true });
    if (capture.active && capture.active.win && !capture.active.win.isDestroyed()) {
      try { capture.active.finish(null); } catch (_) { /* ignore */ }
    }
    try {
      const clip = require('electron').clipboard.readImage();
      meta.clipboardAfterCapture = { empty: clip.isEmpty(), size: clip.getSize() };
    } catch (_) { /* ignore */ }
    if (launcherWin && !launcherWin.isDestroyed()) {
      launcherWin.show();
      launcherWin.focus();
      await wait(300);
    }

    // 内置截图能力只验证抓屏，不弹出选区窗口
    meta.screenSource = await (async () => {
      const { desktopCapturer, screen } = require('electron');
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) },
      });
      const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
      return source ? { name: source.name, size: source.thumbnail.getSize(), display: display.id } : null;
    })();

    meta.appCount = appIndex.items.length;
    meta.appInfo = appInfo;
    meta.plugins = pluginManager.plugins.map((p) => ({ id: p.id, name: p.name, enabled: p.enabled, features: p.features.length }));
    meta.status = 'ok';
  } catch (err) {
    console.error('[selftest] 失败:', err);
    meta.status = 'failed';
    meta.errors.push(err && err.stack ? err.stack : String(err));
  } finally {
    try {
      require('electron').clipboard.writeText('启点 自检完成');
    } catch (_) { /* ignore */ }
    // 清理测试时残留的进程内窗口，避免 portable 版自检退出后留下实例
    try {
      const keep = new Set();
      const { BrowserWindow } = require('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        if (win === launcherWin) keep.add(win.id);
        else if (!win.isDestroyed()) win.destroy();
      }
      void keep;
    } catch (_) { /* ignore */ }
    try {
      fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    } catch (_) { /* ignore */ }
    setTimeout(() => {
      try { app.exit(meta.status === 'ok' ? 0 : 1); } catch (_) { process.exit(1); }
    }, 300);
  }
}

module.exports = { runSelfTest };


