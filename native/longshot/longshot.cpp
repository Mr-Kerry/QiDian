// 长截图：对指定屏幕矩形连续截取并按重叠行拼接成一张长图。
// 支持悬浮控制条随时点击「完成」/「取消」，或按 Esc / Space / Enter 立即完成。
//
// 用法：
//   longshot.exe --x 100 --y 200 --w 900 --h 600 --out C:\temp\long.png [--max 60000] [--step 2]
//
// 输出一行 JSON：{"ok":true,"path":"...","width":900,"height":3120,"frames":6}
// 取消：{"ok":false,"canceled":true}
// 失败：{"ok":false,"error":"..."}

#define NOMINMAX
#include <windows.h>
#include "../dpi.h"
#include <algorithm>
namespace Gdiplus { using std::min; using std::max; }
#include <gdiplus.h>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

using namespace Gdiplus;

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ole32.lib")

static std::string JsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) { char buf[8]; sprintf_s(buf, "\\u%04x", c); out += buf; }
        else out += (char)c;
    }
  }
  return out;
}

static std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  const int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string out((size_t)len, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), out.data(), len, nullptr, nullptr);
  return out;
}

struct CapRegion {
  int x = 0, y = 0, w = 0, h = 0;
};

static bool g_longDebug = false;
static int g_w = 0;
static int g_h = 0;
static HDC g_mem = nullptr;
static HBITMAP g_bmp = nullptr;
static HGDIOBJ g_old = nullptr;
static uint8_t* g_bits = nullptr;

// ---------------- 悬浮控制条（随时可完成 / 取消） ----------------
static HWND g_hudHwnd = nullptr;
static bool g_stopRequested = false;
static bool g_cancelRequested = false;
static int g_hudFrames = 1;
static int g_hudHeight = 0;
static int g_hudW = 368;
static int g_hudH = 44;
static RECT g_finishBtnRect{};
static RECT g_cancelBtnRect{};
static int g_hudHover = 0;  // 0 none, 1 finish, 2 cancel

static void BuildRoundedPath(GraphicsPath& path, const RectF& r, REAL radius) {
  path.Reset();
  const REAL d = std::min(radius * 2.0f, std::min(r.Width, r.Height));
  path.AddArc(r.X, r.Y, d, d, 180.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y, d, d, 270.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y + r.Height - d, d, d, 0.0f, 90.0f);
  path.AddArc(r.X, r.Y + r.Height - d, d, d, 90.0f, 90.0f);
  path.CloseFigure();
}

static void FillRounded(Graphics& g, const RectF& r, REAL radius, Color color) {
  GraphicsPath path;
  BuildRoundedPath(path, r, radius);
  SolidBrush brush(color);
  g.FillPath(&brush, &path);
}

static void StrokeRounded(Graphics& g, const RectF& r, REAL radius, Color color, REAL width) {
  GraphicsPath path;
  BuildRoundedPath(path, r, radius);
  Pen pen(color, width);
  g.DrawPath(&pen, &path);
}

static void PaintHud(HWND hwnd, HDC dc) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  const int w = rc.right - rc.left;
  const int h = rc.bottom - rc.top;
  if (w <= 0 || h <= 0) return;

  HDC mem = CreateCompatibleDC(dc);
  if (!mem) return;
  HBITMAP bmp = CreateCompatibleBitmap(dc, w, h);
  if (!bmp) { DeleteDC(mem); return; }
  HGDIOBJ old = SelectObject(mem, bmp);

  {
    Graphics g(mem);
    g.SetSmoothingMode(SmoothingModeAntiAlias);
    g.SetTextRenderingHint(TextRenderingHintClearTypeGridFit);

    // Clean obsidian card background
    SolidBrush bg(Color(255, 22, 26, 35));
    g.FillRectangle(&bg, 0, 0, w, h);
    Pen border(Color(255, 58, 68, 88), 1.0f);
    g.DrawRectangle(&border, 0.5f, 0.5f, (REAL)(w - 1), (REAL)(h - 1));

    // Pulsing live indicator dot
    SolidBrush dotHalo(Color(70, 59, 130, 246));
    SolidBrush dotCore(Color(255, 96, 165, 250));
    g.FillEllipse(&dotHalo, 12.0f, (REAL)(h / 2 - 7), 14.0f, 14.0f);
    g.FillEllipse(&dotCore, 15.0f, (REAL)(h / 2 - 4), 8.0f, 8.0f);

    FontFamily fam(L"Microsoft YaHei UI");
    Font titleFont(&fam, 12.5f, FontStyleRegular, UnitPixel);
    Font btnFont(&fam, 12.0f, FontStyleBold, UnitPixel);

    wchar_t status[96]{};
    swprintf_s(status, L"长截图 · %d 帧 (%d px)", g_hudFrames, g_hudHeight);
    StringFormat leftFmt;
    leftFmt.SetAlignment(StringAlignmentNear);
    leftFmt.SetLineAlignment(StringAlignmentCenter);
    SolidBrush txtBrush(Color(255, 238, 242, 248));
    g.DrawString(status, -1, &titleFont, RectF(32.0f, 0.0f, (REAL)(g_finishBtnRect.left - 38), (REAL)h), &leftFmt, &txtBrush);

    StringFormat centerFmt;
    centerFmt.SetAlignment(StringAlignmentCenter);
    centerFmt.SetLineAlignment(StringAlignmentCenter);

    // Finish button (primary sapphire)
    const RectF finR((REAL)g_finishBtnRect.left, (REAL)g_finishBtnRect.top,
                     (REAL)(g_finishBtnRect.right - g_finishBtnRect.left),
                     (REAL)(g_finishBtnRect.bottom - g_finishBtnRect.top));
    FillRounded(g, finR, 7.0f, g_hudHover == 1 ? Color(255, 59, 130, 246) : Color(255, 37, 99, 235));
    SolidBrush whiteBrush(Color(255, 255, 255, 255));
    g.DrawString(L"完成 (Esc)", -1, &btnFont, finR, &centerFmt, &whiteBrush);

    // Cancel button
    const RectF canR((REAL)g_cancelBtnRect.left, (REAL)g_cancelBtnRect.top,
                     (REAL)(g_cancelBtnRect.right - g_cancelBtnRect.left),
                     (REAL)(g_cancelBtnRect.bottom - g_cancelBtnRect.top));
    FillRounded(g, canR, 7.0f, g_hudHover == 2 ? Color(255, 52, 60, 78) : Color(255, 34, 40, 54));
    StrokeRounded(g, canR, 7.0f, Color(255, 68, 78, 98), 1.0f);
    SolidBrush mutedBrush(Color(255, 206, 214, 228));
    g.DrawString(L"取消", -1, &titleFont, canR, &centerFmt, &mutedBrush);

    g.Flush(FlushIntentionSync);
  }

  BitBlt(dc, 0, 0, w, h, mem, 0, 0, SRCCOPY);
  SelectObject(mem, old);
  DeleteObject(bmp);
  DeleteDC(mem);
}

static LRESULT CALLBACK HudWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_MOUSEACTIVATE:
      return MA_NOACTIVATE;
    case WM_ERASEBKGND:
      return 1;
    case WM_MOUSEMOVE: {
      POINT pt{ (short)LOWORD(lp), (short)HIWORD(lp) };
      int next = PtInRect(&g_finishBtnRect, pt) ? 1 : (PtInRect(&g_cancelBtnRect, pt) ? 2 : 0);
      if (next != g_hudHover) {
        g_hudHover = next;
        InvalidateRect(hwnd, nullptr, FALSE);
      }
      return 0;
    }
    case WM_LBUTTONDOWN: {
      POINT pt{ (short)LOWORD(lp), (short)HIWORD(lp) };
      if (PtInRect(&g_finishBtnRect, pt)) {
        g_stopRequested = true;
      } else if (PtInRect(&g_cancelBtnRect, pt)) {
        g_cancelRequested = true;
      }
      return 0;
    }
    case WM_SETCURSOR: {
      POINT pt{};
      GetCursorPos(&pt);
      ScreenToClient(hwnd, &pt);
      const bool onBtn = PtInRect(&g_finishBtnRect, pt) || PtInRect(&g_cancelBtnRect, pt);
      SetCursor(LoadCursor(nullptr, onBtn ? IDC_HAND : IDC_ARROW));
      return TRUE;
    }
    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC dc = BeginPaint(hwnd, &ps);
      if (dc) PaintHud(hwnd, dc);
      EndPaint(hwnd, &ps);
      return 0;
    }
    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

static void CreateHud(const CapRegion& region) {
  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = HudWndProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
  wc.lpszClassName = L"QiDianLongshotHud";
  RegisterClassExW(&wc);

  const int w = g_hudW;
  const int h = g_hudH;
  g_cancelBtnRect = { w - 62, 8, w - 10, h - 8 };
  g_finishBtnRect = { g_cancelBtnRect.left - 94, 8, g_cancelBtnRect.left - 8, h - 8 };

  POINT anchor{ region.x + region.w / 2, region.y + region.h / 2 };
  MONITORINFO mi{};
  mi.cbSize = sizeof(mi);
  RECT work{ 0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN) };
  HMONITOR mon = MonitorFromPoint(anchor, MONITOR_DEFAULTTONEAREST);
  if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;

  // Position cleanly OUTSIDE the capture region so it never intrudes on BitBlt
  int hx = region.x + (region.w - w) / 2;
  int hy = region.y + region.h + 12;
  if (hy + h > work.bottom - 6) hy = region.y - h - 12;
  if (hy < work.top + 6) {
    hy = std::max((int)work.top + 12, std::min((int)work.bottom - h - 12, region.y + 12));
    if (region.x + region.w + 12 + w <= work.right - 6) hx = region.x + region.w + 12;
    else if (region.x - 12 - w >= work.left + 6) hx = region.x - 12 - w;
  }
  hx = std::max((int)work.left + 8, std::min((int)work.right - w - 8, hx));
  hy = std::max((int)work.top + 8, std::min((int)work.bottom - h - 8, hy));

  g_hudHwnd = CreateWindowExW(
      WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
      L"QiDianLongshotHud", L"QiDian Longshot",
      WS_POPUP, hx, hy, w, h,
      nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!g_hudHwnd) return;

  // Rounded window region
  HRGN rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, 18, 18);
  if (rgn) SetWindowRgn(g_hudHwnd, rgn, TRUE);

  // Exclude HUD from BitBlt screen capture on Win10 2004+ / Win11
  constexpr DWORD kExcludeFromCapture = 0x00000011;
  SetWindowDisplayAffinity(g_hudHwnd, kExcludeFromCapture);

  ShowWindow(g_hudHwnd, SW_SHOWNOACTIVATE);
  UpdateWindow(g_hudHwnd);
}

static void UpdateHud(int frames, int height) {
  g_hudFrames = frames;
  g_hudHeight = height;
  if (g_hudHwnd && IsWindow(g_hudHwnd)) {
    InvalidateRect(g_hudHwnd, nullptr, FALSE);
    UpdateWindow(g_hudHwnd);
  }
}

static void DestroyHud() {
  if (g_hudHwnd && IsWindow(g_hudHwnd)) DestroyWindow(g_hudHwnd);
  g_hudHwnd = nullptr;
}

static bool PollUserStop() {
  MSG msg{};
  while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  if ((GetAsyncKeyState(VK_ESCAPE) & 0x8000) ||
      (GetAsyncKeyState(VK_SPACE) & 0x8000) ||
      (GetAsyncKeyState(VK_RETURN) & 0x8000)) {
    g_stopRequested = true;
  }
  return g_stopRequested || g_cancelRequested;
}

// Responsive sleep that lets user click「完成」/「取消」or press Esc/Space/Enter anytime
static bool WaitResponsive(int totalMs) {
  const ULONGLONG deadline = GetTickCount64() + (ULONGLONG)std::max(0, totalMs);
  for (;;) {
    if (PollUserStop()) return false;
    const ULONGLONG now = GetTickCount64();
    if (now >= deadline) return true;
    const DWORD slice = (DWORD)std::min<ULONGLONG>(20, deadline - now);
    Sleep(slice);
  }
}

static bool InitCapture(const CapRegion& r) {
  g_w = r.w;
  g_h = r.h;
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = g_w;
  bmi.bmiHeader.biHeight = -g_h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  HDC screen = GetDC(nullptr);
  g_mem = CreateCompatibleDC(screen);
  g_bmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, (void**)&g_bits, nullptr, 0);
  ReleaseDC(nullptr, screen);
  if (!g_mem || !g_bmp || !g_bits) return false;
  g_old = SelectObject(g_mem, g_bmp);
  return g_old && g_old != HGDI_ERROR;
}

static bool Grab(const CapRegion& r) {
  HDC screen = GetDC(nullptr);
  const BOOL ok = BitBlt(g_mem, 0, 0, r.w, r.h, screen, r.x, r.y, SRCCOPY | CAPTUREBLT);
  ReleaseDC(nullptr, screen);
  if (!ok || !GdiFlush()) return false;
  for (size_t i = 3; i < (size_t)g_w * g_h * 4; i += 4) g_bits[i] = 255;
  return true;
}

static uint64_t RowHash(const uint8_t* row, int w) {
  uint64_t h = 1469598103934665603ull;
  const int start = w > 52 ? 2 : 0;
  const int end = w > 52 ? w - 26 : w;
  for (int x = start; x < end; x += 7) {
    const uint8_t* p = row + (size_t)x * 4;
    h ^= (uint64_t)p[0] + ((uint64_t)p[1] << 8) + ((uint64_t)p[2] << 16);
    h *= 1099511628211ull;
  }
  return h;
}

struct Frame {
  std::vector<uint64_t> rows;
  uint64_t hash = 0;
};

static Frame HashFrame() {
  Frame f;
  f.rows.resize((size_t)g_h);
  uint64_t all = 1469598103934665603ull;
  for (int y = 0; y < g_h; ++y) {
    f.rows[(size_t)y] = RowHash(g_bits + (size_t)y * g_w * 4, g_w);
    all ^= f.rows[(size_t)y];
    all *= 1099511628211ull;
  }
  f.hash = all;
  return f;
}

static void SendWheel(int delta) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi.dwFlags = MOUSEEVENTF_WHEEL;
  in.mi.mouseData = (DWORD)delta;
  SendInput(1, &in, sizeof(in));
}

static bool SavePng(const std::wstring& file, const std::vector<uint8_t>& canvas, int w, int h) {
  Bitmap bmp(w, h, PixelFormat32bppARGB);
  if (bmp.GetLastStatus() != Ok) return false;
  BitmapData data{};
  Rect rect(0, 0, w, h);
  if (bmp.LockBits(&rect, ImageLockModeWrite, PixelFormat32bppARGB, &data) != Ok) return false;
  for (int y = 0; y < h; ++y) {
    memcpy((uint8_t*)data.Scan0 + (size_t)y * data.Stride, canvas.data() + (size_t)y * w * 4, (size_t)w * 4);
  }
  bmp.UnlockBits(&data);
  CLSID png{};
  if (FAILED(CLSIDFromString(L"{557CF406-1A04-11D3-9A73-0000F81EF32E}", &png))) return false;
  return bmp.Save(file.c_str(), &png, nullptr) == Ok;
}

int wmain(int argc, wchar_t** argv) try {
  EnableBestDpiAwareness();
  g_longDebug = GetEnvironmentVariableW(L"QIDIAN_LONGSHOT_DEBUG", nullptr, 0) != 0;

  CapRegion region;
  std::wstring outFile;
  int maxHeight = 60000;
  int step = 3;
  int waitMs = 220;
  for (int i = 1; i < argc; ++i) {
    const std::wstring key = argv[i];
    if (i + 1 >= argc) break;
    if (key == L"--x") region.x = _wtoi(argv[++i]);
    else if (key == L"--y") region.y = _wtoi(argv[++i]);
    else if (key == L"--w") region.w = _wtoi(argv[++i]);
    else if (key == L"--h") region.h = _wtoi(argv[++i]);
    else if (key == L"--out") outFile = argv[++i];
    else if (key == L"--max") maxHeight = _wtoi(argv[++i]);
    else if (key == L"--step") step = _wtoi(argv[++i]);
    else if (key == L"--wait") waitMs = _wtoi(argv[++i]);
  }
  if (region.w < 4 || region.h < 4 || outFile.empty()) {
    printf("{\"ok\":false,\"error\":\"bad args\"}\n");
    return 1;
  }
  if (region.w > 4000) region.w = 4000;
  if (region.h > 2000) region.h = 2000;
  {
    const long long budget = 256LL * 1024 * 1024;
    const long long cap = budget / ((long long)region.w * 4);
    if (cap > 0 && maxHeight > cap) maxHeight = (int)cap;
  }
  if (maxHeight < region.h) maxHeight = region.h;
  if (step < 1) step = 1;
  if (waitMs < 40) waitMs = 40;

  GdiplusStartupInput input;
  ULONG_PTR token = 0;
  if (GdiplusStartup(&token, &input, nullptr) != Ok) { puts("{\"ok\":false,\"error\":\"GDI+ startup failed\"}"); return 1; }
  struct Cleanup {
    ULONG_PTR token;
    POINT cursor{};
    bool restore = false;
    ~Cleanup() {
      DestroyHud();
      if (restore) SetCursorPos(cursor.x, cursor.y);
      if (g_mem && g_old && g_old != HGDI_ERROR) SelectObject(g_mem, g_old);
      if (g_bmp) DeleteObject(g_bmp);
      if (g_mem) DeleteDC(g_mem);
      GdiplusShutdown(token);
    }
  } cleanup{token};

  if (!InitCapture(region)) {
    printf("{\"ok\":false,\"error\":\"capture init failed\"}\n");
    return 1;
  }

  while ((GetAsyncKeyState(VK_ESCAPE) | GetAsyncKeyState(VK_SPACE) |
          GetAsyncKeyState(VK_RETURN)) & 0x8000) Sleep(15);
  cleanup.restore = GetCursorPos(&cleanup.cursor) != FALSE;
  if (!cleanup.restore) { puts("{\"ok\":false,\"error\":\"cursor unavailable\"}"); return 1; }
  step = std::min(step, 120);
  waitMs = std::min(waitMs, 60000);
  const POINT center{ region.x + region.w / 2, region.y + region.h / 2 };
  HWND target = GetAncestor(WindowFromPoint(center), GA_ROOT);
  if (target) {
    const HWND fg = GetForegroundWindow();
    const DWORD fgThread = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
    const DWORD me = GetCurrentThreadId();
    if (fgThread && fgThread != me) AttachThreadInput(me, fgThread, TRUE);
    SetForegroundWindow(target);
    if (fgThread && fgThread != me) AttachThreadInput(me, fgThread, FALSE);
  }
  SetCursorPos(center.x, center.y);

  CreateHud(region);
  WaitResponsive(160);

  std::vector<uint8_t> canvas;
  int canvasH = 0;
  int frames = 0;
  int stalls = 0;

  auto appendRows = [&](int fromRow) {
    const int rows = g_h - fromRow;
    if (rows <= 0) return 0;
    if (canvasH + rows > maxHeight) return 0;
    canvas.resize((size_t)(canvasH + rows) * g_w * 4);
    memcpy(canvas.data() + (size_t)canvasH * g_w * 4,
           g_bits + (size_t)fromRow * g_w * 4,
           (size_t)rows * g_w * 4);
    canvasH += rows;
    return rows;
  };

  if (!Grab(region)) {
    printf("{\"ok\":false,\"error\":\"first grab failed\"}\n");
    return 1;
  }
  appendRows(0);
  frames = 1;
  UpdateHud(frames, canvasH);
  Frame prev = HashFrame();

  auto bandVariance = [&](int fromRow, int rows) {
    int lo = 255;
    int hi = 0;
    const int stepY = std::max(1, rows / 8);
    for (int y = fromRow; y < fromRow + rows; y += stepY) {
      const uint8_t* row = g_bits + (size_t)y * g_w * 4;
      for (int x = 2; x < g_w - 26; x += 11) {
        const int v = (row[(size_t)x * 4] + row[(size_t)x * 4 + 1] + row[(size_t)x * 4 + 2]) / 3;
        lo = std::min(lo, v);
        hi = std::max(hi, v);
      }
    }
    return hi - lo;
  };

  int staticTop = 0;
  int staticBottom = 0;
  std::vector<uint8_t> footer;
  int footerRows = 0;
  bool partial = false;
  auto scroll = [&](int delta) {
    int waitTries = 0;
    while (target && IsWindow(target)) {
      POINT pt{};
      if (GetCursorPos(&pt) && GetAncestor(WindowFromPoint(pt), GA_ROOT) == target &&
          GetAncestor(WindowFromPoint(center), GA_ROOT) == target) {
        SendWheel(delta);
        return true;
      }
      if (++waitTries > 25) {
        partial = true;
        return false;
      }
      if (!WaitResponsive(80)) return false;
    }
    partial = true;
    return false;
  };
  int recoveries = 0;
  int added = 0;
  int iter = 0;
  for (; iter < 120 && canvasH < maxHeight; ++iter) {
    if (PollUserStop()) break;
    if (!scroll(-120 * step)) break;

    Frame settled;
    bool got = false;
    Frame lastPoll;
    bool hasLast = false;
    for (int poll = 0; poll < 30; ++poll) {
      if (!WaitResponsive(poll == 0 ? waitMs : 60)) break;
      if (!Grab(region)) break;
      Frame cur = HashFrame();
      if (hasLast && cur.hash == lastPoll.hash) {
        settled = cur;
        got = true;
        break;
      }
      lastPoll = cur;
      hasLast = true;
    }
    if (g_stopRequested || g_cancelRequested) break;
    if (!got) {
      if (!Grab(region)) { partial = true; break; }
      settled = HashFrame();
    }

    if (settled.hash == prev.hash) {
      ++stalls;
      if (stalls >= 2) break;
      continue;
    }
    stalls = 0;

    int topRun = 0;
    int bottomRun = 0;
    const int maxBand = std::min(g_h / 3, 220);
    while (topRun < maxBand && settled.rows[(size_t)topRun] == prev.rows[(size_t)topRun]) ++topRun;
    while (bottomRun < maxBand &&
           settled.rows[(size_t)(g_h - 1 - bottomRun)] == prev.rows[(size_t)(g_h - 1 - bottomRun)]) {
      ++bottomRun;
    }
    staticTop = (topRun >= 12 && bandVariance(0, topRun) >= 12) ? topRun : 0;
    staticBottom = (bottomRun >= 12 && bandVariance(g_h - bottomRun, bottomRun) >= 12) ? bottomRun : 0;

    int top = staticTop;
    int bottom = staticBottom;
    int scrollH = g_h - top - bottom;
    if (scrollH < 48) {
      top = 0;
      bottom = 0;
      scrollH = g_h;
    }

    if (footer.empty() && bottom > 0 && canvasH > bottom + 64) {
      footerRows = bottom;
      canvasH -= bottom;
      footer.assign(canvas.begin() + (size_t)canvasH * g_w * 4, canvas.end());
      canvas.resize((size_t)canvasH * g_w * 4);
    }
    bottom = footerRows;
    scrollH = g_h - top - bottom;

    int best = -1;
    const int upper = std::min(canvasH, scrollH);
    for (int m = upper; m >= 16; --m) {
      int match = 0;
      const int stepRows = (m > 400) ? 2 : 1;
      int tested = 0;
      for (int i = 0; i < m; i += stepRows) {
        const size_t ci = (size_t)(canvasH - m + i);
        const uint64_t ch = RowHash(canvas.data() + ci * g_w * 4, g_w);
        if (ch == settled.rows[(size_t)(top + i)]) ++match;
        ++tested;
      }
      if (tested > 0 && (double)match / tested >= 0.98) {
        int checked = 0, mismatch = 0;
        for (int y = 0; y < m; y += std::max(1, m / 48)) {
          const auto* a = canvas.data() + (size_t)(canvasH - m + y) * g_w * 4;
          const auto* b = g_bits + (size_t)(top + y) * g_w * 4;
          for (int x = 0; x < g_w; x += std::max(1, g_w / 64)) {
            ++checked;
            if (memcmp(a + 4*x, b + 4*x, 3)) ++mismatch;
          }
        }
        if (mismatch * 50 > checked) continue;
        best = m;
        break;
      }
    }

    if (best < 0) {
      if (step > 1 && recoveries < 4) {
        if (!scroll(120 * step)) break;
        if (!WaitResponsive(waitMs + 100)) break;
        step = std::max(1, step - 1);
        ++recoveries;
        continue;
      }
      partial = true;
      break;
    } else {
      const int appendFrom = top + best;
      const int appendTo = g_h - bottom;
      const int rows = appendTo - appendFrom;
      added = 0;
      if (rows > 0) {
        if (canvasH + rows + footerRows <= maxHeight) {
          canvas.resize((size_t)(canvasH + rows) * g_w * 4);
          memcpy(canvas.data() + (size_t)canvasH * g_w * 4,
                 g_bits + (size_t)appendFrom * g_w * 4,
                 (size_t)rows * g_w * 4);
          canvasH += rows;
          added = rows;
        } else {
          partial = true;
        }
      }
      if (added > 0) {
        if (added < scrollH / 6 && step > 1) --step;
        else if (added > scrollH * 5 / 6 && step < 6) ++step;
      }
    }
    if (added <= 0) break;
    ++frames;
    UpdateHud(frames, canvasH);
    prev = settled;
  }
  if (!g_stopRequested && !g_cancelRequested && (iter >= 120 || canvasH >= maxHeight)) {
    partial = true;
  }


  if (g_cancelRequested) {
    printf("{\"ok\":false,\"canceled\":true}\n");
    fflush(stdout);
    return 0;
  }

  canvas.insert(canvas.end(), footer.begin(), footer.end());
  canvasH += footerRows;
  if (canvasH < 1) {
    printf("{\"ok\":false,\"error\":\"nothing captured\"}\n");
    return 1;
  }

  if (!SavePng(outFile, canvas, g_w, canvasH)) {
    wchar_t profile[MAX_PATH]{};
    const DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, MAX_PATH);
    bool savedFallback = false;
    if (n > 0 && n < MAX_PATH - 64) {
      const std::wstring base = std::wstring(profile) + L"\\AppData\\LocalLow";
      const std::wstring appDir = base + L"\\QiDian";
      const std::wstring tmpDir = appDir + L"\\Temp";
      CreateDirectoryW(base.c_str(), nullptr);
      CreateDirectoryW(appDir.c_str(), nullptr);
      CreateDirectoryW(tmpDir.c_str(), nullptr);
      wchar_t fname[96]{};
      swprintf_s(fname, L"\\qidian-long-%lu-%llu.png",
                 (unsigned long)GetCurrentProcessId(), (unsigned long long)GetTickCount64());
      const std::wstring alt = tmpDir + fname;
      if (SavePng(alt, canvas, g_w, canvasH)) {
        outFile = alt;
        savedFallback = true;
      }
    }
    if (!savedFallback) {
      printf("{\"ok\":false,\"error\":\"save failed\"}\n");
      return 1;
    }
  }

  printf("{\"ok\":true,\"path\":\"%s\",\"width\":%d,\"height\":%d,\"frames\":%d,\"partial\":%s}\n",
         JsonEscape(WideToUtf8(outFile)).c_str(), g_w, canvasH, frames, partial ? "true" : "false");
  fflush(stdout);

  return 0;
} catch (...) {
  puts("{\"ok\":false,\"error\":\"capture failed\"}");
  return 1;
}
