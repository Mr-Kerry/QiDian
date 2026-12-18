# QiDian 截图工具栏图标集（重新设计矢量高清版）

基于统一 `28×28` 光学网格重新设计的现代圆角线性 + 轻双色（Duotone Alpha）图标集，使用 [generate-overlay-icons.ps1](../../../scripts/generate-overlay-icons.ps1)（WPF Direct2D 级贝塞尔矢量渲染）导出为 **112×112（4×）RGBA PNG**，无锯齿、无 ClearType 彩边、适配高 DPI 与 `overlay.exe` 的 `ColorMatrix` 动态着色。

## 1. 图标清单（19 个工具栏图标）

| # | 文件 | 对应 overlay 图标 | 说明 |
|---|------|------------------|------|
| 01 | `01-select.png` | `ICON_SELECT` | 选择 / 指针 |
| 02 | `02-rect.png` | `ICON_RECT` | 矩形 |
| 03 | `03-ellipse.png` | `ICON_ELLIPSE` | 椭圆 |
| 04 | `04-line.png` | `ICON_LINE` | 直线 |
| 05 | `05-arrow.png` | `ICON_ARROW` | 箭头 |
| 06 | `06-pen.png` | `ICON_PEN` | 画笔（细铅笔） |
| 07 | `07-marker.png` | `ICON_HIGHLIGHT` | 荧光笔（宽斜头 + 荧光拖痕） |
| 08 | `08-text.png` | `ICON_TEXT` | 文字 |
| 09 | `09-mosaic.png` | `ICON_MOSAIC` | 马赛克（单色双透明度 3×3 圆角格） |
| 10 | `10-eraser.png` | `ICON_ERASER` | 橡皮擦 |
| 11 | `11-number.png` | `ICON_NUMBER` | 序号 ① |
| 12 | `12-undo.png` | `ICON_UNDO` | 撤销（正常深色，禁用态由 ColorMatrix 自动置灰） |
| 13 | `13-redo.png` | `ICON_REDO` | 重做（正常深色，禁用态由 ColorMatrix 自动置灰） |
| 14 | `14-pin.png` | `ICON_PIN` | 贴图（45° 图钉） |
| 15 | `15-ocr.png` | `ICON_OCR` | 文字识别（四角扫描框 + 矢量「文」） |
| 16 | `16-longshot.png` | `ICON_LONG` | 长截图（文档框 + 向下滚动箭头） |
| 17 | `17-copy.png` | `ICON_COPY` | 复制 |
| 18 | `18-save.png` | `ICON_SAVE` | 保存 |
| 19 | `19-close.png` | `ICON_CLOSE` | 关闭 |

- `*-white.png`：同套图标的纯白变体（用于深色/主题高亮背景）。
- `sheet4x.png`：19 个图标的 4× 横向预览图。

## 2. 重新生成

```powershell
powershell -NoProfile -STA -ExecutionPolicy Bypass -File scripts\generate-overlay-icons.ps1
```

## 3. 运行时行为

`overlay.exe` 启动时在自身同级目录下加载 `icons\NN-*.png`：

- 正常态：按 `28×28` 按钮框经 GDI+ `HighQualityBicubic` 抗锯齿绘制（炭灰主色 `#343A46`）；
- 选中/禁用态：`DrawBitmapIcon` 通过 `ColorMatrix` 保留 PNG 的 Alpha 通道统一着色，轻双色区域会自动呈现半透明蓝/浅灰层次；
- 缺失或设置 `QIDIAN_OVERLAY_VECTOR_ICONS=1` 时自动回退到 `overlay.cpp` 内置矢量绘制。

打包时 `native/overlay/icons` 会作为 `resources/native/icons` 落在 `overlay.exe` 同级目录（见 `package.json` 的 `extraResources`）。
