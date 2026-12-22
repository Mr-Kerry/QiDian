# Generates redesigned vector-grade RGBA PNG icons for native/overlay/icons/
# Uses WPF PresentationCore (Direct2D-grade analytical Bezier rendering) on a unified
# 28x28 logical grid, rendered at 4x (112x112) with 100% alpha-driven ColorMatrix compatibility.
#
# Usage:
#   powershell -NoProfile -STA -ExecutionPolicy Bypass -File scripts\generate-overlay-icons.ps1
param(
  [int]$OutputSize = 112,
  [string]$OutDir = '',
  [string]$PreviewOut = ''
)

$ErrorActionPreference = 'Stop'
if ([System.Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') {
  $argsList = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-OutputSize', $OutputSize)
  if ($OutDir) { $argsList += @('-OutDir', $OutDir) }
  if ($PreviewOut) { $argsList += @('-PreviewOut', $PreviewOut) }
  & powershell.exe @argsList
  exit $LASTEXITCODE
}

$root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $root 'native\overlay\icons' }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$cs = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

public static class IconBuilder {
  public struct Shape {
    public string Kind;   // "path", "rect", "ellipse", "line"
    public string Data;
    public double X, Y, W, H, Rx, Ry;
    public double X2, Y2;
    public double StrokeWidth; // 0 = no stroke
    public double StrokeAlpha;
    public double FillAlpha;   // 0 = no fill
  }

  public struct IconDef {
    public string FileBase;
    public Shape[] Shapes;
  }

  private static Shape Path(string data, double strokeWidth = 1.75, double fillAlpha = 0.0, double strokeAlpha = 1.0) {
    return new Shape { Kind = "path", Data = data, StrokeWidth = strokeWidth, FillAlpha = fillAlpha, StrokeAlpha = strokeAlpha };
  }

  private static Shape FillPath(string data, double fillAlpha = 1.0) {
    return new Shape { Kind = "path", Data = data, StrokeWidth = 0.0, FillAlpha = fillAlpha, StrokeAlpha = 0.0 };
  }

  private static Shape RoundRect(double x, double y, double w, double h, double r, double strokeWidth = 1.75, double fillAlpha = 0.0, double strokeAlpha = 1.0) {
    return new Shape { Kind = "rect", X = x, Y = y, W = w, H = h, Rx = r, Ry = r, StrokeWidth = strokeWidth, FillAlpha = fillAlpha, StrokeAlpha = strokeAlpha };
  }

  private static Shape Oval(double cx, double cy, double rx, double ry, double strokeWidth = 1.75, double fillAlpha = 0.0, double strokeAlpha = 1.0) {
    return new Shape { Kind = "ellipse", X = cx, Y = cy, Rx = rx, Ry = ry, StrokeWidth = strokeWidth, FillAlpha = fillAlpha, StrokeAlpha = strokeAlpha };
  }

  private static Shape Line(double x1, double y1, double x2, double y2, double strokeWidth = 1.8, double strokeAlpha = 1.0) {
    return new Shape { Kind = "line", X = x1, Y = y1, X2 = x2, Y2 = y2, StrokeWidth = strokeWidth, StrokeAlpha = strokeAlpha };
  }

  private static Point PinPt(double along, double across) {
    const double s = 0.7071067811865476;
    // Axis points top-right (+along = +x, -y); across points bottom-right (+x, +y)
    return new Point(14.0 + (along + across) * s, 14.0 + (-along + across) * s);
  }

  private static string PinHeadPath() {
    // Sleek 8-vertex symmetrical 45-deg pushpin silhouette (crisp at 1x and 4x)
    var pts = new[] {
      PinPt(-3.0, -5.0),
      PinPt(-1.4, -2.5),
      PinPt(3.4, -2.3),
      PinPt(5.6, -4.0),
      PinPt(5.6, 4.0),
      PinPt(3.4, 2.3),
      PinPt(-1.4, 2.5),
      PinPt(-3.0, 5.0),
    };
    var sb = new System.Text.StringBuilder();
    for (int i = 0; i < pts.Length; i++) {
      sb.Append(i == 0 ? "M " : " L ");
      sb.AppendFormat(System.Globalization.CultureInfo.InvariantCulture, "{0:0.###},{1:0.###}", pts[i].X, pts[i].Y);
    }
    sb.Append(" Z");
    return sb.ToString();
  }

  private static IconDef[] AllIcons() {
    var list = new List<IconDef>();

    // 01 Select: crisp modern cursor arrow with seamless stem join + subtle duotone fill
    list.Add(new IconDef {
      FileBase = "01-select",
      Shapes = new[] {
        Path("M 8.4,6.2 L 8.4,19.3 L 12.1,15.9 L 18.6,15.9 Z", 1.75, 0.20),
        Line(12.2, 16.0, 14.9, 21.4, 1.85),
      }
    });

    // 02 Rect: balanced rounded rectangle aligned to optical grid
    list.Add(new IconDef {
      FileBase = "02-rect",
      Shapes = new[] {
        RoundRect(6.5, 8.5, 15.0, 11.0, 2.2, 1.8, 0.08),
      }
    });

    // 03 Ellipse: optical-balanced oval
    list.Add(new IconDef {
      FileBase = "03-ellipse",
      Shapes = new[] {
        Oval(14.0, 14.0, 8.0, 5.8, 1.8, 0.08),
      }
    });

    // 04 Line: clean confident diagonal line
    list.Add(new IconDef {
      FileBase = "04-line",
      Shapes = new[] {
        Line(7.2, 20.8, 20.8, 7.2, 2.0),
      }
    });

    // 05 Arrow: sleek diagonal arrow pointing top-right (Lucide style)
    list.Add(new IconDef {
      FileBase = "05-arrow",
      Shapes = new[] {
        Line(7.4, 20.6, 20.1, 7.9, 1.85),
        Path("M 12.8,7.4 L 20.6,7.4 L 20.6,15.2", 1.85),
      }
    });

    // 06 Pen: slender precision angled pencil with collar band & soft fill
    list.Add(new IconDef {
      FileBase = "06-pen",
      Shapes = new[] {
        Path("M 17.8,6.5 A 1.8,1.8 0 0 1 20.3,6.5 L 21.5,7.7 A 1.8,1.8 0 0 1 21.5,10.2 L 11.2,20.5 L 6.7,21.3 L 7.5,16.8 Z", 1.7, 0.14),
        Line(15.6, 8.7, 19.3, 12.4, 1.55),
      }
    });

    // 07 Marker / Highlighter: wider bevel chisel highlighter + bold translucent highlight streak
    list.Add(new IconDef {
      FileBase = "07-marker",
      Shapes = new[] {
        Line(6.6, 21.4, 21.4, 21.4, 2.7, 0.42),
        Path("M 15.4,6.5 A 1.8,1.8 0 0 1 18.0,6.5 L 21.3,9.8 A 1.8,1.8 0 0 1 21.3,12.4 L 13.7,19.4 L 8.6,19.4 L 7.5,18.3 L 8.4,13.6 Z", 1.7, 0.24),
        Line(9.7, 12.3, 15.6, 18.2, 1.55),
      }
    });

    // 08 Text: refined typographic T with subtle serifs
    list.Add(new IconDef {
      FileBase = "08-text",
      Shapes = new[] {
        Path("M 7.2,10.0 L 7.2,7.5 L 20.8,7.5 L 20.8,10.0", 1.8),
        Line(14.0, 7.5, 14.0, 20.8, 1.85),
        Line(11.0, 20.8, 17.0, 20.8, 1.8),
      }
    });

    // 09 Mosaic: sleek monochrome 3x3 rounded checkerboard grid (two-tone alpha)
    {
      var tiles = new List<Shape>();
      double start = 6.5, size = 4.2, gap = 1.2, r = 1.05;
      for (int row = 0; row < 3; row++) {
        for (int col = 0; col < 3; col++) {
          double x = start + col * (size + gap);
          double y = start + row * (size + gap);
          bool strong = ((row + col) % 2) == 0;
          tiles.Add(RoundRect(x, y, size, size, r, 0.0, strong ? 0.94 : 0.24));
        }
      }
      list.Add(new IconDef { FileBase = "09-mosaic", Shapes = tiles.ToArray() });
    }

    // 10 Eraser: iconic angled two-tone block eraser on crisp baseline
    list.Add(new IconDef {
      FileBase = "10-eraser",
      Shapes = new[] {
        FillPath("M 11.4,12.0 L 15.6,7.8 A 1.8,1.8 0 0 1 18.1,7.8 L 21.2,10.9 A 1.8,1.8 0 0 1 21.2,13.4 L 16.8,17.8 Z", 0.20),
        Path("M 7.1,16.3 L 15.6,7.8 A 1.8,1.8 0 0 1 18.1,7.8 L 21.2,10.9 A 1.8,1.8 0 0 1 21.2,13.4 L 14.2,20.4 L 9.8,20.4 L 7.1,17.7 A 1.0,1.0 0 0 1 7.1,16.3 Z", 1.7),
        Line(11.4, 12.0, 16.8, 17.4, 1.55),
        Line(9.8, 20.4, 21.2, 20.4, 1.7),
      }
    });

    // 11 Number: crisp circle with custom vector numeral "1"
    list.Add(new IconDef {
      FileBase = "11-number",
      Shapes = new[] {
        Oval(14.0, 14.0, 7.8, 7.8, 1.75, 0.08),
        Path("M 12.2,11.5 L 14.2,9.8 L 14.2,18.2", 1.75),
        Line(12.2, 18.2, 16.3, 18.2, 1.7),
      }
    });

    // 12 Undo: full-strength crisp curved return arrow (left)
    list.Add(new IconDef {
      FileBase = "12-undo",
      Shapes = new[] {
        Path("M 11.0,7.5 L 7.0,11.5 L 11.0,15.5", 1.8),
        Path("M 7.6,11.5 L 16.2,11.5 A 4.6,4.6 0 0 1 20.8,16.1 A 4.6,4.6 0 0 1 16.2,20.7 L 12.2,20.7", 1.8),
      }
    });

    // 13 Redo: exact horizontal mirror of Undo (right)
    list.Add(new IconDef {
      FileBase = "13-redo",
      Shapes = new[] {
        Path("M 17.0,7.5 L 21.0,11.5 L 17.0,15.5", 1.8),
        Path("M 20.4,11.5 L 11.8,11.5 A 4.6,4.6 0 0 0 7.2,16.1 A 4.6,4.6 0 0 0 11.8,20.7 L 15.8,20.7", 1.8),
      }
    });

    // 14 Pin: mathematically symmetrical 45-deg pushpin with soft fill & crisp needle
    {
      Point tip = PinPt(-9.4, 0.0);
      Point basePt = PinPt(-3.3, 0.0);
      list.Add(new IconDef {
        FileBase = "14-pin",
        Shapes = new[] {
          Line(tip.X, tip.Y, basePt.X, basePt.Y, 1.85),
          Path(PinHeadPath(), 1.68, 0.20),
        }
      });
    }

    // 15 OCR: modern 4-corner scan viewfinder + crisp pure-vector "文" with airy margin
    list.Add(new IconDef {
      FileBase = "15-ocr",
      Shapes = new[] {
        Path("M 6.3,10.0 L 6.3,8.3 A 2.0,2.0 0 0 1 8.3,6.3 L 10.0,6.3", 1.75),
        Path("M 18.0,6.3 L 19.7,6.3 A 2.0,2.0 0 0 1 21.7,8.3 L 21.7,10.0", 1.75),
        Path("M 21.7,18.0 L 21.7,19.7 A 2.0,2.0 0 0 1 19.7,21.7 L 18.0,21.7", 1.75),
        Path("M 10.0,21.7 L 8.3,21.7 A 2.0,2.0 0 0 1 6.3,19.7 L 6.3,18.0", 1.75),
        // Crisp geometric "文" inside viewfinder
        Line(14.0, 9.7, 14.0, 11.0, 1.6),
        Line(10.3, 11.7, 17.7, 11.7, 1.55),
        Path("M 15.8,11.8 Q 14.7,15.8 10.6,17.8", 1.55),
        Path("M 12.2,11.8 Q 13.3,15.8 17.4,17.8", 1.55),
      }
    });

    // 16 Longshot: rounded capture frame with content lines + clear downward scroll arrow
    list.Add(new IconDef {
      FileBase = "16-longshot",
      Shapes = new[] {
        RoundRect(6.8, 6.2, 14.4, 11.0, 2.0, 0.0, 0.08),
        Path("M 9.6,17.2 L 8.8,17.2 A 2.0,2.0 0 0 1 6.8,15.2 L 6.8,8.2 A 2.0,2.0 0 0 1 8.8,6.2 L 19.2,6.2 A 2.0,2.0 0 0 1 21.2,8.2 L 21.2,15.2 A 2.0,2.0 0 0 1 19.2,17.2 L 18.4,17.2", 1.75),
        Line(10.0, 9.6, 18.0, 9.6, 1.55),
        Line(10.0, 12.3, 15.8, 12.3, 1.55),
        Line(14.0, 14.8, 14.0, 21.6, 1.75),
        Path("M 11.3,19.0 L 14.0,21.8 L 16.7,19.0", 1.75),
      }
    });

    // 17 Copy: crisp overlapping rounded cards with clean back edge gap
    list.Add(new IconDef {
      FileBase = "17-copy",
      Shapes = new[] {
        RoundRect(10.8, 10.8, 10.7, 10.7, 2.1, 1.75, 0.14),
        Path("M 8.8,17.2 L 8.5,17.2 A 2.0,2.0 0 0 1 6.5,15.2 L 6.5,8.5 A 2.0,2.0 0 0 1 8.5,6.5 L 15.2,6.5 A 2.0,2.0 0 0 1 17.2,8.5 L 17.2,8.8", 1.75),
      }
    });

    // 18 Save: sleek download-to-tray icon
    list.Add(new IconDef {
      FileBase = "18-save",
      Shapes = new[] {
        Line(14.0, 6.6, 14.0, 16.4, 1.8),
        Path("M 10.2,12.8 L 14.0,16.6 L 17.8,12.8", 1.8),
        Path("M 6.8,16.8 L 6.8,19.2 A 2.0,2.0 0 0 0 8.8,21.2 L 19.2,21.2 A 2.0,2.0 0 0 0 21.2,19.2 L 21.2,16.8", 1.8),
      }
    });

    // 19 Close: crisp refined X
    list.Add(new IconDef {
      FileBase = "19-close",
      Shapes = new[] {
        Line(8.6, 8.6, 19.4, 19.4, 1.85),
        Line(19.4, 8.6, 8.6, 19.4, 1.85),
      }
    });

    return list.ToArray();
  }

  private static RenderTargetBitmap RenderIcon(IconDef icon, int pxSize, Color rgb) {
    double scale = pxSize / 28.0;
    var visual = new DrawingVisual();
    using (var dc = visual.RenderOpen()) {
      dc.PushTransform(new ScaleTransform(scale, scale));
      foreach (var s in icon.Shapes) {
        Brush fill = null;
        if (s.FillAlpha > 0.001) {
          byte fa = (byte)Math.Round(Math.Max(0.0, Math.Min(1.0, s.FillAlpha)) * 255.0);
          var fb = new SolidColorBrush(Color.FromArgb(fa, rgb.R, rgb.G, rgb.B));
          fb.Freeze();
          fill = fb;
        }
        Pen pen = null;
        if (s.StrokeWidth > 0.001 && s.StrokeAlpha > 0.001) {
          byte sa = (byte)Math.Round(Math.Max(0.0, Math.Min(1.0, s.StrokeAlpha)) * 255.0);
          var sb = new SolidColorBrush(Color.FromArgb(sa, rgb.R, rgb.G, rgb.B));
          sb.Freeze();
          pen = new Pen(sb, s.StrokeWidth) {
            StartLineCap = PenLineCap.Round,
            EndLineCap = PenLineCap.Round,
            LineJoin = PenLineJoin.Round,
            MiterLimit = 2.0
          };
          pen.Freeze();
        }
        if (s.Kind == "path") {
          var geom = Geometry.Parse(s.Data);
          dc.DrawGeometry(fill, pen, geom);
        } else if (s.Kind == "rect") {
          dc.DrawRoundedRectangle(fill, pen, new Rect(s.X, s.Y, s.W, s.H), s.Rx, s.Ry);
        } else if (s.Kind == "ellipse") {
          dc.DrawEllipse(fill, pen, new Point(s.X, s.Y), s.Rx, s.Ry);
        } else if (s.Kind == "line") {
          dc.DrawLine(pen, new Point(s.X, s.Y), new Point(s.X2, s.Y2));
        }
      }
      dc.Pop();
    }
    var rtb = new RenderTargetBitmap(pxSize, pxSize, 96, 96, PixelFormats.Pbgra32);
    rtb.Render(visual);
    return rtb;
  }

  private static void SavePng(BitmapSource bmp, string path) {
    var enc = new PngBitmapEncoder();
    enc.Frames.Add(BitmapFrame.Create(bmp));
    using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write)) {
      enc.Save(fs);
    }
  }

  public static void GenerateAll(string outDir, int pxSize) {
    var icons = AllIcons();
    var ink = Color.FromRgb(0x34, 0x3A, 0x46);
    var white = Color.FromRgb(0xFF, 0xFF, 0xFF);

    foreach (var ic in icons) {
      var normal = RenderIcon(ic, pxSize, ink);
      SavePng(normal, System.IO.Path.Combine(outDir, ic.FileBase + ".png"));
      var w = RenderIcon(ic, pxSize, white);
      SavePng(w, System.IO.Path.Combine(outDir, ic.FileBase + "-white.png"));
    }

    // Build crisp 4x showcase sheet (sheet4x.png): 19 icons horizontally on clean white bg
    int cell = 112;
    int pad = 16;
    int sheetW = pad * 2 + icons.Length * cell;
    int sheetH = cell + pad * 2;
    var sv = new DrawingVisual();
    using (var dc = sv.RenderOpen()) {
      var bg = new SolidColorBrush(Color.FromRgb(0xFA, 0xFA, 0xFC));
      bg.Freeze();
      dc.DrawRectangle(bg, null, new Rect(0, 0, sheetW, sheetH));
      for (int i = 0; i < icons.Length; i++) {
        var bmp = RenderIcon(icons[i], cell, ink);
        dc.DrawImage(bmp, new Rect(pad + i * cell, pad, cell, cell));
      }
    }
    var sheet = new RenderTargetBitmap(sheetW, sheetH, 96, 96, PixelFormats.Pbgra32);
    sheet.Render(sv);
    SavePng(sheet, System.IO.Path.Combine(outDir, "sheet4x.png"));
  }
}
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies PresentationCore, PresentationFramework, WindowsBase, System.Xaml
[IconBuilder]::GenerateAll($OutDir, $OutputSize)
Write-Host "GENERATED_ICONS count=19 size=${OutputSize}x${OutputSize} dir=$OutDir"

if ($PreviewOut) {
  $PreviewOut = [System.IO.Path]::GetFullPath($PreviewOut)
  # Render an exact GDI+ simulation of overlay.cpp's DrawToolbarBody + DrawBitmapIcon
  # so we can visually verify Normal / Hover / Active (blue ColorMatrix) / Disabled (grey ColorMatrix) / White!
  Add-Type -AssemblyName System.Drawing
  $names = @(
    '01-select','02-rect','03-ellipse','04-line','05-arrow','06-pen','07-marker','08-text',
    '09-mosaic','10-eraser','11-number','|','12-undo','13-redo','|',
    '14-pin','15-ocr','16-longshot','17-copy','18-save','|','19-close'
  )
  $btn = 28; $gap = 1; $pad = 5; $sep = 8
  $barW = $pad * 2
  for ($i = 0; $i -lt $names.Count; $i++) {
    $barW += $(if ($names[$i] -eq '|') { $sep } else { $btn }) + $(if ($i + 1 -lt $names.Count) { $gap } else { 0 })
  }
  $barH = $btn + $pad * 2

  function Draw-Bar([System.Drawing.Graphics]$g, [int]$ox, [int]$oy, [int]$activeIdx, [int]$hoverIdx, [int[]]$disabledIdxs, [bool]$darkBg) {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half

    $cardBg = if ($darkBg) { [System.Drawing.Color]::FromArgb(255, 34, 38, 48) } else { [System.Drawing.Color]::FromArgb(255, 250, 250, 252) }
    $cardBd = if ($darkBg) { [System.Drawing.Color]::FromArgb(255, 56, 62, 76) } else { [System.Drawing.Color]::FromArgb(255, 228, 229, 235) }
    $sepCol = if ($darkBg) { [System.Drawing.Color]::FromArgb(255, 66, 72, 86) } else { [System.Drawing.Color]::FromArgb(255, 228, 230, 236) }
    $bHover = if ($darkBg) { [System.Drawing.Color]::FromArgb(255, 48, 54, 68) } else { [System.Drawing.Color]::FromArgb(255, 242, 243, 247) }
    $bActive = if ($darkBg) { [System.Drawing.Color]::FromArgb(255, 30, 108, 220) } else { [System.Drawing.Color]::FromArgb(255, 232, 239, 253) }
    $cActive = if ($darkBg) { [System.Drawing.Color]::White } else { [System.Drawing.Color]::FromArgb(255, 30, 108, 220) }
    $cDis = [System.Drawing.Color]::FromArgb(255, 172, 176, 186)

    $bgBrush = New-Object System.Drawing.SolidBrush($cardBg)
    $bdPen = New-Object System.Drawing.Pen($cardBd, 1)
    $g.FillRectangle($bgBrush, $ox, $oy, $barW, $barH)
    $g.DrawRectangle($bdPen, $ox, $oy, $barW, $barH)

    $cx = $ox + $pad
    for ($i = 0; $i -lt $names.Count; $i++) {
      $item = $names[$i]
      if ($item -eq '|') {
        $sp = New-Object System.Drawing.Pen($sepCol, 1)
        $g.DrawLine($sp, $cx + 4, $oy + $pad + 5, $cx + 4, $oy + $pad + $btn - 5)
        $sp.Dispose()
        $cx += $sep + $gap
        continue
      }
      $isActive = ($i -eq $activeIdx)
      $isHover = ($i -eq $hoverIdx)
      $isDis = ($disabledIdxs -contains $i)
      if ($isActive) {
        $ab = New-Object System.Drawing.SolidBrush($bActive)
        $g.FillRectangle($ab, $cx + 1, $oy + $pad + 1, $btn - 2, $btn - 2)
        $ab.Dispose()
      } elseif ($isHover) {
        $hb = New-Object System.Drawing.SolidBrush($bHover)
        $g.FillRectangle($hb, $cx + 1, $oy + $pad + 1, $btn - 2, $btn - 2)
        $hb.Dispose()
      }
      $file = Join-Path $OutDir ($item + $(if ($darkBg) { '-white.png' } else { '.png' }))
      $bmp = [System.Drawing.Bitmap]::FromFile($file)
      $rect = New-Object System.Drawing.Rectangle($cx, ($oy + $pad), $btn, $btn)
      if (-not $darkBg -and ($isActive -or $isDis)) {
        $tint = if ($isActive) { $cActive } else { $cDis }
        $cm = New-Object System.Drawing.Imaging.ColorMatrix
        $cm.Matrix00 = 0; $cm.Matrix11 = 0; $cm.Matrix22 = 0; $cm.Matrix33 = 1; $cm.Matrix44 = 1
        $cm.Matrix40 = $tint.R / 255.0; $cm.Matrix41 = $tint.G / 255.0; $cm.Matrix42 = $tint.B / 255.0
        $ia = New-Object System.Drawing.Imaging.ImageAttributes
        $ia.SetColorMatrix($cm)
        $g.DrawImage($bmp, $rect, 0, 0, $bmp.Width, $bmp.Height, [System.Drawing.GraphicsUnit]::Pixel, $ia)
        $ia.Dispose()
      } else {
        $g.DrawImage($bmp, $rect, 0, 0, $bmp.Width, $bmp.Height, [System.Drawing.GraphicsUnit]::Pixel)
      }
      $bmp.Dispose()
      $cx += $btn + $gap
    }
    $bgBrush.Dispose(); $bdPen.Dispose()
  }

  # Create 1x exact GDI+ toolbar strip, then also create a 3x nearest-neighbor zoom so we see true pixels!
  $rawW = $barW + 24
  $rawH = $barH * 3 + 48
  $raw = New-Object System.Drawing.Bitmap($rawW, $rawH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $rg = [System.Drawing.Graphics]::FromImage($raw)
  $rg.Clear([System.Drawing.Color]::FromArgb(255, 118, 122, 130))
  # Row 1: Light toolbar, normal + active mosaic(8) + hover pen(5) + disabled undo/redo(12,13)
  Draw-Bar $rg 12 12 8 5 @(12, 13) $false
  # Row 2: Light toolbar, active select(0) + hover ocr(16) + enabled undo/redo
  Draw-Bar $rg 12 ($barH + 24) 0 16 @() $false
  # Row 3: Dark toolbar with *-white.png icons, active pin(15)
  Draw-Bar $rg 12 ($barH * 2 + 36) 15 6 @() $true
  $rg.Dispose()

  # Save zoomed 2x crisp preview
  $zoom = New-Object System.Drawing.Bitmap(($rawW * 2), ($rawH * 2), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $zg = [System.Drawing.Graphics]::FromImage($zoom)
  $zg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $zg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $zg.DrawImage($raw, 0, 0, $zoom.Width, $zoom.Height)
  $zg.Dispose()
  $raw.Dispose()
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $PreviewOut) | Out-Null
  $zoom.Save($PreviewOut, [System.Drawing.Imaging.ImageFormat]::Png)
  $zoom.Dispose()
  Write-Host "SAVED_PREVIEW $PreviewOut"
}
