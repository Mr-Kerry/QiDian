# Generates redesigned brand, tray, ICO, and plugin icons for QiDian.
# Does NOT touch native/overlay/icons/.
#
# Uses WPF PresentationCore analytical Bezier vector rendering on a unified 256x256
# continuous-curvature squircle grid, with optically tuned small-size variants for
# 16/24/32px tray and ICO frames.
#
# Usage:
#   powershell -NoProfile -STA -ExecutionPolicy Bypass -File scripts\generate-brand-icons.ps1
param(
  [string]$PreviewOut = ''
)

$ErrorActionPreference = 'Stop'
if ([System.Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') {
  $argsList = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  if ($PreviewOut) { $argsList += @('-PreviewOut', $PreviewOut) }
  & powershell.exe @argsList
  exit $LASTEXITCODE
}

$root = Split-Path -Parent $PSScriptRoot

$cs = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

public static class BrandIconBuilder {
  private static string F(double v) {
    return v.ToString("0.###", CultureInfo.InvariantCulture);
  }

  private static Color Hex(string hex, byte alpha = 255) {
    string h = hex.TrimStart('#');
    byte r = Convert.ToByte(h.Substring(0, 2), 16);
    byte g = Convert.ToByte(h.Substring(2, 2), 16);
    byte b = Convert.ToByte(h.Substring(4, 2), 16);
    return Color.FromArgb(alpha, r, g, b);
  }

  private static SolidColorBrush Solid(string hex, byte alpha = 255) {
    var b = new SolidColorBrush(Hex(hex, alpha));
    b.Freeze();
    return b;
  }

  private static LinearGradientBrush LinGrad(Point p0, Point p1, params Tuple<double, Color>[] stops) {
    var g = new LinearGradientBrush();
    g.MappingMode = BrushMappingMode.Absolute;
    g.StartPoint = p0;
    g.EndPoint = p1;
    foreach (var s in stops) g.GradientStops.Add(new GradientStop(s.Item2, s.Item1));
    g.Freeze();
    return g;
  }

  private static RadialGradientBrush RadGrad(Point center, double rx, double ry, params Tuple<double, Color>[] stops) {
    var g = new RadialGradientBrush();
    g.MappingMode = BrushMappingMode.Absolute;
    g.Center = center;
    g.GradientOrigin = center;
    g.RadiusX = rx;
    g.RadiusY = ry;
    foreach (var s in stops) g.GradientStops.Add(new GradientStop(s.Item2, s.Item1));
    g.Freeze();
    return g;
  }

  private static Pen MakePen(Brush brush, double width, PenLineCap cap = PenLineCap.Round, PenLineJoin join = PenLineJoin.Round) {
    var p = new Pen(brush, width);
    p.StartLineCap = cap;
    p.EndLineCap = cap;
    p.LineJoin = join;
    p.Freeze();
    return p;
  }

  // Continuous-curvature Apple/macOS-style superellipse squircle
  private static Geometry MakeSquircle(double m, double size = 256.0) {
    double x0 = m, y0 = m, s = size - 2.0 * m;
    double x1 = x0 + s, y1 = y0 + s;
    double r = s * 0.275;
    double c = r * 0.34; // pulls control points closer to corners for continuous curvature
    string d = string.Format(CultureInfo.InvariantCulture,
      "M {0},{1} L {2},{1} C {3},{1} {4},{5} {4},{6} L {4},{7} C {4},{8} {3},{9} {2},{9} L {0},{9} C {10},{9} {11},{8} {11},{7} L {11},{6} C {11},{5} {10},{1} {0},{1} Z",
      F(x0 + r), F(y0),
      F(x1 - r), F(x1 - c), F(x1), F(y0 + c), F(y0 + r),
      F(y1 - r), F(y1 - c), F(y1),
      F(x0 + c), F(x0)
    );
    var g = Geometry.Parse(d);
    g.Freeze();
    return g;
  }

  // Smooth concave 4-point launch star ("origin spark")
  private static Geometry MakeSparkStar(double cx, double cy, double outerR, double innerR) {
    // Cubic Bezier petals meeting gracefully at outer points
    double k = innerR * 0.92;
    string d = string.Format(CultureInfo.InvariantCulture,
      "M {0},{1} " +
      "C {0},{2} {3},{4} {5},{4} " +
      "C {3},{4} {0},{6} {0},{7} " +
      "C {0},{6} {8},{4} {9},{4} " +
      "C {8},{4} {0},{2} {0},{1} Z",
      F(cx), F(cy - outerR),
      F(cy - k), F(cx + k), F(cy), F(cx + outerR),
      F(cy + k), F(cy + outerR),
      F(cx - k), F(cx - outerR)
    );
    var g = Geometry.Parse(d);
    g.Freeze();
    return g;
  }

  private static void DrawSquircleBase(
    DrawingContext dc,
    double margin,
    Color cTopLeft,
    Color cMid,
    Color cBottomRight,
    Color topGlow,
    Color bottomGlow,
    bool compact
  ) {
    var squircle = MakeSquircle(margin, 256.0);
    dc.PushClip(squircle);

    // Rich 3-stop diagonal base gradient
    var baseBrush = LinGrad(
      new Point(margin, margin),
      new Point(256.0 - margin, 256.0 - margin),
      Tuple.Create(0.0, cTopLeft),
      Tuple.Create(0.52, cMid),
      Tuple.Create(1.0, cBottomRight)
    );
    dc.DrawRectangle(baseBrush, null, new Rect(0, 0, 256, 256));

    // Soft top-center ambient light bloom (smooth Sonoma-style overhead illumination)
    var bloom1 = RadGrad(
      new Point(116, 26), 165, 128,
      Tuple.Create(0.0, topGlow),
      Tuple.Create(1.0, Color.FromArgb(0, topGlow.R, topGlow.G, topGlow.B))
    );
    dc.DrawRectangle(bloom1, null, new Rect(0, 0, 256, 256));

    // Soft bottom-right luminous depth glow
    var bloom2 = RadGrad(
      new Point(208, 218), 148, 136,
      Tuple.Create(0.0, bottomGlow),
      Tuple.Create(1.0, Color.FromArgb(0, bottomGlow.R, bottomGlow.G, bottomGlow.B))
    );
    dc.DrawRectangle(bloom2, null, new Rect(0, 0, 256, 256));

    // Subtle bottom grounding vignette
    var bottomShade = LinGrad(
      new Point(128, 168), new Point(128, 256 - margin),
      Tuple.Create(0.0, Color.FromArgb(0, 6, 12, 32)),
      Tuple.Create(1.0, Color.FromArgb(compact ? (byte)28 : (byte)42, 6, 12, 32))
    );
    dc.DrawRectangle(bottomShade, null, new Rect(0, 0, 256, 256));

    // Crisp jewel-like specular inner rim
    var rimBrush = LinGrad(
      new Point(margin, margin), new Point(256 - margin, 256 - margin),
      Tuple.Create(0.0, Color.FromArgb(compact ? (byte)78 : (byte)86, 255, 255, 255)),
      Tuple.Create(0.45, Color.FromArgb(18, 255, 255, 255)),
      Tuple.Create(1.0, Color.FromArgb(38, 255, 255, 255))
    );
    var innerRim = MakeSquircle(margin + (compact ? 2.0 : 1.5), 256.0);
    dc.DrawGeometry(null, MakePen(rimBrush, compact ? 3.4 : 2.6), innerRim);

    dc.Pop();
  }

  // Helper: draw soft multi-layer drop shadow for vector geometry
  private static void DrawShadowedGeometry(DrawingContext dc, Geometry geom, Brush fill, Pen stroke, Color shadowColor, double dy = 6.0) {
    double[] offsets = new[] { dy * 0.45, dy * 0.85, dy * 1.25 };
    byte[] alphas = new[] { (byte)44, (byte)26, (byte)12 };
    double[] extraStroke = new[] { 1.5, 4.5, 8.5 };
    for (int i = 2; i >= 0; i--) {
      dc.PushTransform(new TranslateTransform(0, offsets[i]));
      var sc = Color.FromArgb(alphas[i], shadowColor.R, shadowColor.G, shadowColor.B);
      var sb = new SolidColorBrush(sc);
      sb.Freeze();
      Pen sp = stroke != null ? MakePen(sb, stroke.Thickness + extraStroke[i], stroke.StartLineCap, stroke.LineJoin) : null;
      dc.DrawGeometry(fill != null ? sb : null, sp, geom);
      dc.Pop();
    }
    dc.DrawGeometry(fill, stroke, geom);
  }

  // =========================================================================
  // 1. QiDian App & Tray Icon — "Origin Point / Launch Spark Q"
  // =========================================================================
  private static void DrawQiDian(DrawingContext dc, bool compact) {
    double m = compact ? 4.0 : 8.0;
    DrawSquircleBase(
      dc, m,
      Hex("#1A3485"),
      Hex("#2563EB"),
      Hex("#38BDF8"),
      Hex("#93C5FD", 64),
      Hex("#67E8F9", 92),
      compact
    );

    Color shadow = Hex("#0B1A4E");
    double cx = 123.0, cy = 122.0;
    double ringR = compact ? 64.0 : 59.0;
    double ringW = compact ? 24.0 : 19.5;

    // Open circular Q-aperture arc (balanced breathing gap at ~45 deg bottom-right)
    double aStart = 76.0 * Math.PI / 180.0;  // 76 deg (bottom-right lower side)
    double aEnd   = 374.0 * Math.PI / 180.0; // 14 deg (right side) => 298 deg arc
    double sx = cx + ringR * Math.Cos(aStart);
    double sy = cy + ringR * Math.Sin(aStart);
    double ex = cx + ringR * Math.Cos(aEnd);
    double ey = cy + ringR * Math.Sin(aEnd);

    string arcD = string.Format(CultureInfo.InvariantCulture,
      "M {0},{1} A {2},{2} 0 1 1 {3},{4}",
      F(sx), F(sy), F(ringR), F(ex), F(ey)
    );
    var arcGeom = Geometry.Parse(arcD);
    arcGeom.Freeze();

    var whiteGrad = LinGrad(
      new Point(cx - ringR, cy - ringR), new Point(cx + ringR, cy + ringR),
      Tuple.Create(0.0, Hex("#FFFFFF")),
      Tuple.Create(0.75, Hex("#F1F7FF")),
      Tuple.Create(1.0, Hex("#DBEAFE"))
    );

    // Subtle frosted orbital glow behind the central spark (large sizes only for clean depth)
    if (!compact) {
      var coreGlow = RadGrad(
        new Point(cx, cy), 46, 46,
        Tuple.Create(0.0, Hex("#FFFFFF", 54)),
        Tuple.Create(0.65, Hex("#BAE6FD", 20)),
        Tuple.Create(1.0, Hex("#BAE6FD", 0))
      );
      dc.DrawEllipse(coreGlow, null, new Point(cx, cy), 46, 46);
    }

    // Main Q-ring
    DrawShadowedGeometry(dc, arcGeom, null, MakePen(whiteGrad, ringW), shadow, compact ? 4.5 : 6.0);

    // Luminous Q-tail / launch vector pill aligned cleanly at 45 deg bottom-right
    double t0 = compact ? 55.0 : 54.0;
    double t1 = compact ? 89.0 : 85.0;
    double d45 = 0.70710678;
    var tailGeom = Geometry.Parse(string.Format(CultureInfo.InvariantCulture,
      "M {0},{1} L {2},{3}",
      F(cx + t0 * d45), F(cy + t0 * d45),
      F(cx + t1 * d45), F(cy + t1 * d45)
    ));
    tailGeom.Freeze();
    var tailGrad = LinGrad(
      new Point(cx + t0 * d45, cy + t0 * d45),
      new Point(cx + t1 * d45, cy + t1 * d45),
      Tuple.Create(0.0, Hex("#BAE6FD")),
      Tuple.Create(1.0, Hex("#FFFFFF"))
    );
    DrawShadowedGeometry(dc, tailGeom, null, MakePen(tailGrad, ringW), shadow, compact ? 4.5 : 6.0);

    // Central 4-point "Origin Spark" star (启点)
    double starOuter = compact ? 33.0 : 28.5;
    double starInner = compact ? 10.5 : 8.2;
    var starGeom = MakeSparkStar(cx, cy, starOuter, starInner);
    DrawShadowedGeometry(dc, starGeom, Solid("#FFFFFF"), null, shadow, compact ? 4.0 : 5.5);
  }

  // =========================================================================
  // 2. Screenshot & OCR Plugin Icon — Viewfinder + Glass Frame + Smart Sparkle
  // =========================================================================
  private static void DrawScreenshot(DrawingContext dc) {
    DrawSquircleBase(
      dc, 6.0,
      Hex("#0369A1"),
      Hex("#0284C7"),
      Hex("#22D3EE"),
      Hex("#7DD3FC", 64),
      Hex("#A5F3FC", 88),
      false
    );

    Color shadow = Hex("#083358");

    // Inner frosted glass captured card
    var innerRect = new RectangleGeometry(new Rect(76, 76, 104, 104), 19, 19);
    innerRect.Freeze();
    var glassFill = LinGrad(
      new Point(76, 76), new Point(180, 180),
      Tuple.Create(0.0, Hex("#FFFFFF", 64)),
      Tuple.Create(1.0, Hex("#E0F2FE", 28))
    );
    var glassStroke = MakePen(LinGrad(
      new Point(76, 76), new Point(180, 180),
      Tuple.Create(0.0, Hex("#FFFFFF", 136)),
      Tuple.Create(1.0, Hex("#BAE6FD", 54))
    ), 3.0);
    dc.DrawGeometry(glassFill, glassStroke, innerRect);

    // Four sleek viewfinder crop corner brackets
    string cornersD =
      "M 56,94 L 56,74 C 56,64 64,56 74,56 L 94,56 " +
      "M 162,56 L 182,56 C 192,56 200,64 200,74 L 200,94 " +
      "M 200,162 L 200,182 C 200,192 192,200 182,200 L 162,200 " +
      "M 94,200 L 74,200 C 64,200 56,192 56,182 L 56,162";
    var cornersGeom = Geometry.Parse(cornersD);
    cornersGeom.Freeze();
    var whiteGrad = LinGrad(
      new Point(56, 56), new Point(200, 200),
      Tuple.Create(0.0, Hex("#FFFFFF")),
      Tuple.Create(1.0, Hex("#E0F2FE"))
    );
    DrawShadowedGeometry(dc, cornersGeom, null, MakePen(whiteGrad, 15.0), shadow, 5.5);

    // Central smart-recognition / OCR sparkle
    var mainStar = MakeSparkStar(125, 131, 30.5, 8.8);
    DrawShadowedGeometry(dc, mainStar, Solid("#FFFFFF"), null, shadow, 5.0);

    // Subtle secondary accent sparkle (top-right inside glass frame)
    var subStar = MakeSparkStar(158, 97, 13.0, 4.0);
    DrawShadowedGeometry(dc, subStar, Solid("#ECFEFF", 240), null, shadow, 3.0);
  }

  // =========================================================================
  // 3. SysBox Plugin Icon — Precision Control-Center Sliders
  // =========================================================================
  private static void DrawSysBox(DrawingContext dc) {
    DrawSquircleBase(
      dc, 6.0,
      Hex("#065F46"),
      Hex("#0D9488"),
      Hex("#34D399"),
      Hex("#6EE7B7", 60),
      Hex("#A7F3D0", 78),
      false
    );

    Color shadow = Hex("#053B2E");
    double xL = 56.0, xR = 200.0;
    double[] ys = new[] { 82.0, 128.0, 174.0 };
    double[] knobs = new[] { 156.0, 100.0, 162.0 };
    double trackH = 12.0;
    double knobR = 17.5;

    for (int i = 0; i < 3; i++) {
      double y = ys[i];
      double kx = knobs[i];

      // Full translucent recessed track
      var track = new RectangleGeometry(new Rect(xL, y - trackH / 2.0, xR - xL, trackH), trackH / 2.0, trackH / 2.0);
      track.Freeze();
      dc.DrawGeometry(Solid("#FFFFFF", 68), null, track);

      // Active left fill up to knob center
      var activeTrack = new RectangleGeometry(new Rect(xL, y - trackH / 2.0, kx - xL, trackH), trackH / 2.0, trackH / 2.0);
      activeTrack.Freeze();
      dc.DrawGeometry(Solid("#FFFFFF", 220), null, activeTrack);

      // Sculpted elevated circular knob
      var knobGeom = new EllipseGeometry(new Point(kx, y), knobR, knobR);
      knobGeom.Freeze();
      var knobFill = LinGrad(
        new Point(kx, y - knobR), new Point(kx, y + knobR),
        Tuple.Create(0.0, Hex("#FFFFFF")),
        Tuple.Create(1.0, Hex("#E6FBF3"))
      );
      DrawShadowedGeometry(dc, knobGeom, knobFill, null, shadow, 5.5);

      // Subtle inner precision dot
      dc.DrawEllipse(Solid("#0D9488", 76), null, new Point(kx, y), 5.6, 5.6);
    }
  }

  // =========================================================================
  // 4. TextKit Plugin Icon — Sculpted Curly Braces { } + Formatted Text Lines
  // =========================================================================
  private static void DrawTextKit(DrawingContext dc) {
    DrawSquircleBase(
      dc, 6.0,
      Hex("#312E81"),
      Hex("#4F46E5"),
      Hex("#818CF8"),
      Hex("#C7D2FE", 58),
      Hex("#A5B4FC", 84),
      false
    );

    Color shadow = Hex("#1E1B5E");

    // Left and right smooth analytical curly braces
    string leftBraceD =
      "M 88,68 C 72,68 68,76 68,90 L 68,108 C 68,120 62,126 52,128 " +
      "C 62,130 68,136 68,148 L 68,166 C 68,180 72,188 88,188";
    string rightBraceD =
      "M 168,68 C 184,68 188,76 188,90 L 188,108 C 188,120 194,126 204,128 " +
      "C 194,130 188,136 188,148 L 188,166 C 188,180 184,188 168,188";

    var lb = Geometry.Parse(leftBraceD); lb.Freeze();
    var rb = Geometry.Parse(rightBraceD); rb.Freeze();

    var whiteGrad = LinGrad(
      new Point(52, 68), new Point(204, 188),
      Tuple.Create(0.0, Hex("#FFFFFF")),
      Tuple.Create(1.0, Hex("#E0E7FF"))
    );
    var bracePen = MakePen(whiteGrad, 15.0);
    DrawShadowedGeometry(dc, lb, null, bracePen, shadow, 5.5);
    DrawShadowedGeometry(dc, rb, null, bracePen, shadow, 5.5);

    // Three balanced rounded formatted-text pills inside
    var bars = new[] {
      Tuple.Create(100.0, 56.0, (byte)245),
      Tuple.Create(128.0, 72.0, (byte)202),
      Tuple.Create(156.0, 48.0, (byte)245)
    };
    foreach (var b in bars) {
      double y = b.Item1, w = b.Item2;
      byte a = b.Item3;
      var rect = new RectangleGeometry(new Rect(128.0 - w / 2.0, y - 6.0, w, 12.0), 6.0, 6.0);
      rect.Freeze();
      DrawShadowedGeometry(dc, rect, Solid("#FFFFFF", a), null, shadow, 4.0);
    }
  }

  public static byte[] RenderPngBytes(string kind, int size, bool compact) {
    var dv = new DrawingVisual();
    RenderOptions.SetEdgeMode(dv, EdgeMode.Unspecified);
    RenderOptions.SetBitmapScalingMode(dv, BitmapScalingMode.HighQuality);

    using (var dc = dv.RenderOpen()) {
      double scale = size / 256.0;
      dc.PushTransform(new ScaleTransform(scale, scale));
      if (kind == "qidian") DrawQiDian(dc, compact);
      else if (kind == "screenshot") DrawScreenshot(dc);
      else if (kind == "sysbox") DrawSysBox(dc);
      else if (kind == "textkit") DrawTextKit(dc);
      dc.Pop();
    }

    var rtb = new RenderTargetBitmap(size, size, 96, 96, PixelFormats.Pbgra32);
    rtb.Render(dv);
    rtb.Freeze();

    var enc = new PngBitmapEncoder();
    enc.Frames.Add(BitmapFrame.Create(rtb));
    using (var ms = new MemoryStream()) {
      enc.Save(ms);
      return ms.ToArray();
    }
  }

  public static void SavePng(string path, string kind, int size, bool compact) {
    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
    File.WriteAllBytes(path, RenderPngBytes(kind, size, compact));
  }

  // Packs multiple 32-bit RGBA PNG frames into a standard Windows .ico file
  public static void SaveMultiSizeIco(string path, string kind, int[] sizes) {
    var frames = new List<Tuple<int, byte[]>>();
    foreach (int sz in sizes) {
      bool compact = sz <= 32;
      frames.Add(Tuple.Create(sz, RenderPngBytes(kind, sz, compact)));
    }
    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
    using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write))
    using (var bw = new BinaryWriter(fs)) {
      bw.Write((ushort)0); // reserved
      bw.Write((ushort)1); // type = 1 (ICO)
      bw.Write((ushort)frames.Count);

      int offset = 6 + frames.Count * 16;
      foreach (var f in frames) {
        int sz = f.Item1;
        byte dim = (byte)(sz >= 256 ? 0 : sz);
        bw.Write(dim);              // width
        bw.Write(dim);              // height
        bw.Write((byte)0);          // color count
        bw.Write((byte)0);          // reserved
        bw.Write((ushort)1);        // planes
        bw.Write((ushort)32);       // bpp
        bw.Write((uint)f.Item2.Length);
        bw.Write((uint)offset);
        offset += f.Item2.Length;
      }
      foreach (var f in frames) {
        bw.Write(f.Item2);
      }
    }
  }

  // Renders a crisp contact sheet on both dark & light themes for visual QA
  public static void SavePreviewSheet(string path) {
    int W = 980, H = 560;
    var dv = new DrawingVisual();
    RenderOptions.SetBitmapScalingMode(dv, BitmapScalingMode.HighQuality);

    string[] kinds = new[] { "qidian", "screenshot", "sysbox", "textkit" };
    string[] titles = new[] { "QiDian App", "Screenshot & OCR", "SysBox", "TextKit" };
    int[] sizes = new[] { 128, 48, 32, 16 };

    using (var dc = dv.RenderOpen()) {
      // Dark top half, light bottom half
      dc.DrawRectangle(Solid("#14161C"), null, new Rect(0, 0, W, H / 2));
      dc.DrawRectangle(Solid("#F4F6FA"), null, new Rect(0, H / 2, W, H / 2));
      dc.DrawLine(MakePen(Solid("#64748B", 70), 1.0), new Point(0, H / 2), new Point(W, H / 2));

      var tf = new Typeface(new FontFamily("Segoe UI"), FontStyles.Normal, FontWeights.SemiBold, FontStretches.Normal);
      var tfSub = new Typeface(new FontFamily("Segoe UI"), FontStyles.Normal, FontWeights.Normal, FontStretches.Normal);

      for (int row = 0; row < 2; row++) {
        bool dark = row == 0;
        double yBase = row * (H / 2);
        var txtBrush = dark ? Solid("#E2E8F0") : Solid("#1E293B");
        var subBrush = dark ? Solid("#94A3B8") : Solid("#64748B");

        var modeLbl = new FormattedText(dark ? "DARK SURFACE (#14161C)" : "LIGHT SURFACE (#F4F6FA)",
          CultureInfo.InvariantCulture, FlowDirection.LeftToRight, tfSub, 11, subBrush, 1.0);
        dc.DrawText(modeLbl, new Point(28, yBase + 16));

        for (int col = 0; col < 4; col++) {
          double cx = 36 + col * 234;
          var lbl = new FormattedText(titles[col], CultureInfo.InvariantCulture, FlowDirection.LeftToRight, tf, 14, txtBrush, 1.0);
          dc.DrawText(lbl, new Point(cx, yBase + 40));

          // Large 128px preview
          byte[] b128 = RenderPngBytes(kinds[col], 256, false);
          var bmp128 = BitmapFrame.Create(new MemoryStream(b128));
          dc.DrawImage(bmp128, new Rect(cx, yBase + 68, 128, 128));

          // Smaller sizes stacked to the right (48, 32, 16)
          double sx = cx + 144;
          double sy = yBase + 70;
          for (int si = 1; si < sizes.Length; si++) {
            int sz = sizes[si];
            bool cmp = (kinds[col] == "qidian" && sz <= 32);
            byte[] b = RenderPngBytes(kinds[col], sz, cmp);
            var bmp = BitmapFrame.Create(new MemoryStream(b));
            dc.DrawImage(bmp, new Rect(sx, sy, sz, sz));
            var szLbl = new FormattedText(sz + "px", CultureInfo.InvariantCulture, FlowDirection.LeftToRight, tfSub, 10, subBrush, 1.0);
            dc.DrawText(szLbl, new Point(sx + sz + 8, sy + Math.Max(0, (sz - 12) / 2.0)));
            sy += sz + 14;
          }
        }
      }
    }

    var rtb = new RenderTargetBitmap(W, H, 96, 96, PixelFormats.Pbgra32);
    rtb.Render(dv);
    rtb.Freeze();
    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
    var enc = new PngBitmapEncoder();
    enc.Frames.Add(BitmapFrame.Create(rtb));
    using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write)) {
      enc.Save(fs);
    }
  }
}
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies @('PresentationCore', 'PresentationFramework', 'WindowsBase', 'System.Xaml')

# 1. App & Installer & Tray icons
[BrandIconBuilder]::SavePng((Join-Path $root 'assets\icon.png'), 'qidian', 1024, $false)
[BrandIconBuilder]::SavePng((Join-Path $root 'assets\icon-256.png'), 'qidian', 256, $false)
[BrandIconBuilder]::SavePng((Join-Path $root 'assets\tray.png'), 'qidian', 64, $true)
[BrandIconBuilder]::SavePng((Join-Path $root 'assets\tray-32.png'), 'qidian', 32, $true)
[BrandIconBuilder]::SaveMultiSizeIco((Join-Path $root 'assets\icon.ico'), 'qidian', [int[]]@(16, 24, 32, 48, 64, 128, 256))

# 2. Plugin logos
[BrandIconBuilder]::SavePng((Join-Path $root 'plugins\screenshot\logo.png'), 'screenshot', 256, $false)
[BrandIconBuilder]::SavePng((Join-Path $root 'optional-plugins\sysbox\logo.png'), 'sysbox', 256, $false)
[BrandIconBuilder]::SavePng((Join-Path $root 'optional-plugins\textkit\logo.png'), 'textkit', 256, $false)

if ($PreviewOut) {
  $PreviewOut = [System.IO.Path]::GetFullPath($PreviewOut)
  [BrandIconBuilder]::SavePreviewSheet($PreviewOut)
}

Write-Host 'Brand & plugin icons generated successfully.'
