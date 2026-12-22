// QiDian 贴图窗口
//
// 贴图操作：贴在选区内原位、左键拖动、滚轮缩放（锚定光标）、
// 拖角等比缩放、Ctrl+滚轮调透明度、双击进入编辑、右键菜单、Esc 关闭。
//
// 用法：pin-window.exe <png> [x y width height]
// stdout：{"action":"ocr","path":"..."}
#define NOMINMAX
#include <windows.h>
#include "../dpi.h"
#include <commdlg.h>
#include <dwmapi.h>
#include <algorithm>
namespace Gdiplus { using std::min; using std::max; }
#include <gdiplus.h>
#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <filesystem>
#include <vector>
#include <iostream>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "comdlg32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

using namespace Gdiplus;

// 贴图之间通过临时目录交换位置信息，实现互相吸附
static std::wstring PinsDir() {
  wchar_t temp[MAX_PATH]{};
  const DWORD n = GetTempPathW(MAX_PATH, temp);
  if (!n) return L"";
  return std::wstring(temp) + L"qidian-pins";
}

static std::wstring SelfRectFile() {
  const std::wstring dir = PinsDir();
  if (dir.empty()) return L"";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\" + std::to_wstring(GetCurrentProcessId()) + L".txt";
}

static void WriteSelfRect(HWND hwnd) {
  if (!hwnd) return;
  const std::wstring file = SelfRectFile();
  if (file.empty()) return;
  RECT r{};
  if (!GetWindowRect(hwnd, &r)) return;
  FILE* fp = nullptr;
  if (_wfopen_s(&fp, file.c_str(), L"w") != 0 || !fp) return;
  fprintf(fp, "%ld %ld %ld %ld\n", r.left, r.top, r.right, r.bottom);
  fclose(fp);
}

static std::vector<RECT> OtherPinRects() {
  std::vector<RECT> out;
  const std::wstring dir = PinsDir();
  if (dir.empty()) return out;
  std::error_code ec;
  for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
    if (ec) break;
    const std::wstring name = entry.path().filename().wstring();
    if (name.size() < 5 || name.substr(name.size() - 4) != L".txt") continue;
    const std::wstring stem = name.substr(0, name.size() - 4);
    const DWORD pid = (DWORD)_wtoi(stem.c_str());
    if (!pid || pid == GetCurrentProcessId()) continue;
    HANDLE probe = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!probe) {
      if (GetLastError() == ERROR_INVALID_PARAMETER) DeleteFileW(entry.path().c_str());
      continue;
    }
    const DWORD state = WaitForSingleObject(probe, 0);
    wchar_t image[32768];
    DWORD length = _countof(image);
    const bool known = state == WAIT_TIMEOUT && QueryFullProcessImageNameW(probe, 0, image, &length);
    CloseHandle(probe);
    if (state == WAIT_OBJECT_0 || (known && _wcsicmp(std::filesystem::path(image).filename().c_str(), L"pin-window.exe"))) {
      DeleteFileW(entry.path().c_str());
      continue;
    }
    if (!known) continue;
    FILE* fp = nullptr;
    if (_wfopen_s(&fp, entry.path().c_str(), L"r") != 0 || !fp) continue;
    long l = 0, t = 0, rr = 0, b = 0;
    if (fscanf_s(fp, "%ld %ld %ld %ld", &l, &t, &rr, &b) == 4 && rr > l && b > t) {
      out.push_back(RECT{ l, t, rr, b });
    }
    fclose(fp);
  }
  return out;
}

static void DeleteSelfRect() {
  const std::wstring file = SelfRectFile();
  if (!file.empty()) DeleteFileW(file.c_str());
}

static Gdiplus::Bitmap* g_image = nullptr;
static int g_imgW = 0;
static int g_imgH = 0;
static double g_zoom = 1.0;
static std::wstring g_imagePath;
static int g_opacity = 255;
static bool g_clickThrough = false;
static bool g_topmost = true;
static bool g_trackingMouse = false;

static bool g_dragging = false;
static POINT g_dragStart{};
static RECT g_dragWindow{};

static int g_resizeCorner = 0;  // 1=左上 2=右上 3=左下 4=右下
static POINT g_resizeStart{};
static RECT g_resizeWindow{};

static int g_hoverCorner = 0;
static bool g_hoverWindow = false;

static const int kCornerSize = 14;
static const int kMinWidth = 60;
static const int kMaxWidth = 8000;
static const int kRadius = 6;
static const int kShadowPad = 12;      // 贴图外扩的内边距，用来画阴影
static const int kShadowAlpha = 78;    // 阴影最深处的 alpha

// 调试日志（QIDIAN_PIN_DEBUG=1）
static FILE* g_debugLog = nullptr;

static void Dbg(const char* fmt, ...) {
  if (!g_debugLog) return;
  va_list args;
  va_start(args, fmt);
  vfprintf(g_debugLog, fmt, args);
  va_end(args);
  fputc('\n', g_debugLog);
  fflush(g_debugLog);
}

static std::string Utf8(const std::wstring& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), (int)value.size(), nullptr, 0, nullptr, nullptr);
  std::string out((size_t)size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.c_str(), (int)value.size(), out.data(), size, nullptr, nullptr);
  return out;
}

static std::string JsonEscape(const std::string& value) {
  std::string out;
  for (char c : value) {
    if (c == '\\' || c == '"') { out += '\\'; out += c; }
    else out += c;
  }
  return out;
}

// ------------------------------------------------------------------ 尺寸

static int CurrentWidth() {
  return std::max(1, (int)std::lround(g_imgW * g_zoom));
}

static int CurrentHeight() {
  return std::max(1, (int)std::lround(g_imgH * g_zoom));
}

// 贴图用 UpdateLayeredWindow 一次提交整张 32bpp 位图：
// 缩放时「新尺寸 + 新像素」在同一次调用里生效，不存在先改窗口大小、再等 WM_PAINT 补图的中间态，
// 也不用 SetWindowRgn 改窗口形状——这两点正是之前闪屏的来源。
static HDC g_surfDc = nullptr;
static HBITMAP g_surfBmp = nullptr;
static HGDIOBJ g_surfOld = nullptr;
static uint8_t* g_surfBits = nullptr;
static int g_surfW = 0;
static int g_surfH = 0;
static bool g_zoomBusy = false;  // 滚轮/拖角连续缩放中

// 原图先解到一张 DIB 上，之后只用 GDI 的 StretchBlt 缩放（比 GDI+ 快一个数量级）
static HDC g_srcDc = nullptr;
static HBITMAP g_srcBmp = nullptr;
static HGDIOBJ g_srcOld = nullptr;

static const UINT_PTR kSettleTimer = 7;
static const UINT kSettleDelayMs = 110;
static const UINT_PTR kPillTimer = 8;
static ULONGLONG g_zoomPillUntil = 0;

static void DestroySurface() {
  if (g_surfDc && g_surfOld) SelectObject(g_surfDc, g_surfOld);
  if (g_surfBmp) DeleteObject(g_surfBmp);
  if (g_surfDc) DeleteDC(g_surfDc);
  g_surfDc = nullptr;
  g_surfBmp = nullptr;
  g_surfOld = nullptr;
  g_surfBits = nullptr;
  g_surfW = 0;
  g_surfH = 0;
}

static void DestroySource() {
  if (g_srcDc && g_srcOld) SelectObject(g_srcDc, g_srcOld);
  if (g_srcBmp) DeleteObject(g_srcBmp);
  if (g_srcDc) DeleteDC(g_srcDc);
  g_srcDc = nullptr;
  g_srcBmp = nullptr;
  g_srcOld = nullptr;
}

static void EnsureSource() {
  if (g_srcDc || !g_image || g_imgW <= 0 || g_imgH <= 0) return;
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = g_imgW;
  bmi.bmiHeader.biHeight = -g_imgH;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC screen = GetDC(nullptr);
  g_srcBmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  g_srcDc = CreateCompatibleDC(screen);
  ReleaseDC(nullptr, screen);
  if (!g_srcBmp || !g_srcDc) {
    if (g_srcBmp) DeleteObject(g_srcBmp);
    if (g_srcDc) DeleteDC(g_srcDc);
    g_srcBmp = nullptr;
    g_srcDc = nullptr;
    return;
  }
  g_srcOld = SelectObject(g_srcDc, g_srcBmp);
  {
    Graphics g(g_srcDc);
    g.SetCompositingMode(CompositingModeSourceCopy);
    g.SetInterpolationMode(InterpolationModeNearestNeighbor);
    g.DrawImage(g_image, RectF(0.0f, 0.0f, (REAL)g_imgW, (REAL)g_imgH));
  }
}

static void EnsureSurface(int w, int h) {
  if (g_surfDc && g_surfW == w && g_surfH == h) return;
  DestroySurface();
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC screen = GetDC(nullptr);
  g_surfBmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  g_surfDc = CreateCompatibleDC(screen);
  ReleaseDC(nullptr, screen);
  if (!g_surfBmp || !g_surfDc) {
    DestroySurface();
    return;
  }
  g_surfOld = SelectObject(g_surfDc, g_surfBmp);
  g_surfBits = (uint8_t*)bits;
  g_surfW = w;
  g_surfH = h;
}

// 圆角：直接把四角 alpha 置 0（分层窗口按逐像素 alpha 合成），带 1px 抗锯齿
static void ApplyRoundedCorners(uint8_t* bits, int surfW, int surfH, int rx, int ry, int rw, int rh, int radius) {
  if (!bits || radius <= 1) return;
  const int r = std::min(std::min(radius, rw / 2), rh / 2);
  for (int corner = 0; corner < 4; ++corner) {
    const bool right = (corner & 1) != 0;
    const bool bottom = (corner & 2) != 0;
    for (int y = 0; y < r; ++y) {
      for (int x = 0; x < r; ++x) {
        const double dx = r - (x + 0.5);
        const double dy = r - (y + 0.5);
        const double dist = std::sqrt(dx * dx + dy * dy);
        const double cov = std::max(0.0, std::min(1.0, r - dist));
        const int alpha = (int)std::lround(cov * 255.0);
        if (alpha >= 255) continue;
        const int px = rx + (right ? (rw - 1 - x) : x);
        const int py = ry + (bottom ? (rh - 1 - y) : y);
        if (px < 0 || py < 0 || px >= surfW || py >= surfH) continue;
        uint8_t* p = bits + ((size_t)py * surfW + px) * 4;
        p[0] = (uint8_t)(p[0] * alpha / 255);
        p[1] = (uint8_t)(p[1] * alpha / 255);
        p[2] = (uint8_t)(p[2] * alpha / 255);
        p[3] = (uint8_t)alpha;
      }
    }
  }
}

// 阴影：按像素到图像矩形的距离衰减 alpha，直接写进 DIB（分层窗口按逐像素 alpha 合成）
static void DrawShadow(uint8_t* bits, int surfW, int surfH, int ix, int iy, int iw, int ih, int pad) {
  if (!bits || pad <= 0) return;
  auto plot = [&](int x, int y) {
    const int dx = x < ix ? (ix - x) : (x >= ix + iw ? (x - (ix + iw - 1)) : 0);
    const int dy = y < iy ? (iy - y) : (y >= iy + ih ? (y - (iy + ih - 1)) : 0);
    if (dx == 0 && dy == 0) return;
    const double d = std::sqrt((double)dx * dx + (double)dy * dy);
    if (d > pad) return;
    const double t = 1.0 - d / (double)(pad + 1);
    const int alpha = (int)std::lround((double)kShadowAlpha * t * t);
    if (alpha <= 0) return;
    uint8_t* p = bits + ((size_t)y * surfW + x) * 4;
    p[0] = p[1] = p[2] = 0;
    const int sum = (int)p[3] + alpha;
    p[3] = (uint8_t)(sum > 255 ? 255 : sum);
  };
  for (int y = 0; y < std::min(iy, surfH); ++y) {
    for (int x = 0; x < surfW; ++x) plot(x, y);
  }
  for (int y = iy + ih; y < surfH; ++y) {
    for (int x = 0; x < surfW; ++x) plot(x, y);
  }
  for (int y = iy; y < std::min(iy + ih, surfH); ++y) {
    for (int x = 0; x < ix; ++x) plot(x, y);
    for (int x = ix + iw; x < surfW; ++x) plot(x, y);
  }
}

static void PresentSurface(HWND hwnd, int x, int y, int w, int h) {
  if (!g_surfDc) return;
  POINT dst{ x, y };
  SIZE size{ w, h };
  POINT src{ 0, 0 };
  BLENDFUNCTION blend{};
  blend.BlendOp = AC_SRC_OVER;
  blend.BlendFlags = 0;
  blend.SourceConstantAlpha = (BYTE)g_opacity;
  blend.AlphaFormat = AC_SRC_ALPHA;
  HDC screen = GetDC(nullptr);
  UpdateLayeredWindow(hwnd, screen, &dst, &size, g_surfDc, &src, 0, &blend, ULW_ALPHA);
  ReleaseDC(nullptr, screen);
}

static void DrawOverlay(HDC dc, int ox, int oy, int w, int h);

static void RenderSurface(HWND hwnd, int x, int y, int w, int h, bool fast) {
  if (!g_image || w <= 0 || h <= 0) return;
  EnsureSource();
  if (!g_srcDc) return;
  const int surfW = w + kShadowPad * 2;
  const int surfH = h + kShadowPad * 2;
  EnsureSurface(surfW, surfH);
  if (!g_surfDc) return;

  LARGE_INTEGER freq{}, t0{}, t1{};
  QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&t0);

  if (g_surfBits) memset(g_surfBits, 0, (size_t)surfW * surfH * 4);
  DrawShadow(g_surfBits, surfW, surfH, kShadowPad, kShadowPad, w, h, kShadowPad);

  const int ox = kShadowPad;
  const int oy = kShadowPad;
  if (fast) {
    // 缩放跟手阶段：GDI 最近邻，最省时间
    SetStretchBltMode(g_surfDc, COLORONCOLOR);
    SetBrushOrgEx(g_surfDc, 0, 0, nullptr);
    StretchBlt(g_surfDc, ox, oy, w, h, g_srcDc, 0, 0, g_imgW, g_imgH, SRCCOPY);
  } else {
    // 停手后的最终质量：GDI+ 双三次重采样，边缘明显比 HALFTONE 平滑
    Graphics g(g_surfDc);
    g.SetCompositingMode(CompositingModeSourceCopy);
    g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
    g.SetPixelOffsetMode(PixelOffsetModeHalf);
    g.DrawImage(g_image, RectF((REAL)ox, (REAL)oy, (REAL)w, (REAL)h));
  }

  if (g_surfBits) {
    for (int yy = 0; yy < h; ++yy) {
      uint32_t* row = (uint32_t*)(g_surfBits + (size_t)(oy + yy) * surfW * 4);
      for (int xx = 0; xx < w; ++xx) row[ox + xx] |= 0xFF000000u;
    }
    ApplyRoundedCorners(g_surfBits, surfW, surfH, ox, oy, w, h, kRadius);
  }

  DrawOverlay(g_surfDc, ox, oy, w, h);
  PresentSurface(hwnd, x, y, surfW, surfH);
  QueryPerformanceCounter(&t1);
  Dbg("SURF %dx%d fast=%d %.2fms", w, h, fast ? 1 : 0, (t1.QuadPart - t0.QuadPart) * 1000.0 / (double)freq.QuadPart);
}

// 限制缩放范围：既避免超大窗口，也给每帧位图封顶
static int ClampWidth(int width) {
  const int minW = std::max(24, (int)std::lround(g_imgW * 0.08));
  int maxW = std::min(kMaxWidth, std::max(minW, (int)std::lround(g_imgW * 3.0)));
  const double aspect = (double)g_imgH / std::max(1, g_imgW);
  const double maxPixels = 4.0e6;
  const int budgetW = (int)std::lround(std::sqrt(maxPixels / std::max(0.01, aspect)));
  maxW = std::min(maxW, std::max(minW, budgetW));
  return std::max(minW, std::min(maxW, width));
}

static void BeginZoom(HWND hwnd) {
  g_zoomBusy = true;
  SetTimer(hwnd, kSettleTimer, kSettleDelayMs, nullptr);  // 每次滚轮都重置，松手后触发
}

static void FinishZoom(HWND hwnd) {
  if (!g_zoomBusy) return;
  g_zoomBusy = false;
  KillTimer(hwnd, kSettleTimer);
  RECT rc{};
  GetWindowRect(hwnd, &rc);
  g_zoomPillUntil = GetTickCount64() + 900;
  RenderSurface(hwnd, rc.left, rc.top,
                std::max(1, (int)(rc.right - rc.left) - kShadowPad * 2),
                std::max(1, (int)(rc.bottom - rc.top) - kShadowPad * 2), false);
  WriteSelfRect(hwnd);
  SetTimer(hwnd, kPillTimer, 900, nullptr);
}

static void ResizeWindow(HWND hwnd, int width, int height, bool keepCenter, POINT anchor) {
  width = ClampWidth(width);
  const double aspect = (double)g_imgH / std::max(1, g_imgW);
  height = std::max((int)(kMinWidth * 0.3), (int)std::lround(width * aspect));
  RECT rc{};
  GetWindowRect(hwnd, &rc);
  const int oldImgW = std::max(1, (int)(rc.right - rc.left) - kShadowPad * 2);
  const int oldImgH = std::max(1, (int)(rc.bottom - rc.top) - kShadowPad * 2);
  int x = rc.left + kShadowPad;
  int y = rc.top + kShadowPad;
  if (anchor.x != LONG_MIN) {
    // 以光标为锚点缩放
    const double scale = (double)width / oldImgW;
    x = (int)std::lround(anchor.x - (anchor.x - x) * scale);
    y = (int)std::lround(anchor.y - (anchor.y - y) * scale);
  } else if (keepCenter) {
    x += (oldImgW - width) / 2;
    y += (oldImgH - height) / 2;
  }
  g_zoom = (double)width / std::max(1, g_imgW);
  RenderSurface(hwnd, x - kShadowPad, y - kShadowPad, width, height, g_zoomBusy);
}

static void RefreshWindow(HWND hwnd, bool fast = false) {
  RECT rc{};
  GetWindowRect(hwnd, &rc);
  RenderSurface(hwnd, rc.left, rc.top,
                std::max(1, (int)(rc.right - rc.left) - kShadowPad * 2),
                std::max(1, (int)(rc.bottom - rc.top) - kShadowPad * 2), fast);
}

static void SetOpacity(HWND hwnd, int value) {
  g_opacity = std::max(25, std::min(255, value));
  RECT rc{};
  GetWindowRect(hwnd, &rc);
  PresentSurface(hwnd, rc.left, rc.top, std::max(1, (int)(rc.right - rc.left)), std::max(1, (int)(rc.bottom - rc.top)));
}
static void SetClickThrough(HWND hwnd, bool enabled) {
  if (g_clickThrough == enabled) return;
  g_clickThrough = enabled;
  if (g_clickThrough && (g_trackingMouse || g_hoverWindow || g_hoverCorner != 0)) {
    g_trackingMouse = false;
    g_hoverWindow = false;
    g_hoverCorner = 0;
    RefreshWindow(hwnd, g_zoomBusy);
  }
  LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if (g_clickThrough) ex |= WS_EX_TRANSPARENT;
  else ex &= ~WS_EX_TRANSPARENT;
  SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex);
  SetWindowPos(hwnd, nullptr, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}
static void ToggleClickThrough(HWND hwnd) {
  SetClickThrough(hwnd, !g_clickThrough);
}

// ------------------------------------------------------------------ 复制 / 保存

static bool SavePng(HWND owner) {
  wchar_t file[MAX_PATH] = L"QiDian.png";
  OPENFILENAMEW ofn{};
  ofn.lStructSize = sizeof(ofn);
  ofn.hwndOwner = owner;
  ofn.lpstrFilter = L"PNG 图片\0*.png\0所有文件\0*.*\0";
  ofn.lpstrFile = file;
  ofn.nMaxFile = MAX_PATH;
  ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST;
  ofn.lpstrDefExt = L"png";
  if (!GetSaveFileNameW(&ofn)) return false;
  CLSID png{};
  CLSIDFromString(L"{557CF406-1A04-11D3-9A73-0000F81EF32E}", &png);
  return g_image->Save(file, &png, nullptr) == Ok;
}

static void CopyImage(HWND owner) {
  BitmapData data{};
  Rect rect(0, 0, g_imgW, g_imgH);
  if (g_image->LockBits(&rect, ImageLockModeRead, PixelFormat32bppARGB, &data) != Ok) return;
  const int stride = g_imgW * 4;
  const size_t size = sizeof(BITMAPINFOHEADER) + (size_t)stride * g_imgH;
  HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, size);
  if (mem) {
    BYTE* out = (BYTE*)GlobalLock(mem);
    if (!out) {
      GlobalFree(mem);
      g_image->UnlockBits(&data);
      return;
    }
    BITMAPINFOHEADER* header = (BITMAPINFOHEADER*)out;
    header->biSize = sizeof(BITMAPINFOHEADER);
    header->biWidth = g_imgW;
    header->biHeight = g_imgH;
    header->biPlanes = 1;
    header->biBitCount = 32;
    header->biCompression = BI_RGB;
    header->biSizeImage = stride * g_imgH;
    BYTE* pixels = out + sizeof(BITMAPINFOHEADER);
    for (int y = 0; y < g_imgH; ++y) {
      memcpy(pixels + (size_t)(g_imgH - 1 - y) * stride,
             (BYTE*)data.Scan0 + (size_t)y * data.Stride, stride);
    }
    GlobalUnlock(mem);
    if (OpenClipboard(owner)) {
      EmptyClipboard();
      if (SetClipboardData(CF_DIB, mem)) mem = nullptr;
      CloseClipboard();
    }
  }
  if (mem) GlobalFree(mem);
  g_image->UnlockBits(&data);
}

// ------------------------------------------------------------------ 命中测试

static int CornerAt(HWND hwnd, POINT p) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  const int w = rc.right;
  const int h = rc.bottom;
  const bool left = p.x <= kShadowPad + kCornerSize;
  const bool right = p.x >= w - kShadowPad - kCornerSize;
  const bool top = p.y <= kShadowPad + kCornerSize;
  const bool bottom = p.y >= h - kShadowPad - kCornerSize;
  if (left && top) return 1;
  if (right && top) return 2;
  if (left && bottom) return 3;
  if (right && bottom) return 4;
  return 0;
}

static bool InWindow(HWND hwnd, POINT p) {
  RECT rc{};
  GetClientRect(hwnd, &rc);
  return p.x >= 0 && p.y >= 0 && p.x < rc.right && p.y < rc.bottom;
}

// 以左上角为基准按宽度等比缩放
static void FitWidth(HWND hwnd, int width) {
  width = ClampWidth(width);
  const double aspect = (double)g_imgH / std::max(1, g_imgW);
  const int height = std::max(20, (int)std::lround(width * aspect));
  RECT rc{};
  GetWindowRect(hwnd, &rc);
  g_zoom = (double)width / std::max(1, g_imgW);
  DestroySource();  // 旋转/翻转后原图变了，源位图必须重建
  RenderSurface(hwnd, rc.left, rc.top, width, height, false);
  WriteSelfRect(hwnd);
}

// ------------------------------------------------------------------ 绘制

// 只画边框与四角控制点；图像本身来自缩放缓存，WM_PAINT 里直接 BitBlt
// 这里全部走 GDI（不依赖目标 alpha），避免 GDI+ 在半透明合成上算黑
static HFONT ZoomPillFont() {
  static HFONT font = nullptr;
  if (!font) {
    font = CreateFontW(-12, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                       OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                       DEFAULT_PITCH | FF_DONTCARE, L"Microsoft YaHei UI");
  }
  return font;
}

static void DrawZoomPill(HDC dc, int ox, int oy, int w, int h) {
  if (!g_zoomBusy && GetTickCount64() >= g_zoomPillUntil) return;
  if (w < 90 || h < 56) return;
  wchar_t label[32];
  swprintf_s(label, L"%d%%", (int)std::lround(g_zoom * 100.0));
  HFONT font = ZoomPillFont();
  HGDIOBJ oldFont = SelectObject(dc, font);
  SetBkMode(dc, TRANSPARENT);
  SIZE size{};
  GetTextExtentPoint32W(dc, label, (int)wcslen(label), &size);
  const int padX = 8;
  const int padY = 4;
  RECT box{ ox + 12, oy + 10, ox + 12 + size.cx + padX * 2, oy + 10 + size.cy + padY * 2 };
  HBRUSH bg = CreateSolidBrush(RGB(26, 28, 34));
  FillRect(dc, &box, bg);
  DeleteObject(bg);
  SetTextColor(dc, RGB(255, 255, 255));
  DrawTextW(dc, label, -1, &box, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  SelectObject(dc, oldFont);
}

static void DrawOverlay(HDC dc, int ox, int oy, int w, int h) {
  const COLORREF edge = g_hoverWindow ? RGB(24, 104, 214) : RGB(118, 124, 138);
  HPEN pen = CreatePen(PS_SOLID, 1, edge);
  HGDIOBJ oldPen = SelectObject(dc, pen);
  HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
  Rectangle(dc, ox, oy, ox + w, oy + h);
  SelectObject(dc, oldPen);
  SelectObject(dc, oldBrush);
  DeleteObject(pen);

  if (g_hoverWindow) {
    HBRUSH white = CreateSolidBrush(RGB(255, 255, 255));
    const POINT corners[4] = { { ox + 3, oy + 3 }, { ox + w - 4, oy + 3 }, { ox + 3, oy + h - 4 }, { ox + w - 4, oy + h - 4 } };
    for (int i = 0; i < 4; ++i) {
      RECT box{ corners[i].x - 3, corners[i].y - 3, corners[i].x + 3, corners[i].y + 3 };
      FillRect(dc, &box, white);
      HPEN cornerPen = CreatePen(PS_SOLID, 1, (g_hoverCorner == i + 1) ? RGB(24, 104, 214) : RGB(140, 146, 158));
      HGDIOBJ cp = SelectObject(dc, cornerPen);
      HGDIOBJ cb = SelectObject(dc, GetStockObject(NULL_BRUSH));
      Rectangle(dc, box.left, box.top, box.right, box.bottom);
      SelectObject(dc, cp);
      SelectObject(dc, cb);
      DeleteObject(cornerPen);
    }
    DeleteObject(white);
  }

  DrawZoomPill(dc, ox, oy, w, h);
}

// ------------------------------------------------------------------ 菜单

static void EmitAction(const char* action) {
  printf("{\"action\":\"%s\",\"path\":\"%s\"}\n", action, JsonEscape(Utf8(g_imagePath)).c_str());
  fflush(stdout);
}

static void ShowMenu(HWND hwnd) {
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING, 1, L"复制图片\tCtrl+C");
  AppendMenuW(menu, MF_STRING, 2, L"另存为 PNG…\tCtrl+S");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, 3, L"OCR 识别\tCtrl+O");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, 5, L"旋转 90°\tR");
  AppendMenuW(menu, MF_STRING, 6, L"水平翻转\tH");
  AppendMenuW(menu, MF_STRING, 7, L"垂直翻转\tV");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, 8, L"放大\t滚轮");
  AppendMenuW(menu, MF_STRING, 9, L"缩小\t滚轮");
  AppendMenuW(menu, MF_STRING, 10, L"透明度 +\tCtrl+滚轮");
  AppendMenuW(menu, MF_STRING, 11, L"透明度 -\tCtrl+滚轮");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING | (g_clickThrough ? MF_CHECKED : 0), 12, L"鼠标穿透\tCtrl+Alt+T");
  AppendMenuW(menu, MF_STRING | (g_topmost ? MF_CHECKED : 0), 13, L"总在最前\tT");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, 14, L"关闭\tEsc");

  POINT p{};
  GetCursorPos(&p);
  const int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, p.x, p.y, 0, hwnd, nullptr);
  DestroyMenu(menu);
  if (cmd == 0) return;

  switch (cmd) {
    case 1: CopyImage(hwnd); break;
    case 2: SavePng(hwnd); break;
    case 3: EmitAction("ocr"); DestroyWindow(hwnd); break;
    case 5: {
      RECT rc{};
      GetWindowRect(hwnd, &rc);
      const int previousHeight = (int)(rc.bottom - rc.top) - 2 * kShadowPad;
      g_image->RotateFlip(Rotate90FlipNone);
      g_imgW = (int)g_image->GetWidth();
      g_imgH = (int)g_image->GetHeight();
      FitWidth(hwnd, previousHeight);
      break;
    }
    case 6: g_image->RotateFlip(RotateNoneFlipX); DestroySource(); RefreshWindow(hwnd); break;
    case 7: g_image->RotateFlip(RotateNoneFlipY); DestroySource(); RefreshWindow(hwnd); break;
    case 8: {
      POINT cursor{};
      GetCursorPos(&cursor);
      BeginZoom(hwnd);
      ResizeWindow(hwnd, (int)std::lround(CurrentWidth() * 1.15), 0, false, cursor);
      break;
    }
    case 9: {
      POINT cursor{};
      GetCursorPos(&cursor);
      BeginZoom(hwnd);
      ResizeWindow(hwnd, (int)std::lround(CurrentWidth() / 1.15), 0, false, cursor);
      break;
    }
    case 10: SetOpacity(hwnd, g_opacity + 15); break;
    case 11: SetOpacity(hwnd, g_opacity - 15); break;
    case 12: ToggleClickThrough(hwnd); break;
    case 13:
      g_topmost = !g_topmost;
      SetWindowPos(hwnd, g_topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      break;
    case 14: DestroyWindow(hwnd); break;
    default: break;
  }
}

// ------------------------------------------------------------------ 窗口过程

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_APP + 1:
      g_trackingMouse = false;
      g_hoverWindow = false;
      g_hoverCorner = 0;
      ShowWindow(hwnd, SW_HIDE);
      return 0;
    case WM_APP + 2:
      ShowWindow(hwnd, SW_SHOWNOACTIVATE);
      SetWindowPos(hwnd, g_topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      return 0;
    case WM_APP + 3:
      DestroyWindow(hwnd);
      return 0;
    case WM_MOUSEMOVE: {
      if (g_dragging) {
        POINT p{};
        GetCursorPos(&p);
        int nx = g_dragWindow.left + p.x - g_dragStart.x;
        int ny = g_dragWindow.top + p.y - g_dragStart.y;
        const int winW = (int)(g_dragWindow.right - g_dragWindow.left);
        const int winH = (int)(g_dragWindow.bottom - g_dragWindow.top);
        // 吸附一律按"图像矩形"算，阴影内边距不参与，贴边时画面才真正贴住边缘
        int ix = nx + kShadowPad;
        int iy = ny + kShadowPad;
        const int iw = std::max(1, winW - kShadowPad * 2);
        const int ih = std::max(1, winH - kShadowPad * 2);
        const int kSnap = 8;
        // 贴图之间吸附：边缘对齐到附近贴图的对应边
        {
          const std::vector<RECT> others = OtherPinRects();
          for (const RECT& o : others) {
            const int oLeft = (int)o.left + kShadowPad;
            const int oTop = (int)o.top + kShadowPad;
            const int oRight = (int)o.right - kShadowPad;
            const int oBottom = (int)o.bottom - kShadowPad;
            if (std::abs(ix - oLeft) <= kSnap) ix = oLeft;
            if (std::abs(ix + iw - oRight) <= kSnap) ix = oRight - iw;
            if (std::abs(ix - oRight) <= kSnap) ix = oRight;
            if (std::abs(ix + iw - oLeft) <= kSnap) ix = oLeft - iw;
            if (std::abs(iy - oTop) <= kSnap) iy = oTop;
            if (std::abs(iy + ih - oBottom) <= kSnap) iy = oBottom - ih;
            if (std::abs(iy - oBottom) <= kSnap) iy = oBottom;
            if (std::abs(iy + ih - oTop) <= kSnap) iy = oTop - ih;
          }
        }
        // 贴边吸附：靠近工作区四边 8px 时自动对齐
        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        if (GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mi)) {
          const RECT wa = mi.rcWork;
          if (std::abs(ix - wa.left) <= kSnap) ix = wa.left;
          if (std::abs(ix + iw - wa.right) <= kSnap) ix = (int)wa.right - iw;
          if (std::abs(iy - wa.top) <= kSnap) iy = wa.top;
          if (std::abs(iy + ih - wa.bottom) <= kSnap) iy = (int)wa.bottom - ih;
        }
        nx = ix - kShadowPad;
        ny = iy - kShadowPad;
        SetWindowPos(hwnd, nullptr, nx, ny, 0, 0, SWP_NOZORDER | SWP_NOSIZE | SWP_NOACTIVATE);
        return 0;
      }
      if (g_resizeCorner) {
        POINT p{};
        GetCursorPos(&p);
        const int imgLeft = (int)g_resizeWindow.left + kShadowPad;
        const int imgTop = (int)g_resizeWindow.top + kShadowPad;
        const int imgRight = (int)g_resizeWindow.right - kShadowPad;
        const int imgBottom = (int)g_resizeWindow.bottom - kShadowPad;
        const bool dragLeft = (g_resizeCorner == 1 || g_resizeCorner == 3);
        const bool dragTop = (g_resizeCorner == 1 || g_resizeCorner == 2);
        int width = dragLeft ? (imgRight - p.x) : (p.x - imgLeft);
        width = ClampWidth(width);
        const double aspect = (double)g_imgH / std::max(1, g_imgW);
        const int height = std::max(20, (int)std::lround(width * aspect));
        const int newLeft = dragLeft ? (imgRight - width) : imgLeft;
        const int newTop = dragTop ? (imgBottom - height) : imgTop;
        g_zoom = (double)width / std::max(1, g_imgW);
        BeginZoom(hwnd);
        RenderSurface(hwnd, newLeft - kShadowPad, newTop - kShadowPad, width, height, true);
        return 0;
      }
      // 悬停光标 + 边框高亮
      if (!g_trackingMouse) {
        TRACKMOUSEEVENT track{ sizeof(track), TME_LEAVE, hwnd, 0 };
        if (TrackMouseEvent(&track)) g_trackingMouse = true;
      }
      POINT p{};
      GetCursorPos(&p);
      POINT client = p;
      ScreenToClient(hwnd, &client);
      const bool inside = InWindow(hwnd, client);
      const int corner = inside ? CornerAt(hwnd, client) : 0;
      Dbg("MOVE client=%d,%d inside=%d corner=%d", client.x, client.y, inside ? 1 : 0, corner);
      if (g_hoverWindow != inside || g_hoverCorner != corner) {
        g_hoverWindow = inside;
        g_hoverCorner = corner;
        RefreshWindow(hwnd, g_zoomBusy);
      }
      if (corner == 1 || corner == 4) SetCursor(LoadCursor(nullptr, IDC_SIZENWSE));
      else if (corner == 2 || corner == 3) SetCursor(LoadCursor(nullptr, IDC_SIZENESW));
      else SetCursor(LoadCursor(nullptr, IDC_SIZEALL));
      return 0;
    }
    case WM_MOUSELEAVE:
      g_trackingMouse = false;
      if (g_hoverWindow || g_hoverCorner != 0) {
        g_hoverWindow = false;
        g_hoverCorner = 0;
        RefreshWindow(hwnd, g_zoomBusy);
      }
      return 0;
    case WM_LBUTTONDOWN: {
      POINT p{};
      GetCursorPos(&p);
      POINT client = p;
      ScreenToClient(hwnd, &client);
      const int corner = CornerAt(hwnd, client);
      SetForegroundWindow(hwnd);
      if (corner) {
        g_resizeCorner = corner;
        g_resizeStart = p;
        GetWindowRect(hwnd, &g_resizeWindow);
      } else {
        g_dragging = true;
        g_dragStart = p;
        GetWindowRect(hwnd, &g_dragWindow);
      }
      TRACKMOUSEEVENT track{ sizeof(track), TME_LEAVE, hwnd, 0 };
      TrackMouseEvent(&track);
      SetCapture(hwnd);
      return 0;
    }
    case WM_LBUTTONUP:
      if (g_dragging || g_resizeCorner) {
        const bool wasResizing = (g_resizeCorner != 0);
        g_dragging = false;
        g_resizeCorner = 0;
        ReleaseCapture();
        if (wasResizing) FinishZoom(hwnd);
        WriteSelfRect(hwnd);
      }
      return 0;
    case WM_LBUTTONDBLCLK:
      // 双击关闭贴图
      DestroyWindow(hwnd);
      return 0;
    case WM_MOUSEWHEEL: {
      const int delta = GET_WHEEL_DELTA_WPARAM(wp);
      POINT cursor{};
      GetCursorPos(&cursor);
      if (GetKeyState(VK_CONTROL) & 0x8000) {
        SetOpacity(hwnd, g_opacity + (delta > 0 ? 12 : -12));
        return 0;
      }
      LARGE_INTEGER freq{}, t0{}, t1{};
      QueryPerformanceFrequency(&freq);
      QueryPerformanceCounter(&t0);
      const double factor = delta > 0 ? 1.15 : 1.0 / 1.15;
      BeginZoom(hwnd);
      ResizeWindow(hwnd, (int)std::lround(CurrentWidth() * factor), 0, false, cursor);
      UpdateWindow(hwnd);
      QueryPerformanceCounter(&t1);
      Dbg("WHEEL total %.2fms", (t1.QuadPart - t0.QuadPart) * 1000.0 / (double)freq.QuadPart);
      return 0;
    }
    case WM_KEYDOWN:
      if (wp == VK_ESCAPE) { DestroyWindow(hwnd); return 0; }
      if (wp == 'C' && (GetKeyState(VK_CONTROL) & 0x8000)) { CopyImage(hwnd); return 0; }
      if (wp == 'S' && (GetKeyState(VK_CONTROL) & 0x8000)) { SavePng(hwnd); return 0; }
      if (wp == 'O' && (GetKeyState(VK_CONTROL) & 0x8000)) { EmitAction("ocr"); DestroyWindow(hwnd); return 0; }
      if (wp == 'R') {
        RECT rc{};
        GetWindowRect(hwnd, &rc);
        const int previousHeight = (int)(rc.bottom - rc.top) - 2 * kShadowPad;
        g_image->RotateFlip(Rotate90FlipNone);
        g_imgW = (int)g_image->GetWidth();
        g_imgH = (int)g_image->GetHeight();
        FitWidth(hwnd, previousHeight);
        return 0;
      }
      if (wp == 'H') { g_image->RotateFlip(RotateNoneFlipX); DestroySource(); RefreshWindow(hwnd); return 0; }
      if (wp == 'V') { g_image->RotateFlip(RotateNoneFlipY); DestroySource(); RefreshWindow(hwnd); return 0; }
      if (wp == 'T') {
        g_topmost = !g_topmost;
        SetWindowPos(hwnd, g_topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        return 0;
      }
      if (wp == VK_ADD || wp == VK_OEM_PLUS) { SetOpacity(hwnd, g_opacity + 15); return 0; }
      if (wp == VK_SUBTRACT || wp == VK_OEM_MINUS) { SetOpacity(hwnd, g_opacity - 15); return 0; }
      return 0;
    case WM_RBUTTONUP:
      ShowMenu(hwnd);
      return 0;
    case WM_APP + 4: ToggleClickThrough(hwnd); return 0;
    case WM_APP + 5: SetClickThrough(hwnd, false); return 0;
    case WM_PAINT: {
      // 分层窗口的内容由 UpdateLayeredWindow 整帧提交，这里只需要把无效区域清掉
      PAINTSTRUCT ps{};
      BeginPaint(hwnd, &ps);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_TIMER:
      if (wp == kSettleTimer) {
        FinishZoom(hwnd);
      } else if (wp == kPillTimer) {
        KillTimer(hwnd, kPillTimer);
        g_zoomPillUntil = 0;
        RECT rc{};
        GetWindowRect(hwnd, &rc);
        RenderSurface(hwnd, rc.left, rc.top,
                      std::max(1, (int)(rc.right - rc.left) - kShadowPad * 2),
                      std::max(1, (int)(rc.bottom - rc.top) - kShadowPad * 2), false);
      }
      return 0;
    case WM_ERASEBKGND:
      return 1;
    case WM_NCHITTEST:
      return HTCLIENT;
    case WM_DESTROY:
      DeleteSelfRect();
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

int wmain(int argc, wchar_t** argv) {
  EnableBestDpiAwareness();
  {
    wchar_t flag[8]{};
    if (GetEnvironmentVariableW(L"QIDIAN_PIN_DEBUG", flag, 8) > 0) {
      wchar_t tempPath[MAX_PATH]{};
      GetTempPathW(MAX_PATH, tempPath);
      std::wstring logFile = std::wstring(tempPath) + L"qidian-pin-debug.log";
      _wfopen_s(&g_debugLog, logFile.c_str(), L"w");
    }
  }
  if (argc < 2) return 1;
  g_imagePath = argv[1];

  GdiplusStartupInput input;
  ULONG_PTR token = 0;
  GdiplusStartup(&token, &input, nullptr);
  g_image = Gdiplus::Bitmap::FromFile(argv[1]);
  if (!g_image || g_image->GetLastStatus() != Ok) {
    delete g_image;
    GdiplusShutdown(token);
    return 1;
  }
  g_imgW = (int)g_image->GetWidth();
  g_imgH = (int)g_image->GetHeight();
  EnsureSource();  // 启动就把原图解到 DIB，第一次缩放不再有额外初始化停顿

  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
  if (argc >= 6) {
    x = _wtoi(argv[2]);
    y = _wtoi(argv[3]);
    width = _wtoi(argv[4]);
    height = _wtoi(argv[5]);
  }
  if (width <= 0) {
    const int maxW = GetSystemMetrics(SM_CXVIRTUALSCREEN) * 3 / 4;
    const int maxH = GetSystemMetrics(SM_CYVIRTUALSCREEN) * 3 / 4;
    const double scale = std::min({ 1.0, (double)maxW / std::max(1, g_imgW), (double)maxH / std::max(1, g_imgH) });
    width = std::max(kMinWidth, (int)std::lround(g_imgW * scale));
    height = std::max(20, (int)std::lround(g_imgH * scale));
    const int vleft = GetSystemMetrics(SM_XVIRTUALSCREEN);
    const int vtop = GetSystemMetrics(SM_YVIRTUALSCREEN);
    const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    const int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    x = vleft + (vw - width) / 2;
    y = vtop + (vh - height) / 2;
  } else {
    height = std::max(20, height);
  }
  // 保证贴图落在可见区域内
  const int vleft = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const int vtop = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  const int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  x = std::max(vleft, std::min(vleft + vw - width, x));
  y = std::max(vtop, std::min(vtop + vh - height, y));
  g_zoom = (double)width / std::max(1, g_imgW);

  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.style = CS_DBLCLKS;
  wc.lpfnWndProc = WndProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.hCursor = LoadCursor(nullptr, IDC_SIZEALL);
  wc.lpszClassName = L"QiDianPinWindow";
  RegisterClassExW(&wc);

  HWND hwnd = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED, wc.lpszClassName,
                              L"QiDian Pin", WS_POPUP, x - kShadowPad, y - kShadowPad,
                              width + kShadowPad * 2, height + kShadowPad * 2,
                              nullptr, nullptr, wc.hInstance, nullptr);
  if (!hwnd) {
    DestroySource();
    delete g_image;
    GdiplusShutdown(token);
    return 1;
  }
  //  stdin 控制：hide / show / close / clickthrough，供主进程统一管理所有贴图
  std::thread([hwnd]() {
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.rfind("hide", 0) == 0) PostMessage(hwnd, WM_APP + 1, 0, 0);
      else if (line.rfind("show", 0) == 0) PostMessage(hwnd, WM_APP + 2, 0, 0);
      else if (line.rfind("close", 0) == 0) PostMessage(hwnd, WM_APP + 3, 0, 0);
      else if (line == "clickthrough") PostMessageW(hwnd, WM_APP + 4, 0, 0);
      else if (line == "unclickthrough") PostMessageW(hwnd, WM_APP + 5, 0, 0);
    }
    PostMessageW(hwnd, WM_CLOSE, 0, 0);
  }).detach();
  // 先算好第一帧，再一次性亮出来：不会出现「先出一个空窗口、再补画面」的闪屏
  RenderSurface(hwnd, x - kShadowPad, y - kShadowPad, width, height, false);
  ShowWindow(hwnd, SW_SHOW);
  WriteSelfRect(hwnd);
  SetForegroundWindow(hwnd);

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  DestroySource();
  DestroySurface();
  delete g_image;
  GdiplusShutdown(token);
  return 0;
}
