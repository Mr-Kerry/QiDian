# 启点源码在 Win10 上开发 / 打包说明

## 环境要求

- Windows 10 22H2 x64（当前问题反馈环境 19045）
- Node.js 18+（建议 Node 20/22）
- 只改 JS/CSS/HTML：不需要 Visual Studio
- 需要重新编译 `native/` 下的 C++：安装 Visual Studio 2022 Build Tools，勾选「使用 C++ 的桌面开发」（MSVC v143 + Windows SDK）

## 首次安装依赖

```powershell
cd <解压后的项目目录>
npm install
```

国内网络下载 Electron 慢时：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
npm install
```

## 开发运行

```powershell
npm start
```

默认 `Alt+Space` 唤出启动器。新配置默认 `F1` 截图（`screenshot:snip`）。

注意：如果终端里设置了 `ELECTRON_RUN_AS_NODE=1`，Electron 会被当成 Node 运行并报 `bad option`，先执行：

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
```

## 修改并重新编译 overlay（截图核心）

修改 `native/overlay/overlay.cpp` 后：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-native.ps1 overlay
```

只编译其它原生组件：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-native.ps1 applist
# 不带参数会编译全部原生组件
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-native.ps1
```

`npm start` / `dist\win-unpacked` 使用的 overlay 是 `native\overlay\overlay.exe` 或 `resources\native\overlay.exe`，两者在打包时会同步。

Win10 悬停识别调试：启动 overlay 前设置环境变量，日志在 `%TEMP%\qidian-overlay-debug.log`：

```powershell
$env:QIDIAN_OVERLAY_DEBUG = "1"
Start-Process ".\native\overlay\overlay.exe"
```

重点看 `PROBEWIN`、`AXWAKE`、`ACCDEEP`、`PROBETIME` 行：

- 应该有 `ACCDEEP`（拿到比窗口更细的元素矩形）；
- 只有 `PROBEWIN` / 窗口级矩形说明 MSAA 树没有拿到子元素；
- `PROBETIME` 应该在几毫秒到几百毫秒（首次唤醒 Chromium 树可能较慢）。

## 打包

```powershell
npm run pack     # 只生成 dist\win-unpacked（最快，适合本机调试）
npm run build    # 同时生成 Setup、portable、win-unpacked
```

产物：

- `dist\QiDian-Setup-1.0.0.exe`
- `dist\QiDian-1.0.0-portable.exe`
- `dist\win-unpacked\`

JS/HTML/CSS 修改后必须重新打包；只替换 `overlay.exe` 只对 overlay 自身的改动有效。安装目录（例如 `%ProgramFiles%\QiDian`）要与新包完全同步，且先退出正在运行的启点。`QiDian.exe` 和 `resources\app.asar` 需要配套替换（electron-builder 会更新 exe 内的 asar 完整性信息）。

## 主要源码位置

| 路径 | 作用 |
| --- | --- |
| `src/main/main.js` | Electron 主进程、窗口/托盘/快捷键、默认配置 |
| `src/main/capture-host.js` | 截图流程、原生 overlay 调用、贴图、OCR、自动保存 |
| `src/main/app-index.js` | 开始菜单/UWP 应用索引、快捷方式/图标提取、`appicon://` 协议 |
| `src/renderer/ocr/` | OCR 窗口与表格/导出逻辑 |
| `src/renderer/launcher/` | 启动器搜索/设置/插件管理界面 |
| `native/overlay/overlay.cpp` | 全屏截图覆盖层、选区/标注、悬停窗口与元素识别 |
| `native/applist/applist.cpp` | UWP 应用与图标提取（含 `--icon-file` 模式） |
| `native/pin-window/`、`native/longshot/`、`native/focus/` | 贴图、长截图、前台窗口激活 |
| `plugins/screenshot/` | 随安装包内置的截图插件 |
| `scripts/build-native.ps1` | C++ 原生组件编译脚本 |
| `vendor/rapidocr/` | RapidOCR 运行时与 ONNX 模型 |

## 源码包不包含的内容

为控制体积，源码 zip 不含 `node_modules/`、`dist/`、`.scratch/`、`_qidian_probe/`（逆向/临时测试产物）；它们不影响源码编译。`vendor/rapidocr/`、`assets/`、`docs/`、`native/` 均已包含。

## 数据目录与热键

- 用户配置：`%APPDATA%\QiDian`（`settings.json`、`apps-index.json`、`plugins/`、`icon-cache/`）
- 重装/卸载时不要把该目录误删（除非要重置）
- 截图默认快捷键 `F1` 可能与其他应用冲突；同一个热键只能被一个程序注册。在「设置 → 插件快捷键」里改掉其中一个即可。
- 同一用户只运行一份启点；旧安装目录或便携版同时存在时，单实例/快捷键会抢占，注意只用一份。
