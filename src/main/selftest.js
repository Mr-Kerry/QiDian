'use strict';

const fs = require('fs');
let rawFs = fs;
try { rawFs = require('original-fs'); } catch (_) { rawFs = fs; }
const path = require('path');
const { spawn } = require('child_process');
const { BrowserWindow, desktopCapturer, globalShortcut, nativeImage, screen } = require('electron');
const { seedPluginsDir } = require('./paths');
const { pluginPath } = require('./plugin-manager');
const { calculate } = require('./ipc');

/**
 * 无交互端到端自检：
 * - 在隔离的 --self-test 插件目录中运行，绝不污染仓库 plugins/
 * - 任一核心检查失败均记录到 meta.errors 并返回非零退出码
 * - 截图检查关闭系统剪贴板写入，绝不覆盖用户剪贴板
 */
async function runSelfTest(ctx) {
  const {
    app,
    showLauncher,
    launcherWin,
    pluginManager,
    pluginWindows,
    appIndex,
    capture,
    captureHost,
    featureHotkeys,
    updater,
    appRoot,
  } = ctx;

  const outDir = app.isPackaged
    ? path.join(app.getPath('temp'), 'qidian-selftest')
    : path.join(appRoot, '.scratch', 'selftest');
  fs.mkdirSync(outDir, { recursive: true });

  const meta = { startedAt: new Date().toISOString(), status: 'running', steps: [], errors: [], screenshots: [] };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const log = (step, extra = {}) => {
    meta.steps.push({ step, at: new Date().toISOString(), ...extra });
    console.log(`[selftest] ${step}`, extra.error || '');
  };

  const fail = (step, error) => {
    const msg = error && error.message ? error.message : String(error || '未知错误');
    meta.errors.push({ step, error: msg });
    log(`${step} FAILED`, { error: msg });
  };

  const assertCheck = (step, cond, message) => {
    if (!cond) fail(step, message);
    return !!cond;
  };

  const captureWindow = async (win, name) => {
    if (!win || win.isDestroyed()) throw new Error(`窗口不存在: ${name}`);
    const image = await win.webContents.capturePage();
    const file = path.join(outDir, name);
    fs.writeFileSync(file, image.toPNG());
    meta.screenshots.push({ file: name, width: image.getSize().width, height: image.getSize().height });
    log(`capture ${name}`);
  };

  const tempArtifacts = [];

  try {
    // 0) 确保隔离的 --self-test 插件目录包含内置截图插件副本
    const seed = seedPluginsDir();
    if (seed && fs.existsSync(seed)) {
      pluginManager.ensureDir();
      for (const entry of fs.readdirSync(seed, { withFileTypes: true })) {
        const src = path.join(seed, entry.name);
        const dest = path.join(pluginManager.dir, entry.name);
        if (!fs.existsSync(dest)) {
          fs.cpSync(src, dest, { recursive: true });
        }
      }
      pluginManager.scan();
      if (featureHotkeys) featureHotkeys.registerAll();
    }

    // 1) 启动器与基础搜索
    showLauncher();
    launcherWin.show();
    launcherWin.focus();
    await wait(1000);
    if (launcherWin.webContents.isLoading()) {
      await new Promise((resolve) => launcherWin.webContents.once('did-finish-load', resolve));
      await wait(500);
    }
    try { await appIndex.refresh(); } catch (err) { fail('appIndex.refresh', err); }
    await wait(300);
    await captureWindow(launcherWin, '01-launcher-empty.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('snip')");
    await wait(450);
    meta.snipSearch = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      return item ? { title: item.querySelector('.item-title').textContent, sub: item.querySelector('.item-sub').textContent } : null;
    })()`);
    assertCheck('snipSearch', !!(meta.snipSearch && meta.snipSearch.title), '搜索 snip 未命中截图插件');
    await captureWindow(launcherWin, '02-launcher-search.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('jt')");
    await wait(400);
    meta.pluginPinyin = await launcherWin.webContents.executeJavaScript(`(() => {
      const item = document.querySelector('.item');
      return item ? { title: item.querySelector('.item-title').textContent, sub: item.querySelector('.item-sub').textContent } : null;
    })()`);
    assertCheck('pluginPinyin', !!(meta.pluginPinyin && meta.pluginPinyin.title), '拼音 jt 未命中截图插件');
    log('plugin pinyin search', meta.pluginPinyin || {});

    // 2) 计算器（含正数和一元负号表达式）
    const calcCases = [
      { expr: '1+2*3', expected: '7' },
      { expr: '-5', expected: '-5' },
      { expr: '-(2+3)', expected: '-5' },
    ];
    meta.calculator = [];
    for (const tc of calcCases) {
      await launcherWin.webContents.executeJavaScript(`window.__test && window.__test.setQuery(${JSON.stringify(tc.expr)})`);
      await wait(350);
      const got = await launcherWin.webContents.executeJavaScript(`(() => {
        const item = document.querySelector('.item');
        return item ? { title: item.querySelector('.item-title').textContent, sub: item.querySelector('.item-sub').textContent } : null;
      })()`);
      meta.calculator.push({ expr: tc.expr, expected: tc.expected, got });
      assertCheck(`calc:${tc.expr}`, got && got.title === tc.expected, `期望 ${tc.expected}，实际 ${got ? got.title : 'null'}`);
    }
    assertCheck('calc:unit', calculate('1+-2') === -1 && calculate('-(2+3)') === -5 && calculate('-5') === -5, 'calculate() 负号计算回归失败');
    log('calculator check', { count: meta.calculator.length });

    // 3) 市场与设置页（校验截图自动保存目录/模板/标注快捷键设置项存在）
    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setQuery('')");
    await wait(150);
    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('market')");
    await wait(700);
    await captureWindow(launcherWin, '03-market.png');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('settings')");
    await wait(500);
    meta.settingsFields = await launcherWin.webContents.executeJavaScript(`({
      hotkey: !!document.getElementById('setHotkey'),
      autoSave: !!document.getElementById('setAutoSave'),
      autoSaveDir: !!document.getElementById('setAutoSaveDir'),
      autoSaveTemplate: !!document.getElementById('setAutoSaveTemplate'),
      toolKeys: !!document.getElementById('setToolKeys'),
      toolKeysValue: document.getElementById('setToolKeys') ? document.getElementById('setToolKeys').value : '',
    })`);
    assertCheck(
      'settingsFields',
      meta.settingsFields.hotkey && meta.settingsFields.autoSave && meta.settingsFields.autoSaveDir &&
        meta.settingsFields.autoSaveTemplate && meta.settingsFields.toolKeys &&
        meta.settingsFields.toolKeysValue === 'VROLAPHTMBEN',
      `设置页控件或默认快捷键异常: ${JSON.stringify(meta.settingsFields)}`,
    );
    await captureWindow(launcherWin, '04-settings.png');

    // 4) 插件功能快捷键：设置 / 真实双功能冲突 / UI 录制 / 清除
    let tempTextkitForHotkey = false;
    try {
      if (!featureHotkeys) throw new Error('快捷键管理器不存在');
      if (!pluginManager.get('textkit')) {
        const tk = pluginManager.optionalList().find((p) => p.id === 'textkit');
        if (tk) {
          await pluginManager.install(tk.source, { force: true });
          featureHotkeys.registerAll();
          tempTextkitForHotkey = true;
        }
      }
      const list = featureHotkeys.list();
      meta.hotkeyFeatures = list.items.map((item) => ({ key: item.key, title: item.title, accelerator: item.accelerator }));
      assertCheck('hotkeyFeatures', list.items.length >= 2, `可用功能不足 2 个: ${list.items.length}`);

      const firstKey = list.items.find((i) => i.key === 'screenshot:snip')?.key || list.items[0].key;
      const secondKey = list.items.find((i) => i.key !== firstKey)?.key;
      const accelerator = 'Ctrl+Alt+F10';
      const setResult = featureHotkeys.set(firstKey, accelerator);
      meta.hotkeySet = setResult;
      meta.hotkeyRegistered = globalShortcut.isRegistered(accelerator);
      assertCheck('hotkeySet', !!(setResult && setResult.ok && meta.hotkeyRegistered), `快捷键注册失败: ${JSON.stringify(setResult)}`);

      if (secondKey) {
        meta.hotkeyConflict = featureHotkeys.set(secondKey, accelerator);
        assertCheck(
          'hotkeyConflict',
          meta.hotkeyConflict && meta.hotkeyConflict.ok === false,
          `冲突快捷键未被拦截: ${JSON.stringify(meta.hotkeyConflict)}`,
        );
      }

      // 切换到「快捷键」子页再截屏并测试 UI 录制
      await launcherWin.webContents.executeJavaScript("window.__test && window.__test.refresh()");
      await wait(250);
      await launcherWin.webContents.executeJavaScript("const btn = document.querySelector('[data-settings-section=\"hotkeys\"]'); if (btn) btn.click();");
      await wait(300);
      await captureWindow(launcherWin, '04b-hotkeys.png');

      featureHotkeys.clear(firstKey);
      if (secondKey) featureHotkeys.clear(secondKey);

      await launcherWin.webContents.executeJavaScript("window.__test && window.__test.refresh()");
      await wait(250);
      const clickedRecord = await launcherWin.webContents.executeJavaScript(`(() => {
        const btn = document.querySelector('[data-action="record-hotkey"]');
        if (!btn) return '';
        btn.click();
        return btn.dataset.key || '';
      })()`);
      assertCheck('hotkeyUiRecordBtn', !!clickedRecord, '快捷键录制按钮不存在');
      if (clickedRecord) {
        await wait(150);
        launcherWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F11', modifiers: ['control', 'alt'] });
        launcherWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F11', modifiers: ['control', 'alt'] });
        await wait(600);
        meta.hotkeyUiSet = featureHotkeys.list().items.find((item) => item.key === clickedRecord);
        assertCheck(
          'hotkeyUiRecord',
          !!(meta.hotkeyUiSet && meta.hotkeyUiSet.accelerator),
          `UI 录制快捷键未生效: ${JSON.stringify(meta.hotkeyUiSet)}`,
        );
        featureHotkeys.clear(clickedRecord);
      }
      log('plugin hotkeys', { registered: meta.hotkeyRegistered, conflict: meta.hotkeyConflict && meta.hotkeyConflict.error });
    } catch (err) {
      fail('pluginHotkeys', err);
    } finally {
      if (tempTextkitForHotkey && pluginManager.get('textkit')) {
        try { pluginManager.uninstall('textkit'); } catch (_) { /* ignore */ }
      }
    }

    // 5) 托盘视图切换验证
    try {
      showLauncher({ view: 'settings' });
      await wait(700);
      meta.traySettings = {
        height: launcherWin.getBounds().height,
        title: await launcherWin.webContents.executeJavaScript("document.querySelector('.view-title') ? document.querySelector('.view-title').textContent : ''"),
        cards: await launcherWin.webContents.executeJavaScript("document.querySelectorAll('.settings-card').length"),
      };
      assertCheck('traySettings', meta.traySettings.title === '设置' && meta.traySettings.cards > 0, `设置页状态异常: ${JSON.stringify(meta.traySettings)}`);
      await captureWindow(launcherWin, '04c-tray-settings.png');

      showLauncher({ view: 'market' });
      await wait(700);
      meta.trayMarket = {
        height: launcherWin.getBounds().height,
        title: await launcherWin.webContents.executeJavaScript("document.querySelector('.view-title') ? document.querySelector('.view-title').textContent : ''"),
        rows: await launcherWin.webContents.executeJavaScript("document.querySelectorAll('.plugin-row').length"),
      };
      assertCheck('trayMarket', meta.trayMarket.title === '插件管理' && meta.trayMarket.rows > 0, `市场页状态异常: ${JSON.stringify(meta.trayMarket)}`);
      await captureWindow(launcherWin, '04d-tray-market.png');
      log('tray views', { settings: meta.traySettings, market: meta.trayMarket });
    } catch (err) {
      fail('trayViews', err);
    }

    // 6) 安全门禁回归：路径穿越拦截 + 更新器 HTTPS/SHA256 强制校验
    try {
      let traversalBlocked = false;
      try { pluginPath(pluginManager.dir, '../outside.js'); } catch (_) { traversalBlocked = true; }
      assertCheck('sec:pluginPathTraversal', traversalBlocked, 'pluginPath 未拦截路径穿越');

      if (updater) {
        let httpBlocked = false;
        const prevFeed = updater.feed();
        try {
          updater.setFeed('http://example.com/updates');
          const res = await updater.check({ silent: true });
          httpBlocked = !!(res && res.ok === false && /HTTPS/i.test(String(res.error || '')));
        } finally {
          updater.setFeed(prevFeed);
        }
        assertCheck('sec:updaterHttps', httpBlocked, 'Updater 未拦截 HTTP 更新地址');

        let shaBlocked = false;
        try {
          await updater.download({ latest: '9.9.9', url: 'https://example.com/a.exe', sha256: '' });
        } catch (err) {
          shaBlocked = /SHA256/i.test(err.message);
        }
        assertCheck('sec:updaterSha256', shaBlocked, 'Updater 未强制校验 SHA256');

        for (const badVer of ['../evil', '01.2.3', '1.2.3-alpha..1', '1.2.3-01']) {
          let blocked = false;
          try {
            await updater.download({ latest: badVer, url: 'https://example.com/a.exe', sha256: 'a'.repeat(64) });
          } catch (err) {
            blocked = /版本/.test(err.message);
          }
          assertCheck(`sec:updaterVersion:${badVer}`, blocked, `Updater 未拦截非法版本号 ${badVer}`);
        }
        let validMetaReachedUrl = false;
        try {
          await updater.download({ latest: '1.2.3-beta.1+build.5', url: 'http://example.com/a.exe', sha256: 'a'.repeat(64) });
        } catch (err) {
          validMetaReachedUrl = /HTTPS/i.test(err.message);
        }
        assertCheck('sec:updaterSemverPreBuild', validMetaReachedUrl, 'Updater 误拒了合法 SemVer 1.2.3-beta.1+build.5');
      }
      log('security checks', { ok: true });
    } catch (err) {
      fail('securityChecks', err);
    }

    // 7) 原生组件自检：overlay.exe --selftest + applist.exe
    const runNativeJson = (exePath, args = [], timeoutMs = 20000) => new Promise((resolve) => {
      let output = '';
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
      const proc = spawn(exePath, args, {
        cwd: path.dirname(exePath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) { /* ignore */ }
        finish({ ok: false, error: `${path.basename(exePath)} 超时` });
      }, timeoutMs);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => { output += chunk; });
      proc.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message }); });
      proc.on('exit', () => {
        clearTimeout(timer);
        const line = output.split(/\r?\n/).map((item) => item.trim()).filter((item) => item.startsWith('{')).pop();
        let parsed = null;
        try { parsed = line ? JSON.parse(line) : null; } catch (_) { parsed = null; }
        finish(parsed || { ok: false, error: `${path.basename(exePath)} 没有返回合法 JSON` });
      });
    });

    try {
      const overlayExe = app.isPackaged
        ? path.join(process.resourcesPath, 'native', 'overlay.exe')
        : path.join(appRoot, 'native', 'overlay', 'overlay.exe');
      if (!fs.existsSync(overlayExe)) throw new Error('未找到 overlay.exe');
      const result = await runNativeJson(overlayExe, ['--selftest']);
      meta.nativeOverlay = { ok: !!result.ok, check: result.check !== false, width: result.width, height: result.height };
      if (result.path && fs.existsSync(result.path)) {
        meta.nativeOverlay.bytes = fs.statSync(result.path).size;
        fs.copyFileSync(result.path, path.join(outDir, '05j-native-overlay-export.bmp'));
        try { fs.rmSync(result.path, { force: true }); } catch (_) { /* ignore */ }
      }
      assertCheck('nativeOverlay', meta.nativeOverlay.ok && meta.nativeOverlay.check && meta.nativeOverlay.width > 0, result.error || 'overlay --selftest 失败');
      log('native overlay', meta.nativeOverlay);
    } catch (err) {
      fail('nativeOverlay', err);
    }

    try {
      const applistExe = app.isPackaged
        ? path.join(process.resourcesPath, 'native', 'applist.exe')
        : path.join(appRoot, 'native', 'applist', 'applist.exe');
      if (!fs.existsSync(applistExe)) throw new Error('未找到 applist.exe');
      const result = await runNativeJson(applistExe, []);
      meta.nativeApplist = { ok: !!result.ok, count: Array.isArray(result.items) ? result.items.length : 0 };
      assertCheck('nativeApplist', meta.nativeApplist.ok && meta.nativeApplist.count > 0, result.error || 'applist 返回为空');
      log('native applist', meta.nativeApplist);
    } catch (err) {
      fail('nativeApplist', err);
    }

    // 8) 离线 RapidOCR + 现代 OCR 窗口回归（/renderer/ocr/index.html）
    try {
      const snip = pluginManager.get('screenshot');
      const sample = snip ? path.join(snip.base, 'ocr-sample.png') : '';
      if (captureHost && sample && fs.existsSync(sample)) {
        const ocrRes = await captureHost.ocrFile(sample);
        meta.rapidOcr = {
          ok: !!(ocrRes && ocrRes.ok),
          textLen: String((ocrRes && ocrRes.text) || '').trim().length,
          lines: Array.isArray(ocrRes && ocrRes.lines) ? ocrRes.lines.length : 0,
          ms: ocrRes && ocrRes.ms,
        };
        assertCheck('rapidOcr', meta.rapidOcr.ok && meta.rapidOcr.textLen > 0, 'RapidOCR 未识别出示例图片文字');

        const sampleUrl = nativeImage.createFromPath(sample).toDataURL();
        captureHost.showOcrWebWindow(sampleUrl, ocrRes.text, ocrRes.lines, { ms: ocrRes.ms });
        await wait(900);
        const ocrWin = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes('/renderer/ocr/index.html'));
        assertCheck('ocrWindow', !!ocrWin, 'OCR 结果窗口 (/renderer/ocr/index.html) 未打开');
        if (ocrWin) {
          await captureWindow(ocrWin, '05g-ocr-window.png');
          meta.ocrWindow = await ocrWin.webContents.executeJavaScript(`({
            valueLen: (document.getElementById('result')?.value || '').trim().length,
            hasTablist: !!document.querySelector('[role="tablist"]'),
          })`);
          assertCheck('ocrWindowContent', meta.ocrWindow.valueLen > 0 && meta.ocrWindow.hasTablist, `OCR 窗口状态异常: ${JSON.stringify(meta.ocrWindow)}`);
          // 回归 P1-1：推送 captureLoading 时若当前未处于 capture 态，不得覆盖已有结果或卡在 loading
          ocrWin.webContents.send('ocr:data', { dataURL: sampleUrl, text: '', lines: [], loading: true, ms: 0, error: '', captureLoading: true });
          await wait(150);
          const afterStaleLoading = await ocrWin.webContents.executeJavaScript(`({
            loadingHidden: document.getElementById('loadingOverlay').hidden,
            valueLen: (document.getElementById('result')?.value || '').trim().length,
          })`);
          assertCheck('ocrStaleCaptureLoading', afterStaleLoading.loadingHidden && afterStaleLoading.valueLen > 0, `过期 captureLoading 破坏了 OCR 状态: ${JSON.stringify(afterStaleLoading)}`);
          ocrWin.close();
          await wait(300);
        }
        log('rapid ocr & window', meta.rapidOcr);
      } else {
        log('rapid ocr skipped', { hasHost: !!captureHost, sampleExists: !!(sample && fs.existsSync(sample)) });
      }
    } catch (err) {
      fail('rapidOcr', err);
    }

    // 9) 可选插件目录 / .upx / .asar 安装与卸载回归
    const optional = pluginManager.optionalList();
    meta.optionalPlugins = optional.map((p) => ({ id: p.id, name: p.name, installed: p.installed }));
    const target = optional.find((p) => p.id === 'textkit' && !p.installed) || optional.find((p) => !p.installed);
    assertCheck('optionalTarget', !!target, '没有可用的未安装可选插件进行安装回归');
    if (target) {
      try {
        await pluginManager.install(target.source, { force: true });
        const installed = pluginManager.get(target.id);
        meta.installTest = { id: target.id, installed: !!installed, features: installed ? installed.features.length : 0 };
        assertCheck('installOptional', !!installed, `安装可选插件 ${target.id} 失败`);
        log('install optional', meta.installTest);

        if (installed) {
          const feature = installed.features.find((f) => f.code === 'json') || installed.features[0];
          const testWin = pluginWindows.open(installed, feature, {
            code: feature.code,
            type: 'text',
            payload: '{"hello":"qidian","plugins":[1,2,3]}',
            from: 'selftest',
          });
          await wait(1100);
          await captureWindow(testWin, '07-plugin-textkit.png');
          meta.textkitOutput = await testWin.webContents.executeJavaScript("document.getElementById('output').value");
          assertCheck('textkitOutput', String(meta.textkitOutput || '').includes('"hello": "qidian"'), 'textkit 未正确格式化 JSON');
          testWin.destroy();
          log('textkit output', { ok: true });
        }
        pluginManager.uninstall(target.id);
        assertCheck('uninstallOptional', !pluginManager.get(target.id), `卸载可选插件 ${target.id} 失败`);
      } catch (err) {
        fail('optionalInstallFlow', err);
      }

      try {
        const AdmZip = require('adm-zip');
        const entry = pluginManager.optionalList().find((p) => p.id === 'textkit');
        if (!entry) throw new Error('未找到 textkit 示例插件');
        const upxPath = path.join(outDir, 'textkit-test.upx');
        tempArtifacts.push(upxPath);
        const zip = new AdmZip();
        zip.addLocalFolder(entry.source);
        zip.writeZip(upxPath);
        const upxPlugin = await pluginManager.install(upxPath, { force: true });
        meta.upxInstall = { id: upxPlugin.id, name: upxPlugin.name };
        assertCheck('upxInstall', !!(upxPlugin && upxPlugin.id === 'textkit'), '.upx 安装失败');
        pluginManager.uninstall(upxPlugin.id);
        log('upx install', meta.upxInstall);
      } catch (err) {
        fail('upxInstall', err);
      }

      try {
        const asarLib = require('@electron/asar');
        const entry = pluginManager.optionalList().find((p) => p.id === 'sysbox');
        if (!entry) throw new Error('未找到 sysbox 示例插件');
        const asarPath = path.join(outDir, 'sysbox-test.asar');
        tempArtifacts.push(asarPath);
        await asarLib.createPackage(entry.source, asarPath);
        const asarPlugin = await pluginManager.install(asarPath, { force: true });
        meta.asarInstall = { id: asarPlugin.id, name: asarPlugin.name, packaged: asarPlugin.packaged };
        assertCheck('asarInstall', !!(asarPlugin && asarPlugin.id === 'sysbox'), '.asar 安装失败');
        pluginManager.uninstall(asarPlugin.id);
        log('asar install', meta.asarInstall);
      } catch (err) {
        fail('asarInstall', err);
      }
    }

    // 10) 内置全屏截图与兜底选区截图（关闭系统剪贴板写入，避免污染用户剪贴板）
    const full = await capture.captureFull({ hideWindow: () => launcherWin.hide(), writeClipboard: false });
    meta.fullCapture = full ? { width: full.width, height: full.height, bytes: String(full.dataURL || '').length } : null;
    assertCheck('fullCapture', !!(full && full.width > 0 && full.height > 0), '内置全屏截图失败');
    log('full capture', meta.fullCapture || {});

    launcherWin.hide();
    const shotPromise = capture.capture({ hideWindow: () => launcherWin.hide(), writeClipboard: false });
    let overlayWin = null;
    for (let i = 0; i < 80; i += 1) {
      const candidate = capture.active && capture.active.win;
      if (candidate && !candidate.isDestroyed() && candidate.isVisible()) {
        const ready = await candidate.webContents.executeJavaScript('document.getElementById("canvas")?.width > 0').catch(() => false);
        if (ready) {
          overlayWin = candidate;
          break;
        }
      }
      await wait(50);
    }
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.focus();
      await wait(150);
      await captureWindow(overlayWin, '08-overlay-empty.png');
      const send = (event) => overlayWin.webContents.sendInputEvent(event);
      send({ type: 'mouseDown', x: 320, y: 260, button: 'left', clickCount: 1 });
      send({ type: 'mouseMove', x: 820, y: 560, moved: true });
      send({ type: 'mouseUp', x: 820, y: 560, button: 'left', clickCount: 1 });
      await wait(450);
      await captureWindow(overlayWin, '09-overlay-selection.png');
      send({ type: 'keyDown', keyCode: 'Enter' });
      send({ type: 'keyUp', keyCode: 'Enter' });
    }
    const shot = await Promise.race([shotPromise, wait(3000).then(() => null)]);
    meta.selectionCapture = shot ? { width: shot.width, height: shot.height, bytes: String(shot.dataURL || '').length } : null;
    assertCheck('selectionCapture', !!(shot && shot.width > 0 && shot.height > 0), '兜底选区截图未返回有效图片');
    log('selection capture', meta.selectionCapture || { canceled: true });
    if (capture.active && capture.active.win && !capture.active.win.isDestroyed()) {
      try { capture.active.finish(null); } catch (_) { /* ignore */ }
    }

    // 11) 屏幕采集源校验
    meta.screenSource = await (async () => {
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) },
      });
      const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
      return source ? { name: source.name, size: source.thumbnail.getSize(), display: display.id } : null;
    })();
    assertCheck('screenSource', !!(meta.screenSource && meta.screenSource.size.width > 0), '屏幕采集源为空');

    await launcherWin.webContents.executeJavaScript("window.__test && window.__test.setView('search')");
    await wait(250);
    meta.appCount = appIndex.items.length;
    meta.plugins = pluginManager.plugins.map((p) => ({ id: p.id, name: p.name, enabled: p.enabled, features: p.features.length }));
    meta.status = meta.errors.length === 0 ? 'ok' : 'failed';
  } catch (err) {
    console.error('[selftest] 失败:', err);
    fail('uncaught', err && err.stack ? err.stack : String(err));
    meta.status = 'failed';
  } finally {
    // 清理自检临时打包文件（.asar 需通过 original-fs 绕开 Electron asar 虚拟文件系统）
    for (const file of tempArtifacts) {
      try { rawFs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
    }
    // 清理测试时残留的进程内窗口
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win !== launcherWin && !win.isDestroyed()) win.destroy();
      }
    } catch (_) { /* ignore */ }
    try {
      if (captureHost) captureHost.closeRapidOcr();
    } catch (_) { /* ignore */ }
    meta.finishedAt = new Date().toISOString();
    try {
      fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    } catch (_) { /* ignore */ }
    setTimeout(() => {
      try { app.exit(meta.status === 'ok' ? 0 : 1); } catch (_) { process.exit(1); }
    }, 300);
  }
}

module.exports = { runSelfTest };
