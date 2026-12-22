// QiDian screenshot overlay (Win32 + GDI+)
// - freezes one frame, then draws selection chrome / toolbar / style card / magnifier on top
// - annotations: rect, ellipse, line, arrow, pen, highlighter, text, mosaic, blur, eraser, number
// - mosaic & blur: 3 brush sizes + slider (block size / blur radius 2..32) + optional rect region
// - element picking: mouse wheel = parent/child, Tab = toggle window / UI-Automation mode
// - export composes base frame + ops into a BMP and prints one JSON line on stdout:
//   {"ok":true,"path":"...","width":w,"height":h,"left":x,"top":y,"action":"copy|save|ocr|pin|long"}
//   {"ok":false,"canceled":true}
#define NOMINMAX
#include <windows.h>
#include <imm.h>
#include <shlobj.h>
#include <algorithm>
namespace Gdiplus { using std::min; using std::max; }
#include <gdiplus.h>
#include <oleauto.h>
#include <oleacc.h>
#include <dwmapi.h>
#include <uiautomation.h>
#include <wrl/client.h>
#include "../dpi.h"
using Microsoft::WRL::ComPtr;
#include <d3d11.h>
#include <dxgi1_2.h>
#include <algorithm>
#include <cmath>
#include <atomic>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "msimg32.lib")
#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "imm32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")

namespace fs = std::filesystem;
using namespace Gdiplus;

// ------------------------------------------------------------------
static const Color kCardBg(255, 250, 250, 252);
static const Color kCardBorder(255, 228, 229, 235);
static const Color kBtnHover(255, 242, 243, 247);
static const Color kBtnActive(255, 232, 239, 253);
static const Color kIcon(255, 58, 62, 74);
static const Color kIconActive(255, 30, 108, 220);
static const Color kIconDisabled(255, 172, 176, 186);
static const Color kSeparator(255, 228, 230, 236);
static const Color kTooltipBg(255, 32, 34, 40);
static const Color kTooltipText(255, 236, 238, 244);
static const Color kWhite(255, 255, 255, 255);
static const Color kHandleEdge(255, 96, 103, 120);
static const Color kAccent(255, 24, 104, 214);
static const Color kHoverLine(255, 78, 141, 255);

// ------------------------------------------------------------------
static HWND g_overlayHwnd = nullptr;
static std::atomic<HWND> g_probeWnd{ nullptr };

// DPI DWM
struct OverlaySurface {
  HWND hwnd = nullptr;
  RECT rect{};  // 0,0
};
static std::vector<OverlaySurface> g_surfaces;

static const OverlaySurface* SurfaceFor(HWND hwnd) {
  for (const OverlaySurface& item : g_surfaces) {
    if (item.hwnd == hwnd) return &item;
  }
  return nullptr;
}

static POINT ClientToVirtual(HWND hwnd, POINT p) {
  const OverlaySurface* surface = SurfaceFor(hwnd);
  if (surface) {
    p.x += surface->rect.left;
    p.y += surface->rect.top;
  }
  return p;
}

static void SetSurfacesClickThrough(bool on) {
  for (const OverlaySurface& surf : g_surfaces) {
    if (!surf.hwnd) continue;
    LONG_PTR ex = GetWindowLongPtrW(surf.hwnd, GWL_EXSTYLE);
    if (on) SetWindowLongPtrW(surf.hwnd, GWL_EXSTYLE, ex | WS_EX_TRANSPARENT);
    else SetWindowLongPtrW(surf.hwnd, GWL_EXSTYLE, ex & ~WS_EX_TRANSPARENT);
    // style changes only affect hit-testing after a frame change
    SetWindowPos(surf.hwnd, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
  }
}

static void RepaintAll() {
  for (const OverlaySurface& item : g_surfaces) {
    InvalidateRect(item.hwnd, nullptr, FALSE);
    UpdateWindow(item.hwnd);
  }
}

static void DestroySurfaces() {
  g_probeWnd.store(nullptr);
  for (const OverlaySurface& item : g_surfaces) {
    if (IsWindow(item.hwnd)) DestroyWindow(item.hwnd);
  }
  // Keep the surface list immutable until the probe thread has stopped.
  g_overlayHwnd = nullptr;
}
static std::wstring g_className = L"QiDianNativeOverlay";

static HDC g_screen = nullptr;
static HDC g_mem = nullptr;
static HBITMAP g_bitmap = nullptr;
static HGDIOBJ g_oldBitmap = nullptr;
static uint8_t* g_bits = nullptr;

//  / /
static HDC g_srcDc = nullptr;
static HBITMAP g_srcBitmap = nullptr;
static HGDIOBJ g_srcOld = nullptr;

static std::vector<uint8_t> g_base;
static std::vector<uint8_t> g_dim;

// 3 w*h*4
struct BlurLevel {
  int radius = 0;
  std::vector<uint8_t> pixels;
};
static std::vector<BlurLevel> g_blurCache;

static RECT g_monitor{};
static int g_width = 0;
static int g_height = 0;

static FontFamily* g_fontFamily = nullptr;

struct CachedFont {
  int size;
  int bold;
  Font* font;
};
static std::vector<CachedFont> g_fontCache;

// ------------------------------------------------------------------

enum OverlayTool {
  TOOL_SELECT = 0,
  TOOL_RECT,
  TOOL_ELLIPSE,
  TOOL_LINE,
  TOOL_ARROW,
  TOOL_PEN,
  TOOL_HIGHLIGHT,
  TOOL_TEXT,
  TOOL_MOSAIC,
  TOOL_BLUR,
  TOOL_ERASER,
  TOOL_NUMBER,
  TOOL_COUNT
};

static const wchar_t* kToolNames[TOOL_COUNT] = {
  L"选择", L"矩形", L"椭圆", L"直线", L"箭头", L"画笔",
  L"荧光笔", L"文字", L"马赛克", L"模糊", L"橡皮擦"
, L"序号"
};
static const wchar_t* kToolKeys[TOOL_COUNT] = {
  L"V", L"R", L"O", L"L", L"A", L"P", L"H", L"T", L"M", L"B", L"E", L"N"
};
// overlay.json toolKeys 2
static wchar_t g_toolKeys[TOOL_COUNT] = {
  L'V', L'R', L'O', L'L', L'A', L'P', L'H', L'T', L'M', L'B', L'E', L'N'
};

struct Op {
  int type = TOOL_RECT;
  RECT box{ 0, 0, 0, 0 };
  std::vector<POINT> points;
  std::wstring text;
  COLORREF color = RGB(235, 66, 62);
  int width = 3;    //  /
  int alpha = 255;  //
  int block = 8;    //
  int fontSize = 20;
  int angle = 0;
  int bold = 0;
  int shape = 0;    // 0= 1=
  //  pen radius, arrow end caps, text outline/background
  int radius = 0;          // >0 overrides width*2 for pen/highlighter
  int arrowStart = 1;      // 0 = none, 1 = arrow head, 2 = dot
  int arrowEnd = 1;
  int hasOutline = 0;      // text stroke
  COLORREF outline = RGB(24, 24, 28);
  int hasBg = 0;           // text background plate
  COLORREF bgColor = RGB(255, 255, 255);
  int manualWidth = 0;
  int seqNum = 0;
};

static std::vector<Op> g_ops;
struct HistoryEntry { std::vector<Op> ops; int number; };
static std::vector<HistoryEntry> g_undoStack, g_redoStack;
static bool g_opChanged = false;

static int g_tool = TOOL_SELECT;
static int g_number = 0;
static COLORREF g_drawColor = RGB(235, 66, 62);
static int g_drawWidth = 3;
static int g_mosaicBlock = 10;   // Default block size in pixels
static int g_mosaicBrush = 20;
// Three configurable brush diameters (ring radius = half). Defaults 10/20/40.
static int g_brushDiameters[3] = { 10, 20, 40 };
static int g_blurBrush = 20;
static int g_blurStrength = 6;   // px2..32
static int g_eraserBrush = 20;
static int g_eraserMode = 0;     // 0=划擦/点擦, 1=框选擦除
static bool g_eraserPushedHistory = false;
static int g_textSize = 20;
static int g_textBold = 0;
static int g_penRadius = 0;      // 0 = derived from width
static int g_arrowStart = 1;     // 0 none / 1 head / 2 dot
static int g_arrowEnd = 1;
static int g_textOutline = 0;
static int g_textBg = 0;
static COLORREF g_textOutlineColor = RGB(24, 24, 28);
static COLORREF g_textBgColor = RGB(255, 255, 255);
static int g_regionShape = 2;
static bool g_kindMenuOpen = false;
static RECT g_kindMenuRect{ 0, 0, 0, 0 };
static RECT g_kindItems[2]{};
static int g_pixelTool = TOOL_MOSAIC;
static bool g_sliderDrag = false;
static bool g_sliderPushedHistory = false;
static RECT g_sliderRect{ 0, 0, 0, 0 };
static int g_sliderMin = 2;
static int g_sliderMax = 32;   // 0= 1=

static Op g_draft;
static bool g_drawing = false;

static bool g_hasSelection = false;
static RECT g_selection{ 0, 0, 0, 0 };
static RECT g_origSelection{ 0, 0, 0, 0 };
static bool g_dragging = false;
static int g_dragMode = 0;  // 1= 2= 3=
static int g_resizeEdge = 0;
static POINT g_start{};
static RECT g_pressedHover{};
static bool g_pressedHoverValid = false;

static int g_selectedOp = -1;
static bool g_movingOp = false;
static bool g_resizingOp = false;
static bool g_rotatingOp = false;
static int g_opResizeEdge = 0;
static POINT g_opStart{};
static RECT g_opOrigBounds{};
static Op g_origOp;
static int g_rotateStartAngle = 0;
static double g_rotateStartPointer = 0.0;
static Op g_opClipboard;
static bool g_hasOpClipboard = false;

static RECT g_hoverRect{};
static bool g_hoverVisible = false;

// hover element chain: 0 = top-level window ... count-1 = deepest child
struct HoverChain {
  HWND hwnd[24]{};
  RECT rect[24]{};
  int count = 0;
};
static HoverChain g_hoverChain;
static int g_hoverPick = 0;   // 0 = deepest element, larger = towards the parent window
static wchar_t g_uiaName[120]{};
static wchar_t g_uiaType[64]{};
static POINT g_hoverCursorScreen{};
static CRITICAL_SECTION g_probeLock;
static bool g_probeLockReady = false;
struct ProbeRequest {
  POINT point{};
  HWND hwnd = nullptr;
  bool pending = false;
  uint64_t requestId = 0;
  bool isRetry = false;
};
static uint64_t g_requestId = 0, g_lastApplied = 0;
static int g_retries = 0;
static HANDLE g_probeThread = nullptr;
struct ProbeResult {
  uint64_t requestId = 0;
  bool needsRetry = false;
  char engine[16] = "hwnd";
  int count = 0;
  RECT rects[24]{};
  wchar_t name[120]{};
  wchar_t type[64]{};
  bool valid = false;
  POINT point{ 0, 0 };   // where this result was collected
  HWND root = nullptr;   // top-level window at request time
};
static ProbeRequest g_probeReq;
static ProbeResult g_probeRes;
static HANDLE g_probeEvent = nullptr;
static std::atomic<bool> g_probeQuit{ false };
static int g_uiaFailStreak = 0;   // consecutive probes that gave nothing useful

static POINT g_cursor{};
static bool g_cursorInside = false;
static int g_hoverBtn = -1;
static int g_hoverStyle = -1;
static bool g_showToolbar = true;
static int g_magnifierMode = 1;   // 0 off, 1 while dragging (default), 2 always
static int g_snapGrabPx = 12;     // how close an edge must be to grab
static int g_snapReleasePx = 18;  // hysteresis: how far it must move to let go
static int g_snapWindowPx = 32;   // threshold for the window you started the drag on
static bool g_snapEdges = true;   // false = no edge snapping at all

static bool g_toolbarVisible = false;
// 悬停探测去重/节流：同一坐标不重复请求；同一窗口内快速移动时限流，停下后补一次
static bool g_hasLastProbe = false;
static POINT g_lastProbePoint{ 0, 0 };
static HWND g_lastProbeWindow = nullptr;
static HWND g_lastHoverRoot = nullptr;
static ULONGLONG g_lastProbeTick = 0;
static bool g_deferredProbe = false;
static POINT g_deferredProbePoint{ 0, 0 };

static std::string g_action;
static bool g_done = false;
static bool g_canceled = false;

// QIDIAN_OVERLAY_DEBUG=1 %TEMP%\qidian-overlay-debug.log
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

// ------------------------------------------------------------------
static std::wstring OverlayConfigPath() {
  PWSTR roaming = nullptr;
  std::wstring dir;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, KF_FLAG_DEFAULT, nullptr, &roaming)) && roaming) {
    dir = roaming;
    CoTaskMemFree(roaming);
  }
  if (dir.empty()) return {};
  dir += L"\\QiDian";
  CreateDirectoryW(dir.c_str(), nullptr);
  dir += L"\\overlay.json";
  return dir;
}

static int ClampIntLocal(int value, int lo, int hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

static int JsonIntField(const std::string& text, const char* key, int fallback) {
  const std::string needle = std::string("\"") + key + "\"";
  size_t pos = text.find(needle);
  if (pos == std::string::npos) return fallback;
  pos = text.find(':', pos + needle.size());
  if (pos == std::string::npos) return fallback;
  ++pos;
  while (pos < text.size() && (text[pos] == ' ' || text[pos] == '\t')) ++pos;
  bool negative = false;
  if (pos < text.size() && text[pos] == '-') { negative = true; ++pos; }
  int64_t value = 0;
  bool any = false;
  while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9') {
    value = value * 10 + (text[pos] - '0');
    if (value > (int64_t)INT_MAX + negative) return fallback;
    ++pos;
    any = true;
  }
  if (!any) return fallback;
  return (int)(negative ? -value : value);
}

static std::wstring JsonStringField(const std::string& text, const char* key) {
  const std::string needle = std::string("\"") + key + "\"";
  size_t pos = text.find(needle);
  if (pos == std::string::npos) return {};
  pos = text.find(':', pos + needle.size());
  if (pos == std::string::npos) return {};
  pos = text.find('"', pos);
  if (pos == std::string::npos) return {};
  const size_t end = text.find('"', pos + 1);
  if (end == std::string::npos) return {};
  std::wstring out;
  for (size_t i = pos + 1; i < end; ++i) {
    char c = text[i];
    if (c >= 'a' && c <= 'z') c = (char)(c - 'a' + 'A');
    if (c >= 'A' && c <= 'Z') out.push_back((wchar_t)c);
  }
  return out;
}

static RECT g_lastSel{ 0, 0, 0, 0 };
static bool g_hasLastSel = false;
static bool g_pinShadow = true;      // --shadow / --no-shadow
static int g_cliDelayMs = 0;
static std::string g_cliOutput;      // --output / --clipboard

static void LoadPrefs() {
  const std::wstring path = OverlayConfigPath();
  if (path.empty() || !fs::exists(path)) return;
  std::ifstream in(path, std::ios::binary);
  if (!in) return;
  const std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
  if (text.empty()) return;
  g_drawColor = (COLORREF)(JsonIntField(text, "color", (int)g_drawColor) & 0x00FFFFFF);
  g_drawWidth = ClampIntLocal(JsonIntField(text, "width", g_drawWidth), 1, 16);
  g_textSize = ClampIntLocal(JsonIntField(text, "textSize", g_textSize), 12, 72);
  g_textBold = JsonIntField(text, "bold", g_textBold) ? 1 : 0;
  g_mosaicBlock = ClampIntLocal(JsonIntField(text, "mosaicBlock", g_mosaicBlock), 2, 40);
  g_mosaicBrush = ClampIntLocal(JsonIntField(text, "mosaicBrush", g_mosaicBrush), 4, 96);  g_blurBrush = ClampIntLocal(JsonIntField(text, "blurBrush", g_blurBrush), 4, 96);
  g_brushDiameters[0] = ClampIntLocal(JsonIntField(text, "brush0", g_brushDiameters[0]), 4, 96);
  g_brushDiameters[1] = ClampIntLocal(JsonIntField(text, "brush1", g_brushDiameters[1]), 4, 96);
  g_brushDiameters[2] = ClampIntLocal(JsonIntField(text, "brush2", g_brushDiameters[2]), 4, 96);
  // blurStrength 2..32 0/1/2/3  6/12/20
  {
    const int blurValue = JsonIntField(text, "blurStrength", g_blurStrength);
    g_blurStrength = (blurValue <= 4)
      ? (blurValue <= 1 ? 6 : (blurValue <= 2 ? 12 : 20))
      : ClampIntLocal(blurValue, 2, 32);
  }
  g_eraserBrush = ClampIntLocal(JsonIntField(text, "eraserBrush", g_eraserBrush), 8, 80);
  g_eraserMode = ClampIntLocal(JsonIntField(text, "eraserMode", g_eraserMode), 0, 1);
  // Tool choice is session-local. An explicit --tool can override the default.
  g_tool = TOOL_SELECT;
  const std::wstring keys = JsonStringField(text, "toolKeys");
  if (keys.size() == (size_t)TOOL_COUNT) {
    bool valid = true;
    bool seen[26]{};
    wchar_t parsed[TOOL_COUNT]{};
    for (int i = 0; i < TOOL_COUNT; ++i) {
      const wchar_t ch = (wchar_t)towupper(keys[(size_t)i]);
      if (ch < L'A' || ch > L'Z' || ch == L'C' || ch == L'W' || ch == L'G' || seen[ch - L'A']) {
        valid = false;
        break;
      }
      seen[ch - L'A'] = true;
      parsed[i] = ch;
    }
    if (valid) {
      for (int i = 0; i < TOOL_COUNT; ++i) g_toolKeys[i] = parsed[i];
    }
  }
  g_penRadius = ClampIntLocal(JsonIntField(text, "penRadius", g_penRadius), 0, 20);
  g_arrowStart = ClampIntLocal(JsonIntField(text, "arrowStart", g_arrowStart), 0, 2);
  g_arrowEnd = ClampIntLocal(JsonIntField(text, "arrowEnd", g_arrowEnd), 0, 2);
  g_textOutline = JsonIntField(text, "textOutline", g_textOutline) ? 1 : 0;
  g_textBg = JsonIntField(text, "textBg", g_textBg) ? 1 : 0;
  g_magnifierMode = ClampIntLocal(JsonIntField(text, "magnifier", g_magnifierMode), 0, 2);
  g_snapEdges = JsonIntField(text, "snapEdges", g_snapEdges ? 1 : 0) ? true : false;
  g_snapGrabPx = ClampIntLocal(JsonIntField(text, "snapGrab", g_snapGrabPx), 0, 32);
  g_snapReleasePx = ClampIntLocal(JsonIntField(text, "snapRelease", g_snapReleasePx), 0, 48);
  g_snapWindowPx = ClampIntLocal(JsonIntField(text, "snapWindow", g_snapWindowPx), 0, 64);
  g_lastSel.left = JsonIntField(text, "lastL", 0);
  g_lastSel.top = JsonIntField(text, "lastT", 0);
  g_lastSel.right = JsonIntField(text, "lastR", 0);
  g_lastSel.bottom = JsonIntField(text, "lastB", 0);
  g_hasLastSel = ((int64_t)g_lastSel.right - g_lastSel.left > 8 && (int64_t)g_lastSel.bottom - g_lastSel.top > 8);
}

static void SavePrefs() {
  const std::wstring path = OverlayConfigPath();
  if (path.empty()) return;
  const auto tmp = path + L"." + std::to_wstring(GetCurrentProcessId()) + L".tmp";
  std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
  if (!out) return;
  char keys[TOOL_COUNT + 1];
  for (int i = 0; i < TOOL_COUNT; ++i) {
    const wchar_t k = g_toolKeys[i];
    keys[i] = (char)((k >= L'A' && k <= L'Z') ? (k - L'A' + 'a') : '?');
  }
  keys[TOOL_COUNT] = 0;
  char buffer[1024];
  sprintf_s(buffer,
            "{\n  \"color\": %d,\n  \"width\": %d,\n  \"textSize\": %d,\n  \"bold\": %d,\n"
            "  \"mosaicBlock\": %d,\n  \"mosaicBrush\": %d,\n  \"blurBrush\": %d,\n"
            "  \"blurStrength\": %d,\n  \"eraserBrush\": %d,\n  \"eraserMode\": %d,\n  \"toolKeys\": \"%s\",\n"
            "  \"penRadius\": %d,\n  \"arrowStart\": %d,\n  \"arrowEnd\": %d,\n"
            "  \"textOutline\": %d,\n  \"textBg\": %d,\n"
            "  \"brush0\": %d,\n  \"brush1\": %d,\n  \"brush2\": %d,\n  \"magnifier\": %d,\n"
            "  \"snapEdges\": %d,\n  \"snapGrab\": %d,\n  \"snapRelease\": %d,\n  \"snapWindow\": %d,\n"
            "  \"lastL\": %d,\n  \"lastT\": %d,\n  \"lastR\": %d,\n  \"lastB\": %d\n}\n",
            (int)g_drawColor, g_drawWidth, g_textSize, g_textBold, g_mosaicBlock,
            g_mosaicBrush, g_blurBrush, g_blurStrength, g_eraserBrush, g_eraserMode, keys,
            g_penRadius, g_arrowStart, g_arrowEnd, g_textOutline, g_textBg,
            g_brushDiameters[0], g_brushDiameters[1], g_brushDiameters[2], g_magnifierMode,
            g_snapEdges ? 1 : 0, g_snapGrabPx, g_snapReleasePx, g_snapWindowPx,
            (int)g_lastSel.left, (int)g_lastSel.top, (int)g_lastSel.right, (int)g_lastSel.bottom);
  out.write(buffer, (std::streamsize)strlen(buffer));
  out.close();
  if (!out || !MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING))
    DeleteFileW(tmp.c_str());
}

//
//  UI/
static std::vector<RECT> g_uiRects;
static void RecordUi(const RECT& r) { g_uiRects.push_back(r); }
static void RecordUiRect(float x, float y, float w, float h, int pad = 4) {
  RECT r{ (LONG)std::floor(x) - pad, (LONG)std::floor(y) - pad,
          (LONG)std::ceil(x + w) + pad, (LONG)std::ceil(y + h) + pad };
  g_uiRects.push_back(r);
}

static std::wstring g_toast;
static ULONGLONG g_toastUntil = 0;

//
enum EditOutcome { EDIT_PENDING, EDIT_COMMITTED, EDIT_CANCELED, EDIT_FAILED };
static EditOutcome g_editOutcome = EDIT_PENDING;
static bool g_editExternalFocusLoss = false, g_editImeComposing = false;
static int g_editFixedWidth = 0;
static constexpr int kBoundPad = 4;
static RECT TextArea(RECT bounds) {
  if (bounds.right - bounds.left > kBoundPad * 2) {
    bounds.left += kBoundPad;
    bounds.right -= kBoundPad;
  }
  if (bounds.bottom - bounds.top > kBoundPad * 2) {
    bounds.top += kBoundPad;
    bounds.bottom -= kBoundPad;
  }
  return bounds;
}
static HWND g_editHwnd = nullptr;
static WNDPROC g_editOldProc = nullptr;
static bool g_editDone = false;
static bool g_editCanceled = false;
static bool g_textEditing = false;
static bool g_updatingEditSize = false;
static int g_editingOpIndex = -1;
static std::wstring g_editText;
static HBRUSH g_editBgBrush = nullptr;
static HBITMAP g_editBgBitmap = nullptr;
static HFONT g_editFont = nullptr;
static int g_editFontSize = 20;
static COLORREF g_editColor = RGB(235, 66, 62);
static RECT g_editRect{};
static RECT g_editBounds{};
static int g_editAnchorLeft = 0;
static int g_editAnchorTop = 0;
static int g_editMinWidth = 100;

//
struct Painter {
  uint8_t* bits = nullptr;
  int width = 0;
  int height = 0;
  int originX = 0;
  int originY = 0;
  RECT clip{ 0, 0, 0, 0 };
};
static Painter g_painter{};

// ------------------------------------------------------------------
static std::string Utf8(const std::wstring& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), (int)value.size(), nullptr, 0, nullptr, nullptr);
  std::string out((size_t)size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.c_str(), (int)value.size(), out.data(), size, nullptr, nullptr);
  return out;
}

static std::string JsonEscape(const std::string& value) {
  std::string out;
  out.reserve(value.size() + 16);
  for (char c : value) {
    if (c == '\\' || c == '"') { out += '\\'; out += c; }
    else if (c == '\n') out += "\\n";
    else out += c;
  }
  return out;
}

static bool CtrlDown() { return (GetKeyState(VK_CONTROL) & 0x8000) != 0; }
static bool ShiftDown() { return (GetKeyState(VK_SHIFT) & 0x8000) != 0; }
static bool AltDown() { return (GetKeyState(VK_MENU) & 0x8000) != 0; }
static bool SpaceDown() { return (GetKeyState(VK_SPACE) & 0x8000) != 0; }

static int ClampInt(int value, int low, int high) {
  return std::max(low, std::min(high, value));
}

static int SelWidth() { return (int)(g_selection.right - g_selection.left); }
static int SelHeight() { return (int)(g_selection.bottom - g_selection.top); }

static void SetToast(const std::wstring& text, int ms = 1400) {
  g_toast = text;
  g_toastUntil = GetTickCount64() + (ULONGLONG)ms;
}

static Font* UiFont(int size, bool bold = false) {
  for (const auto& item : g_fontCache) {
    if (item.size == size && item.bold == (bold ? 1 : 0)) return item.font;
  }
  CachedFont item;
  item.size = size;
  item.bold = bold ? 1 : 0;
  item.font = new Font(g_fontFamily, (REAL)size, bold ? FontStyleBold : FontStyleRegular, UnitPixel);
  g_fontCache.push_back(item);
  return item.font;
}

static void BuildRoundedPath(GraphicsPath& path, const RectF& r, REAL radius) {
  path.Reset();
  const REAL d = radius * 2.0f;
  if (d <= 1.0f || r.Width <= d || r.Height <= d) {
    path.AddRectangle(r);
    return;
  }
  path.AddArc(r.X, r.Y, d, d, 180.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y, d, d, 270.0f, 90.0f);
  path.AddArc(r.X + r.Width - d, r.Y + r.Height - d, d, d, 0.0f, 90.0f);
  path.AddArc(r.X, r.Y + r.Height - d, d, d, 90.0f, 90.0f);
  path.CloseFigure();
}

static void FillRounded(Graphics& g, const RectF& r, REAL radius, const Color& color) {
  GraphicsPath path;
  BuildRoundedPath(path, r, radius);
  SolidBrush brush(color);
  g.FillPath(&brush, &path);
}

static void StrokeRounded(Graphics& g, const RectF& r, REAL radius, const Color& color, REAL w = 1.0f) {
  GraphicsPath path;
  BuildRoundedPath(path, r, radius);
  Pen pen(color, w);
  pen.SetLineJoin(LineJoinRound);
  g.DrawPath(&pen, &path);
}

static RectF MeasureText(Graphics& g, const std::wstring& text, Font* font) {
  RectF bounds(0, 0, 0, 0);
  if (text.empty()) return bounds;
  g.MeasureString(text.c_str(), (INT)text.size(), font, PointF(0, 0), &bounds);
  return bounds;
}

//  BGRA
static inline const uint8_t* BasePixel(int x, int y) {
  if (x < 0 || y < 0 || x >= g_width || y >= g_height) return nullptr;
  return g_base.data() + ((size_t)y * g_width + x) * 4;
}

static inline void PutPixel(Painter& t, int sx, int sy, int b, int gr, int r, int a) {
  if (sx < t.clip.left || sx >= t.clip.right || sy < t.clip.top || sy >= t.clip.bottom) return;
  const int dx = sx - t.originX;
  const int dy = sy - t.originY;
  if (dx < 0 || dy < 0 || dx >= t.width || dy >= t.height) return;
  uint8_t* p = t.bits + ((size_t)dy * t.width + dx) * 4;
  if (a >= 255) {
    p[0] = (uint8_t)b;
    p[1] = (uint8_t)gr;
    p[2] = (uint8_t)r;
    p[3] = 255;
    return;
  }
  p[0] = (uint8_t)((b * a + p[0] * (255 - a)) / 255);
  p[1] = (uint8_t)((gr * a + p[1] * (255 - a)) / 255);
  p[2] = (uint8_t)((r * a + p[2] * (255 - a)) / 255);
  p[3] = 255;
}

// ------------------------------------------------------------------  /  /

static bool OverwriteWithDxgi() {
  ID3D11Device* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  D3D_FEATURE_LEVEL level{};
  HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                 nullptr, 0, D3D11_SDK_VERSION, &device, &level, &context);
  if (FAILED(hr)) {
    hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                           nullptr, 0, D3D11_SDK_VERSION, &device, &level, &context);
  }
  if (FAILED(hr)) return false;

  IDXGIDevice* dxgiDevice = nullptr;
  if (FAILED(device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDevice)))) {
    context->Release();
    device->Release();
    return false;
  }
  IDXGIAdapter* adapter = nullptr;
  dxgiDevice->GetAdapter(&adapter);
  IDXGIFactory1* factory = nullptr;
  if (adapter) adapter->GetParent(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory));

  bool any = false;
  if (factory) {
    for (UINT ai = 0;; ++ai) {
      IDXGIAdapter1* ad = nullptr;
      if (factory->EnumAdapters1(ai, &ad) == DXGI_ERROR_NOT_FOUND) break;
      for (UINT oi = 0;; ++oi) {
        IDXGIOutput* out = nullptr;
        if (ad->EnumOutputs(oi, &out) == DXGI_ERROR_NOT_FOUND) break;
        DXGI_OUTPUT_DESC od{};
        if (SUCCEEDED(out->GetDesc(&od))) {
          IDXGIOutput1* out1 = nullptr;
          if (SUCCEEDED(out->QueryInterface(__uuidof(IDXGIOutput1), reinterpret_cast<void**>(&out1)))) {
            IDXGIOutputDuplication* dup = nullptr;
            if (SUCCEEDED(out1->DuplicateOutput(device, &dup))) {
              DXGI_OUTDUPL_FRAME_INFO fi{};
              IDXGIResource* res = nullptr;
              if (SUCCEEDED(dup->AcquireNextFrame(600, &fi, &res))) {
                ID3D11Texture2D* tex = nullptr;
                if (SUCCEEDED(res->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&tex)))) {
                  D3D11_TEXTURE2D_DESC td{};
                  tex->GetDesc(&td);
                  td.Usage = D3D11_USAGE_STAGING;
                  td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                  td.BindFlags = 0;
                  td.MiscFlags = 0;
                  td.MipLevels = 1;
                  td.ArraySize = 1;
                  ID3D11Texture2D* staging = nullptr;
                  if (SUCCEEDED(device->CreateTexture2D(&td, nullptr, &staging))) {
                    context->CopyResource(staging, tex);
                    D3D11_MAPPED_SUBRESOURCE map{};
                    if (SUCCEEDED(context->Map(staging, 0, D3D11_MAP_READ, 0, &map))) {
                      const int ox = (int)(od.DesktopCoordinates.left - g_monitor.left);
                      const int oy = (int)(od.DesktopCoordinates.top - g_monitor.top);
                      const int ow = (int)(od.DesktopCoordinates.right - od.DesktopCoordinates.left);
                      const int oh = (int)(od.DesktopCoordinates.bottom - od.DesktopCoordinates.top);
                      if (od.Rotation == DXGI_MODE_ROTATION_IDENTITY && map.pData && ow > 0 && oh > 0 &&
                          td.Width >= (UINT)ow && td.Height >= (UINT)oh && map.RowPitch >= (size_t)ow * 4) {
                        // frame; sample a grid and keep the GDI frame when it's blank.
                        bool plausible = false;
                        const int stepX = std::max(1, ow / 12);
                        const int stepY = std::max(1, oh / 12);
                        for (int y = 0; y < oh && !plausible; y += stepY) {
                          const uint8_t* row = reinterpret_cast<const uint8_t*>(map.pData) + (size_t)y * map.RowPitch;
                          for (int x = 0; x < ow; x += stepX) {
                            if (row[(size_t)x * 4] || row[(size_t)x * 4 + 1] || row[(size_t)x * 4 + 2]) {
                              plausible = true;
                              break;
                            }
                          }
                        }
                        if (plausible) {
                          for (int y = 0; y < oh; ++y) {
                            const int dy = oy + y;
                            if (dy < 0 || dy >= g_height) continue;
                            const uint8_t* src = reinterpret_cast<const uint8_t*>(map.pData) + (size_t)y * map.RowPitch;
                            const int x0 = std::max(0, -ox);
                            const int x1 = std::min(ow, g_width - ox);
                            if (x1 > x0) {
                              memcpy(g_bits + ((size_t)dy * g_width + ox + x0) * 4, src + (size_t)x0 * 4,
                                     (size_t)(x1 - x0) * 4);
                            }
                          }
                          any = true;
                        } else {
                          Dbg("DXGI frame black, GDI frame kept");
                        }
                      }
                      context->Unmap(staging, 0);
                    }
                    staging->Release();
                  }
                  tex->Release();
                }
                res->Release();
                dup->ReleaseFrame();
              }
              dup->Release();
            }
            out1->Release();
          }
        }
        out->Release();
      }
      ad->Release();
    }
  }
  if (factory) factory->Release();
  if (adapter) adapter->Release();
  dxgiDevice->Release();
  context->Release();
  device->Release();
  return any;
}

static bool CaptureScreen() {
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = g_width;
  bmi.bmiHeader.biHeight = -g_height;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;

  g_screen = GetDC(nullptr);
  if (!g_screen) return false;
  g_mem = CreateCompatibleDC(g_screen);
  g_bitmap = CreateDIBSection(g_screen, &bmi, DIB_RGB_COLORS, (void**)&g_bits, nullptr, 0);
  if (!g_mem || !g_bitmap || !g_bits) return false;
  g_oldBitmap = SelectObject(g_mem, g_bitmap);
  if (!g_oldBitmap || g_oldBitmap == HGDI_ERROR ||
      !BitBlt(g_mem, 0, 0, g_width, g_height, g_screen, g_monitor.left, g_monitor.top, SRCCOPY | CAPTUREBLT) || !GdiFlush()) return false;

  // Prefer the GPU frame; GDI stays
  // as the fallback for RDP / exotic drivers / protected outputs.
  bool dxgi = false;
  {
    wchar_t flag[8]{};
    if (GetEnvironmentVariableW(L"QIDIAN_OVERLAY_DXGI", flag, 8) > 0 && flag[0] == L'1') {
      dxgi = OverwriteWithDxgi();
    }
  }
  Dbg("CAPTURE dxgi=%d size=%dx%d", dxgi ? 1 : 0, g_width, g_height);

  g_base.assign(g_bits, g_bits + (size_t)g_width * g_height * 4);
  //  BitBlt alpha 0GDI+ alpha=0   //  base
  for (size_t i = 3; i < g_base.size(); i += 4) g_base[i] = 255;
  g_dim = g_base;
  for (size_t i = 0; i < g_dim.size(); i += 4) {
    g_dim[i] = (uint8_t)(g_dim[i] * 0.52);
    g_dim[i + 1] = (uint8_t)(g_dim[i + 1] * 0.52);
    g_dim[i + 2] = (uint8_t)(g_dim[i + 2] * 0.52);
    g_dim[i + 3] = 255;
  }

  // "
  g_srcDc = CreateCompatibleDC(g_screen);
  void* srcBits = nullptr;
  g_srcBitmap = CreateDIBSection(g_screen, &bmi, DIB_RGB_COLORS, &srcBits, nullptr, 0);
  if (g_srcDc && g_srcBitmap && srcBits) {
    memcpy(srcBits, g_base.data(), g_base.size());
    g_srcOld = SelectObject(g_srcDc, g_srcBitmap);
  }
  return g_srcOld && g_srcOld != HGDI_ERROR;
}

static void BoxBlurPass(std::vector<uint8_t>& buf, int radius) {
  const int w = g_width;
  const int h = g_height;
  if (w <= 0 || h <= 0 || radius < 1) return;
  std::vector<uint8_t> temp(buf.size());
  const int window = radius * 2 + 1;

  for (int y = 0; y < h; ++y) {
    const uint8_t* row = buf.data() + (size_t)y * w * 4;
    uint8_t* out = temp.data() + (size_t)y * w * 4;
    int sb = 0, sg = 0, sr = 0;
    for (int x = -radius; x <= radius; ++x) {
      const int cx = ClampInt(x, 0, w - 1);
      sb += row[cx * 4]; sg += row[cx * 4 + 1]; sr += row[cx * 4 + 2];
    }
    for (int x = 0; x < w; ++x) {
      out[x * 4] = (uint8_t)(sb / window);
      out[x * 4 + 1] = (uint8_t)(sg / window);
      out[x * 4 + 2] = (uint8_t)(sr / window);
      out[x * 4 + 3] = 255;
      const int add = ClampInt(x + radius + 1, 0, w - 1);
      const int del = ClampInt(x - radius, 0, w - 1);
      sb += row[add * 4] - row[del * 4];
      sg += row[add * 4 + 1] - row[del * 4 + 1];
      sr += row[add * 4 + 2] - row[del * 4 + 2];
    }
  }

  for (int x = 0; x < w; ++x) {
    int sb = 0, sg = 0, sr = 0;
    for (int y = -radius; y <= radius; ++y) {
      const int cy = ClampInt(y, 0, h - 1);
      const uint8_t* p = temp.data() + ((size_t)cy * w + x) * 4;
      sb += p[0]; sg += p[1]; sr += p[2];
    }
    for (int y = 0; y < h; ++y) {
      uint8_t* out = buf.data() + ((size_t)y * w + x) * 4;
      out[0] = (uint8_t)(sb / window);
      out[1] = (uint8_t)(sg / window);
      out[2] = (uint8_t)(sr / window);
      out[3] = 255;
      const int add = ClampInt(y + radius + 1, 0, h - 1);
      const int del = ClampInt(y - radius, 0, h - 1);
      const uint8_t* pa = temp.data() + ((size_t)add * w + x) * 4;
      const uint8_t* pd = temp.data() + ((size_t)del * w + x) * 4;
      sb += pa[0] - pd[0];
      sg += pa[1] - pd[1];
      sr += pa[2] - pd[2];
    }
  }
}

static const std::vector<uint8_t>* BlurLevelFor(int radius) {
  if (g_width <= 0 || g_height <= 0) return nullptr;
  radius = ClampInt(radius, 2, 64);
  for (const BlurLevel& item : g_blurCache) {
    if (item.radius == radius) return &item.pixels;
  }
  constexpr size_t budget = 128u * 1024 * 1024;
  if (g_base.empty() || g_base.size() > budget) return nullptr;
  while (g_blurCache.size() >= std::min<size_t>(3, budget / g_base.size()))
    g_blurCache.erase(g_blurCache.begin());
  try {
    BlurLevel level;
    level.radius = radius;
    level.pixels.assign(g_base.begin(), g_base.end());
    const int boxRadius = std::max(1, (int)std::lround(radius / 1.5));
    for (int i = 0; i < 3; ++i) BoxBlurPass(level.pixels, boxRadius);
    g_blurCache.push_back(std::move(level));
    return &g_blurCache.back().pixels;
  } catch (const std::bad_alloc&) {
    return nullptr;
  }
}

//   / 2 / 3
static int BlurRadiusFromLevel(int level) {
  switch (ClampInt(level, 1, 3)) {
    case 1: return 6;
    case 2: return 12;
    default: return 20;
  }
}

// ------------------------------------------------------------------

static void PushHistory() {
  g_undoStack.push_back({g_ops, g_number});
  g_redoStack.clear();
  if (g_undoStack.size() > 120) g_undoStack.erase(g_undoStack.begin());
}

static void UndoOp() {
  if (g_undoStack.empty()) return;
  g_redoStack.push_back({g_ops, g_number});
  g_number = g_undoStack.back().number;
  g_ops = std::move(g_undoStack.back().ops);
  g_undoStack.pop_back();
  g_selectedOp = -1;
}

static void RedoOp() {
  if (g_redoStack.empty()) return;
  g_undoStack.push_back({g_ops, g_number});
  g_number = g_redoStack.back().number;
  g_ops = std::move(g_redoStack.back().ops);
  g_redoStack.pop_back();
  g_selectedOp = -1;
}

static RECT NormalizedBox(const RECT& r) {
  RECT out{ std::min(r.left, r.right), std::min(r.top, r.bottom), std::max(r.left, r.right), std::max(r.top, r.bottom) };
  return out;
}

static RECT OpBounds(const Op& op) {
  const bool freehandPixel = (op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) && op.shape == 2 && !op.points.empty();
  if ((op.type == TOOL_RECT || op.type == TOOL_ELLIPSE || op.type == TOOL_TEXT ||
       op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) && !freehandPixel) {
    return NormalizedBox(op.box);
  }
  RECT r{ 0, 0, 0, 0 };
  if (!op.points.empty()) {
    r = { op.points[0].x, op.points[0].y, op.points[0].x, op.points[0].y };
    for (const POINT& p : op.points) {
      r.left = std::min(r.left, (LONG)p.x);
      r.right = std::max(r.right, (LONG)p.x);
      r.top = std::min(r.top, (LONG)p.y);
      r.bottom = std::max(r.bottom, (LONG)p.y);
    }
    const int pad = std::max(2, op.width / 2);
    r.left -= pad; r.right += pad; r.top -= pad; r.bottom += pad;
  }
  return r;
}

static bool PointNearSegment(POINT p, POINT a, POINT b, int tolerance) {
  const double dx = (double)b.x - a.x;
  const double dy = (double)b.y - a.y;
  const double len = dx * dx + dy * dy;
  if (len < 1.0) return std::hypot((double)p.x - a.x, (double)p.y - a.y) <= tolerance;
  double t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len;
  t = std::max(0.0, std::min(1.0, t));
  const double x = a.x + t * dx;
  const double y = a.y + t * dy;
  return std::hypot(p.x - x, p.y - y) <= tolerance;
}

static bool HitOp(const Op& op, POINT p, int extra = 0) {
  if (op.angle) {
    const RECT b = OpBounds(op);
    const double cx = (b.left + b.right) * .5, cy = (b.top + b.bottom) * .5;
    const double a = -op.angle * 3.141592653589793 / 180;
    const double x = p.x - cx, y = p.y - cy;
    p = {std::lround(cx + x*cos(a) - y*sin(a)), std::lround(cy + x*sin(a) + y*cos(a))};
  }
  const int tol = extra ? extra + op.width / 2 : std::max(6, op.width / 2 + 4);
  switch (op.type) {
    case TOOL_RECT:
    case TOOL_ELLIPSE:
    case TOOL_MOSAIC:
    case TOOL_BLUR: {
      if ((op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) && op.shape == 2 && !op.points.empty()) {
        const int rtol = extra ? tol : std::max(8, op.width / 2 + 4);
        if (op.points.size() == 1) {
          return std::hypot((double)p.x - op.points[0].x, (double)p.y - op.points[0].y) <= rtol;
        }
        for (size_t i = 1; i < op.points.size(); ++i) {
          if (PointNearSegment(p, op.points[i - 1], op.points[i], rtol)) return true;
        }
        return false;
      }
      const RECT b = NormalizedBox(op.box);
      return p.x >= b.left - tol && p.x <= b.right + tol && p.y >= b.top - tol && p.y <= b.bottom + tol;
    }
    case TOOL_TEXT: {
      const RECT b = NormalizedBox(op.box);
      return p.x >= b.left - 4 - extra && p.x <= b.right + 4 + extra && p.y >= b.top - 4 - extra && p.y <= b.bottom + 4 + extra;
    }
    case TOOL_NUMBER: {
      return !op.points.empty() && std::hypot((double)p.x - op.points[0].x, (double)p.y - op.points[0].y) <= 18 + extra;
    }
    case TOOL_ERASER: {
      const int radius = std::max(6, op.width / 2) + extra;
      if (op.points.size() == 1) return std::hypot((double)p.x - op.points[0].x, (double)p.y - op.points[0].y) <= radius;
      for (size_t i = 1; i < op.points.size(); ++i) {
        if (PointNearSegment(p, op.points[i-1], op.points[i], radius)) return true;
      }
      return false;
    }
    default: break;
  }
  if (op.points.size() == 1) {
    return std::hypot((double)p.x - op.points[0].x, (double)p.y - op.points[0].y) <= tol;
  }
  for (size_t i = 1; i < op.points.size(); ++i) {
    if (PointNearSegment(p, op.points[i - 1], op.points[i], tol)) return true;
  }
  return false;
}

static void EraseStroke(POINT from, POINT to) {
  const int radius = std::max(1, g_eraserBrush / 2);
  const int steps = std::max(1, (int)std::ceil(std::hypot(to.x-from.x, to.y-from.y) / radius));
  for (int i = (int)g_ops.size()-1; i >= 0; --i) {
    for (int j = 0; j <= steps; ++j) {
      POINT p{from.x + (to.x-from.x)*j/steps, from.y + (to.y-from.y)*j/steps};
      if (!HitOp(g_ops[i], p, radius)) continue;
      if (!g_eraserPushedHistory) PushHistory();
      g_eraserPushedHistory = true;
      g_ops.erase(g_ops.begin()+i);
      g_selectedOp = -1;
      break;
    }
  }
}

static int FindOpAt(POINT p) {
  for (int i = (int)g_ops.size() - 1; i >= 0; --i) {
    if (HitOp(g_ops[i], p)) return i;
  }
  return -1;
}

static void TranslateOp(Op& op, int dx, int dy) {
  op.box.left += dx; op.box.right += dx; op.box.top += dy; op.box.bottom += dy;
  for (POINT& p : op.points) { p.x += dx; p.y += dy; }
}

static int HitOpHandle(POINT p, const Op& op) {
  RECT r = OpBounds(op);
  r.left -= 4; r.top -= 4; r.right += 4; r.bottom += 4;
  const POINT pts[8] = {
    { r.left, r.top }, { (r.left + r.right) / 2, r.top }, { r.right, r.top },
    { r.left, (r.top + r.bottom) / 2 }, { r.right, (r.top + r.bottom) / 2 },
    { r.left, r.bottom }, { (r.left + r.right) / 2, r.bottom }, { r.right, r.bottom }
  };
  for (int i = 0; i < 8; ++i) {
    if (std::abs(p.x - pts[i].x) <= 5 && std::abs(p.y - pts[i].y) <= 5) return i + 1;
  }
  return 0;
}

static POINT RotateHandlePos(const Op& op) {
  const RECT r = OpBounds(op);
  POINT p{ (r.left + r.right) / 2, r.top - 26 };
  return p;
}

static Op ResizeOp(const Op& src, const RECT& ob, int edge, POINT p) {
  Op op = src;
  int left = ob.left, top = ob.top, right = ob.right, bottom = ob.bottom;
  if (edge == 1 || edge == 4 || edge == 6) left = std::min(right - 8, (int)p.x);
  if (edge == 3 || edge == 5 || edge == 8) right = std::max(left + 8, (int)p.x);
  if (edge == 1 || edge == 2 || edge == 3) top = std::min(bottom - 8, (int)p.y);
  if (edge == 6 || edge == 7 || edge == 8) bottom = std::max(top + 8, (int)p.y);
  const int ow = std::max(1, (int)(ob.right - ob.left));
  const int oh = std::max(1, (int)(ob.bottom - ob.top));
  const int nw = std::max(1, right - left);
  const int nh = std::max(1, bottom - top);
  if (op.type == TOOL_TEXT || op.type == TOOL_RECT || op.type == TOOL_ELLIPSE ||
      ((op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) && (op.shape != 2 || op.points.empty()))) {
    op.box = { left, top, right, bottom };
  } else {
    if (op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) op.box = { left, top, right, bottom };
    for (POINT& q : op.points) {
      q.x = left + (int)((q.x - ob.left) * (double)nw / ow);
      q.y = top + (int)((q.y - ob.top) * (double)nh / oh);
    }
  }
  return op;
}

// ------------------------------------------------------------------

static void DrawArrowCap(Graphics& g, const Color& color, const PointF& tip, double angle, double size, int style) {
  if (style == 0) return;
  SolidBrush brush(color);
  if (style == 2) {
    const REAL r = (REAL)std::max(2.5, size * 0.32);
    g.FillEllipse(&brush, tip.X - r, tip.Y - r, r * 2, r * 2);
    return;
  }
  const double nx = std::cos(angle);
  const double ny = std::sin(angle);
  const PointF base((REAL)(tip.X - nx * size), (REAL)(tip.Y - ny * size));
  const PointF left((REAL)(base.X - ny * size * 0.5), (REAL)(base.Y + nx * size * 0.5));
  const PointF right((REAL)(base.X + ny * size * 0.5), (REAL)(base.Y - nx * size * 0.5));
  PointF head3[3] = { tip, left, right };
  g.FillPolygon(&brush, head3, 3);
}

static void DrawArrow(Graphics& g, const Op& op, const Color& color) {
  if (op.points.size() < 2) return;
  const POINT& a = op.points[op.points.size() - 2];
  const POINT& b = op.points.back();
  const double angle = std::atan2((double)b.y - a.y, (double)b.x - a.x);
  const double head = 10.0 + op.width * 2.2;
  const double nx = std::cos(angle);
  const double ny = std::sin(angle);

  Pen pen(color, (REAL)op.width);
  pen.SetLineJoin(LineJoinRound);
  pen.SetStartCap(LineCapRound);
  pen.SetEndCap(LineCapRound);
  g.DrawLine(&pen, (REAL)a.x, (REAL)a.y, (REAL)b.x, (REAL)b.y);

  const PointF tip((REAL)b.x, (REAL)b.y);
  DrawArrowCap(g, color, tip, angle, head, op.arrowEnd);
  const PointF tail((REAL)a.x, (REAL)a.y);
  DrawArrowCap(g, color, tail, angle + 3.14159265358979323846, head, op.arrowStart);
}

static void DrawVectorOp(Graphics& g, const Op& op) {
  const Color color((BYTE)op.alpha, GetRValue(op.color), GetGValue(op.color), GetBValue(op.color));
  GraphicsState st = g.Save();
  if (op.angle != 0) {
    const RECT b = OpBounds(op);
    const REAL cx = (b.left + b.right) / 2.0f;
    const REAL cy = (b.top + b.bottom) / 2.0f;
    g.TranslateTransform(cx, cy);
    g.RotateTransform((REAL)op.angle);
    g.TranslateTransform(-cx, -cy);
  }

  switch (op.type) {
    case TOOL_RECT:
    case TOOL_ELLIPSE: {
      const RECT b = NormalizedBox(op.box);
      const REAL bw = (REAL)std::max(1, (int)(b.right - b.left));
      const REAL bh = (REAL)std::max(1, (int)(b.bottom - b.top));
      Pen pen(color, (REAL)op.width);
      pen.SetLineJoin(LineJoinRound);
      if (op.type == TOOL_RECT) {
        g.DrawRectangle(&pen, (REAL)b.left, (REAL)b.top, bw, bh);
      } else {
        g.DrawEllipse(&pen, (REAL)b.left, (REAL)b.top, bw, bh);
      }
      break;
    }
    case TOOL_LINE: {
      if (op.points.size() < 2) break;
      Pen pen(color, (REAL)op.width);
      pen.SetStartCap(LineCapRound);
      pen.SetEndCap(LineCapRound);
      g.DrawLine(&pen, (REAL)op.points.front().x, (REAL)op.points.front().y,
                 (REAL)op.points.back().x, (REAL)op.points.back().y);
      break;
    }
    case TOOL_ARROW:
      DrawArrow(g, op, color);
      break;
    case TOOL_PEN: {
      if (op.points.size() < 2) break;
      std::vector<PointF> pts;
      pts.reserve(op.points.size());
      for (const POINT& p : op.points) pts.emplace_back((REAL)p.x, (REAL)p.y);
      const REAL w = op.radius > 0 ? (REAL)(op.radius * 2) : (REAL)op.width;
      Pen pen(color, w);
      pen.SetLineJoin(LineJoinRound);
      pen.SetStartCap(LineCapRound);
      pen.SetEndCap(LineCapRound);
      g.DrawLines(&pen, pts.data(), (INT)pts.size());
      break;
    }
    case TOOL_HIGHLIGHT: {
      if (op.points.size() < 2) break;
      std::vector<PointF> pts;
      pts.reserve(op.points.size());
      for (const POINT& p : op.points) pts.emplace_back((REAL)p.x, (REAL)p.y);
      const REAL w = op.radius > 0 ? (REAL)(op.radius * 2) : (REAL)std::max(10, op.width * 3);
      Pen pen(color, w);
      pen.SetLineJoin(LineJoinRound);
      pen.SetStartCap(LineCapRound);
      pen.SetEndCap(LineCapRound);
      g.DrawLines(&pen, pts.data(), (INT)pts.size());
      break;
    }
    case TOOL_TEXT: {
      if (op.text.empty()) break;
      std::wstring renderText;
      renderText.reserve(op.text.size());
      for (size_t i = 0; i < op.text.size(); ++i) {
        if (op.text[i] == L'\r') {
          if (i + 1 < op.text.size() && op.text[i + 1] == L'\n') ++i;
          renderText.push_back(L'\n');
        } else {
          renderText.push_back(op.text[i]);
        }
      }
      const RECT b = NormalizedBox(op.box);
      StringFormat format(StringFormat::GenericTypographic());
      format.SetFormatFlags((format.GetFormatFlags() | StringFormatFlagsMeasureTrailingSpaces | StringFormatFlagsNoClip) &
                            ~(StringFormatFlagsNoWrap | StringFormatFlagsLineLimit));
      format.SetAlignment(StringAlignmentNear);
      format.SetLineAlignment(StringAlignmentNear);
      format.SetTrimming(StringTrimmingNone);
      Font* font = UiFont(std::max(8, op.fontSize), op.bold != 0);
      SolidBrush brush(color);
      const REAL padX = 4.0f;
      const REAL boxW = (REAL)std::max(16, (int)(b.right - b.left));
      const REAL boxH = (REAL)std::max(16, (int)(b.bottom - b.top));
      const REAL textW = std::max(12.0f, boxW - padX * 2.0f);
      RectF measured(0, 0, 0, 0);
      g.MeasureString(renderText.c_str(), (INT)renderText.size(), font,
                      RectF(0.0f, 0.0f, textW, 100000.0f), &format, &measured);
      const REAL layoutH = std::max(measured.Height + 6.0f, boxH);
      const RectF layout((REAL)b.left + padX, (REAL)b.top, textW, layoutH);
      const double lum = 0.299 * GetRValue(op.color) + 0.587 * GetGValue(op.color) + 0.114 * GetBValue(op.color);
      if (op.hasBg) {
        const REAL plateW = std::max(measured.Width + 12.0f, 24.0f);
        const RectF plate(std::max((REAL)g_selection.left, (REAL)b.left - 2.0f),
                          std::max((REAL)g_selection.top, (REAL)b.top - 4.0f), plateW, measured.Height + 8.0f);
        if (lum > 185.0) {
          FillRounded(g, plate, 6.0f, Color(224, 22, 26, 36));
          StrokeRounded(g, plate, 6.0f, Color(110, 255, 255, 255), 1.2f);
        } else {
          FillRounded(g, plate, 6.0f, Color(238, 255, 255, 255));
          StrokeRounded(g, plate, 6.0f, Color(165, GetRValue(op.color), GetGValue(op.color), GetBValue(op.color)), 1.3f);
        }
      }
      if (op.hasOutline && g_fontFamily) {
        GraphicsPath path;
        path.AddString(renderText.c_str(), (INT)renderText.size(), g_fontFamily,
                       op.bold ? FontStyleBold : FontStyleRegular, (REAL)op.fontSize, layout, &format);
        const Color outCol = (lum < 95.0) ? Color(255, 255, 255, 255) : Color(245, 20, 24, 34);
        Pen stroke(outCol, 3.2f);
        stroke.SetLineJoin(LineJoinRound);
        g.DrawPath(&stroke, &path);
        g.FillPath(&brush, &path);
      } else {
        g.DrawString(renderText.c_str(), (INT)renderText.size(), font, layout, &format, &brush);
      }
      break;
    }
    case TOOL_NUMBER: {
      if (op.points.empty()) break;
      const int radius = 12;
      SolidBrush brush(color);
      g.FillEllipse(&brush, (REAL)(op.points[0].x - radius), (REAL)(op.points[0].y - radius),
                    (REAL)(radius * 2), (REAL)(radius * 2));
      wchar_t label[16];
      swprintf_s(label, L"%d", op.seqNum);
      StringFormat format;
      format.SetAlignment(StringAlignmentCenter);
      format.SetLineAlignment(StringAlignmentCenter);
      SolidBrush textBrush(kWhite);
      Font* font = UiFont(13, true);
      g.DrawString(label, (int)wcslen(label), font,
                   RectF((REAL)(op.points[0].x - radius), (REAL)(op.points[0].y - radius),
                         (REAL)(radius * 2), (REAL)(radius * 2)),
                   &format, &textBrush);
      break;
    }
    default:
      break;
  }
  g.Restore(st);
}

//
// -
// - // -
// shape=1
static inline bool RegionContains(const Op& op, const RECT& box, int x, int y) {
  if (op.shape == 0) return true;
  const double cx = (box.left + box.right) / 2.0;
  const double cy = (box.top + box.bottom) / 2.0;
  const double rx = std::max(0.5, (box.right - box.left) / 2.0);
  const double ry = std::max(0.5, (box.bottom - box.top) / 2.0);
  const double dx = (x + 0.5 - cx) / rx;
  const double dy = (y + 0.5 - cy) / ry;
  return dx * dx + dy * dy <= 1.0;
}

// freehand stamps: block / radius aligned to the global grid, sampled from the original frame
static void StampMosaic(int cx, int cy, int radius, int block) {
  const int left = cx - radius - block, top = cy - radius - block;
  const int right = cx + radius + block, bottom = cy + radius + block;
  const int bx0 = (int)std::floor((double)left / block) * block;
  const int by0 = (int)std::floor((double)top / block) * block;
  for (int by = by0; by < bottom; by += block) {
    for (int bx = bx0; bx < right; bx += block) {
      long long sb = 0, sg = 0, sr = 0, n = 0;
      const int gy0 = std::max(by, 0), gy1 = std::min(by + block, g_height);
      const int gx0 = std::max(bx, 0), gx1 = std::min(bx + block, g_width);
      for (int y = gy0; y < gy1; ++y) {
        for (int x = gx0; x < gx1; ++x) {
          const uint8_t* q = BasePixel(x, y);
          if (!q) continue;
          sb += q[0]; sg += q[1]; sr += q[2]; ++n;
        }
      }
      if (!n) continue;
      const int cb = (int)(sb / n), cg = (int)(sg / n), cr = (int)(sr / n);
      for (int y = std::max(by, top); y < std::min(by + block, bottom); ++y) {
        for (int x = std::max(bx, left); x < std::min(bx + block, right); ++x) {
          if (std::hypot((double)x - cx, (double)y - cy) > radius) continue;
          PutPixel(g_painter, x, y, cb, cg, cr, 255);
        }
      }
    }
  }
}

static void StampBlur(int cx, int cy, int radius, int blurRadius) {
  const std::vector<uint8_t>* src = BlurLevelFor(blurRadius);
  if (!src) { StampMosaic(cx, cy, radius, std::max(8, blurRadius)); return; }
  for (int y = std::max(cy - radius, 0); y <= std::min(cy + radius, g_height - 1); ++y) {
    for (int x = std::max(cx - radius, 0); x <= std::min(cx + radius, g_width - 1); ++x) {
      if (std::hypot((double)x - cx, (double)y - cy) > radius) continue;
      const uint8_t* q = src->data() + ((size_t)y * g_width + x) * 4;
      PutPixel(g_painter, x, y, q[0], q[1], q[2], 255);
    }
  }
}

static void PaintMosaic(const Op& op) {
  //
  if (op.shape == 2 && !op.points.empty()) {
    const int blockF = ClampInt(op.block, 2, 32);
    const int radius = std::max(2, op.width / 2);
    for (size_t i = 0; i < op.points.size(); ++i) {
      const POINT a = op.points[i];
      const POINT b = (i + 1 < op.points.size()) ? op.points[i + 1] : a;
      const double len = std::hypot((double)b.x - a.x, (double)b.y - a.y);
      const int steps = (int)std::max(1.0, std::floor(len / std::max(1.0, radius * 0.5)) + 1);
      for (int s = 0; s < steps; ++s) {
        const double t = steps > 1 ? (double)s / (steps - 1) : 0.0;
        const int cx = (int)std::lround(a.x + (b.x - a.x) * t);
        const int cy = (int)std::lround(a.y + (b.y - a.y) * t);
        StampMosaic(cx, cy, radius, blockF);
      }
    }
    return;
  }
  const RECT box = NormalizedBox(op.box);
  if (box.right <= box.left || box.bottom <= box.top) return;
  const int block = ClampInt(op.block, 2, 64);
  const int bx0 = (int)std::floor((double)box.left / block) * block;
  const int by0 = (int)std::floor((double)box.top / block) * block;
  for (int by = by0; by < box.bottom; by += block) {
    for (int bx = bx0; bx < box.right; bx += block) {
      long long sb = 0, sg = 0, sr = 0, n = 0;
      const int gy0 = std::max(by, 0), gy1 = std::min(by + block, g_height);
      const int gx0 = std::max(bx, 0), gx1 = std::min(bx + block, g_width);
      for (int y = gy0; y < gy1; ++y) {
        for (int x = gx0; x < gx1; ++x) {
          const uint8_t* q = BasePixel(x, y);
          if (!q) continue;
          sb += q[0]; sg += q[1]; sr += q[2]; ++n;
        }
      }
      if (!n) continue;
      const int cb = (int)(sb / n), cg = (int)(sg / n), cr = (int)(sr / n);
      const int py0 = std::max(by, (int)box.top), py1 = std::min(by + block, (int)box.bottom);
      const int px0 = std::max(bx, (int)box.left), px1 = std::min(bx + block, (int)box.right);
      for (int y = py0; y < py1; ++y) {
        for (int x = px0; x < px1; ++x) {
          if (!RegionContains(op, box, x, y)) continue;
          PutPixel(g_painter, x, y, cb, cg, cr, 255);
        }
      }
    }
  }
}

//
static void PaintBlur(const Op& op) {
  if (op.shape == 2 && !op.points.empty()) {
    const int radius = std::max(2, op.width / 2);
    for (size_t i = 0; i < op.points.size(); ++i) {
      const POINT a = op.points[i];
      const POINT b = (i + 1 < op.points.size()) ? op.points[i + 1] : a;
      const double len = std::hypot((double)b.x - a.x, (double)b.y - a.y);
      const int steps = (int)std::max(1.0, std::floor(len / std::max(1.0, radius * 0.5)) + 1);
      for (int s = 0; s < steps; ++s) {
        const double t = steps > 1 ? (double)s / (steps - 1) : 0.0;
        const int cx = (int)std::lround(a.x + (b.x - a.x) * t);
        const int cy = (int)std::lround(a.y + (b.y - a.y) * t);
        StampBlur(cx, cy, radius, ClampInt(op.block, 2, 32));
      }
    }
    return;
  }
  const RECT box = NormalizedBox(op.box);
  if (box.right <= box.left || box.bottom <= box.top) return;
  const std::vector<uint8_t>* src = BlurLevelFor(op.block);
  if (!src || src->empty()) { PaintMosaic(op); return; }
  const int x0 = std::max((int)box.left, 0), x1 = std::min((int)box.right, g_width);
  const int y0 = std::max((int)box.top, 0), y1 = std::min((int)box.bottom, g_height);
  for (int y = y0; y < y1; ++y) {
    for (int x = x0; x < x1; ++x) {
      if (!RegionContains(op, box, x, y)) continue;
      const uint8_t* q = src->data() + ((size_t)y * g_width + x) * 4;
      PutPixel(g_painter, x, y, q[0], q[1], q[2], 255);
    }
  }
}

static void DrawOp(Graphics& g, const Op& op) {
  if (op.type == TOOL_MOSAIC) {
    g.Flush(FlushIntentionSync);
    PaintMosaic(op);
    return;
  }
  if (op.type == TOOL_BLUR) {
    g.Flush(FlushIntentionSync);
    PaintBlur(op);
    return;
  }
  if (op.type == TOOL_ERASER) {
    // Eraser box preview is drawn in DrawDraftChrome with dual-contrast chrome.
    return;
  }
  DrawVectorOp(g, op);
}

static void StampMosaic(int cx, int cy, int radius, int block);
static void StampBlur(int cx, int cy, int radius, int blurRadius);

// Draft cache for the mosaic/blur brush: stamping the whole stroke again on
// every mouse-move is what made the brush feel laggy. Only the new segment is
// stamped, the finished part is blitted.
static HBITMAP g_draftBmp = nullptr;
static HDC g_draftDc = nullptr;
static void* g_draftBits = nullptr;
static int g_draftW = 0;
static int g_draftH = 0;
static size_t g_draftStamped = 0;
static RECT g_draftSel{ 0, 0, 0, 0 };
static RECT g_draftLastBox{ 0, 0, 0, 0 };

static void EnsureDraftSurface(const RECT& sel) {
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  if (g_draftDc && g_draftW == w && g_draftH == h) return;
  if (g_draftDc) { DeleteDC(g_draftDc); g_draftDc = nullptr; }
  if (g_draftBmp) { DeleteObject(g_draftBmp); g_draftBmp = nullptr; }
  g_draftBits = nullptr;
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  g_draftBmp = CreateDIBSection(g_screen, &bmi, DIB_RGB_COLORS, &g_draftBits, nullptr, 0);
  if (!g_draftBmp || !g_draftBits) return;
  g_draftDc = CreateCompatibleDC(g_screen);
  if (!g_draftDc || !SelectObject(g_draftDc, g_draftBmp)) {
    if (g_draftDc) DeleteDC(g_draftDc);
    g_draftDc = nullptr;
    g_draftBits = nullptr;
    return;
  }
  g_draftW = w;
  g_draftH = h;
  g_draftStamped = 0;
  g_draftSel = sel;
}

static void StampRectBand(const RECT& sel, const RECT& band) {
  if (band.right <= band.left || band.bottom <= band.top) return;
  Op tmp = g_draft;
  tmp.box = band;
  if (tmp.type == TOOL_BLUR) PaintBlur(tmp);
  else PaintMosaic(tmp);
}

static void StampDraftRect(const RECT& sel) {
  const RECT box = NormalizedBox(g_draft.box);
  if (box.right <= box.left || box.bottom <= box.top) return;
  EnsureDraftSurface(sel);
  if (!g_draftBits) return;
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  const Painter saved = g_painter;
  g_painter = { (uint8_t*)g_draftBits, w, h, (int)sel.left, (int)sel.top, sel };
  const RECT prev = g_draftLastBox;
  const bool shrink = prev.right > prev.left &&
                      (box.left > prev.left || box.top > prev.top ||
                       box.right < prev.right || box.bottom < prev.bottom);
  if (prev.right <= prev.left || shrink) {
    memset(g_draftBits, 0, (size_t)w * h * 4);
    StampRectBand(sel, box);
  } else {
    if (box.left < prev.left) StampRectBand(sel, { box.left, box.top, prev.left, box.bottom });
    if (box.right > prev.right) StampRectBand(sel, { prev.right, box.top, box.right, box.bottom });
    if (box.top < prev.top) StampRectBand(sel, { prev.left, box.top, prev.right, prev.top });
    if (box.bottom > prev.bottom) StampRectBand(sel, { prev.left, prev.bottom, prev.right, box.bottom });
  }
  g_painter = saved;
  g_draftLastBox = box;
}

static void StampDraftSegment(const RECT& sel) {
  if (!g_draftBits || !g_draftDc) return;
  if (g_draft.type != TOOL_MOSAIC && g_draft.type != TOOL_BLUR) return;
  if (g_draft.shape != 2 || g_draft.points.empty()) return;
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  if (g_draftStamped > g_draft.points.size()) g_draftStamped = 0;
  if (g_draftStamped == g_draft.points.size()) return;

  const int block = ClampInt(g_draft.block, 2, 32);
  const int radius = std::max(2, g_draft.width / 2);
  const bool blur = (g_draft.type == TOOL_BLUR);
  const Painter saved = g_painter;
  g_painter = { (uint8_t*)g_draftBits, w, h, (int)sel.left, (int)sel.top, sel };
  for (size_t i = g_draftStamped; i < g_draft.points.size(); ++i) {
    const POINT a = (i == 0) ? g_draft.points[0] : g_draft.points[i - 1];
    const POINT b = g_draft.points[i];
    const double len = std::hypot((double)b.x - a.x, (double)b.y - a.y);
    const int steps = (int)std::max(1.0, std::floor(len / std::max(1.0, radius * 0.5)) + 1);
    for (int s = 0; s < steps; ++s) {
      const double t = steps > 1 ? (double)s / (steps - 1) : 0.0;
      const int cx = (int)std::lround(a.x + (b.x - a.x) * t);
      const int cy = (int)std::lround(a.y + (b.y - a.y) * t);
      if (blur) StampBlur(cx, cy, radius, block);
      else StampMosaic(cx, cy, radius, block);
    }
  }
  g_painter = saved;
  g_draftStamped = g_draft.points.size();
}

static void ResetDraftSurface() {
  g_draftStamped = 0;
  g_draftLastBox = { 0, 0, 0, 0 };
  if (g_draftBits && g_draftW > 0 && g_draftH > 0) {
    memset(g_draftBits, 0, (size_t)g_draftW * g_draftH * 4);
  }
}

// ------------------------------------------------------------------
// Op cache: committed annotations are baked into a selection-sized DIB once,
// then blitted each frame. Without it every mouse-move re-stamps every mosaic
// stroke (block averaging is the expensive part) and the paint bar lags badly.
static HBITMAP g_cacheBmp = nullptr;
static HDC g_cacheDc = nullptr;
static void* g_cacheBits = nullptr;
static int g_cacheW = 0;
static int g_cacheH = 0;
static int g_cacheCount = 0;
static size_t g_cachePrefix = 0;
static RECT g_cacheSel{ 0, 0, 0, 0 };

static size_t HashSingleOp(const Op& op) {
  size_t v = 14695981039346656037ull;
  auto mix = [&](size_t x) { v = (v ^ x) * 1099511628211ull; };
  mix(op.type); mix(op.box.left); mix(op.box.top); mix(op.box.right); mix(op.box.bottom);
  mix(op.points.size());
  for (const POINT& p : op.points) { mix(p.x); mix(p.y); }
  mix(op.color); mix(op.width); mix(op.block); mix(op.alpha);
  mix(op.angle); mix(op.fontSize); mix(op.shape); mix(op.radius);
  mix(op.bold); mix(op.hasOutline); mix(op.outline); mix(op.hasBg); mix(op.bgColor);
  mix(op.arrowStart); mix(op.arrowEnd); mix(op.manualWidth); mix(op.seqNum);
  for (wchar_t ch : op.text) mix(ch);
  return v;
}

static RECT ClipScreen(RECT r) {
  return {ClampInt(r.left, 0, g_width), ClampInt(r.top, 0, g_height),
          ClampInt(r.right, 0, g_width), ClampInt(r.bottom, 0, g_height)};
}

static size_t HashOpsPrefix(int n) {
  size_t h = (size_t)n * 1315423911u ^ (size_t)(g_editingOpIndex + 2) * 2654435761u;
  for (int i = 0; i < n; ++i) {
    if (i == g_editingOpIndex) continue;
    h ^= HashSingleOp(g_ops[(size_t)i]) + 0x9e3779b97f4a7c15ull + (h << 6) + (h >> 2);
  }
  return h;
}

static void AppendOpsToCache(int from, int to, RECT sel) {
  sel = ClipScreen(sel);
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  if (!g_cacheDc || !g_cacheBits || w <= 0 || h <= 0) return;
  Graphics cg(g_cacheDc);
  cg.SetSmoothingMode(SmoothingModeAntiAlias);
  cg.SetPixelOffsetMode(PixelOffsetModeHalf);
  cg.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
  const Painter saved = g_painter;
  g_painter = { (uint8_t*)g_cacheBits, w, h, (int)sel.left, (int)sel.top, sel };
  GraphicsState st = cg.Save();
  cg.TranslateTransform((REAL)-sel.left, (REAL)-sel.top);
  cg.SetClip(RectF((REAL)sel.left, (REAL)sel.top, (REAL)w, (REAL)h));
  for (int i = from; i < to; ++i) {
    if (i == g_editingOpIndex) continue;
    DrawOp(cg, g_ops[(size_t)i]);
  }
  cg.ResetClip();
  cg.Restore(st);
  cg.Flush(FlushIntentionSync);
  g_painter = saved;
}

static void EnsureCacheSurface(int w, int h) {
  if (g_cacheDc && g_cacheBmp && g_cacheW == w && g_cacheH == h) return;
  if (g_cacheDc) { DeleteDC(g_cacheDc); g_cacheDc = nullptr; }
  if (g_cacheBmp) { DeleteObject(g_cacheBmp); g_cacheBmp = nullptr; }
  g_cacheBits = nullptr;
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  g_cacheBmp = CreateDIBSection(g_screen, &bmi, DIB_RGB_COLORS, &g_cacheBits, nullptr, 0);
  if (!g_cacheBmp || !g_cacheBits) return;
  g_cacheDc = CreateCompatibleDC(g_screen);
  if (!g_cacheDc || !SelectObject(g_cacheDc, g_cacheBmp)) {
    if (g_cacheDc) DeleteDC(g_cacheDc);
    g_cacheDc = nullptr;
    return;
  }
  g_cacheW = w;
  g_cacheH = h;
}

static void RebuildOpCache(RECT sel) {
  sel = ClipScreen(sel);
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  if (w <= 0 || h <= 0) return;
  EnsureCacheSurface(w, h);
  if (!g_cacheBits || !g_cacheDc) return;
  for (int y = 0; y < h; ++y) {
    memcpy((uint8_t*)g_cacheBits + (size_t)y * w * 4,
           g_base.data() + ((size_t)(sel.top + y) * g_width + sel.left) * 4, (size_t)w * 4);
  }

  Graphics cg(g_cacheDc);
  cg.SetSmoothingMode(SmoothingModeAntiAlias);
  cg.SetPixelOffsetMode(PixelOffsetModeHalf);
  cg.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);

  const Painter saved = g_painter;
  g_painter = { (uint8_t*)g_cacheBits, w, h, (int)sel.left, (int)sel.top, sel };
  GraphicsState st = cg.Save();
  cg.TranslateTransform((REAL)-sel.left, (REAL)-sel.top);
  cg.SetClip(RectF((REAL)sel.left, (REAL)sel.top, (REAL)w, (REAL)h));
  for (int i = 0; i < (int)g_ops.size(); ++i) {
    if (i == g_editingOpIndex) continue;
    DrawOp(cg, g_ops[(size_t)i]);
  }
  cg.ResetClip();
  cg.Restore(st);
  cg.Flush(FlushIntentionSync);
  g_painter = saved;

  g_cacheCount = (int)g_ops.size();
  g_cachePrefix = HashOpsPrefix(g_cacheCount);
  g_cacheSel = sel;
}

static void DrawOps(Graphics& g, int offX, int offY, bool includeDraft) {
  if (!g_hasSelection && !g_dragging) return;
  const RECT sel = ClipScreen(g_selection);
  const int w = (int)(sel.right - sel.left);
  const int h = (int)(sel.bottom - sel.top);
  if (w <= 0 || h <= 0) return;

  const bool editing = g_movingOp || g_resizingOp || g_rotatingOp;
  if (!editing) {
    const int count = (int)g_ops.size();
    const bool geomSame = EqualRect(&g_cacheSel, &sel) && g_cacheW == w && g_cacheH == h;
    if (!geomSame || count < g_cacheCount || HashOpsPrefix(g_cacheCount) != g_cachePrefix) {
      RebuildOpCache(sel);
    } else if (count > g_cacheCount) {
      // only the newly added strokes are baked; existing ones stay untouched
      AppendOpsToCache(g_cacheCount, count, sel);
      g_cacheCount = count;
      g_cachePrefix = HashOpsPrefix(count);
    }
    if (g_cacheDc && g_cacheBits) {
      g.Flush(FlushIntentionSync);
      BitBlt(g_mem, (int)sel.left, (int)sel.top, w, h, g_cacheDc, 0, 0, SRCCOPY);
      if (includeDraft && g_drawing) {
        if ((g_draft.type == TOOL_MOSAIC || g_draft.type == TOOL_BLUR) &&
            (g_draft.shape == 0 || g_draft.shape == 2)) {
          if (g_draft.shape == 0) StampDraftRect(sel);
          else { EnsureDraftSurface(sel); StampDraftSegment(sel); }
          if (g_draftDc && g_draftBits) {
            BLENDFUNCTION bf{ AC_SRC_OVER, 0, 255, AC_SRC_ALPHA };
            g.Flush(FlushIntentionSync);
            AlphaBlend(g_mem, (int)sel.left, (int)sel.top, w, h, g_draftDc, 0, 0, w, h, bf);
          }
        } else {
          const Painter saved = g_painter;
          g_painter = { g_bits, g_width, g_height, 0, 0, sel };
          GraphicsState st = g.Save();
          g.TranslateTransform((REAL)offX, (REAL)offY);
          g.SetClip(RectF((REAL)sel.left, (REAL)sel.top, (REAL)w, (REAL)h));
          DrawOp(g, g_draft);
          g.ResetClip();
          g.Restore(st);
          g_painter = saved;
        }
      }
      return;
    }
  }

  GraphicsState st = g.Save();
  g.TranslateTransform((REAL)offX, (REAL)offY);
  g.SetClip(RectF((REAL)sel.left, (REAL)sel.top, (REAL)w, (REAL)h));
  for (int i = 0; i < (int)g_ops.size(); ++i) {
    if (i == g_editingOpIndex) continue;
    DrawOp(g, g_ops[(size_t)i]);
  }
  if (includeDraft && g_drawing) DrawOp(g, g_draft);
  g.ResetClip();
  g.Restore(st);
}

// ------------------------------------------------------------------

enum IconId {
  ICON_SELECT = 0, ICON_RECT, ICON_ELLIPSE, ICON_LINE, ICON_ARROW, ICON_PEN,
  ICON_HIGHLIGHT, ICON_TEXT, ICON_MOSAIC, ICON_BLUR, ICON_ERASER, ICON_NUMBER,
  ICON_UNDO, ICON_REDO, ICON_PIN, ICON_OCR, ICON_LONG, ICON_COPY, ICON_SAVE, ICON_CLOSE,
  ICON_SHAPE, ICON_COUNT
};

// ------------------------------------------------------------------
// Toolbar PNGs are generated by scripts/generate-overlay-icons.ps1.
// when a file is missing the vector fallback in DrawIcon() is used instead, so the
// overlay keeps working from a bare exe. QIDIAN_OVERLAY_VECTOR_ICONS=1 forces vector.
static const wchar_t* kIconPng[ICON_COUNT] = {
  L"01-select.png",  L"02-rect.png",    L"03-ellipse.png", L"04-line.png",  L"05-arrow.png",
  L"06-pen.png",     L"07-marker.png",  L"08-text.png",    L"09-mosaic.png", nullptr /* blur: vector only */,
  L"10-eraser.png",  L"11-number.png",  L"12-undo.png",    L"13-redo.png",  L"14-pin.png",
  L"15-ocr.png",     L"16-longshot.png", L"17-copy.png",   L"18-save.png",  L"19-close.png",
  nullptr /* shape */,
};

static Bitmap* g_iconBitmaps[ICON_COUNT] = {};
static bool g_iconBitmapsLoaded = false;

static void EnsureIconBitmaps() {
  if (g_iconBitmapsLoaded) return;
  g_iconBitmapsLoaded = true;
  if (GetEnvironmentVariableW(L"QIDIAN_OVERLAY_VECTOR_ICONS", nullptr, 0) > 0) return;

  wchar_t exePath[MAX_PATH] = {};
  GetModuleFileNameW(nullptr, exePath, MAX_PATH);
  fs::path dir = fs::path(exePath).parent_path() / L"icons";
  for (int i = 0; i < ICON_COUNT; ++i) {
    if (!kIconPng[i]) continue;
    const std::wstring file = (dir / kIconPng[i]).wstring();
    if (!fs::exists(file)) continue;
    Bitmap* bmp = new Bitmap(file.c_str());
    if (bmp->GetLastStatus() == Ok) g_iconBitmaps[i] = bmp;
    else delete bmp;
  }
}

// Draw a sliced icon. `tint` non-zero recolours the glyph while keeping its alpha,
// which is how active (blue) and disabled (grey) states are produced.
static void DrawBitmapIcon(Graphics& g, Bitmap* bmp, const RectF& box, const Color& tint, bool recolour) {
  const REAL w = (REAL)bmp->GetWidth();
  const REAL h = (REAL)bmp->GetHeight();
  const InterpolationMode oldMode = g.GetInterpolationMode();
  g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
  g.SetPixelOffsetMode(PixelOffsetModeHalf);
  if (!recolour) {
    g.DrawImage(bmp, box, 0, 0, w, h, UnitPixel);
  } else {
    ImageAttributes attrs;
    ColorMatrix cm = {
      0, 0, 0, 0, 0,
      0, 0, 0, 0, 0,
      0, 0, 0, 0, 0,
      0, 0, 0, 1, 0,
      tint.GetR() / 255.0f, tint.GetG() / 255.0f, tint.GetB() / 255.0f, 0, 1,
    };
    attrs.SetColorMatrix(&cm);
    g.DrawImage(bmp, box, 0, 0, w, h, UnitPixel, &attrs);
  }
  g.SetInterpolationMode(oldMode);
}

static void DrawIcon(Graphics& g, int icon, const RectF& box, const Color& color) {
  const REAL cx = box.X + box.Width / 2.0f;
  const REAL cy = box.Y + box.Height / 2.0f;
  const REAL scale = std::min(box.Width, box.Height) / 22.0f;
  GraphicsState st = g.Save();
  g.TranslateTransform(cx, cy);
  g.ScaleTransform(scale, scale);
  g.SetSmoothingMode(SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(PixelOffsetModeHalf);

  Pen pen(color, 1.7f);
  pen.SetLineJoin(LineJoinRound);
  pen.SetStartCap(LineCapRound);
  pen.SetEndCap(LineCapRound);
  SolidBrush brush(color);

  switch (icon) {
    case ICON_SELECT: {
      PointF pts[7] = {
        PointF(-6.0f, -9.0f), PointF(6.0f, 2.0f), PointF(0.5f, 2.4f),
        PointF(3.4f, 9.0f), PointF(0.6f, 10.2f), PointF(-1.8f, 3.6f), PointF(-6.0f, 7.2f)
      };
      g.FillPolygon(&brush, pts, 7);
      break;
    }
    case ICON_RECT:
      g.DrawRectangle(&pen, -7.5f, -5.5f, 15.0f, 11.0f);
      break;
    case ICON_ELLIPSE:
      g.DrawEllipse(&pen, -7.5f, -5.5f, 15.0f, 11.0f);
      break;
    case ICON_LINE:
      g.DrawLine(&pen, -7.0f, 6.5f, 7.0f, -6.5f);
      break;
    case ICON_ARROW: {
      g.DrawLine(&pen, -7.0f, 7.0f, 2.0f, -2.0f);
      SolidBrush head(color);
      PointF tri[3] = { PointF(7.5f, -7.5f), PointF(2.0f, -5.6f), PointF(5.6f, -2.0f) };
      g.FillPolygon(&head, tri, 3);
      break;
    }
    case ICON_PEN: {
      Pen body(color, 3.2f);
      body.SetStartCap(LineCapRound);
      body.SetEndCap(LineCapFlat);
      g.DrawLine(&body, -6.0f, 7.0f, 4.2f, -3.2f);
      SolidBrush tip(color);
      PointF tri[3] = { PointF(7.6f, -7.6f), PointF(3.0f, -5.4f), PointF(5.4f, -3.0f) };
      g.FillPolygon(&tip, tri, 3);
      break;
    }
    case ICON_HIGHLIGHT: {
      Color soft(150, color.GetR(), color.GetG(), color.GetB());
      Pen wide(soft, 4.6f);
      wide.SetStartCap(LineCapRound);
      wide.SetEndCap(LineCapRound);
      g.DrawLine(&wide, -6.5f, 6.5f, 4.5f, -4.5f);
      Pen nib(color, 1.7f);
      g.DrawLine(&nib, 3.0f, -7.0f, 6.5f, -3.5f);
      break;
    }
    case ICON_TEXT:
      g.DrawLine(&pen, -6.0f, -6.5f, 6.0f, -6.5f);
      g.DrawLine(&pen, 0.0f, -6.5f, 0.0f, 7.5f);
      break;
    case ICON_MOSAIC: {
      SolidBrush soft(Color(95, color.GetR(), color.GetG(), color.GetB()));
      for (int j = 0; j < 4; ++j) {
        for (int i = 0; i < 4; ++i) {
          const REAL x = -8.0f + i * 4.0f;
          const REAL y = -8.0f + j * 4.0f;
          SolidBrush& use = ((i + j) % 2 == 0) ? brush : soft;
          g.FillRectangle(&use, x, y, 3.6f, 3.6f);
        }
      }
      break;
    }
    case ICON_BLUR: {
      SolidBrush halo(Color(46, color.GetR(), color.GetG(), color.GetB()));
      g.FillEllipse(&halo, -8.4f, -8.4f, 16.8f, 16.8f);
      SolidBrush mid(Color(110, color.GetR(), color.GetG(), color.GetB()));
      g.FillEllipse(&mid, -5.2f, -5.2f, 10.4f, 10.4f);
      SolidBrush core(color);
      g.FillEllipse(&core, -2.4f, -2.4f, 4.8f, 4.8f);
      break;
    }
    case ICON_ERASER: {
      PointF body[4] = { PointF(-7.6f, 2.0f), PointF(-1.0f, -7.4f), PointF(7.6f, -0.6f), PointF(1.2f, 8.4f) };
      g.DrawPolygon(&pen, body, 4);
      g.DrawLine(&pen, -3.2f, -1.4f, 3.6f, 5.6f);
      break;
    }
    case ICON_NUMBER: {
      g.DrawEllipse(&pen, -7.5f, -7.5f, 15.0f, 15.0f);
      StringFormat format;
      format.SetAlignment(StringAlignmentCenter);
      format.SetLineAlignment(StringAlignmentCenter);
      SolidBrush text(color);
      Font* font = UiFont(12, true);
      g.DrawString(L"1", 1, font, RectF(-7.0f, -8.0f, 14.0f, 15.0f), &format, &text);
      break;
    }
    case ICON_UNDO: {
      pen.SetEndCap(LineCapFlat);
      g.DrawBezier(&pen, 5.5f, 7.0f, 5.0f, -0.5f, 1.0f, -4.5f, -4.5f, -4.5f);
      g.DrawLine(&pen, -4.5f, -4.5f, -1.0f, -8.0f);
      g.DrawLine(&pen, -4.5f, -4.5f, -1.0f, -1.2f);
      break;
    }
    case ICON_REDO: {
      pen.SetEndCap(LineCapFlat);
      g.DrawBezier(&pen, -5.5f, 7.0f, -5.0f, -0.5f, -1.0f, -4.5f, 4.5f, -4.5f);
      g.DrawLine(&pen, 4.5f, -4.5f, 1.0f, -8.0f);
      g.DrawLine(&pen, 4.5f, -4.5f, 1.0f, -1.2f);
      break;
    }
    case ICON_PIN: {
      SolidBrush pin(color);
      g.FillEllipse(&pin, -4.6f, -9.6f, 9.2f, 9.2f);
      PointF needle[3] = { PointF(-2.7f, -1.8f), PointF(2.7f, -1.8f), PointF(0.0f, 8.8f) };
      g.FillPolygon(&pin, needle, 3);
      break;
    }
    case ICON_OCR: {
      StringFormat format;
      format.SetAlignment(StringAlignmentCenter);
      format.SetLineAlignment(StringAlignmentCenter);
      SolidBrush text(color);
      Font* font = UiFont(13, true);
      g.DrawString(L"\u6587", 1, font, RectF(-9.0f, -10.0f, 18.0f, 20.0f), &format, &text);
      break;
    }
    case ICON_LONG: {
      g.DrawRectangle(&pen, RectF(-5.5f, -9.0f, 11.0f, 13.0f));
      g.DrawLine(&pen, -2.5f, -5.5f, 2.5f, -5.5f);
      g.DrawLine(&pen, -2.5f, -2.0f, 2.5f, -2.0f);
      g.DrawLine(&pen, -1.5f, 7.5f, 1.5f, 7.5f);
      PointF arrow[3] = { PointF(-3.6f, 3.6f), PointF(3.6f, 3.6f), PointF(0.0f, 9.6f) };
      g.FillPolygon(&brush, arrow, 3);
      break;
    }
    case ICON_COPY: {
      Pen a(color, 1.5f);
      a.SetLineJoin(LineJoinRound);
      g.DrawRectangle(&a, -8.0f, -8.0f, 10.0f, 10.0f);
      SolidBrush cover(Color(255, 251, 251, 253));
      g.FillRectangle(&cover, -4.0f, -4.0f, 12.0f, 12.0f);
      g.DrawRectangle(&a, -4.0f, -4.0f, 11.0f, 11.0f);
      break;
    }
    case ICON_SAVE: {
      Pen tray(color, 1.6f);
      tray.SetLineJoin(LineJoinRound);
      g.DrawLine(&tray, -7.0f, 3.6f, -7.0f, 8.0f);
      g.DrawLine(&tray, -7.0f, 8.0f, 7.0f, 8.0f);
      g.DrawLine(&tray, 7.0f, 8.0f, 7.0f, 3.6f);
      g.DrawLine(&tray, 0.0f, -8.0f, 0.0f, 3.4f);
      SolidBrush head(color);
      PointF tri[3] = { PointF(0.0f, 5.6f), PointF(-4.0f, 1.4f), PointF(4.0f, 1.4f) };
      g.FillPolygon(&head, tri, 3);
      break;
    }
    case ICON_SHAPE: {
      Pen pen(color, 1.7f);
      const RectF box(cx - 6.5f, cy - 5.0f, 13.0f, 10.0f);
      if (g_regionShape == 0) {
        g.DrawRectangle(&pen, box);
      } else if (g_regionShape == 1) {
        g.DrawEllipse(&pen, box);
      } else {
        GraphicsPath path;
        path.AddBezier(PointF(cx - 7, cy + 3), PointF(cx - 3, cy - 6),
                       PointF(cx + 3, cy + 6), PointF(cx + 7, cy - 3));
        g.DrawPath(&pen, &path);
        SolidBrush dot(color);
        g.FillEllipse(&dot, cx + 4.0f, cy + 3.0f, 3.0f, 3.0f);
      }
      break;
    }
    case ICON_CLOSE: {
      Pen x(color, 1.9f);
      g.DrawLine(&x, -5.4f, -5.4f, 5.4f, 5.4f);
      g.DrawLine(&x, -5.4f, 5.4f, 5.4f, -5.4f);
      break;
    }
    default:
      break;
  }
  g.Restore(st);
}

// ------------------------------------------------------------------

enum ButtonKind {
  B_SELECT = 0, B_RECT, B_ELLIPSE, B_LINE, B_ARROW, B_PEN, B_HIGHLIGHT, B_TEXT,
  B_MOSAIC, B_BLUR, B_ERASER, B_NUMBER,
  B_SEP1, B_UNDO, B_REDO, B_SEP2, B_PIN, B_OCR, B_LONG, B_COPY, B_SAVE, B_SEP3, B_CLOSE,
  B_SHAPE
};

struct ButtonDef {
  int kind;
  int icon;
  const wchar_t* label;
  const wchar_t* key;
  bool separator;
};

static const ButtonDef kButtons[] = {
  { B_SELECT,   ICON_SELECT,    L"选择",     L"V", false },
  { B_RECT,     ICON_RECT,      L"矩形",     L"R", false },
  { B_ELLIPSE,  ICON_ELLIPSE,   L"椭圆",     L"O", false },
  { B_LINE,     ICON_LINE,      L"直线",     L"L", false },
  { B_ARROW,    ICON_ARROW,     L"箭头",     L"A", false },
  { B_PEN,      ICON_PEN,       L"画笔",     L"P", false },
  { B_HIGHLIGHT,ICON_HIGHLIGHT, L"荧光笔",   L"H", false },
  { B_TEXT,     ICON_TEXT,      L"文字",     L"T", false },
  { B_MOSAIC,   ICON_MOSAIC,    L"马赛克/模糊", L"M", false },
  { B_ERASER,   ICON_ERASER,    L"橡皮擦",   L"E", false },
  { B_NUMBER,   ICON_NUMBER,    L"序号",     L"N", false },
  { B_SEP1,     -1,             nullptr,     nullptr, true },
  { B_UNDO,     ICON_UNDO,      L"撤销",     L"Ctrl+Z", false },
  { B_REDO,     ICON_REDO,      L"重做",     L"Ctrl+Y", false },
  { B_SEP2,     -1,             nullptr,     nullptr, true },
  { B_PIN,      ICON_PIN,       L"贴图",     L"F3", false },
  { B_OCR,      ICON_OCR,       L"文字识别", L"Ctrl+O", false },
  { B_LONG,     ICON_LONG,      L"长截图"
,   L"G", false },
  { B_COPY,     ICON_COPY,      L"复制",     L"Ctrl+C", false },
  { B_SAVE,     ICON_SAVE,      L"保存",     L"Ctrl+S", false },
  { B_SEP3,     -1,             nullptr,     nullptr, true },
  { B_CLOSE,    ICON_CLOSE,     L"关闭",     L"Esc", false },
};
static const int kButtonCount = (int)(sizeof(kButtons) / sizeof(kButtons[0]));

static const int kBtnSize = 28;
static const int kBtnGap = 1;
static const int kCardPad = 5;
static const int kSepWidth = 8;
static const int kRowHeight = kBtnSize + kCardPad * 2;
static const int kStyleHeight = 26;

struct ButtonLayout {
  int kind;
  RECT rect;
  bool separator;
};
static std::vector<ButtonLayout> g_buttonRects;
static RECT g_cardRect{};
static RECT g_styleRect{};

enum StyleKind { ST_NONE = 0, ST_COLOR, ST_WIDTH, ST_BLOCK, ST_BRUSH, ST_FONT, ST_BOLD, ST_STRENGTH, ST_SHAPE, ST_PIXELKIND, ST_SLIDER,
                 ST_RADIUS, ST_CAPS_START, ST_CAPS_END, ST_OUTLINE, ST_BG, ST_ERASER_MODE, ST_CLEAR_OPS };
struct StyleHit {
  StyleKind kind;
  int value;
  RECT rect;
};
static std::vector<StyleHit> g_styleHits;

static const COLORREF kDrawColors[] = {
  RGB(235, 66, 62), RGB(247, 138, 45), RGB(245, 200, 45), RGB(77, 175, 80),
  RGB(20, 184, 176), RGB(24, 104, 214), RGB(124, 77, 214), RGB(232, 64, 148),
  RGB(255, 255, 255), RGB(24, 24, 28)
};
static const int kColorCount = (int)(sizeof(kDrawColors) / sizeof(kDrawColors[0]));
static const int kWidths[] = { 2, 4, 6, 10 };
static const int kBlocks[] = { 4, 8, 12, 20 };
static const int kBlockCount = (int)(sizeof(kBlocks) / sizeof(kBlocks[0]));
static const int kFontSizes[] = { 14, 18, 24, 32 };
static const int kBrushSizeCount = 3;

static bool ToolNeedsStyle(int tool) {
  return tool != TOOL_SELECT ||
         (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size());
}

// 选中已有标注后，样式行跟随该标注的类型（V 选择工具下也能改颜色/线宽）
static Op* SelectedText() {
  return g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
         g_ops[g_selectedOp].type == TOOL_TEXT ? &g_ops[g_selectedOp] : nullptr;
}
static int StyleTool() {
  if (g_tool == TOOL_SELECT && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
    return g_ops[g_selectedOp].type;
  }
  return g_tool;
}

static bool ToolUsesColor(int tool) {
  return tool != TOOL_MOSAIC && tool != TOOL_BLUR && tool != TOOL_ERASER;
}

static const Op* SelectedPixelOp() {
  if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
    const Op& op = g_ops[g_selectedOp];
    if (op.type == TOOL_MOSAIC || op.type == TOOL_BLUR) return &op;
  }
  return nullptr;
}

static int CurrentBrush() {
  if (const Op* px = SelectedPixelOp()) {
    if (px->shape == 2 && px->width > 0) return px->width;
  }
  switch (StyleTool()) {
    case TOOL_MOSAIC: return g_mosaicBrush;
    case TOOL_BLUR: return g_blurBrush;
    case TOOL_ERASER: return g_eraserBrush;
    default: return g_drawWidth;
  }
}

static void LayoutToolbar() {
  g_buttonRects.clear();
  g_styleHits.clear();
  g_cardRect = { 0, 0, 0, 0 };
  g_styleRect = { 0, 0, 0, 0 };
  g_toolbarVisible = g_hasSelection && g_showToolbar;
  if (!g_toolbarVisible) return;

  int width = kCardPad * 2;
  for (int i = 0; i < kButtonCount; ++i) {
    const int w = kButtons[i].separator ? kSepWidth : kBtnSize;
    width += w + (i + 1 < kButtonCount ? kBtnGap : 0);
  }
  const bool style = ToolNeedsStyle(g_tool);
  const int height = kRowHeight + (style ? kStyleHeight : 0);

  int x = (int)g_selection.right - width;
  x = ClampInt(x, 8, std::max(8, g_width - width - 8));
  int y = (int)g_selection.bottom + 10;
  if (y + height > g_height - 8) y = (int)g_selection.top - height - 10;
  if (y < 8) y = ClampInt((int)g_selection.bottom - height - 6, 8, std::max(8, g_height - height - 8));

  g_cardRect = { x, y, x + width, y + height };

  int cx = x + kCardPad;
  for (int i = 0; i < kButtonCount; ++i) {
    ButtonLayout item;
    item.kind = kButtons[i].kind;
    item.separator = kButtons[i].separator;
    if (item.separator) {
      item.rect = { cx, y + kCardPad + 5, cx + kSepWidth - 1, y + kCardPad + kBtnSize - 5 };
    } else {
      item.rect = { cx, y + kCardPad, cx + kBtnSize, y + kCardPad + kBtnSize };
    }
    g_buttonRects.push_back(item);
    cx += (item.separator ? kSepWidth : kBtnSize) + kBtnGap;
  }

  g_kindMenuRect = { 0, 0, 0, 0 };
  g_kindItems[0] = { 0, 0, 0, 0 };
  g_kindItems[1] = { 0, 0, 0, 0 };
  if (g_kindMenuOpen) {
    for (const ButtonLayout& item : g_buttonRects) {
      if (item.separator || item.kind != B_MOSAIC) continue;
      const int mx = item.rect.left - 4;
      int my = item.rect.bottom + 4;
      if (my + 58 > g_height - 6) my = std::max(6, (int)item.rect.top - 62);
      g_kindMenuRect = { mx, my, mx + 128, my + 58 };
      g_kindItems[0] = { mx + 1, my + 1, mx + 127, my + 29 };
      g_kindItems[1] = { mx + 1, my + 30, mx + 127, my + 57 };
      break;
    }
  }
  if (!style) return;
  const int styleTop = y + kRowHeight;
  g_styleRect = { x + kCardPad, styleTop, x + width - kCardPad, y + height - 6 };
  int sx = g_styleRect.left;
  const int sy = styleTop + 3;
  const int itemH = 20;

  auto addColorSwatch = [&](COLORREF color) {
    StyleHit hit;
    hit.kind = ST_COLOR;
    hit.value = (int)color;
    hit.rect = { sx, sy, sx + 20, sy + itemH };
    g_styleHits.push_back(hit);
    sx += 24;
  };
  auto addChip = [&](StyleKind kind, int value, int chipW) {
    StyleHit hit;
    hit.kind = kind;
    hit.value = value;
    hit.rect = { sx, sy, sx + chipW, sy + itemH };
    g_styleHits.push_back(hit);
    sx += chipW + 4;
  };
  auto addSeparator = [&]() {
    sx += 6;
  };

  const int styleTool = StyleTool();
  if (ToolUsesColor(styleTool) && styleTool != TOOL_TEXT) {
    for (int i = 0; i < kColorCount; ++i) addColorSwatch(kDrawColors[i]);
    addSeparator();
  }
  if (styleTool == TOOL_TEXT) {
    for (int i = 0; i < kColorCount; ++i) addColorSwatch(kDrawColors[i]);
    addSeparator();
    addChip(ST_FONT, 0, 24);
    addChip(ST_FONT, -1, 32);
    addChip(ST_FONT, 1, 24);
    addSeparator();
    addChip(ST_BOLD, 0, 28);
    addChip(ST_OUTLINE, (SelectedText() ? SelectedText()->hasOutline : g_textOutline), 30);
    addChip(ST_BG, (SelectedText() ? SelectedText()->hasBg : g_textBg), 30);
  } else if (styleTool == TOOL_ARROW) {
    for (int i = 0; i < 4; ++i) addChip(ST_WIDTH, kWidths[i], 28);
    addSeparator();
    addChip(ST_CAPS_START, g_arrowStart, 32);
    addChip(ST_CAPS_END, g_arrowEnd, 32);
  } else if (styleTool == TOOL_PEN || styleTool == TOOL_HIGHLIGHT) {
    static const int kRadii[] = { 0, 3, 6, 10 };
    for (int i = 0; i < 4; ++i) addChip(ST_RADIUS, kRadii[i], 28);
  } else if (styleTool == TOOL_MOSAIC) {
    //  4 / 8 / 12 / 20[ ]
    for (int i = 0; i < kBrushSizeCount; ++i) addChip(ST_BRUSH, g_brushDiameters[i], 30);
    addSeparator();
    addChip(ST_PIXELKIND, TOOL_BLUR, 34);
    addSeparator();
    addChip(ST_SHAPE, 0, 34);
    addSeparator();
    addChip(ST_SLIDER, g_mosaicBlock, 104);
  } else if (styleTool == TOOL_BLUR) {
    //  6 / 12 / 20[ ]
    for (int i = 0; i < kBrushSizeCount; ++i) addChip(ST_BRUSH, g_brushDiameters[i], 30);
    addSeparator();
    addChip(ST_PIXELKIND, TOOL_MOSAIC, 34);
    addSeparator();
    addChip(ST_SHAPE, 0, 34);
    addSeparator();
    addChip(ST_SLIDER, g_blurStrength, 104);
  } else if (styleTool == TOOL_ERASER) {
    addChip(ST_ERASER_MODE, 0, 32);
    addChip(ST_ERASER_MODE, 1, 32);
    addSeparator();
    addChip(ST_CLEAR_OPS, 0, 44);
  } else {
    for (int i = 0; i < 4; ++i) addChip(ST_WIDTH, kWidths[i], 28);
  }
}

static int HitButton(POINT p) {
  for (int i = 0; i < (int)g_buttonRects.size(); ++i) {
    if (g_buttonRects[i].separator) continue;
    if (PtInRect(&g_buttonRects[i].rect, p)) return i;
  }
  return -1;
}

static int HitStyle(POINT p) {
  if (!g_hasSelection || !ToolNeedsStyle(g_tool)) return -1;
  for (int i = 0; i < (int)g_styleHits.size(); ++i) {
    if (PtInRect(&g_styleHits[i].rect, p)) return i;
  }
  return -1;
}

// ------------------------------------------------------------------

static int HitSelection(POINT p) {
  if (!g_hasSelection) return 0;
  const int m = 6;
  if (p.x < g_selection.left - m || p.x > g_selection.right + m ||
      p.y < g_selection.top - m || p.y > g_selection.bottom + m) return 0;
  const bool left = std::abs(p.x - g_selection.left) <= m;
  const bool right = std::abs(p.x - g_selection.right) <= m;
  const bool top = std::abs(p.y - g_selection.top) <= m;
  const bool bottom = std::abs(p.y - g_selection.bottom) <= m;
  if (left && top) return 11;
  if (right && top) return 12;
  if (left && bottom) return 13;
  if (right && bottom) return 14;
  if (left) return 15;
  if (right) return 16;
  if (top) return 17;
  if (bottom) return 18;
  if (p.x > g_selection.left && p.x < g_selection.right &&
      p.y > g_selection.top && p.y < g_selection.bottom) return 1;
  return 0;
}

static void FitTextOpBox(Op& op, bool keepWidth = false, bool preserveTaller = false,
                         const RECT* customBounds = nullptr, int edge = 0);
static void RememberSelection() {
  if (!g_hasSelection) return;
  g_lastSel = ClipScreen(g_selection);
  g_hasLastSel = true;
  for (Op& op : g_ops) {
    if (op.type != TOOL_TEXT) continue;
    const RECT& b = op.box;
    if (b.left < g_selection.left || b.top < g_selection.top ||
        b.right > g_selection.right || b.bottom > g_selection.bottom)
      FitTextOpBox(op, op.manualWidth != 0);
  }
}
static void SelectRect(RECT r) {
  r = NormalizedBox(r);
  r.left = ClampInt((int)r.left, 0, g_width - 1);
  r.right = ClampInt((int)r.right, (int)r.left + 1, g_width);
  r.top = ClampInt((int)r.top, 0, g_height - 1);
  r.bottom = ClampInt((int)r.bottom, (int)r.top + 1, g_height);
  g_selection = r;
  g_hasSelection = ((int)(r.right - r.left) > 1 && (int)(r.bottom - r.top) > 1);
  if (g_hasSelection) {
    if (g_dragMode != 3) RememberSelection();
    g_hoverVisible = false;
    g_deferredProbe = false;
  }
}

static void ClearOps() {
  if (g_ops.empty()) return;
  PushHistory();
  g_ops.clear();
  g_number = 0;
  g_selectedOp = -1;
}

// ------------------------------------------------------------------
static bool GetVisibleWindowRect(HWND hwnd, RECT* out) {
  const bool top = GetAncestor(hwnd, GA_ROOT) == hwnd;
  if (!top || FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out, sizeof(RECT))) ||
      IsRectEmpty(out)) {
    if (!GetWindowRect(hwnd, out) || IsRectEmpty(out)) return false;
  }
  // Some custom frames (Word on Win10) include the maximized resize border even in DWM bounds.
  const LONG_PTR style = top && IsZoomed(hwnd) ? GetWindowLongPtrW(hwnd, GWL_STYLE) : 0;
  if ((style & WS_THICKFRAME) && !(style & WS_POPUP)) {
    const int tolerance = GetSystemMetrics(SM_CXFRAME) + GetSystemMetrics(SM_CXPADDEDBORDER) + 16;
    MONITORINFO mi{sizeof(mi)};
    if (GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mi)) {
      const RECT& work = mi.rcWork;
      if (out->left < work.left && out->top < work.top && out->right > work.right &&
          out->bottom > work.bottom && work.left - out->left <= tolerance && work.top - out->top <= tolerance &&
          out->right - work.right <= tolerance && out->bottom - work.bottom <= tolerance)
        *out = work;
    }
  }
  return true;
}

static bool Cloaked(HWND hwnd) {
  DWORD value = 0;
  return SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &value, sizeof(value))) && value;
}

static bool IsEligibleTopLevelWindow(HWND hwnd, RECT* r, bool forSnapPool = false) {
  if (!hwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd) || SurfaceFor(hwnd)) return false;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == GetCurrentProcessId() || Cloaked(hwnd)) return false;
  auto ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if (ex & WS_EX_LAYERED) {
    BYTE alpha{};
    DWORD flags{};
    if ((ex & WS_EX_TRANSPARENT) ||
        (GetLayeredWindowAttributes(hwnd, nullptr, &alpha, &flags) && (flags & LWA_ALPHA) && !alpha))
      return false;
  }
  wchar_t cls[256]{};
  GetClassNameW(hwnd, cls, 256);
  for (auto skip : {L"Progman", L"WorkerW", L"EdgeUiInputTopWndClass", L"DummyDWMListenerWindow",
                    L"ForegroundStaging", L"ApplicationManager_DesktopShellWindow"})
    if (!wcscmp(cls, skip)) return false;
  if (forSnapPool && (ex & WS_EX_TOOLWINDOW) && !(ex & WS_EX_APPWINDOW) && wcscmp(cls, L"Shell_TrayWnd") &&
      wcscmp(cls, L"Shell_SecondaryTrayWnd"))
    return false;
  int minSize = forSnapPool ? 16 : 12;
  RECT intersection{};
  return GetVisibleWindowRect(hwnd, r) && r->right - r->left >= minSize && r->bottom - r->top >= minSize &&
         (!forSnapPool || IntersectRect(&intersection, r, &g_monitor));
}

static RECT WindowRectToClient(HWND hwnd) {
  RECT r{};
  if (GetVisibleWindowRect(hwnd, &r)) {
    IntersectRect(&r, &r, &g_monitor);
    OffsetRect(&r, -g_monitor.left, -g_monitor.top);
  }
  return r;
}

struct HoverSearch {
  POINT point;
  HWND found;
};
static BOOL CALLBACK HoverEnumProc(HWND hwnd, LPARAM param) {
  auto search = reinterpret_cast<HoverSearch*>(param);
  RECT r{};
  if (!IsEligibleTopLevelWindow(hwnd, &r) || !PtInRect(&r, search->point)) return TRUE;
  search->found = hwnd;
  return FALSE;
}

// ---------------------------------------------------------------- MSAA picking
struct ChildEnumCtx {
  POINT screen{};
  RECT* out = nullptr;
  int count = 0;
  int maxOut = 0;
  HWND deepest = nullptr;  // smallest child HWND containing the point
  long long deepestArea = 0;
  int priority = 0;
};

static BOOL CALLBACK ChildEnumProc(HWND hwnd, LPARAM param) {
  ChildEnumCtx* ctx = reinterpret_cast<ChildEnumCtx*>(param);
  RECT wr{};
  if (!GetVisibleWindowRect(hwnd, &wr) || !PtInRect(&wr, ctx->screen) || wr.right - wr.left < 4 ||
      wr.bottom - wr.top < 4)
    return TRUE;
  wchar_t cls[128]{};
  GetClassNameW(hwnd, cls, 128);
  int priority = (wcsstr(cls, L"RenderWidgetHost") || !wcscmp(cls, L"Windows.UI.Core.CoreWindow")) ? 2
                 : (!wcscmp(cls, L"DesktopWindowXamlSource") || !wcscmp(cls, L"DirectUIHWND") ||
                    wcsstr(cls, L"Legacy Window"))
                     ? 1
                     : 0;
  if (!priority && !IsWindowVisible(hwnd)) return TRUE;
  if (ctx->count < ctx->maxOut) ctx->out[ctx->count++] = wr;
  auto area = 1LL * (wr.right - wr.left) * (wr.bottom - wr.top);
  if (!ctx->deepest || priority > ctx->priority || (priority == ctx->priority && area < ctx->deepestArea)) {
    ctx->deepest = hwnd;
    ctx->deepestArea = area;
    ctx->priority = priority;
  }
  return TRUE;
}

// window + every child control containing the point
static int WindowRectsUnderPoint(POINT screen, HWND root, RECT* out, int maxOut, HWND* deepestOut) {
  int n = 0;
  RECT wr{};
  if (!IsEligibleTopLevelWindow(root, &wr) || !PtInRect(&wr, screen) || !maxOut) return 0;
  out[n++] = wr;
  ChildEnumCtx ctx{};
  ctx.screen = screen;
  ctx.out = out;
  ctx.count = n;
  ctx.maxOut = maxOut;
  EnumChildWindows(root, ChildEnumProc, reinterpret_cast<LPARAM>(&ctx));
  if (deepestOut) *deepestOut = ctx.deepest ? ctx.deepest : root;
  return ctx.count;
}

static bool RectDuplicated(const RECT* rects, int n, const RECT& r) {
  for (int i = 0; i < n; ++i) {
    if (rects[i].left == r.left && rects[i].top == r.top &&
        rects[i].right == r.right && rects[i].bottom == r.bottom) return true;
  }
  return false;
}

// walk one MSAA subtree downwards (accNavigate) and append the nodes containing the point
static int WalkMsaa(IAccessible* root, POINT screen, RECT* out, int* count, int maxOut,
                    wchar_t* nameOut, wchar_t* typeOut) {
  int added = 0;
  IAccessible* cur = root;
  cur->AddRef();
  VARIANT childId{};
  VariantInit(&childId);
  childId.vt = VT_I4;
  childId.lVal = CHILDID_SELF;

  const ULONGLONG deadline = GetTickCount64() + 55;
  for (int depth = 0; depth < 10 && cur && !g_probeQuit.load() && GetTickCount64() < deadline; ++depth) {
    long l = 0, t = 0, w = 0, h = 0;
    if (SUCCEEDED(cur->accLocation(&l, &t, &w, &h, childId)) && w >= 8 && h >= 8) {
      const RECT r{ l, t, l + w, t + h };
      if (screen.x >= r.left && screen.x < r.right && screen.y >= r.top && screen.y < r.bottom &&
          !RectDuplicated(out, *count, r) && *count < maxOut) {
        out[(*count)++] = r;
        ++added;
      }
    }
    BSTR nm = nullptr;
    if (SUCCEEDED(cur->get_accName(childId, &nm)) && nm) {
      wcsncpy_s(nameOut, 120, nm, _TRUNCATE);
      SysFreeString(nm);
    }
    VARIANT role{};
    VariantInit(&role);
    if (SUCCEEDED(cur->get_accRole(childId, &role)) && role.vt == VT_I4) {
      wchar_t roleText[64]{};
      if (GetRoleTextW((DWORD)role.lVal, roleText, 64) > 0) {
        wcsncpy_s(typeOut, 64, roleText, _TRUNCATE);
      } else {
        swprintf_s(typeOut, 64, L"role%d", (int)role.lVal);
      }
    }

    VariantClear(&role);
    if (g_probeQuit.load()) break;
    if (g_debugLog && depth == 0) {
      long childCount = 0;
      const HRESULT hrCount = cur->get_accChildCount(&childCount);
      VARIANT hitProbe{};
      VariantInit(&hitProbe);
      const HRESULT hrHit = cur->accHitTest(screen.x, screen.y, &hitProbe);
      VARIANT navProbe{};
      VariantInit(&navProbe);
      const HRESULT hrNav = cur->accNavigate(NAVDIR_FIRSTCHILD, childId, &navProbe);
      VARIANT role{};
      VariantInit(&role);
      cur->get_accRole(childId, &role);
      Dbg("MSAA depth=%d childCount=%ld(hr=%08lX) hitTest(hr=%08lX vt=%d) navFirst(hr=%08lX vt=%d) role=%ld",
          depth, childCount, (unsigned long)hrCount, (unsigned long)hrHit,
          hitProbe.vt, (unsigned long)hrNav, navProbe.vt,
          role.vt == VT_I4 ? (long)role.lVal : -1L);
      VariantClear(&role);
      VariantClear(&hitProbe);
      VariantClear(&navProbe);
    }

    // accHitTest on this object at the screen point
    IAccessible* next = nullptr;
    VARIANT nextChild{};
    VariantInit(&nextChild);
    {
      VARIANT hit{};
      VariantInit(&hit);
      if (SUCCEEDED(cur->accHitTest(screen.x, screen.y, &hit))) {
        if (hit.vt == VT_DISPATCH && hit.pdispVal) {
          IAccessible* cand = nullptr;
          if (SUCCEEDED(hit.pdispVal->QueryInterface(IID_IAccessible,
                                                    reinterpret_cast<void**>(&cand))) && cand) {
            next = cand;
            nextChild.vt = VT_I4;
            nextChild.lVal = CHILDID_SELF;
          }
        } else if (hit.vt == VT_I4 && hit.lVal != CHILDID_SELF) {
          // child id -> ask the object for the child's own IAccessible
          IDispatch* kid = nullptr;
          if (SUCCEEDED(cur->get_accChild(hit, &kid)) && kid) {
            IAccessible* cand = nullptr;
            if (SUCCEEDED(kid->QueryInterface(IID_IAccessible,
                                              reinterpret_cast<void**>(&cand))) && cand) {
              next = cand;
              nextChild.vt = VT_I4;
              nextChild.lVal = CHILDID_SELF;
            }
            kid->Release();
          }
          if (!next) {
            IAccessible* cand = nullptr;
            if (SUCCEEDED(cur->QueryInterface(IID_IAccessible,
                                              reinterpret_cast<void**>(&cand))) && cand) {
              next = cand;
              nextChild = hit;
              VariantInit(&hit);
            }
          }
        }
      }
      VariantClear(&hit);
    }
    if (next) {
      cur->Release();
      cur = next;
      childId = nextChild;
      continue;
    }
    // fallback: enumerate children and pick the one containing the point
    VARIANT vchild{};
    VariantInit(&vchild);
    if (SUCCEEDED(cur->accNavigate(NAVDIR_FIRSTCHILD, childId, &vchild)) && vchild.vt != VT_EMPTY) {
      int guard = 0;
      while (guard++ < 96 && !g_probeQuit.load() && GetTickCount64() < deadline) {
        IAccessible* cand = nullptr;
        VARIANT candChild{};
        VariantInit(&candChild);
        if (vchild.vt == VT_DISPATCH && vchild.pdispVal) {
          if (SUCCEEDED(vchild.pdispVal->QueryInterface(IID_IAccessible,
                                                        reinterpret_cast<void**>(&cand))) && cand) {
            candChild.vt = VT_I4;
            candChild.lVal = CHILDID_SELF;
          }
        } else if (vchild.vt == VT_I4) {
          IDispatch* kid = nullptr;
          IAccessible* asChild = nullptr;
          if (SUCCEEDED(cur->get_accChild(vchild, &kid)) && kid) {
            kid->QueryInterface(IID_IAccessible, reinterpret_cast<void**>(&asChild));
            kid->Release();
          }
          if (asChild) {
            cand = asChild;
            candChild.vt = VT_I4;
            candChild.lVal = CHILDID_SELF;
          } else if (SUCCEEDED(cur->QueryInterface(IID_IAccessible,
                                                   reinterpret_cast<void**>(&cand))) && cand) {
            candChild = vchild;
          }
        }
        if (cand) {
          long l2 = 0, t2 = 0, w2 = 0, h2 = 0;
          if (SUCCEEDED(cand->accLocation(&l2, &t2, &w2, &h2, candChild)) && w2 > 0 && h2 > 0 &&
              screen.x >= l2 && screen.x < l2 + w2 && screen.y >= t2 && screen.y < t2 + h2) {
            if (next) next->Release();
            next = cand;
            next->AddRef();
            nextChild = candChild;
          }
          cand->Release();
        }
        VARIANT vnext{};
        VariantInit(&vnext);
        const HRESULT hr = cur->accNavigate(NAVDIR_NEXT, vchild, &vnext);
        VariantClear(&vchild);
        if (FAILED(hr) || vnext.vt == VT_EMPTY || vnext.vt == VT_NULL) {
          VariantClear(&vnext);
          break;
        }
        vchild = vnext;
      }
      VariantClear(&vchild);
    }
    if (!next) break;
    {
      long nl = 0, nt = 0, nw = 0, nh = 0;
      long pl = 0, pt = 0, pw = 0, ph = 0;
      const bool haveChild = SUCCEEDED(next->accLocation(&nl, &nt, &nw, &nh, nextChild));
      const bool haveParent = SUCCEEDED(cur->accLocation(&pl, &pt, &pw, &ph, childId));
      if (haveChild && haveParent &&
          nl == pl && nt == pt && nw == pw && nh == ph) {
        next->Release();
        break;   // same rect -> wrapper, no progress
      }
    }
    cur->Release();
    cur = next;
    childId = nextChild;
  }
  if (cur) cur->Release();
  VariantClear(&childId);
  return added;
}

// resolve the real window under a screen point, ignoring our own overlay windows
static HWND HwndUnderPoint(POINT screen) {
  HoverSearch search{screen, nullptr};
  for (HWND w = GetTopWindow(nullptr); w; w = GetWindow(w, GW_HWNDNEXT))
    if (!HoverEnumProc(w, reinterpret_cast<LPARAM>(&search))) break;
  return search.found;
}

// Hold one IAccessible per window: Chromium keeps its accessibility tree alive
// only while an AT client holds a reference. Re-opening it on every probe (and
// releasing immediately) is why the tree never became available before.
struct AccCacheEntry {
  HWND hwnd = nullptr;
  IAccessible* acc = nullptr;
  DWORD pid = 0;
  ULONGLONG lastUsed = 0;
};
static AccCacheEntry g_accCache[8];

static void InvalidateRootAccessible(HWND hwnd) {
  if (!hwnd) return;
  for (auto& entry : g_accCache) {
    if (entry.hwnd != hwnd) continue;
    if (entry.acc) entry.acc->Release();
    entry = {};
  }
}

static IAccessible* GetRootAccessible(HWND hwnd) {
  static ULONGLONG sequence = 0;
  DWORD pid = 0;
  if (!hwnd || !IsWindow(hwnd) || !GetWindowThreadProcessId(hwnd, &pid)) {
    InvalidateRootAccessible(hwnd);
    return nullptr;
  }
  auto* slot = &g_accCache[0];
  for (auto& entry : g_accCache) {
    if (entry.hwnd && !IsWindow(entry.hwnd)) {
      if (entry.acc) entry.acc->Release();
      entry = {};
    }
    if (entry.hwnd == hwnd) {
      if (entry.pid == pid && entry.acc) {
        entry.lastUsed = ++sequence;
        return entry.acc;
      }
      InvalidateRootAccessible(hwnd);
    }
    if (entry.lastUsed < slot->lastUsed) slot = &entry;
  }
  IAccessible* acc = nullptr;
  if (FAILED(AccessibleObjectFromWindow(hwnd, OBJID_CLIENT, IID_IAccessible,
                                        reinterpret_cast<void**>(&acc))) || !acc) return nullptr;
  if (slot->acc) slot->acc->Release();
  *slot = {hwnd, acc, pid, ++sequence};
  return acc;
}


// 每个顶层窗口只在本次截图里做一次"唤醒 + 多次重试"；之后只做一次轻量刷新。
// 否则 Win11 上遇到没有 MSAA 树的窗口（Terminal/XAML 等）时，每次移动都会
// 在探针线程里白白等 240ms，拖慢后续 Chrome/对话框的悬停识别。
static HWND g_wokenRoots[16]{};
static int g_wokenCount = 0;
static bool WasRootWoken(HWND hwnd) {
  for (int i = 0; i < g_wokenCount; ++i) if (g_wokenRoots[i] == hwnd) return true;
  return false;
}
static void MarkRootWoken(HWND hwnd) {
  if (!hwnd || WasRootWoken(hwnd)) return;
  if (g_wokenCount < 16) g_wokenRoots[g_wokenCount++] = hwnd;
  else {
    for (int i = 1; i < 16; ++i) g_wokenRoots[i - 1] = g_wokenRoots[i];
    g_wokenRoots[15] = hwnd;
  }
}

static long long Area(const RECT& r) { return (1LL * r.right - r.left) * (1LL * r.bottom - r.top); }

static int MergeRects(RECT* out, const RECT* input, int n, POINT pt, RECT root) {
  RECT clip{};
  if (!IntersectRect(&clip, &root, &g_monitor)) return 0;
  std::vector<RECT> unique;
  for (int i = 0; i < n; ++i) {
    RECT r{};
    if (!IntersectRect(&r, &clip, &input[i]) || !PtInRect(&r, pt) || r.right - r.left < 4 ||
        r.bottom - r.top < 4)
      continue;
    auto same = [&](const RECT& a) {
      return abs(a.left - r.left) <= 2 && abs(a.top - r.top) <= 2 && abs(a.right - r.right) <= 2 &&
             abs(a.bottom - r.bottom) <= 2;
    };
    auto it = std::find_if(unique.begin(), unique.end(), same);
    if (it == unique.end())
      unique.push_back(r);
    else if (it != unique.begin())
      *it = r;
  }
  std::stable_sort(unique.begin(), unique.end(), [](RECT a, RECT b) { return Area(a) > Area(b); });
  if (unique.size() > 24) unique.erase(unique.begin() + 1, unique.end() - 23);
  std::copy(unique.begin(), unique.end(), out);
  return (int)unique.size();
}

static int ProbeAccTree(HWND hwnd, POINT pt, RECT* out, int maxOut, wchar_t* name, wchar_t* type) {
  ComPtr<IAccessible> cur = GetRootAccessible(hwnd);
  if (!cur) return 0;
  VARIANT self{};
  self.vt = VT_I4;
  self.lVal = CHILDID_SELF;
  int count = 0;
  auto record = [&](VARIANT id) {
    long x, y, w, h;
    if (count >= maxOut || FAILED(cur->accLocation(&x, &y, &w, &h, id)) || w < 4 || h < 4 || x > LONG_MAX - w ||
        y > LONG_MAX - h)
      return;
    RECT r{x, y, x + w, y + h};
    if (!PtInRect(&r, pt)) return;
    if (!RectDuplicated(out, count, r)) out[count++] = r;
    BSTR label = nullptr;
    if (SUCCEEDED(cur->get_accName(id, &label)) && label) wcsncpy_s(name, 120, label, _TRUNCATE);
    SysFreeString(label);
    VARIANT role{};
    if (SUCCEEDED(cur->get_accRole(id, &role)) && role.vt == VT_I4) GetRoleTextW(role.lVal, type, 64);
    VariantClear(&role);
  };
  const ULONGLONG deadline = GetTickCount64() + 55;
  for (int i = 0; i < 22 && count < maxOut && !g_probeQuit.load() && GetTickCount64() < deadline; ++i) {
    record(self);
    if (g_probeQuit.load()) break;
    VARIANT hit{};
    ComPtr<IAccessible> next;
    if (SUCCEEDED(cur->accHitTest(pt.x, pt.y, &hit))) {
      if (hit.vt == VT_DISPATCH && hit.pdispVal)
        hit.pdispVal->QueryInterface(IID_PPV_ARGS(&next));
      else if (hit.vt == VT_I4 && hit.lVal != CHILDID_SELF) {
        ComPtr<IDispatch> child;
        if (SUCCEEDED(cur->get_accChild(hit, &child)) && child) child.As(&next);
        if (!next) record(hit);
      }
    }
    VariantClear(&hit);
    if (!next || next.Get() == cur.Get()) break;
    cur = next;
  }
  // Stop when the walk reaches the target HWND. Its ancestors are
  // already in the synchronous chain and may include the desktop.
  RECT target{};
  GetVisibleWindowRect(hwnd, &target);
  for (int i = 0; i < 16 && count < maxOut && !g_probeQuit.load() && GetTickCount64() < deadline; ++i) {
    ComPtr<IDispatch> parent;
    ComPtr<IAccessible> next;
    if (FAILED(cur->get_accParent(&parent)) || !parent || FAILED(parent.As(&next)) || next.Get() == cur.Get())
      break;
    cur = next;
    long x, y, w, h;
    if (SUCCEEDED(cur->accLocation(&x, &y, &w, &h, self)) && w >= 4 && h >= 4 && x <= LONG_MAX - w &&
        y <= LONG_MAX - h) {
      RECT r{x, y, x + w, y + h};
      if (PtInRect(&r, pt) && !RectDuplicated(out, count, r)) out[count++] = r;
      if (EqualRect(&target, &r)) break;
    }
  }
  return count;
}

struct Automation {
  ComPtr<IUIAutomation> uia;
  ComPtr<IUIAutomationCondition> all;
  ComPtr<IUIAutomationCacheRequest> self, children;

  bool Cache(TreeScope scope, ComPtr<IUIAutomationCacheRequest>& req) {
    if (FAILED(uia->CreateCacheRequest(&req)) || FAILED(req->put_TreeScope(scope))) return false;
    for (auto id : {UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_NamePropertyId,
                    UIA_IsOffscreenPropertyId})
      if (FAILED(req->AddProperty(id))) return false;
    ComPtr<IUIAutomationCondition> raw;
    if (SUCCEEDED(uia->get_RawViewCondition(&raw))) req->put_TreeFilter(raw.Get());
    return true;
  }
  Automation() {
    ComPtr<IUIAutomation2> modern;
    if (SUCCEEDED(CoCreateInstance(CLSID_CUIAutomation8, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia))) &&
        SUCCEEDED(uia.As(&modern))) {
      modern->put_ConnectionTimeout(200);
      modern->put_TransactionTimeout(350);
    } else
      CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia));
    if (!uia || FAILED(uia->CreateTrueCondition(&all)) || !Cache(TreeScope_Element, self) ||
        !Cache(TreeScope_Children, children))
      uia.Reset();
  }
};

struct UiaSearch {
  Automation& api;
  POINT pt;
  RECT clip;
  ULONGLONG budgetMs;
  ULONGLONG start = GetTickCount64();
  int expanded = 0;
  RECT path[23]{}, best[23]{};
  int length = 0;
  ComPtr<IUIAutomationElement> leaf;

  bool Expired() const { return GetTickCount64() - start >= budgetMs || expanded >= 48 || g_probeQuit.load(); }
  void Visit(IUIAutomationElement* node, RECT bounds, int depth) {
    path[depth] = bounds;
    if (!length || Area(bounds) < Area(best[length - 1]) ||
        (Area(bounds) == Area(best[length - 1]) && depth + 1 > length)) {
      length = depth + 1;
      std::copy_n(path, length, best);
      leaf = node;
    }
    if (depth >= 22 || Expired()) return;
    ++expanded;
    ComPtr<IUIAutomationElementArray> list;
    // FindAll applies the cache to each match. Cache the matches themselves
    // to avoid fetching grandchildren for every sibling.
    if (FAILED(node->FindAllBuildCache(TreeScope_Children, api.all.Get(), api.self.Get(), &list))) {
      ComPtr<IUIAutomationElement> cached;
      if (Expired() || FAILED(node->BuildUpdatedCache(api.children.Get(), &cached)) || !cached ||
          FAILED(cached->GetCachedChildren(&list)))
        return;
    }
    int n = 0;
    if (!list || FAILED(list->get_Length(&n))) return;

    struct Candidate {
      ComPtr<IUIAutomationElement> elem;
      RECT rect;
    };
    std::vector<Candidate> choices;
    for (int i = 0; i < n && !Expired(); ++i) {
      ComPtr<IUIAutomationElement> child;
      BOOL off = FALSE;
      RECT r{};
      if (FAILED(list->GetElement(i, &child)) || !child) continue;

      if ((SUCCEEDED(child->get_CachedIsOffscreen(&off)) && off) ||
          FAILED(child->get_CachedBoundingRectangle(&r)) || r.left == LONG_MIN || r.top == LONG_MIN ||
          r.right == LONG_MAX || r.bottom == LONG_MAX || !IntersectRect(&r, &r, &bounds) || !PtInRect(&r, pt) ||
          r.right - r.left < 4 || r.bottom - r.top < 4)
        continue;
      choices.push_back({child, r});
    }
    auto end = choices.begin() + std::min<size_t>(3, choices.size());
    std::partial_sort(choices.begin(), end, choices.end(),
                      [](const Candidate& a, const Candidate& b) { return Area(a.rect) < Area(b.rect); });
    for (auto it = choices.begin(); it != end && !Expired(); ++it) {
      Visit(it->elem.Get(), it->rect, depth + 1);
      if (Area(best[length - 1]) * 5 < Area(clip) && Area(best[length - 1]) < Area(it->rect)) break;
    }
  }
  void From(HWND hwnd, RECT bounds) {
    ComPtr<IUIAutomationElement> root;
    if (Expired()) return;
    HRESULT hr = api.uia->ElementFromHandleBuildCache(hwnd, api.self.Get(), &root);
    if (SUCCEEDED(hr) && root) Visit(root.Get(), bounds, 0);
  }
};

static int ProbeUiaChain(Automation& api, HWND root, HWND child, RECT clip, POINT pt, ProbeResult& res, bool alreadyWoken) {
  if (!api.uia) return 0;
  UiaSearch search{api, pt, clip, alreadyWoken ? 40ULL : 60ULL};
  RECT r{};
  if (child != root && GetVisibleWindowRect(child, &r) && IntersectRect(&r, &r, &clip) && PtInRect(&r, pt))
    search.From(child, r);
  if (search.length < 2 || Area(search.best[search.length - 1]) >= Area(r) * 0.85) search.From(root, clip);

  if (!search.leaf) return 0;
  BSTR name = nullptr;
  if (SUCCEEDED(search.leaf->get_CachedName(&name)) && name) wcsncpy_s(res.name, name, _TRUNCATE);
  SysFreeString(name);
  CONTROLTYPEID type{};
  if (SUCCEEDED(search.leaf->get_CachedControlType(&type))) swprintf_s(res.type, L"%d", type);
  return MergeRects(res.rects, search.best, search.length, pt, clip);
}

static ProbeResult Probe(Automation& api, ProbeRequest req) {
  ProbeResult res{};
  res.point = req.point;
  res.requestId = req.requestId;
  res.root = req.hwnd;
  RECT raw[128]{}, clip{};
  HWND child = nullptr;
  int n = WindowRectsUnderPoint(req.point, req.hwnd, raw, 24, &child);
  auto invalidate = [&] {
    InvalidateRootAccessible(req.hwnd);
    if (child != req.hwnd) InvalidateRootAccessible(child);
  };
  if (req.isRetry) invalidate();
  if (!n || !IntersectRect(&clip, &raw[0], &g_monitor)) return res;
  const bool alreadyWoken = WasRootWoken(req.hwnd);
  HWND targets[] = {req.hwnd, child};
  for (int t = 0; t < (child == req.hwnd ? 1 : 2); ++t) {
    HWND target = targets[t];
    if (!target || WasRootWoken(target)) continue;
    bool sent = false;
    for (int id : {-25, -4}) {
      if (g_probeQuit.load()) return res;
      DWORD_PTR wake{};
      if (SendMessageTimeoutW(target, WM_GETOBJECT, 0, (LPARAM)id, SMTO_ABORTIFHUNG | SMTO_BLOCK, 120, &wake)) {
        sent = true;
        IAccessible* acc = nullptr;
        if (wake && SUCCEEDED(ObjectFromLresult((LRESULT)wake, IID_IAccessible, 0, (void**)&acc)) && acc)
          acc->Release();
      }
    }
    if (sent)
      MarkRootWoken(target);
    else
      Dbg("WM_GETOBJECT failed hwnd=%p error=%lu", target, GetLastError());
  }
  if (g_probeQuit.load()) return res;
  int u = ProbeUiaChain(api, req.hwnd, child, clip, req.point, res, alreadyWoken);
  std::copy_n(res.rects, u, raw + n);
  n += u;
  if (u > 1) strcpy_s(res.engine, "uia");
  if (u <= 1 || Area(res.rects[u - 1]) >= Area(clip) * 0.85) {
    for (HWND target : {child, req.hwnd}) {
      if (g_probeQuit.load()) return res;
      if (!target || n >= 128) continue;
      const int before = n;
      n += ProbeAccTree(target, req.point, raw + n, std::min(40, 128 - n), res.name, res.type);
      if (g_probeQuit.load()) return res;
      if (n < 128 && (n - before <= 1 || std::none_of(raw + before, raw + n,
          [&](const RECT& r) { return Area(r) < Area(clip) * 0.85; }))) {
        if (auto acc = GetRootAccessible(target))
          WalkMsaa(acc, req.point, raw, &n, n + std::min(40, 128 - n), res.name, res.type);
      }
      if (n > before &&
          std::any_of(raw + before, raw + n, [&](const RECT& r) { return Area(r) < Area(clip) * 0.98; }))
        strcpy_s(res.engine, "msaa");
      int merged = MergeRects(res.rects, raw, n, req.point, clip);
      if (child == req.hwnd || (merged > 1 && Area(res.rects[merged - 1]) < Area(clip) * 0.85)) break;
    }
  }
  res.count = MergeRects(res.rects, raw, n, req.point, clip);
  res.valid = res.count > 0;
  res.needsRetry = res.count <= 1;
  if (res.needsRetry) invalidate();
  return res;
}

struct ProbeSession {
  HRESULT initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  Automation api;
  ~ProbeSession() {
    for (auto& entry : g_accCache) InvalidateRootAccessible(entry.hwnd);
    api.children.Reset();
    api.self.Reset();
    api.all.Reset();
    api.uia.Reset();
    if (SUCCEEDED(initialized)) CoUninitialize();
  }
};

static DWORD WINAPI ProbeThreadProc(LPVOID) {
  ProbeSession session;
  for (;;) {
    WaitForSingleObject(g_probeEvent, INFINITE);
    if (g_probeQuit.load()) break;
    ProbeRequest req{};
    EnterCriticalSection(&g_probeLock);
    if (g_probeReq.pending) {
      req = g_probeReq;
      g_probeReq.pending = false;
    }
    LeaveCriticalSection(&g_probeLock);
    if (!req.pending) continue;
    auto start = GetTickCount64();
    ProbeResult res = Probe(session.api, req);
    Dbg("PROBE id=%llu engine=%s ms=%llu count=%d", req.requestId, res.engine, GetTickCount64() - start,
        res.count);
    EnterCriticalSection(&g_probeLock);
    g_probeRes = res;
    LeaveCriticalSection(&g_probeLock);
    if (HWND notify = g_probeWnd.load(); notify && !g_probeQuit.load()) PostMessageW(notify, WM_APP + 7, 0, 0);
  }
  return 0;
}

static void RequestProbe(POINT screen, HWND hwnd = nullptr, bool isRetry = false) {
  if (!hwnd) return;
  if (!g_probeLockReady) {
    InitializeCriticalSection(&g_probeLock);
    g_probeLockReady = true;
  }
  if (!g_probeEvent) g_probeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  if (!g_probeEvent) return;
  if (!g_probeThread) {
    g_probeThread = CreateThread(nullptr, 0, ProbeThreadProc, nullptr, 0, nullptr);
    if (!g_probeThread) return;
  }
  EnterCriticalSection(&g_probeLock);
  g_probeReq.point = screen;
  g_probeReq.hwnd = hwnd;
  g_probeReq.requestId = ++g_requestId;
  g_probeReq.isRetry = isRetry;
  g_probeReq.pending = true;
  LeaveCriticalSection(&g_probeLock);
  SetEvent(g_probeEvent);
}

static bool RebuildHover(HWND root, POINT pt, const ProbeResult* result = nullptr) {
  RECT raw[48]{};
  int n = WindowRectsUnderPoint(pt, root, raw, 24, nullptr);
  if (!n) return false;
  if (result) {
    std::copy_n(result->rects, result->count, raw + n);
    n += result->count;
  }
  g_hoverChain.count = MergeRects(g_hoverChain.rect, raw, n, pt, raw[0]);
  g_hoverChain.hwnd[0] = root;
  for (int i = 0; i < g_hoverChain.count; ++i)
    OffsetRect(&g_hoverChain.rect[i], -g_monitor.left, -g_monitor.top);
  return g_hoverChain.count > 0;
}

static bool CursorNearWindowChrome(const RECT& winRect, POINT client) {
  const int w = (int)(winRect.right - winRect.left);
  const int h = (int)(winRect.bottom - winRect.top);
  if (w < 120 || h < 80) return false;
  if (!PtInRect(&winRect, client)) return false;
  const int topDist = (int)(client.y - winRect.top);
  const int leftDist = (int)(client.x - winRect.left);
  const int rightDist = (int)(winRect.right - client.x);
  const int botDist = (int)(winRect.bottom - client.y);
  // Titlebar strip (top 32px) or outer 8px window edge naturally targets the whole window.
  return topDist <= 32 || leftDist <= 8 || rightDist <= 8 || botDist <= 8;
}

static bool ApplyProbeResult() {
  if (!g_probeLockReady || g_textEditing) return false;
  ProbeResult res{};
  EnterCriticalSection(&g_probeLock);
  res = g_probeRes;
  LeaveCriticalSection(&g_probeLock);
  const int dx = std::abs((int)res.point.x - (int)g_hoverCursorScreen.x);
  const int dy = std::abs((int)res.point.y - (int)g_hoverCursorScreen.y);
  const bool nearPoint = dx <= 2 && dy <= 2;
  bool cursorInResult = false;
  if (res.valid && res.count > 0) {
    for (int i = 0; i < res.count; ++i) {
      if (PtInRect(&res.rects[i], g_hoverCursorScreen)) {
        cursorInResult = true;
        break;
      }
    }
  }
  if (!res.valid || res.requestId != g_requestId || res.requestId <= g_lastApplied || res.root != g_lastHoverRoot || !g_hoverVisible ||
      g_dragging || g_drawing || g_dragMode || (!nearPoint && !cursorInResult))
    return false;
  g_lastApplied = res.requestId;
  if (!RebuildHover(res.root, g_hoverCursorScreen, &res)) return false;
  POINT clientPt{ g_hoverCursorScreen.x - (int)g_monitor.left, g_hoverCursorScreen.y - (int)g_monitor.top };
  if (CursorNearWindowChrome(g_hoverChain.rect[0], clientPt)) {
    g_hoverPick = g_hoverChain.count - 1;
  } else {
    g_hoverPick = nearPoint ? std::clamp(g_hoverPick, 0, g_hoverChain.count - 1) : 0;
  }
  KillTimer(g_overlayHwnd, 3);
  if (res.count > 1) g_retries = 0;
  if (res.needsRetry && g_retries < 2) SetTimer(g_overlayHwnd, 3, 180, nullptr);
  const RECT nextRect = g_hoverChain.rect[g_hoverChain.count - 1 - g_hoverPick];
  const bool rectChanged = !EqualRect(&g_hoverRect, &nextRect);
  g_hoverRect = nextRect;
  g_hoverVisible = true;
  wcsncpy_s(g_uiaName, res.name, _TRUNCATE);
  wcsncpy_s(g_uiaType, res.type, _TRUNCATE);
  Dbg("PROBEAPPLY n=%d chain=%d pick=%d rect=%d,%d,%d,%d", res.count, g_hoverChain.count, g_hoverPick,
      (int)g_hoverRect.left, (int)g_hoverRect.top, (int)g_hoverRect.right, (int)g_hoverRect.bottom);
  return rectChanged;
}

static void UpdateHover(POINT client, bool refreshPick = false) {
  const bool hadHover = g_hoverVisible;
  const RECT prevHoverRect = g_hoverRect;
  const HWND prevRoot = g_lastHoverRoot;
  g_hoverVisible = false;
  if (g_hasSelection || g_dragging || g_drawing || g_dragMode || g_textEditing) return;
  POINT screenPoint{client.x + (int)g_monitor.left, client.y + (int)g_monitor.top};
  g_hoverCursorScreen = screenPoint;

  HWND root = HwndUnderPoint(screenPoint);
  const bool rootChanged = (prevRoot != root);
  if (rootChanged) {
    g_retries = 0;
    g_hasLastProbe = g_deferredProbe = false;
    g_lastApplied = g_requestId;
    if (g_overlayHwnd) {
      KillTimer(g_overlayHwnd, 2);
      KillTimer(g_overlayHwnd, 3);
    }
  }
  g_lastHoverRoot = root;
  if (!root) return;

  const bool keep = hadHover && !rootChanged && !refreshPick && g_hoverChain.count > 0 &&
                    PtInRect(&prevHoverRect, client);
  if (keep) {
    if (CursorNearWindowChrome(g_hoverChain.rect[0], client) && g_hoverChain.count > 1) {
      g_hoverPick = g_hoverChain.count - 1;
      g_hoverRect = g_hoverChain.rect[0];
    }
  } else if (rootChanged || refreshPick || g_hoverChain.count == 0) {
    g_hoverPick = g_hoverChain.count = 0;
    g_uiaName[0] = g_uiaType[0] = 0;
    if (!RebuildHover(root, screenPoint)) return;
    if (CursorNearWindowChrome(g_hoverChain.rect[0], client)) {
      g_hoverPick = g_hoverChain.count - 1;
      g_hoverRect = g_hoverChain.rect[0];
    } else {
      g_hoverRect = g_hoverChain.rect[g_hoverChain.count - 1];
    }
  } else {
    // Moving across siblings inside the SAME top-level window:
    // Do NOT jump g_hoverRect back to the huge outer window before the UIA probe
    // returns (that caused violent bright/dark full-screen strobing on Win10).
    // If on the window titlebar/frame, snap cleanly to the whole window immediately;
    // otherwise keep the tightest cached ancestor containing the cursor (or wait ~38ms
    // for the debounced UIA probe to reveal the exact sibling control cleanly).
    if (CursorNearWindowChrome(g_hoverChain.rect[0], client)) {
      g_hoverPick = g_hoverChain.count - 1;
      g_hoverRect = g_hoverChain.rect[0];
    } else {
      int bestIdx = -1;
      for (int i = g_hoverChain.count - 1; i >= 0; --i) {
        if (PtInRect(&g_hoverChain.rect[i], client)) { bestIdx = i; break; }
      }
      if (bestIdx > 0) {
        g_hoverPick = g_hoverChain.count - 1 - bestIdx;
        g_hoverRect = g_hoverChain.rect[bestIdx];
      } else {
        // Keep previous rect steady until the debounced UIA probe updates it.
        g_hoverRect = prevHoverRect;
      }
    }
  }
  g_hoverVisible = true;
  {
    const bool samePoint =
        g_hasLastProbe && screenPoint.x == g_lastProbePoint.x && screenPoint.y == g_lastProbePoint.y;
    const bool windowChanged = g_lastProbeWindow != root;
    if (!samePoint || windowChanged) {
      const ULONGLONG now = GetTickCount64();
      if (windowChanged && !CursorNearWindowChrome(g_hoverChain.rect[0], client)) {
        // Switched to a new top-level window: probe after a brief 40ms settle so fast
        // sweeps across windows stay rock-solid and never flicker.
        g_lastProbeWindow = root;
        g_deferredProbe = true;
        g_deferredProbePoint = screenPoint;
        if (g_overlayHwnd) SetTimer(g_overlayHwnd, 2, 40, nullptr);
      } else if (!g_hasLastProbe || now - g_lastProbeTick >= 65) {
        RequestProbe(screenPoint, g_hoverChain.count > 0 ? g_hoverChain.hwnd[0] : nullptr);
        g_lastProbePoint = screenPoint;
        g_lastProbeWindow = root;
        g_lastProbeTick = now;
        g_hasLastProbe = true;
        g_deferredProbe = false;
      } else if (g_overlayHwnd) {
        g_deferredProbe = true;
        g_deferredProbePoint = screenPoint;
        SetTimer(g_overlayHwnd, 2, 38, nullptr);
      }
    }
  }
}

// ------------------------------------------------------------------  /

static void CopyBase(RECT r) {
  const int left = std::max(0, (int)r.left);
  const int top = std::max(0, (int)r.top);
  const int right = std::min(g_width, (int)r.right);
  const int bottom = std::min(g_height, (int)r.bottom);
  if (right <= left || bottom <= top) return;
  const size_t bytes = (size_t)(right - left) * 4;
  for (int y = top; y < bottom; ++y) {
    memcpy(g_bits + ((size_t)y * g_width + left) * 4,
           g_base.data() + ((size_t)y * g_width + left) * 4, bytes);
  }
}

static void DrawHoverChrome(Graphics& g) {
  if (!g_hoverVisible) return;
  const RectF r((REAL)g_hoverRect.left, (REAL)g_hoverRect.top,
                (REAL)(g_hoverRect.right - g_hoverRect.left), (REAL)(g_hoverRect.bottom - g_hoverRect.top));
  RecordUiRect(r.X - 3, r.Y - 3, r.Width + 6, r.Height + 6);
  Pen pen(kHoverLine, 1.6f);
  g.DrawRectangle(&pen, r);

  // Show dimensions while hovering.
  {
    wchar_t pill[64]{};
    swprintf_s(pill, L"%d x %d", (int)(g_hoverRect.right - g_hoverRect.left),
               (int)(g_hoverRect.bottom - g_hoverRect.top));
    Font* font = UiFont(12, false);
    const RectF tb = MeasureText(g, pill, font);
    const REAL px = r.X;
    const REAL py = r.Y - tb.Height - 10;
    RecordUiRect(px - 5, py - 3, tb.Width + 10, tb.Height + 6, 4);
    FillRounded(g, RectF(px - 5, py - 3, tb.Width + 10, tb.Height + 6), 4.0f, Color(225, 28, 30, 38));
    SolidBrush b(Color(255, 238, 240, 246));
    g.DrawString(pill, (INT)wcslen(pill), font, PointF(px, py), &b);
  }

  Pen thick(kHoverLine, 3.0f);
  const REAL len = 10.0f;
  g.DrawLine(&thick, r.X, r.Y, r.X + len, r.Y);
  g.DrawLine(&thick, r.X, r.Y, r.X, r.Y + len);
  g.DrawLine(&thick, r.X + r.Width, r.Y, r.X + r.Width - len, r.Y);
  g.DrawLine(&thick, r.X + r.Width, r.Y, r.X + r.Width, r.Y + len);
  g.DrawLine(&thick, r.X, r.Y + r.Height, r.X + len, r.Y + r.Height);
  g.DrawLine(&thick, r.X, r.Y + r.Height, r.X, r.Y + r.Height - len);
  g.DrawLine(&thick, r.X + r.Width, r.Y + r.Height, r.X + r.Width - len, r.Y + r.Height);
  g.DrawLine(&thick, r.X + r.Width, r.Y + r.Height, r.X + r.Width, r.Y + r.Height - len);
}

static void DrawSelectionChrome(Graphics& g) {
  const RECT sel = g_selection;
  const int selW = (int)(sel.right - sel.left);
  const int selH = (int)(sel.bottom - sel.top);
  if (selW <= 0 || selH <= 0) return;
  RecordUi({ sel.left - 16, sel.top - 16, sel.right + 16, sel.top + 16 });
  RecordUi({ sel.left - 16, sel.bottom - 16, sel.right + 16, sel.bottom + 16 });
  RecordUi({ sel.left - 16, sel.top - 16, sel.left + 16, sel.bottom + 16 });
  RecordUi({ sel.right - 16, sel.top - 16, sel.right + 16, sel.bottom + 16 });
  const RectF r((REAL)sel.left + 0.5f, (REAL)sel.top + 0.5f,
                (REAL)std::max(1, selW - 1),
                (REAL)std::max(1, selH - 1));
  const bool active = g_dragging || g_dragMode != 0;
  if (active) {
    // High-contrast dual-stroke indicator border while dragging/resizing/moving:
    // crisp light outer halo + vivid accent border + corner L-brackets so the
    // boundary stays unmistakable on both light and dark backgrounds.
    const RectF outer(r.X - 1.0f, r.Y - 1.0f, r.Width + 2.0f, r.Height + 2.0f);
    Pen halo(Color(185, 255, 255, 255), 1.2f);
    g.DrawRectangle(&halo, outer);
    Pen line(Color(248, 48, 128, 255), 1.6f);
    g.DrawRectangle(&line, r);
    const REAL len = std::min(10.0f, std::min(r.Width, r.Height) / 3.0f);
    if (len >= 3.0f) {
      Pen corner(Color(255, 36, 114, 245), 2.6f);
      g.DrawLine(&corner, r.X, r.Y, r.X + len, r.Y);
      g.DrawLine(&corner, r.X, r.Y, r.X, r.Y + len);
      g.DrawLine(&corner, r.X + r.Width, r.Y, r.X + r.Width - len, r.Y);
      g.DrawLine(&corner, r.X + r.Width, r.Y, r.X + r.Width, r.Y + len);
      g.DrawLine(&corner, r.X, r.Y + r.Height, r.X + len, r.Y + r.Height);
      g.DrawLine(&corner, r.X, r.Y + r.Height, r.X, r.Y + r.Height - len);
      g.DrawLine(&corner, r.X + r.Width, r.Y + r.Height, r.X + r.Width - len, r.Y + r.Height);
      g.DrawLine(&corner, r.X + r.Width, r.Y + r.Height, r.X + r.Width, r.Y + r.Height - len);
    }
  } else {
    // Dual-contrast dashed frame when idle so it remains clear on white & dark pages.
    Pen back(Color(130, 18, 22, 32), 1.2f);
    g.DrawRectangle(&back, r);
    Pen line(Color(235, 78, 141, 255), 1.2f);
    line.SetDashStyle(DashStyleDash);
    g.DrawRectangle(&line, r);
  }

  // small square anchors on the corners and edge midpoints
  SolidBrush fill(kWhite);
  Pen edge(kHandleEdge, 1.0f);
  const POINT pts[8] = {
    { sel.left, sel.top }, { (sel.left + sel.right) / 2, sel.top }, { sel.right, sel.top },
    { sel.left, (sel.top + sel.bottom) / 2 }, { sel.right, (sel.top + sel.bottom) / 2 },
    { sel.left, sel.bottom }, { (sel.left + sel.right) / 2, sel.bottom }, { sel.right, sel.bottom }
  };
  if (!g_dragging) {
    for (const POINT& p : pts) {
      RectF handle((REAL)p.x - 3.5f, (REAL)p.y - 3.5f, 7.0f, 7.0f);
      g.FillRectangle(&fill, handle);
      g.DrawRectangle(&edge, handle);
    }
  }
}

static void DrawOpSelection(Graphics& g) {
  if (g_textEditing) return;
  if (g_selectedOp < 0 || g_selectedOp >= (int)g_ops.size()) return;
  const Op& op = g_ops[g_selectedOp];
  RECT b = OpBounds(op);
  b.left -= 4; b.right += 4; b.top -= 4; b.bottom += 4;
  RecordUi({ (LONG)b.left - 34, (LONG)b.top - 40, (LONG)b.right + 34, (LONG)b.bottom + 34 });
  Pen dashed(kAccent, 1.0f);
  dashed.SetDashStyle(DashStyleDash);
  g.DrawRectangle(&dashed, RectF((REAL)b.left, (REAL)b.top,
                                 (REAL)std::max(1, (int)(b.right - b.left)),
                                 (REAL)std::max(1, (int)(b.bottom - b.top))));

  SolidBrush fill(kWhite);
  Pen edge(kHandleEdge, 1.0f);
  const POINT pts[8] = {
    { b.left, b.top }, { (b.left + b.right) / 2, b.top }, { b.right, b.top },
    { b.left, (b.top + b.bottom) / 2 }, { b.right, (b.top + b.bottom) / 2 },
    { b.left, b.bottom }, { (b.left + b.right) / 2, b.bottom }, { b.right, b.bottom }
  };
  for (const POINT& p : pts) {
    RectF handle((REAL)p.x - 3.0f, (REAL)p.y - 3.0f, 6.0f, 6.0f);
    g.FillRectangle(&fill, handle);
    g.DrawRectangle(&edge, handle);
  }

  //
  const POINT rh = RotateHandlePos(op);
  Pen link(kAccent, 1.0f);
  link.SetDashStyle(DashStyleDot);
  g.DrawLine(&link, (REAL)((b.left + b.right) / 2), (REAL)b.top, (REAL)rh.x, (REAL)rh.y);
  SolidBrush knob(kWhite);
  g.FillEllipse(&knob, (REAL)rh.x - 5.5f, (REAL)rh.y - 5.5f, 11.0f, 11.0f);
  Pen knobEdge(kAccent, 1.2f);
  g.DrawEllipse(&knobEdge, (REAL)rh.x - 5.5f, (REAL)rh.y - 5.5f, 11.0f, 11.0f);
  Pen arc(kAccent, 1.4f);
  g.DrawArc(&arc, (REAL)rh.x - 2.6f, (REAL)rh.y - 2.6f, 5.2f, 5.2f, 40.0f, 270.0f);
}

static void DrawBoxPill(Graphics& g, const RECT& box) {
  wchar_t label[64];
  swprintf_s(label, L"%d × %d", (int)std::max(0L, box.right - box.left), (int)std::max(0L, box.bottom - box.top));
  Font* font = UiFont(12);
  const RectF textSize = MeasureText(g, label, font);
  const REAL w = textSize.Width + 16.0f;
  const REAL h = 20.0f;
  REAL x = (REAL)box.left;
  REAL y = (REAL)box.top - h - 6.0f;
  if (y < 2) y = (REAL)box.bottom + 6.0f;
  x = std::min(x, (REAL)(g_width - w - 2));
  x = std::max(x, 2.0f);

  RectF pill(x, y, w, h);
  RecordUiRect(x, y, w, h, 8);
  FillRounded(g, pill, 5.0f, Color(205, 24, 26, 32));
  StringFormat format;
  format.SetAlignment(StringAlignmentCenter);
  format.SetLineAlignment(StringAlignmentCenter);
  SolidBrush brush(kWhite);
  g.DrawString(label, -1, font, pill, &format, &brush);
}

static void DrawSizePill(Graphics& g) {
  if (!g_hasSelection && !g_dragging) return;
  if (SelWidth() <= 0 || SelHeight() <= 0) return;
  wchar_t label[64];
  swprintf_s(label, L"%d × %d px", SelWidth(), SelHeight());
  Font* font = UiFont(12);
  const RectF textSize = MeasureText(g, label, font);
  const REAL w = textSize.Width + 16.0f;
  const REAL h = 20.0f;
  REAL x = (REAL)g_selection.left;
  REAL y = (REAL)g_selection.top - h - 6.0f;
  if (y < 2) y = (REAL)g_selection.top + 6.0f;
  x = std::min(x, (REAL)(g_width - w - 2));
  x = std::max(x, 2.0f);

  RectF pill(x, y, w, h);
  RecordUiRect(x, y, w, h, 8);
  FillRounded(g, pill, 5.0f, Color(205, 24, 26, 32));
  StringFormat format;
  format.SetAlignment(StringAlignmentCenter);
  format.SetLineAlignment(StringAlignmentCenter);
  SolidBrush brush(kWhite);
  g.DrawString(label, -1, font, pill, &format, &brush);
}

static void DrawDraftChrome(Graphics& g) {
  if (!g_drawing) return;
  const bool pixelBox = (g_draft.type == TOOL_MOSAIC || g_draft.type == TOOL_BLUR) && g_draft.shape != 2;
  const bool eraserBox = (g_draft.type == TOOL_ERASER && g_eraserMode == 1);
  if (!pixelBox && !eraserBox) return;
  RECT box = NormalizedBox(g_draft.box);
  if (g_hasSelection) IntersectRect(&box, &box, &g_selection);
  const int bw = (int)(box.right - box.left);
  const int bh = (int)(box.bottom - box.top);
  if (bw < 2 || bh < 2) return;

  RecordUi({ box.left - 12, box.top - 12, box.right + 12, box.bottom + 12 });
  const RectF r((REAL)box.left + 0.5f, (REAL)box.top + 0.5f,
                (REAL)std::max(1, bw - 1), (REAL)std::max(1, bh - 1));
  if (eraserBox) {
    SolidBrush tint(Color(28, 239, 68, 68));
    g.FillRectangle(&tint, r);
    Pen back(Color(210, 255, 255, 255), 2.0f);
    Pen dash(Color(245, 239, 68, 68), 1.4f);
    dash.SetDashStyle(DashStyleDash);
    g.DrawRectangle(&back, r);
    g.DrawRectangle(&dash, r);
  } else if (pixelBox) {
    // White-backed dashed accent indicator border so mosaic/blur region bounds
    // are unmistakably clear even over white, dark, or low-contrast content.
    Pen back(Color(215, 255, 255, 255), 2.0f);
    Pen dash(Color(248, 42, 122, 250), 1.4f);
    dash.SetDashStyle(DashStyleDash);
    if (g_draft.shape == 1) {
      g.DrawEllipse(&back, r);
      g.DrawEllipse(&dash, r);
    } else {
      g.DrawRectangle(&back, r);
      g.DrawRectangle(&dash, r);
      const REAL len = std::min(8.0f, std::min(r.Width, r.Height) / 3.0f);
      if (len >= 3.0f) {
        Pen corner(Color(255, 36, 114, 245), 2.2f);
        g.DrawLine(&corner, r.X, r.Y, r.X + len, r.Y);
        g.DrawLine(&corner, r.X, r.Y, r.X, r.Y + len);
        g.DrawLine(&corner, r.X + r.Width, r.Y, r.X + r.Width - len, r.Y);
        g.DrawLine(&corner, r.X + r.Width, r.Y, r.X + r.Width, r.Y + len);
        g.DrawLine(&corner, r.X, r.Y + r.Height, r.X + len, r.Y + r.Height);
        g.DrawLine(&corner, r.X, r.Y + r.Height, r.X, r.Y + r.Height - len);
        g.DrawLine(&corner, r.X + r.Width, r.Y + r.Height, r.X + r.Width - len, r.Y + r.Height);
        g.DrawLine(&corner, r.X + r.Width, r.Y + r.Height, r.X + r.Width, r.Y + r.Height - len);
      }
    }
  }
  DrawBoxPill(g, box);
}

// ------------------------------------------------------------------

static bool g_guideXValid = false;
static bool g_guideYValid = false;
static int g_guideX = 0;
static int g_guideY = 0;

static RECT g_snapHighlight{ 0, 0, 0, 0 };
static RECT g_dragWindow{ 0, 0, 0, 0 };
static bool g_dragWindowValid = false;
static int g_snapLockX = 0, g_snapLockY = 0;
static bool g_snapLockXValid = false, g_snapLockYValid = false;

static void ClearGuides() {
  g_guideXValid = false;
  g_guideYValid = false;
  g_snapHighlight = { 0, 0, 0, 0 };
}

// ------------------------------------------------------------------
// Snap pool: every visible top-level window plus its child controls.
//
// Snap against the whole desktop, not just the element under the
// cursor: drag a selection near any window / control edge and it sticks, with a
// thin guide line showing the hit edge. We rebuild the pool when a drag starts
// and after wheel-driven parent/child switches, which is cheap enough
// (EnumWindows + EnumChildWindows) and always reflects the live desktop.
struct SnapPool {
  std::vector<int> xs;
  std::vector<int> ys;
  std::vector<RECT> rects;
};
static SnapPool g_snapPool;
static bool g_snapDisabled = false;   // --no-snap

static int g_snapCloaked = 0, g_filteredCloaked = 0;
static bool g_checkSnap = false;
static BOOL CALLBACK SnapCollectWindow(HWND hwnd, LPARAM lp) {
  RECT r{};
  const bool cloaked = g_checkSnap && Cloaked(hwnd);
  if (IsEligibleTopLevelWindow(hwnd, &r, true)) {
    if (cloaked) ++g_snapCloaked;
    OffsetRect(&r, -g_monitor.left, -g_monitor.top);
    reinterpret_cast<std::vector<RECT>*>(lp)->push_back(r);
  } else if (cloaked) {
    ++g_filteredCloaked;
  }
  return TRUE;
}

static void BuildSnapPool() {
  g_snapPool.xs.clear();
  g_snapPool.ys.clear();
  g_snapPool.rects.clear();
  std::vector<RECT> screenRects;
  screenRects.reserve(520);
  EnumWindows(SnapCollectWindow, reinterpret_cast<LPARAM>(&screenRects));
  for (int i = 0; i < g_hoverChain.count; ++i) screenRects.push_back(g_hoverChain.rect[i]);
  if (g_hoverVisible) screenRects.push_back(g_hoverRect);

  g_snapPool.rects.reserve(screenRects.size());
  for (RECT r : screenRects) {
    r = ClipScreen(r);
    if (IsRectEmpty(&r)) continue;
    g_snapPool.rects.push_back(r);
    g_snapPool.xs.push_back(r.left);
    g_snapPool.xs.push_back(r.right);
    g_snapPool.ys.push_back(r.top);
    g_snapPool.ys.push_back(r.bottom);
  }
  std::sort(g_snapPool.xs.begin(), g_snapPool.xs.end());
  g_snapPool.xs.erase(std::unique(g_snapPool.xs.begin(), g_snapPool.xs.end()), g_snapPool.xs.end());
  std::sort(g_snapPool.ys.begin(), g_snapPool.ys.end());
  g_snapPool.ys.erase(std::unique(g_snapPool.ys.begin(), g_snapPool.ys.end()), g_snapPool.ys.end());
  Dbg("SNAPPOOL rects=%d xs=%d ys=%d", (int)g_snapPool.rects.size(), (int)g_snapPool.xs.size(),
      (int)g_snapPool.ys.size());
}

static void HighlightSnapX(int x) {
  for (const RECT& r : g_snapPool.rects) {
    if (r.left == x || r.right == x) {
      if (IsRectEmpty(&g_snapHighlight)) { g_snapHighlight = r; return; }
      g_snapHighlight.left = r.left;
      g_snapHighlight.right = r.right;
      g_snapHighlight.top = std::min(g_snapHighlight.top, r.top);
      g_snapHighlight.bottom = std::max(g_snapHighlight.bottom, r.bottom);
      if (g_snapHighlight.bottom <= g_snapHighlight.top) g_snapHighlight = r;
      return;
    }
  }
}

static void HighlightSnapY(int y) {
  for (const RECT& r : g_snapPool.rects) {
    if (r.top == y || r.bottom == y) {
      if (IsRectEmpty(&g_snapHighlight)) { g_snapHighlight = r; return; }
      g_snapHighlight.left = std::min(g_snapHighlight.left, r.left);
      g_snapHighlight.right = std::max(g_snapHighlight.right, r.right);
      g_snapHighlight.top = r.top;
      g_snapHighlight.bottom = r.bottom;
      if (g_snapHighlight.right <= g_snapHighlight.left) g_snapHighlight = r;
      return;
    }
  }
}

static std::vector<int> SnapTargetsX(bool includeSelection) {
  std::vector<int> t;
  t.reserve(g_snapPool.xs.size() + 6);
  t.push_back(0);
  t.push_back(g_width);
  for (int v : g_snapPool.xs) {
    if (v > 0 && v < g_width) t.push_back(v);
  }
  if (g_hoverVisible) {
    t.push_back((int)g_hoverRect.left);
    t.push_back((int)g_hoverRect.right);
  }
  if (includeSelection && g_hasSelection) {
    t.push_back((int)g_selection.left);
    t.push_back((int)g_selection.right);
  }
  return t;
}

static std::vector<int> SnapTargetsY(bool includeSelection) {
  std::vector<int> t;
  t.reserve(g_snapPool.ys.size() + 6);
  t.push_back(0);
  t.push_back(g_height);
  for (int v : g_snapPool.ys) {
    if (v > 0 && v < g_height) t.push_back(v);
  }
  if (g_hoverVisible) {
    t.push_back((int)g_hoverRect.top);
    t.push_back((int)g_hoverRect.bottom);
  }
  if (includeSelection && g_hasSelection) {
    t.push_back((int)g_selection.top);
    t.push_back((int)g_selection.bottom);
  }
  return t;
}

static int SnapEdge(int value, const std::vector<int>& targets, bool* matched, int* guide, int threshold = 8) {
  int best = value;
  int bestDist = threshold + 1;
  for (int t : targets) {
    const int d = std::abs(t - value);
    if (d < bestDist) {
      bestDist = d;
      best = t;
    }
  }
  if (bestDist <= threshold) {
    *matched = true;
    *guide = best;
    return best;
  }
  *matched = false;
  return value;
}

//
static double GetDpiScaleForPoint(POINT screen) {
  using GetDpi = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
  static HMODULE shcore = ShcoreModule();
  static auto dpi = shcore ? reinterpret_cast<GetDpi>(GetProcAddress(shcore, "GetDpiForMonitor")) : nullptr;
  UINT x = 0, y = 0;
  if (!dpi || FAILED(dpi(MonitorFromPoint(screen, MONITOR_DEFAULTTONEAREST), 0, &x, &y)) || !x) {
    HDC dc = GetDC(nullptr);
    if (dc) {
      x = GetDeviceCaps(dc, LOGPIXELSX);
      ReleaseDC(nullptr, dc);
    }
  }
  return std::clamp(x / 96.0, 1.0, 4.0);
}
static double SnapScale(POINT p) { return GetDpiScaleForPoint({p.x + g_monitor.left, p.y + g_monitor.top}); }
static int ScaleSnap(int value, double scale) { return (int)std::lround(value * scale); }

static int SnapRectShift(int a, int b, const std::vector<int>& targets, bool* matched, int* guide,
                         int threshold) {
  if (!threshold || g_snapDisabled || !g_snapEdges) {
    *matched = false;
    return 0;
  }
  int bestShift = 0;
  int bestDist = threshold + 1;
  int bestTarget = 0;
  for (int t : targets) {
    const int d1 = t - a;
    const int d2 = t - b;
    if (std::abs(d1) < bestDist) {
      bestDist = std::abs(d1);
      bestShift = d1;
      bestTarget = t;
    }
    if (std::abs(d2) < bestDist) {
      bestDist = std::abs(d2);
      bestShift = d2;
      bestTarget = t;
    }
  }
  if (bestDist <= threshold) {
    *matched = true;
    *guide = bestTarget;
    return bestShift;
  }
  *matched = false;
  return 0;
}

// Snap a point against the pool, updating guides + the element highlight.
// Alt (temporary) and --no-snap (session) both bypass snapping.
static int SnapToDragWindow(int value, bool horizontal, bool* matched, int* guide, int windowPx) {
  if (!g_dragWindowValid || !g_snapEdges || windowPx <= 0) {
    *matched = false;
    return value;
  }
  const int a = horizontal ? (int)g_dragWindow.left : (int)g_dragWindow.top;
  const int b = horizontal ? (int)g_dragWindow.right : (int)g_dragWindow.bottom;
  int best = value;
  int bestDist = windowPx + 1;
  for (int e : {a, b}) {
    const int d = std::abs(e - value);
    if (d < bestDist) {
      bestDist = d;
      best = e;
    }
  }
  if (bestDist <= windowPx) {
    *matched = true;
    *guide = best;
    return best;
  }
  *matched = false;
  return value;
}

static POINT SnapPoint(POINT p, bool includeSelection) {
  g_snapHighlight = {};
  POINT sp = p;
  if (AltDown() || g_snapDisabled || !g_snapEdges) {
    ClearGuides();
    return sp;
  }
  bool mx = false, my = false;
  int guideX = 0, guideY = 0;
  double scale = SnapScale(p);
  int grab = ScaleSnap(g_snapGrabPx, scale);
  int release = ScaleSnap(g_snapReleasePx, scale);
  int windowPx = ScaleSnap(g_snapWindowPx, scale);
  auto axis = [&](int value, bool x, bool& match, int& guide, bool& locked, int& lock) {
    int result = SnapToDragWindow(value, x, &match, &guide, windowPx);
    if (!match && locked && abs(value - lock) <= release) {
      guide = result = lock;
      match = true;
    } else if (!match && grab) {
      result = SnapEdge(value, x ? SnapTargetsX(includeSelection) : SnapTargetsY(includeSelection), &match,
                        &guide, grab);
    }
    locked = match;
    lock = result;
    return result;
  };
  sp.x = axis(p.x, true, mx, guideX, g_snapLockXValid, g_snapLockX);
  sp.y = axis(p.y, false, my, guideY, g_snapLockYValid, g_snapLockY);
  g_guideXValid = mx;
  g_guideX = guideX;
  g_guideYValid = my;
  g_guideY = guideY;
  if (mx) HighlightSnapX(guideX);
  if (my) HighlightSnapY(guideY);
  return sp;
}

static void DrawGuides(Graphics& g) {
  if (!g_guideXValid && !g_guideYValid) return;
  Pen pen(kAccent, 1.0f);
  pen.SetDashStyle(DashStyleDash);
  if (g_guideXValid) {
    g.DrawLine(&pen, (REAL)g_guideX, 0.0f, (REAL)g_guideX, (REAL)g_height);
  }
  if (g_guideYValid) {
    g.DrawLine(&pen, 0.0f, (REAL)g_guideY, (REAL)g_width, (REAL)g_guideY);
  }
  // the element the guide belongs to, so it's obvious what you are snapping to
  if (g_snapHighlight.right > g_snapHighlight.left && g_snapHighlight.bottom > g_snapHighlight.top) {
    Pen box(Color(220, 78, 141, 255), 1.2f);
    box.SetDashStyle(DashStyleSolid);
    g.DrawRectangle(&box, (REAL)g_snapHighlight.left, (REAL)g_snapHighlight.top,
                    (REAL)(g_snapHighlight.right - g_snapHighlight.left),
                    (REAL)(g_snapHighlight.bottom - g_snapHighlight.top));
  }
}

// ------------------------------------------------------------------
static void DrawToolbarBody(Graphics& g) {
  const RECT card = g_cardRect;
  const RectF cardF((REAL)card.left, (REAL)card.top, (REAL)(card.right - card.left), (REAL)(card.bottom - card.top));
  FillRounded(g, cardF, 8.0f, kCardBg);
  StrokeRounded(g, cardF, 8.0f, kCardBorder, 1.0f);

  Font* tipFont = UiFont(12);
  for (int i = 0; i < (int)g_buttonRects.size(); ++i) {
    const ButtonLayout& item = g_buttonRects[i];
    if (item.separator) {
      const int x = (item.rect.left + item.rect.right) / 2;
      Pen sep(kSeparator, 1.0f);
      g.DrawLine(&sep, (REAL)x + 0.5f, (REAL)item.rect.top, (REAL)x + 0.5f, (REAL)item.rect.bottom);
      continue;
    }
    const ButtonDef& def = kButtons[i];
    const int tool = (def.kind >= B_SELECT && def.kind <= B_NUMBER) ? def.kind - B_SELECT : -1;
    bool active = tool >= 0 && g_tool == tool;
    // mosaic + blur share one toolbar button (style-row switch)
    if (def.kind == B_MOSAIC && (g_tool == TOOL_MOSAIC || g_tool == TOOL_BLUR)) active = true;
    const bool hover = (g_hoverBtn == i);
    const bool disabled = (def.kind == B_UNDO && g_undoStack.empty()) || (def.kind == B_REDO && g_redoStack.empty());

    const RectF br((REAL)item.rect.left, (REAL)item.rect.top,
                   (REAL)(item.rect.right - item.rect.left), (REAL)(item.rect.bottom - item.rect.top));
    if (active) FillRounded(g, RectF(br.X + 1, br.Y + 1, br.Width - 2, br.Height - 2), 6.0f, kBtnActive);
    else if (hover) FillRounded(g, RectF(br.X + 1, br.Y + 1, br.Width - 2, br.Height - 2), 6.0f, kBtnHover);

    Color iconColor = kIcon;
    if (active) iconColor = kIconActive;
    else if (disabled) iconColor = kIconDisabled;
    const int buttonIcon = def.icon;
    EnsureIconBitmaps();
    Bitmap* png = (buttonIcon >= 0 && buttonIcon < ICON_COUNT) ? g_iconBitmaps[buttonIcon] : nullptr;
    if (png) {
      DrawBitmapIcon(g, png, br, iconColor, active || disabled);
    } else {
      DrawIcon(g, buttonIcon, RectF(br.X + 5, br.Y + 5, br.Width - 10, br.Height - 10), iconColor);
    }
  }

  //
  if (ToolNeedsStyle(g_tool)) {
    const int sepY = card.top + kRowHeight - 1;
    Pen sep(kSeparator, 1.0f);
    g.DrawLine(&sep, (REAL)(card.left + 5), (REAL)sepY, (REAL)(card.right - 5), (REAL)sepY);
    const int styleTool = StyleTool();

    for (const StyleHit& item : g_styleHits) {
      const RectF r((REAL)item.rect.left, (REAL)item.rect.top,
                    (REAL)(item.rect.right - item.rect.left), (REAL)(item.rect.bottom - item.rect.top));
      switch (item.kind) {
        case ST_COLOR: {
          const COLORREF c = (COLORREF)item.value;
          const bool active = g_drawColor == c;
          FillRounded(g, r, 4.0f, Color(255, GetRValue(c), GetGValue(c), GetBValue(c)));
          StrokeRounded(g, r, 4.0f, Color(50, 0, 0, 0), 1.0f);
          if (active) StrokeRounded(g, RectF(r.X - 1.5f, r.Y - 1.5f, r.Width + 3, r.Height + 3), 5.5f, kAccent, 1.6f);
          break;
        }
        case ST_WIDTH: {
          const bool active = g_drawWidth == item.value;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const REAL dot = (REAL)std::min(8, std::max(2, item.value));
          SolidBrush brush(active ? kAccent : kIcon);
          g.FillEllipse(&brush, r.X + r.Width / 2 - dot / 2, r.Y + r.Height / 2 - dot / 2, dot, dot);
          break;
        }
        case ST_BLOCK: {
          const bool active = g_mosaicBlock == item.value;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const int n = item.value <= 4 ? 2 : (item.value <= 8 ? 3 : (item.value <= 12 ? 4 : 5));
          const REAL cell = 12.0f / n;
          const REAL ox = r.X + r.Width / 2 - 6.0f;
          const REAL oy = r.Y + r.Height / 2 - 6.0f;
          SolidBrush solid(active ? kAccent : kIcon);
          SolidBrush soft(Color(90, active ? kAccent.GetR() : kIcon.GetR(),
                                active ? kAccent.GetG() : kIcon.GetG(),
                                active ? kAccent.GetB() : kIcon.GetB()));
          for (int j = 0; j < n; ++j) {
            for (int i = 0; i < n; ++i) {
              SolidBrush& use = ((i + j) % 2 == 0) ? solid : soft;
              g.FillRectangle(&use, ox + i * cell, oy + j * cell, cell - 1.0f, cell - 1.0f);
            }
          }
          break;
        }
        case ST_BRUSH: {
          const Op* selPx = SelectedPixelOp();
          const bool usable = (styleTool == TOOL_ERASER) || ((selPx ? selPx->shape : g_regionShape) == 2);
          const bool active = usable && CurrentBrush() == item.value;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          SolidBrush brush(active ? kAccent : (usable ? kIcon : kIconDisabled));
          // Stroke sizes: small 4px, medium 6px, large 10px
          const REAL dot = (item.value <= 20) ? 4.0f : (item.value <= 40 ? 6.0f : 10.0f);
          g.FillEllipse(&brush, r.X + r.Width / 2 - dot / 2, r.Y + r.Height / 2 - dot / 2, dot, dot);
          break;
        }
        case ST_STRENGTH: {
          const bool active = g_blurStrength == item.value;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const Color base = active ? kAccent : kIcon;
          const int level = ClampInt(item.value, 1, 3);
          SolidBrush halo(Color(35 + level * 15, base.GetR(), base.GetG(), base.GetB()));
          const REAL outer = 4.5f + level * 1.6f;
          g.FillEllipse(&halo, r.X + r.Width / 2 - outer, r.Y + r.Height / 2 - outer, outer * 2, outer * 2);
          SolidBrush core(base);
          const REAL inner = 2.2f + level * 0.4f;
          g.FillEllipse(&core, r.X + r.Width / 2 - inner, r.Y + r.Height / 2 - inner, inner * 2, inner * 2);
          break;
        }
        case ST_SHAPE: {
          const Op* selPx = SelectedPixelOp();
          const bool active = ((selPx ? selPx->shape : g_regionShape) == 0 && item.value == 0);
          if (active) FillRounded(g, r, 4.0f, Color(255, 210, 226, 252));
          const Color base = active ? kAccent : kIcon;
          Pen pen(base, 1.6f);
          const REAL bw = 18.0f, bh = 10.0f;
          const RectF box(r.X + (r.Width - bw) / 2.0f, r.Y + (r.Height - bh) / 2.0f, bw, bh);
          g.DrawRectangle(&pen, box);
          break;
        }
        case ST_PIXELKIND: {
          const bool mosaicOn = (styleTool == TOOL_MOSAIC);
          FillRounded(g, r, 4.0f, kBtnActive);
          if (mosaicOn) {
            SolidBrush sq(kAccent);
            const REAL cell = 5.0f;
            const REAL ox = r.X + (r.Width - cell * 2) / 2;
            const REAL oy = r.Y + (r.Height - cell * 2) / 2;
            g.FillRectangle(&sq, ox, oy, cell, cell);
            g.FillRectangle(&sq, ox + cell, oy + cell, cell, cell);
          } else {
            SolidBrush halo(Color(80, 24, 104, 214));
            g.FillEllipse(&halo, (REAL)(r.X + 4), (REAL)(r.Y + 2), (REAL)(r.Width - 8), (REAL)(r.Height - 4));
            SolidBrush core(kAccent);
            g.FillEllipse(&core, (REAL)(r.X + r.Width / 2 - 3), (REAL)(r.Y + r.Height / 2 - 3), (REAL)6, (REAL)6);
          }
          break;
        }
        case ST_SLIDER: {
          const Op* selPx = SelectedPixelOp();
          const int cur = selPx ? selPx->block : ((styleTool == TOOL_BLUR) ? g_blurStrength : g_mosaicBlock);
          const REAL trackY = r.Y + r.Height / 2;
          const REAL x0 = r.X + 4, x1 = r.X + r.Width - 4;
          Pen track(Color(255, 206, 210, 220), 3.0f);
          g.DrawLine(&track, x0, trackY, x1, trackY);
          const REAL t = (REAL)(ClampInt(cur, 2, 32) - 2) / 30.0f;
          Pen fill(kAccent, 3.0f);
          g.DrawLine(&fill, x0, trackY, x0 + (x1 - x0) * t, trackY);
          SolidBrush knob(kAccent);
          const REAL kx = x0 + (x1 - x0) * t;
          g.FillEllipse(&knob, (REAL)kx - 5.0f, (REAL)trackY - 5.0f, (REAL)10.0f, (REAL)10.0f);
          SolidBrush ring(kWhite);
          g.FillEllipse(&ring, (REAL)kx - 2.0f, (REAL)trackY - 2.0f, (REAL)4.0f, (REAL)4.0f);
          break;
        }
        case ST_BOLD: {
          const bool active = (SelectedText() ? SelectedText()->bold : g_textBold) != 0;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          StringFormat format;
          format.SetAlignment(StringAlignmentCenter);
          format.SetLineAlignment(StringAlignmentCenter);
          SolidBrush brushB(active ? kAccent : kIcon);
          g.DrawString(L"B", -1, UiFont(13, true), r, &format, &brushB);
          break;
        }
        case ST_FONT: {
          StringFormat format;
          format.SetAlignment(StringAlignmentCenter);
          format.SetLineAlignment(StringAlignmentCenter);
          SolidBrush brush(kIcon);
          if (item.value == 0) {
            g.DrawString(L"A-", -1, tipFont, r, &format, &brush);
          } else if (item.value == 1) {
            g.DrawString(L"A+", -1, tipFont, r, &format, &brush);
          } else {
            wchar_t text[16];
            swprintf_s(text, L"%d", (SelectedText() ? SelectedText()->fontSize : g_textSize));
            g.DrawString(text, -1, tipFont, r, &format, &brush);
          }
          break;
        }
        case ST_RADIUS: {
          const bool active = g_penRadius == item.value;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const REAL dot = (REAL)(item.value == 0 ? 3 : item.value * 1.6 + 3);
          SolidBrush brush(active ? kAccent : kIcon);
          const REAL cx = r.X + r.Width / 2;
          const REAL cy = r.Y + r.Height / 2;
          g.FillEllipse(&brush, cx - dot / 2, cy - dot / 2, dot, dot);
          break;
        }
        case ST_CAPS_START:
        case ST_CAPS_END: {
          const bool start = (item.kind == ST_CAPS_START);
          const int value = start ? g_arrowStart : g_arrowEnd;
          const bool active = value != 0;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const Color base = active ? kAccent : kIconDisabled;
          const REAL cx = r.X + r.Width / 2;
          const REAL cy = r.Y + r.Height / 2;
          Pen pen(base, 1.4f);
          pen.SetEndCap(LineCapRound);
          const REAL dir = start ? -1.0f : 1.0f;
          g.DrawLine(&pen, (REAL)(cx - dir * 7), (REAL)cy, (REAL)(cx + dir * 3), (REAL)cy);
          SolidBrush brush(base);
          if (value == 2) {
            g.FillEllipse(&brush, (REAL)(cx + dir * 7 - 3), (REAL)(cy - 3), 6.0f, 6.0f);
          } else if (value == 1) {
            PointF tri[3] = { PointF(cx + dir * 8, cy), PointF(cx + dir * 1, cy - 4.5f), PointF(cx + dir * 1, cy + 4.5f) };
            g.FillPolygon(&brush, tri, 3);
          }
          break;
        }
        case ST_OUTLINE: {
          const bool active = (SelectedText() ? SelectedText()->hasOutline : g_textOutline) != 0;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          StringFormat format;
          format.SetAlignment(StringAlignmentCenter);
          format.SetLineAlignment(StringAlignmentCenter);
          SolidBrush brush(active ? kAccent : kIcon);
          g.DrawString(L"A", -1, UiFont(13, true), r, &format, &brush);
          Pen ring(active ? kAccent : kIconDisabled, 1.0f);
          g.DrawRectangle(&ring, r.X + 3.5f, r.Y + 2.5f, r.Width - 7.0f, r.Height - 5.0f);
          break;
        }
        case ST_BG: {
          const bool active = (SelectedText() ? SelectedText()->hasBg : g_textBg) != 0;
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          SolidBrush plate(active ? Color(90, kAccent.GetR(), kAccent.GetG(), kAccent.GetB())
                                  : Color(26, kIcon.GetR(), kIcon.GetG(), kIcon.GetB()));
          g.FillRectangle(&plate, r.X + 3.0f, r.Y + 3.0f, r.Width - 6.0f, r.Height - 6.0f);
          Pen edge(active ? kAccent : kIcon, 1.0f);
          g.DrawRectangle(&edge, r.X + 3.0f, r.Y + 3.0f, r.Width - 6.0f, r.Height - 6.0f);
          break;
        }
        case ST_ERASER_MODE: {
          const bool active = (g_eraserMode == item.value);
          if (active) FillRounded(g, r, 4.0f, kBtnActive);
          const Color base = active ? kAccent : kIcon;
          const REAL cx = r.X + r.Width / 2.0f;
          const REAL cy = r.Y + r.Height / 2.0f;
          if (item.value == 0) {
            // Slanted rubber eraser glyph (stroke / click-to-erase mode)
            GraphicsState st = g.Save();
            g.TranslateTransform(cx, cy);
            g.RotateTransform(-38.0f);
            RectF body(-6.5f, -3.8f, 13.0f, 7.6f);
            SolidBrush halfFill(Color(active ? 75 : 42, base.GetR(), base.GetG(), base.GetB()));
            g.FillRectangle(&halfFill, RectF(0.0f, -3.8f, 6.5f, 7.6f));
            Pen p(base, 1.45f);
            p.SetLineJoin(LineJoinRound);
            g.DrawRectangle(&p, body);
            g.DrawLine(&p, 0.0f, -3.8f, 0.0f, 3.8f);
            g.Restore(st);
            Pen baseLine(base, 1.3f);
            g.DrawLine(&baseLine, cx - 2.0f, cy + 5.8f, cx + 6.8f, cy + 5.8f);
          } else {
            // Dashed selection box + tiny 'x' (box-area eraser mode)
            Pen dash(base, 1.4f);
            dash.SetDashStyle(DashStyleDash);
            g.DrawRectangle(&dash, RectF(cx - 7.5f, cy - 5.0f, 15.0f, 10.0f));
            Pen xpen(base, 1.35f);
            xpen.SetStartCap(LineCapRound);
            xpen.SetEndCap(LineCapRound);
            g.DrawLine(&xpen, cx - 2.6f, cy - 2.6f, cx + 2.6f, cy + 2.6f);
            g.DrawLine(&xpen, cx + 2.6f, cy - 2.6f, cx - 2.6f, cy + 2.6f);
          }
          break;
        }
        case ST_CLEAR_OPS: {
          const bool enabled = !g_ops.empty();
          const bool hovered = (g_hoverStyle >= 0 && g_hoverStyle < (int)g_styleHits.size() &&
                                g_styleHits[g_hoverStyle].kind == ST_CLEAR_OPS);
          if (enabled && hovered) FillRounded(g, r, 4.0f, Color(255, 254, 226, 226));
          StringFormat format;
          format.SetAlignment(StringAlignmentCenter);
          format.SetLineAlignment(StringAlignmentCenter);
          SolidBrush tb(enabled ? (hovered ? Color(255, 220, 38, 38) : kIcon) : kIconDisabled);
          g.DrawString(L"清空", -1, UiFont(11, false), r, &format, &tb);
          break;
        }
        default:
          break;
      }
    }
  }

  if (g_kindMenuOpen && g_kindMenuRect.right > g_kindMenuRect.left) {
    RecordUi(g_kindMenuRect);
    const RectF box((REAL)g_kindMenuRect.left, (REAL)g_kindMenuRect.top,
                    (REAL)(g_kindMenuRect.right - g_kindMenuRect.left),
                    (REAL)(g_kindMenuRect.bottom - g_kindMenuRect.top));
    FillRounded(g, box, 6.0f, kCardBg);
    StrokeRounded(g, box, 6.0f, kCardBorder, 1.0f);
    const wchar_t* labels[2] = { L"马赛克", L"高斯模糊" };
    for (int i = 0; i < 2; ++i) {
      const RECT& ir = g_kindItems[i];
      const bool on = (i == 0) ? (g_pixelTool == TOOL_MOSAIC) : (g_pixelTool == TOOL_BLUR);
      if (on) {
        FillRounded(g, RectF((REAL)ir.left + 2, (REAL)ir.top + 1,
                             (REAL)(ir.right - ir.left) - 4, (REAL)(ir.bottom - ir.top) - 2),
                    4.0f, kBtnActive);
      }
      StringFormat f;
      f.SetAlignment(StringAlignmentNear);
      f.SetLineAlignment(StringAlignmentCenter);
      SolidBrush tb(on ? kAccent : kIcon);
      g.DrawString(labels[i], -1, tipFont,
                   RectF((REAL)ir.left + 10, (REAL)ir.top,
                         (REAL)(ir.right - ir.left) - 14, (REAL)(ir.bottom - ir.top)), &f, &tb);
    }
  }
}

static std::wstring StyleTooltipFor(const StyleHit& hit) {
  const int styleTool = StyleTool();
  switch (hit.kind) {
    case ST_FONT:
      if (hit.value == 0) return L"减小字号";
      if (hit.value == 1) return L"增大字号";
      return L"当前字号 (Ctrl+滚轮调节)";
    case ST_BOLD: return (SelectedText() ? SelectedText()->bold : g_textBold) ? L"文字加粗：已开启" : L"文字加粗";
    case ST_OUTLINE: return (SelectedText() ? SelectedText()->hasOutline : g_textOutline) ? L"文字描边：已开启" : L"文字描边（增强对比）";
    case ST_BG: return (SelectedText() ? SelectedText()->hasBg : g_textBg) ? L"文字背景框：已开启" : L"文字背景框";
    case ST_ERASER_MODE:
      return hit.value == 0 ? L"划擦模式（点击或划过标注即可擦除）" : L"框选擦除（框选区域内的标注）";
    case ST_CLEAR_OPS: return L"清空全部标注 (Ctrl+Z 可撤销)";
    case ST_SHAPE: {
      const Op* px = SelectedPixelOp();
      const int shape = px ? px->shape : g_regionShape;
      return shape == 0 ? L"当前：矩形框选（点击切自由涂抹）" : L"当前：自由涂抹（点击切矩形框选）";
    }
    case ST_PIXELKIND:
      return styleTool == TOOL_MOSAIC ? L"当前：马赛克（点击切高斯模糊）" : L"当前：高斯模糊（点击切马赛克）";
    case ST_SLIDER:
      return styleTool == TOOL_BLUR ? L"拖动调节模糊强度" : L"拖动调节马赛克块大小";
    case ST_BRUSH: return L"自由涂抹笔刷大小";
    case ST_CAPS_START: return L"起点箭头样式";
    case ST_CAPS_END: return L"终点箭头样式";
    case ST_WIDTH:
    case ST_RADIUS: return L"线条粗细";
    default: return {};
  }
}

static void DrawToolbarTooltip(Graphics& g) {
  const RECT card = g_cardRect;
  std::wstring tip;
  RECT anchor{};
  bool hasTip = false;
  if (g_hoverBtn >= 0 && g_hoverBtn < kButtonCount && !kButtons[g_hoverBtn].separator) {
    const ButtonDef& def = kButtons[g_hoverBtn];
    tip = def.label ? def.label : L"";
    if (def.kind >= B_SELECT && def.kind <= B_NUMBER) {
      const wchar_t k = g_toolKeys[def.kind - B_SELECT];
      if (k) {
        tip += L"  ";
        tip.push_back(k);
      }
    } else if (def.key && *def.key) {
      tip += L"  ";
      tip += def.key;
    }
    anchor = g_buttonRects[g_hoverBtn].rect;
    hasTip = !tip.empty();
  } else if (g_hoverStyle >= 0 && g_hoverStyle < (int)g_styleHits.size()) {
    tip = StyleTooltipFor(g_styleHits[g_hoverStyle]);
    anchor = g_styleHits[g_hoverStyle].rect;
    hasTip = !tip.empty();
  }
  if (!hasTip) return;
  Font* font = UiFont(11);
  const RectF textSize = MeasureText(g, tip, font);
  const REAL w = textSize.Width + 14.0f;
  const REAL h = 20.0f;
  REAL x = anchor.left + (anchor.right - anchor.left) / 2.0f - w / 2.0f;
  x = std::max(2.0f, std::min((REAL)(g_width - w - 2), x));
  REAL y = (REAL)card.top - h - 8.0f;
  if (y < 2) y = (REAL)card.bottom + 6.0f;
  RectF pill(x, y, w, h);
  RecordUiRect(x, y, w, h, 6);
  FillRounded(g, pill, 5.0f, Color(236, 30, 32, 38));
  StringFormat format;
  format.SetAlignment(StringAlignmentCenter);
  format.SetLineAlignment(StringAlignmentCenter);
  SolidBrush brush(kTooltipText);
  g.DrawString(tip.c_str(), -1, font, pill, &format, &brush);
}

// ------------------------------------------------------------------
static HDC g_tbDc = nullptr;
static HBITMAP g_tbBmp = nullptr;
static HGDIOBJ g_tbOld = nullptr;
static uint8_t* g_tbBits = nullptr;
static int g_tbW = 0;
static int g_tbH = 0;
static RECT g_tbCard{};
static long long g_tbKey[22]{};
static bool g_tbValid = false;

static void DestroyToolbarCache() {
  if (g_tbDc) DeleteDC(g_tbDc);
  if (g_tbBmp) DeleteObject(g_tbBmp);
  g_tbDc = nullptr;
  g_tbBmp = nullptr;
  g_tbOld = nullptr;
  g_tbBits = nullptr;
  g_tbW = 0;
  g_tbH = 0;
  g_tbValid = false;
}

static void ComputeToolbarKey(long long* key) {
  key[0] = g_cardRect.left;
  key[1] = g_cardRect.top;
  key[2] = g_cardRect.right;
  key[3] = g_cardRect.bottom;
  key[4] = g_hoverBtn;
  key[5] = (long long)StyleTool() * 100 + g_tool;
  key[6] = (long long)g_drawColor;
  key[7] = g_drawWidth;
  key[8] = (SelectedText() ? SelectedText()->fontSize : g_textSize);
  key[9] = (SelectedText() ? SelectedText()->bold : g_textBold);
  key[10] = g_mosaicBlock;
  key[11] = CurrentBrush();
  key[12] = (long long)g_undoStack.size();
  key[13] = (long long)g_redoStack.size();
  key[14] = g_toolbarVisible ? 1 : 0;
  key[15] = (long long)g_mosaicBrush * 1000000 + (long long)g_blurBrush * 1000 + g_eraserBrush +
            (long long)g_blurStrength * 1000000000LL;
  // state that also changes the style row: region shape, caps, outline/bg, pixel menu
  key[16] = (long long)g_regionShape * 10 + g_eraserMode +
            (g_kindMenuOpen ? 100 : 0) + (long long)g_pixelTool * 1000;
  key[17] = (long long)(SelectedText() ? SelectedText()->hasOutline : g_textOutline) * 10 + (SelectedText() ? SelectedText()->hasBg : g_textBg);
  key[18] = (long long)g_arrowStart * 10 + g_arrowEnd;
  key[19] = (long long)g_penRadius * 100 + (g_hoverStyle + 2) + (g_ops.empty() ? 0 : 10000);
  key[20] = g_selectedOp;
  key[21] = (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) ? (long long)HashSingleOp(g_ops[g_selectedOp]) : 0;
}

//
static void ApplyToolbarMask() {
  if (!g_tbBits) return;
  const int r = 10;
  for (int y = 0; y < g_tbH; ++y) {
    for (int x = 0; x < g_tbW; ++x) {
      bool inside = true;
      const int cx = (x < r) ? (r - x) : (x >= g_tbW - r ? (x - (g_tbW - r - 1)) : 0);
      const int cy = (y < r) ? (r - y) : (y >= g_tbH - r ? (y - (g_tbH - r - 1)) : 0);
      if (cx > 0 && cy > 0) {
        const double d = std::sqrt((double)cx * cx + (double)cy * cy);
        inside = d <= (double)r;
      }
      uint8_t* p = g_tbBits + ((size_t)y * g_tbW + x) * 4;
      p[3] = inside ? 255 : 0;
    }
  }
}

static bool EnsureToolbarCache() {
  LayoutToolbar();
  if (!g_toolbarVisible) {
    DestroyToolbarCache();
    return false;
  }
  const int w = (int)(g_cardRect.right - g_cardRect.left);
  const int h = (int)(g_cardRect.bottom - g_cardRect.top);
  if (w <= 0 || h <= 0) {
    DestroyToolbarCache();
    return false;
  }
  long long key[22]{};
  ComputeToolbarKey(key);
  if (g_tbValid && g_tbW == w && g_tbH == h && memcmp(key, g_tbKey, sizeof(key)) == 0) return true;

  DestroyToolbarCache();
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC screen = GetDC(nullptr);
  g_tbBmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  g_tbDc = CreateCompatibleDC(screen);
  ReleaseDC(nullptr, screen);
  if (!g_tbBmp || !g_tbDc) {
    DestroyToolbarCache();
    return false;
  }
  g_tbOld = SelectObject(g_tbDc, g_tbBmp);
  g_tbBits = (uint8_t*)bits;
  g_tbW = w;
  g_tbH = h;
  g_tbCard = g_cardRect;
  if (g_tbBits) memset(g_tbBits, 0, (size_t)w * h * 4);

  Graphics cacheGraphics(g_tbDc);
  cacheGraphics.SetSmoothingMode(SmoothingModeAntiAlias);
  cacheGraphics.SetPixelOffsetMode(PixelOffsetModeHalf);
  cacheGraphics.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
  cacheGraphics.TranslateTransform(-(REAL)g_cardRect.left, -(REAL)g_cardRect.top);
  DrawToolbarBody(cacheGraphics);
  ApplyToolbarMask();
  g_tbKey[0] = key[0];
  memcpy(g_tbKey, key, sizeof(key));
  g_tbValid = true;
  return true;
}

static void BlitToolbarCache() {
  if (!g_tbValid || !g_tbBits || !g_bits) return;
  const int left = (int)g_tbCard.left;
  const int top = (int)g_tbCard.top;
  for (int y = 0; y < g_tbH; ++y) {
    const int dy = top + y;
    if (dy < 0 || dy >= g_height) continue;
    const uint8_t* src = g_tbBits + (size_t)y * g_tbW * 4;
    uint8_t* dstRow = g_bits + (size_t)dy * g_width * 4;
    for (int x = 0; x < g_tbW; ++x) {
      const int dx = left + x;
      if (dx < 0 || dx >= g_width) continue;
      const uint8_t* srcPx = src + (size_t)x * 4;
      if (srcPx[3] < 128) continue;
      memcpy(dstRow + (size_t)dx * 4, srcPx, 4);
    }
  }
}

static void DrawToolbar(Graphics& g) {
  LayoutToolbar();
  if (!g_toolbarVisible) return;
  const RectF cardF((REAL)g_cardRect.left, (REAL)g_cardRect.top,
                    (REAL)(g_cardRect.right - g_cardRect.left), (REAL)(g_cardRect.bottom - g_cardRect.top));
  //
  for (int i = 3; i >= 1; --i) {
    FillRounded(g, RectF(cardF.X - i, cardF.Y - i + 1, cardF.Width + i * 2, cardF.Height + i * 2),
                (REAL)(8 + i), Color(9, 20, 22, 28));
  }
  if (EnsureToolbarCache()) BlitToolbarCache();
  else DrawToolbarBody(g);
  DrawToolbarTooltip(g);
}

// ------------------------------------------------------------------
static bool MagnifierVisible(POINT p) {
  if (!g_cursorInside) return false;
  if (g_magnifierMode == 0) return false;
  if (g_magnifierMode == 1 && !g_dragging && g_dragMode == 0) return false;
  if (g_toolbarVisible && PtInRect(&g_cardRect, p)) return false;
  if (g_hasSelection && !g_dragging && g_dragMode == 0 && !g_drawing) return false;
  if (g_drawing && (g_tool == TOOL_PEN || g_tool == TOOL_HIGHLIGHT)) return false;
  return true;
}

static void DrawMagnifier(Graphics& g) {
  if (!MagnifierVisible(g_cursor)) return;
  const int view = 140;
  const int zoom = 8;
  const int srcSize = view / zoom;
  const int infoH = 34;
  const int pad = 6;
  const int boxW = view + pad * 2;
  const int boxH = view + infoH + pad * 2;

  int x = g_cursor.x + 26;
  int y = g_cursor.y + 26;
  if (x + boxW > g_width - 8) x = g_cursor.x - boxW - 26;
  if (y + boxH > g_height - 8) y = g_cursor.y - boxH - 26;
  x = ClampInt(x, 8, std::max(8, g_width - boxW - 8));
  y = ClampInt(y, 8, std::max(8, g_height - boxH - 8));

  RecordUiRect((float)x, (float)y, (float)boxW, (float)boxH, 12);
  const int sx = ClampInt(g_cursor.x - srcSize / 2, 0, std::max(0, g_width - srcSize));
  const int sy = ClampInt(g_cursor.y - srcSize / 2, 0, std::max(0, g_height - srcSize));

  const RectF box((REAL)x, (REAL)y, (REAL)boxW, (REAL)boxH);
  for (int i = 3; i >= 1; --i) {
    FillRounded(g, RectF(box.X - i, box.Y - i + 2, box.Width + i * 2, box.Height + i * 2), (REAL)(6 + i), Color(16, 14, 16, 22));
  }
  FillRounded(g, box, 6.0f, Color(255, 250, 250, 252));
  StrokeRounded(g, box, 6.0f, Color(255, 214, 216, 224), 1.0f);
  g.Flush(FlushIntentionSync);

  // StretchBlt
  SetStretchBltMode(g_mem, COLORONCOLOR);
  StretchBlt(g_mem, x + pad, y + pad, view, view, g_srcDc, sx, sy, srcSize, srcSize, SRCCOPY);

  //
  const int cxp = x + pad + view / 2;
  const int cyp = y + pad + view / 2;
  Pen cross(Color(90, 0, 0, 0), 1.0f);
  g.DrawLine(&cross, (REAL)(x + pad), (REAL)cyp, (REAL)(x + pad + view), (REAL)cyp);
  g.DrawLine(&cross, (REAL)cxp, (REAL)(y + pad), (REAL)cxp, (REAL)(y + pad + view));
  Pen centerDark(Color(160, 0, 0, 0), 1.0f);
  g.DrawRectangle(&centerDark, RectF((REAL)(cxp - zoom / 2), (REAL)(cyp - zoom / 2), (REAL)zoom, (REAL)zoom));

  //
  const uint8_t* px = BasePixel(g_cursor.x, g_cursor.y);
  const int r = px ? px[2] : 0;
  const int gg = px ? px[1] : 0;
  const int b = px ? px[0] : 0;
  wchar_t hex[16];
  swprintf_s(hex, L"#%02X%02X%02X", r, gg, b);
  wchar_t rgb[32];
  swprintf_s(rgb, L"%d,%d,%d", r, gg, b);

  const REAL infoY = (REAL)(y + pad + view + 3);
  RectF swatch((REAL)(x + pad), infoY + 2.0f, 24.0f, 14.0f);
  SolidBrush swatchBrush(Color(255, r, gg, b));
  g.FillRectangle(&swatchBrush, swatch);
  g.DrawRectangle(&centerDark, swatch);

  SolidBrush text(Color(255, 48, 52, 62));
  Font* infoFont = UiFont(12);
  const PointF hexPos((REAL)(x + pad + 30), infoY);
  g.DrawString(hex, -1, infoFont, hexPos, &text);
  const RectF hexSize = MeasureText(g, hex, infoFont);
  g.DrawString(rgb, -1, infoFont, PointF(hexPos.X + hexSize.Width + 8.0f, infoY), &text);

  wchar_t pos[48];
  swprintf_s(pos, L"%dx  %d, %d", zoom, g_cursor.x, g_cursor.y);
  Font* tiny = UiFont(11);
  SolidBrush dim(Color(255, 132, 136, 146));
  g.DrawString(pos, -1, tiny, PointF((REAL)(x + pad), infoY + 17.0f), &dim);
}

// ------------------------------------------------------------------  /

static bool ToolUsesCustomCursor() {
  if (g_tool == TOOL_PEN || g_tool == TOOL_HIGHLIGHT) return true;
  if ((g_tool == TOOL_MOSAIC || g_tool == TOOL_BLUR) && g_regionShape == 2) return true;
  if (g_tool == TOOL_ERASER && g_eraserMode == 0) return true;
  return false;
}

static void DrawBrushCursor(Graphics& g) {
  if (!g_cursorInside || g_textEditing) return;
  if (g_toolbarVisible && PtInRect(&g_cardRect, g_cursor)) return;
  if (!ToolUsesCustomCursor() || !g_hasSelection) return;
  if (!PtInRect(&g_selection, g_cursor)) return;

  if (g_tool == TOOL_ERASER && g_eraserMode == 0) {
    // Sleek modern tilted rubber-eraser cursor anchored at bottom-left tip (g_cursor)
    const REAL cx = (REAL)g_cursor.x;
    const REAL cy = (REAL)g_cursor.y;
    RecordUiRect(cx - 10.0f, cy - 26.0f, 34.0f, 36.0f, 6);
    GraphicsState st = g.Save();
    g.TranslateTransform(cx + 8.5f, cy - 8.5f);
    g.RotateTransform(-42.0f);
    const RectF body(-9.5f, -5.2f, 19.0f, 10.4f);
    // Soft ambient shadow halo for visibility over pure white backgrounds
    FillRounded(g, RectF(-10.2f, -4.4f, 20.4f, 11.4f), 3.4f, Color(58, 15, 23, 42));
    // Crisp white lower eraser pad
    FillRounded(g, body, 2.8f, Color(252, 255, 255, 255));
    // Soft rose/sky upper grip sleeve
    GraphicsPath sleeveClip;
    BuildRoundedPath(sleeveClip, body, 2.8f);
    g.SetClip(&sleeveClip);
    SolidBrush grip(g_drawing ? Color(245, 59, 130, 246) : Color(245, 244, 114, 138));
    g.FillRectangle(&grip, RectF(0.0f, -6.0f, 10.5f, 12.0f));
    g.ResetClip();
    // Crisp dark outline + sleeve seam
    StrokeRounded(g, body, 2.8f, Color(235, 30, 41, 59), 1.35f);
    Pen seam(Color(210, 30, 41, 59), 1.15f);
    g.DrawLine(&seam, 0.0f, -5.2f, 0.0f, 5.2f);
    g.Restore(st);
    // Precision contact-point dot right at the hotspot
    SolidBrush dotHalo(Color(230, 255, 255, 255));
    SolidBrush dotCore(g_drawing ? Color(255, 37, 99, 235) : Color(245, 30, 41, 59));
    g.FillEllipse(&dotHalo, cx - 2.6f, cy - 2.6f, 5.2f, 5.2f);
    g.FillEllipse(&dotCore, cx - 1.6f, cy - 1.6f, 3.2f, 3.2f);
    return;
  }

  if (g_tool == TOOL_PEN || g_tool == TOOL_HIGHLIGHT) {
    const bool marker = g_tool == TOOL_HIGHLIGHT;
    const REAL x = (REAL)g_cursor.x, y = (REAL)g_cursor.y;
    const REAL width = g_penRadius ? g_penRadius * 2.0f :
        (REAL)(marker ? std::max(10, g_drawWidth * 3) : g_drawWidth);
    RecordUiRect(x - 24, y - 28, 52, 52, 4);
    const Color ink(255, GetRValue(g_drawColor), GetGValue(g_drawColor), GetBValue(g_drawColor));
    const Color edge(255, 30, 41, 59), white(255, 255, 255, 255);
    SolidBrush paint(ink), paper(white);
    Pen outline(edge, 1.25f), halo(white, 3.5f);
    outline.SetLineJoin(LineJoinRound);
    halo.SetLineJoin(LineJoinRound);
    // The nib points to the actual stroke centre. Show the footprint on hover.
    if (!g_drawing && width >= 8) {
      Pen rim(Color(185, 255, 255, 255), 2.5f), inner(Color(185, 30, 41, 59), 1.0f);
      RectF footprint(x - width / 2, y - width / 2, width, width);
      g.DrawEllipse(&rim, footprint);
      g.DrawEllipse(&inner, footprint);
    }
    GraphicsState st = g.Save();
    g.TranslateTransform(x, y);
    g.RotateTransform(-45.0f);
    const REAL h = marker ? 5.2f : 3.2f;
    PointF pencil[] = {{2,0}, {9,-h}, {9,h}};
    PointF chisel[] = {{2,2}, {5,-2}, {9,-2}, {9,2}};
    PointF* tip = marker ? chisel : pencil;
    const int count = marker ? 4 : 3;
    g.DrawPolygon(&halo, tip, count);
    g.FillPolygon(&paint, tip, count);
    g.DrawPolygon(&outline, tip, count);
    FillRounded(g, RectF(7.5f, -h-1, 19, 2*h+2), 3, white);
    RectF body(8.5f, -h, 17, 2*h);
    FillRounded(g, body, 2, ink);
    StrokeRounded(g, body, 2, edge, 1.3f);
    g.FillRectangle(&paper, RectF(marker ? 12.f : 20.f, 0.7f-h, 2, 2*h-1.4f));
    g.Restore(st);
    g.FillEllipse(&paper, x-2.5f, y-2.5f, 5.f, 5.f);
    g.FillEllipse(&paint, x-1.7f, y-1.7f, 3.4f, 3.4f);
    g.DrawEllipse(&outline, x-1.8f, y-1.8f, 3.6f, 3.6f);
    return;
  }
  const int size = CurrentBrush();
  const REAL radius = std::max(3.0f, size / 2.0f);
  RecordUiRect((float)g_cursor.x - radius - 4, (float)g_cursor.y - radius - 4,
               radius * 2 + 8, radius * 2 + 8);
  Pen dark(Color(180, 14, 18, 26), 1.6f);
  Pen inner(g_drawing ? Color(245, 78, 141, 255) : Color(242, 255, 255, 255), 1.3f);
  g.DrawEllipse(&dark, (REAL)g_cursor.x - radius - 0.8f, (REAL)g_cursor.y - radius - 0.8f,
                radius * 2 + 1.6f, radius * 2 + 1.6f);
  g.DrawEllipse(&inner, (REAL)g_cursor.x - radius, (REAL)g_cursor.y - radius, radius * 2, radius * 2);
}

static void DrawHint(Graphics& g) {
  if (g_hasSelection || g_dragging) return;
  const std::wstring text = L"拖拽选区 · 单击自动识别 · 滚轮切换父/子层 · W 整窗 · Esc 取消";
  Font* font = UiFont(13);
  const RectF size = MeasureText(g, text, font);
  const REAL w = std::round(size.Width + 28.0f);
  const REAL h = 28.0f;
  const REAL x = std::round((g_width - w) / 2.0f);
  const REAL y = std::round((REAL)g_height - h - 54.0f);
  RecordUiRect(x, y, w, h, 8);
  RectF pill(x, y, w, h);
  FillRounded(g, pill, 14.0f, Color(214, 12, 14, 20));
  StringFormat format;
  format.SetAlignment(StringAlignmentCenter);
  format.SetLineAlignment(StringAlignmentCenter);
  SolidBrush brush(Color(235, 236, 240, 248));
  g.DrawString(text.c_str(), -1, font, pill, &format, &brush);
}

static void DrawToast(Graphics& g) {
  if (g_toast.empty() || GetTickCount64() > g_toastUntil) return;
  Font* font = UiFont(13);
  const RectF size = MeasureText(g, g_toast, font);
  const REAL w = size.Width + 22.0f;
  const REAL h = 24.0f;
  REAL x = (REAL)g_cursor.x + 18;
  REAL y = (REAL)g_cursor.y + 18;
  if (x + w > g_width - 8) x = (REAL)g_width - w - 8;
  if (y + h > g_height - 8) y = (REAL)g_height - h - 8;
  RectF pill(x, y, w, h);
  RecordUiRect(x, y, w, h, 8);
  FillRounded(g, pill, 6.0f, Color(232, 30, 32, 38));
  StringFormat format;
  format.SetAlignment(StringAlignmentCenter);
  format.SetLineAlignment(StringAlignmentCenter);
  SolidBrush brush(kWhite);
  g.DrawString(g_toast.c_str(), -1, font, pill, &format, &brush);
}

// ------------------------------------------------------------------

// ------------------------------------------------------------------

static bool g_dirtyOk = true;
static bool g_frameReady = false;
static bool g_forceFull = true;
static uint64_t g_lastOpsSig = 0;
static RECT g_lastBase{};
static bool g_lastBaseValid = false;

static void CollectBase(RECT* out, int* count) {
  if (g_hasSelection || g_dragging) {
    out[0] = g_selection;
    *count = 1;
    return;
  }
  if (g_hoverVisible) {
    out[0] = g_hoverRect;
    *count = 1;
    return;
  }
  *count = 0;
}

static void RestoreRegion(const RECT& r, const RECT* base, int baseCount) {
  const int x0 = std::max(0, (int)r.left);
  const int x1 = std::min(g_width, (int)r.right);
  const int y0 = std::max(0, (int)r.top);
  const int y1 = std::min(g_height, (int)r.bottom);
  if (x1 <= x0 || y1 <= y0) return;
  for (int y = y0; y < y1; ++y) {
    uint8_t* dstRow = g_bits + (size_t)y * g_width * 4;
    const uint8_t* dimRow = g_dim.data() + (size_t)y * g_width * 4;
    memcpy(dstRow + (size_t)x0 * 4, dimRow + (size_t)x0 * 4, (size_t)(x1 - x0) * 4);
    for (int b = 0; b < baseCount; ++b) {
      if (y < base[b].top || y >= base[b].bottom) continue;
      const int bx0 = std::max(x0, (int)base[b].left);
      const int bx1 = std::min(x1, (int)base[b].right);
      if (bx1 <= bx0) continue;
      const uint8_t* baseRow = g_base.data() + ((size_t)y * g_width + bx0) * 4;
      memcpy(dstRow + (size_t)bx0 * 4, baseRow, (size_t)(bx1 - bx0) * 4);
    }
  }
}

static uint64_t OpsSignature() {
  uint64_t h = 1469598103934665603ull;
  auto mix = [&](uint64_t v) {
    h ^= v + 0x9e3779b97f4a7c15ull;
    h *= 1099511628211ull;
  };
  mix(HashSingleOp(g_draft));
  mix(HashOpsPrefix((int)g_ops.size()));
  mix(g_textEditing ? 1u : 0u);
  mix((uint64_t)(g_editingOpIndex + 2));
  return h;
}

static void Render() {
  if (!g_bits) return;
  LARGE_INTEGER rFreq{}, rT0{}, rT1{};
  QueryPerformanceFrequency(&rFreq);
  QueryPerformanceCounter(&rT0);
  const size_t bytes = (size_t)g_width * g_height * 4;
  const uint64_t sig = OpsSignature();
  RECT base[1]{};
  int baseCount = 0;
  CollectBase(base, &baseCount);
  static bool g_lastGuides = false;
  static bool g_lastDragging = false;
  static bool g_lastDrawing = false;
  static int g_frameTick = 0;
  const bool guides = g_guideXValid || g_guideYValid;
  ++g_frameTick;
  const bool full = !g_dirtyOk || !g_frameReady || g_forceFull || sig != g_lastOpsSig ||
                    guides || g_lastGuides || g_dragging != g_lastDragging ||
                    g_drawing != g_lastDrawing || (g_frameTick % 120 == 0);
  g_lastGuides = guides;
  g_lastDragging = g_dragging;
  g_lastDrawing = g_drawing;
  if (full) {
    memcpy(g_bits, g_dim.data(), bytes);
    if (baseCount) CopyBase(base[0]);
  } else {
    for (const RECT& item : g_uiRects) RestoreRegion(item, base, baseCount);
    if (g_lastBaseValid) RestoreRegion(g_lastBase, base, baseCount);
    if (baseCount) RestoreRegion(base[0], base, baseCount);
  }
  g_uiRects.clear();
  g_frameReady = true;
  g_forceFull = false;
  g_lastOpsSig = sig;
  if (baseCount) {
    g_lastBase = base[0];
    g_lastBaseValid = true;
  } else {
    g_lastBaseValid = false;
  }

  LARGE_INTEGER sMid{};
  QueryPerformanceCounter(&sMid);

  Graphics g(g_mem);
  g.SetSmoothingMode(SmoothingModeAntiAlias);
  g.SetPixelOffsetMode(PixelOffsetModeHalf);
  g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);

  if (g_hasSelection || g_dragging) {
    g_painter = { g_bits, g_width, g_height, 0, 0, g_selection };
    DrawOps(g, 0, 0, true);
  }
  LARGE_INTEGER sOps{};
  QueryPerformanceCounter(&sOps);
  if (g_hasSelection || g_dragging) {
    DrawSelectionChrome(g);
    if (g_hasSelection && !g_dragging) {
      DrawDraftChrome(g);
      if (g_toolbarVisible) DrawOpSelection(g);
    }
    DrawSizePill(g);
    if (g_hasSelection && !g_dragging && (g_movingOp || g_resizingOp || g_rotatingOp) &&
        g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
      DrawBoxPill(g, OpBounds(g_ops[g_selectedOp]));
    }
    DrawGuides(g);
    if (g_hasSelection && !g_dragging) {
      LayoutToolbar();
      if (g_toolbarVisible) {
        const RECT card = g_cardRect;
        RecordUi({ card.left - 14, card.top - 14, card.right + 14, card.bottom + 14 });
        RecordUi({ card.left - 14, card.top - 48, card.right + 14, card.top });
      }
      DrawToolbar(g);
    }
  } else if (g_hoverVisible) {
    DrawHoverChrome(g);
  }
  LARGE_INTEGER sChrome{};
  QueryPerformanceCounter(&sChrome);
  DrawMagnifier(g);
  DrawBrushCursor(g);
  DrawHint(g);
  DrawToast(g);
  if (g_textEditing && g_editRect.right > g_editRect.left && g_editRect.bottom > g_editRect.top) {
    RecordUi({ g_editRect.left - 5, g_editRect.top - 5, g_editRect.right + 5, g_editRect.bottom + 5 });
    Pen pen(Color(210, 37, 99, 235), 1.2f);
    pen.SetDashStyle(DashStyleDash);
    g.DrawRectangle(&pen, RectF((REAL)g_editRect.left - 2.0f, (REAL)g_editRect.top - 2.0f,
                                (REAL)(g_editRect.right - g_editRect.left + 4),
                                (REAL)(g_editRect.bottom - g_editRect.top + 4)));
  }

  for (const OverlaySurface& item : g_surfaces) {
    HDC dc = GetDC(item.hwnd);
    if (!dc) continue;
    const int w = (int)(item.rect.right - item.rect.left);
    const int h = (int)(item.rect.bottom - item.rect.top);
    BitBlt(dc, 0, 0, w, h, g_mem, item.rect.left, item.rect.top, SRCCOPY);
    ReleaseDC(item.hwnd, dc);
  }
  QueryPerformanceCounter(&rT1);
  Dbg("RENDER %.2fms (base %.2f / ops %.2f / chrome %.2f / fx %.2f)",
      (rT1.QuadPart - rT0.QuadPart) * 1000.0 / (double)rFreq.QuadPart,
      (sMid.QuadPart - rT0.QuadPart) * 1000.0 / (double)rFreq.QuadPart,
      (sOps.QuadPart - sMid.QuadPart) * 1000.0 / (double)rFreq.QuadPart,
      (sChrome.QuadPart - sOps.QuadPart) * 1000.0 / (double)rFreq.QuadPart,
      (rT1.QuadPart - sChrome.QuadPart) * 1000.0 / (double)rFreq.QuadPart);
}

// ------------------------------------------------------------------

static std::wstring NormalizeNewlinesToLf(const std::wstring& s) {
  std::wstring out;
  out.reserve(s.size());
  for (size_t i = 0; i < s.size(); ++i) {
    if (s[i] == L'\r') {
      if (i + 1 < s.size() && s[i + 1] == L'\n') ++i;
      out.push_back(L'\n');
    } else {
      out.push_back(s[i]);
    }
  }
  return out;
}

static std::wstring NormalizeNewlinesToCrLf(const std::wstring& s) {
  std::wstring out;
  out.reserve(s.size() + 16);
  for (size_t i = 0; i < s.size(); ++i) {
    if (s[i] == L'\r') {
      if (i + 1 < s.size() && s[i + 1] == L'\n') ++i;
      out.append(L"\r\n");
    } else if (s[i] == L'\n') {
      out.append(L"\r\n");
    } else {
      out.push_back(s[i]);
    }
  }
  return out;
}

static void FitTextOpBox(Op& op, bool keepWidth, bool preserveTaller, const RECT* customBounds, int edge) {
  if (op.type != TOOL_TEXT || op.text.empty()) return;
  HDC measureDc = g_mem ? g_mem : g_screen;
  if (!measureDc) return;

  const std::wstring renderText = NormalizeNewlinesToLf(op.text);
  Graphics g(measureDc);
  g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
  StringFormat format(StringFormat::GenericTypographic());
  format.SetFormatFlags((format.GetFormatFlags() | StringFormatFlagsMeasureTrailingSpaces | StringFormatFlagsNoClip) &
                        ~(StringFormatFlagsNoWrap | StringFormatFlagsLineLimit));
  format.SetAlignment(StringAlignmentNear);
  format.SetLineAlignment(StringAlignmentNear);
  format.SetTrimming(StringTrimmingNone);
  Font* font = UiFont(std::max(8, op.fontSize), op.bold != 0);

  const RECT bounds = TextArea(customBounds ? *customBounds : g_selection);
  if (IsRectEmpty(&bounds)) return;
  const int minLeft = bounds.left, minTop = bounds.top;
  int maxRight = bounds.right, maxBottom = bounds.bottom;
  const RECT box = NormalizedBox(op.box);
  const bool anchorRight = edge == 1 || edge == 4 || edge == 6;
  const bool anchorBottom = edge >= 1 && edge <= 3;
  if (anchorRight) maxRight = ClampInt(box.right, minLeft + 1, maxRight);
  if (anchorBottom) maxBottom = ClampInt(box.bottom, minTop + 1, maxBottom);
  const int fullAvailW = maxRight - minLeft, fullAvailH = maxBottom - minTop;
  const int curW = ClampInt(box.right - box.left, 1, fullAvailW);
  const int curH = ClampInt(box.bottom - box.top, 1, fullAvailH);
  int left = ClampInt(box.left, minLeft, maxRight - (keepWidth ? curW : std::min(24, fullAvailW)));
  int top = ClampInt(box.top, minTop, maxBottom - 1);
  const int maxRightW = maxRight - left;

  RectF unwrapped(0, 0, 0, 0);
  g.MeasureString(renderText.c_str(), (INT)renderText.size(), font,
                  RectF(0.0f, 0.0f, 100000.0f, 100000.0f), &format, &unwrapped);

  int boxW = keepWidth
    ? std::min(curW, maxRightW)
    : ClampInt((int)std::ceil(unwrapped.Width) + 12, std::min(maxRightW, 24), maxRightW);

  auto measureWrappedH = [&](int w) -> int {
    const REAL textW = std::max(12.0f, (REAL)w - 8.0f);
    RectF wrapped(0, 0, 0, 0);
    g.MeasureString(renderText.c_str(), (INT)renderText.size(), font,
                    RectF(0.0f, 0.0f, textW, 100000.0f), &format, &wrapped);
    return std::max(op.fontSize + 8, (int)std::ceil(wrapped.Height) + 6);
  };

  int boxH = measureWrappedH(boxW);

  // If the wrapped text would overflow the bottom of the selection, try shifting upward;
  // if still too tall and room exists to the left (e.g. wide short selection), widen leftward.
  if (!keepWidth && top + boxH > maxBottom) {
    top = std::max(minTop, maxBottom - boxH);
    if (boxH > fullAvailH && boxW < fullAvailW && left > minLeft) {
      const int expandedW = ClampInt((int)std::ceil(unwrapped.Width) + 12, boxW, fullAvailW);
      if (expandedW > boxW) {
        left = std::max(minLeft, maxRight - expandedW);
        boxW = maxRight - left;
        boxH = measureWrappedH(boxW);
        top = std::max(minTop, std::min(top, maxBottom - boxH));
      }
    }
  }

  if (preserveTaller) {
    boxH = std::max(boxH, curH);
  }
  if (customBounds && boxH > fullAvailH) SetToast(L"文字超出选区高度，可缩小字号或扩大选区");
  boxH = std::min(boxH, fullAvailH);
  if (anchorRight) left = maxRight - boxW;
  top = anchorBottom ? maxBottom - boxH : std::min(top, maxBottom - boxH);
  op.box = {left, top, left + boxW, top + boxH};
}

static std::wstring ReadEditText(HWND edit) {
  const int len = GetWindowTextLengthW(edit);
  if (len <= 0) return {};
  std::wstring buf((size_t)len + 1, L'\0');
  const int got = GetWindowTextW(edit, buf.data(), len + 1);
  buf.resize((size_t)std::max(0, got));
  return buf;
}

static void DestroyEditBackground() {
  if (g_editBgBrush) { DeleteObject(g_editBgBrush); g_editBgBrush = nullptr; }
  if (g_editBgBitmap) { DeleteObject(g_editBgBitmap); g_editBgBitmap = nullptr; }
}

static void RefreshEditBackground(HWND edit) {
  RECT rc{};
  GetClientRect(edit, &rc);
  const int w = std::max(1, (int)(rc.right - rc.left));
  const int h = std::max(1, (int)(rc.bottom - rc.top));
  DestroyEditBackground();
  HDC bgDc = CreateCompatibleDC(g_mem);
  g_editBgBitmap = CreateCompatibleBitmap(g_mem, w, h);
  if (bgDc && g_editBgBitmap) {
    HGDIOBJ old = SelectObject(bgDc, g_editBgBitmap);
    if (old && old != HGDI_ERROR) {
      const BOOL copied = BitBlt(bgDc, 0, 0, w, h, g_mem, g_editRect.left, g_editRect.top, SRCCOPY);
      SelectObject(bgDc, old);
      if (copied) g_editBgBrush = CreatePatternBrush(g_editBgBitmap);
    }
  }
  if (bgDc) DeleteDC(bgDc);
  if (!g_editBgBrush) DestroyEditBackground();
}

static bool UpdateEditSize(HWND edit) {
  if (!edit || !IsWindow(edit) || g_updatingEditSize) return false;
  struct Guard {
    bool& flag;
    Guard(bool& f) : flag(f) { flag = true; }
    ~Guard() { flag = false; }
  } guard(g_updatingEditSize);

  const std::wstring text = ReadEditText(edit);
  HDC dc = GetDC(edit);
  HGDIOBJ old = dc ? SelectObject(dc, g_editFont) : nullptr;
  TEXTMETRICW tm{};
  if (dc) GetTextMetricsW(dc, &tm);
  const int lineHeight = std::max(g_editFontSize, (int)tm.tmHeight + (int)tm.tmExternalLeading);

  int maxLineW = 0;
  if (dc && !text.empty()) {
    size_t pos = 0;
    while (pos <= text.size()) {
      size_t end = text.find(L'\n', pos);
      if (end == std::wstring::npos) end = text.size();
      size_t segEnd = end;
      if (segEnd > pos && text[segEnd - 1] == L'\r') --segEnd;
      if (segEnd > pos) {
        std::wstring line;
        line.reserve(segEnd - pos);
        for (size_t i = pos; i < segEnd; ++i) {
          if (text[i] == L'\t') line.append(4, L' ');
          else line.push_back(text[i]);
        }
        SIZE sz{};
        if (GetTextExtentPoint32W(dc, line.c_str(), (int)line.size(), &sz)) {
          maxLineW = std::max(maxLineW, (int)sz.cx);
        }
      }
      if (end == text.size()) break;
      pos = end + 1;
    }
  }
  if (dc) {
    SelectObject(dc, old);
    ReleaseDC(edit, dc);
  }

  const int kPadW = 4 + 4 + std::max(14, g_editFontSize / 2);
  const int kPadY = 10;
  const RECT area = TextArea(g_editBounds);
  const int minLeft = area.left, maxRight = area.right;
  const int minTop = area.top, maxBottom = area.bottom;
  const int fullAvailW = maxRight - minLeft, maxHeight = maxBottom - minTop;
  int targetLeft = ClampInt(g_editAnchorLeft, minLeft, maxRight - g_editMinWidth);
  const int maxWidthAtAnchor = maxRight - targetLeft;
  int targetWidth = g_editFixedWidth ? g_editMinWidth :
      ClampInt(maxLineW + kPadW, g_editMinWidth, maxWidthAtAnchor);

  const RECT origRect = g_editRect;
  const int origW = std::max(1, (int)(origRect.right - origRect.left));
  const int origH = std::max(1, (int)(origRect.bottom - origRect.top));
  const OverlaySurface* surf = SurfaceFor(GetParent(edit));
  const int surfLeft = surf ? (int)surf->rect.left : 0;
  const int surfTop = surf ? (int)surf->rect.top : 0;

  int curAppliedW = origW;
  auto measureLinesAtWidth = [&](int w, int leftPos) -> int {
    if (w != curAppliedW) {
      SetWindowPos(edit, nullptr, leftPos - surfLeft, origRect.top - surfTop, w, origH,
                   SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOREDRAW);
      curAppliedW = w;
    }
    return std::max(1, (int)SendMessageW(edit, EM_GETLINECOUNT, 0, 0));
  };

  int lineCount = measureLinesAtWidth(targetWidth, targetLeft);
  int neededHeight = lineCount * lineHeight + kPadY;

  // When text exceeds the selection height and room exists to the left, widen leftward so
  // content still fits inside the screenshot bounds instead of scrolling off-screen.
  if (!g_editFixedWidth && neededHeight > maxHeight && targetWidth < fullAvailW && targetLeft > minLeft) {
    const int expandedW = ClampInt(maxLineW + kPadW, targetWidth, fullAvailW);
    if (expandedW > targetWidth) {
      targetLeft = std::max(minLeft, maxRight - expandedW);
      targetWidth = maxRight - targetLeft;
      lineCount = measureLinesAtWidth(targetWidth, targetLeft);
      neededHeight = lineCount * lineHeight + kPadY;
    }
  }

  const int targetHeight = std::min(neededHeight, maxHeight);
  const int maxTop = std::max(minTop, maxBottom - targetHeight);
  const int targetTop = ClampInt(g_editAnchorTop, minTop, maxTop);
  const RECT newRect{ targetLeft, targetTop, targetLeft + targetWidth, targetTop + targetHeight };

  const bool rectChanged = (newRect.left != origRect.left || newRect.top != origRect.top ||
                            newRect.right != origRect.right || newRect.bottom != origRect.bottom);
  if (rectChanged) {
    g_editRect = newRect;
    SetWindowPos(edit, HWND_TOP, newRect.left - surfLeft, newRect.top - surfTop,
                 targetWidth, targetHeight, SWP_NOACTIVATE | SWP_NOREDRAW);
    if (neededHeight <= maxHeight) {
      const int firstVis = (int)SendMessageW(edit, EM_GETFIRSTVISIBLELINE, 0, 0);
      if (firstVis > 0) SendMessageW(edit, EM_LINESCROLL, 0, -firstVis);
    }
    Render();
    RefreshEditBackground(edit);
    RedrawWindow(edit, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
    return true;
  }

  if (neededHeight <= maxHeight) {
    const int firstVis = (int)SendMessageW(edit, EM_GETFIRSTVISIBLELINE, 0, 0);
    if (firstVis > 0) {
      SendMessageW(edit, EM_LINESCROLL, 0, -firstVis);
      RedrawWindow(edit, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
      return true;
    }
  }
  return false;
}

static void CaptureEditText(HWND edit) {
  g_editText = NormalizeNewlinesToLf(ReadEditText(edit));
}

static void FinishTextEdit(HWND hwnd, bool canceled) {
  if (g_editDone) return;
  if (canceled) {
    g_editText.clear();
    g_editCanceled = true;
    g_editOutcome = EDIT_CANCELED;
  } else if (hwnd && IsWindow(hwnd)) {
    CaptureEditText(hwnd);
    g_editOutcome = EDIT_COMMITTED;
  }
  g_editDone = true;
  HWND parent = (hwnd && IsWindow(hwnd)) ? GetParent(hwnd) : g_overlayHwnd;
  if (hwnd && IsWindow(hwnd)) DestroyWindow(hwnd);
  if (parent && IsWindow(parent)) PostMessageW(parent, WM_NULL, 0, 0);
}

static LRESULT CALLBACK TextEditProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_ERASEBKGND) {
    return 1;
  }
  if (msg == WM_PAINT) {
    PAINTSTRUCT ps{};
    HDC hdc = BeginPaint(hwnd, &ps);
    if (hdc) {
      RECT rc{};
      GetClientRect(hwnd, &rc);
      const int cw = std::max(1, (int)(rc.right - rc.left));
      const int ch = std::max(1, (int)(rc.bottom - rc.top));
      HDC memDc = CreateCompatibleDC(hdc);
      HBITMAP memBmp = memDc ? CreateCompatibleBitmap(hdc, cw, ch) : nullptr;
      HGDIOBJ oldBmp = memBmp ? SelectObject(memDc, memBmp) : nullptr;
      bool painted = false;
      if (oldBmp && oldBmp != HGDI_ERROR) {
        FillRect(memDc, &rc, g_editBgBrush ? g_editBgBrush : GetSysColorBrush(COLOR_WINDOW));
        CallWindowProcW(g_editOldProc, hwnd, WM_PRINTCLIENT, (WPARAM)memDc, PRF_CLIENT);
        painted = BitBlt(hdc, 0, 0, cw, ch, memDc, 0, 0, SRCCOPY) != FALSE;
        SelectObject(memDc, oldBmp);
      }
      if (memBmp) DeleteObject(memBmp);
      if (memDc) DeleteDC(memDc);
      if (!painted) {
        FillRect(hdc, &rc, GetSysColorBrush(COLOR_WINDOW));
        CallWindowProcW(g_editOldProc, hwnd, WM_PRINTCLIENT, (WPARAM)hdc, PRF_CLIENT);
      }
    }
    EndPaint(hwnd, &ps);
    return 0;
  }
  if (msg == WM_IME_STARTCOMPOSITION) g_editImeComposing = true;
  if (msg == WM_IME_ENDCOMPOSITION) g_editImeComposing = false;
  if (msg == WM_KEYDOWN && !g_editImeComposing) {
    if (wp == VK_ESCAPE) {
      FinishTextEdit(hwnd, true);
      return 0;
    }
    if (wp == VK_RETURN && !(GetKeyState(VK_SHIFT) & 0x8000)) {
      FinishTextEdit(hwnd, false);
      return 0;
    }
    if (wp == 'A' && (GetKeyState(VK_CONTROL) & 0x8000) && !(GetKeyState(VK_MENU) & 0x8000)) {
      SendMessageW(hwnd, EM_SETSEL, 0, -1);
      RedrawWindow(hwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
      return 0;
    }
  }
  if (msg == WM_CHAR && !g_editImeComposing) {
    if (wp == VK_ESCAPE || wp == 1) return 0;
    if (wp == VK_RETURN && !(GetKeyState(VK_SHIFT) & 0x8000)) return 0;
  }
  if (msg == WM_PASTE) {
    std::wstring clip;
    bool gotUnicode = false;
    bool opened = false;
    for (int attempt = 0; attempt < 8; ++attempt) {
      if (OpenClipboard(hwnd)) { opened = true; break; }
      Sleep(8);
    }
    if (opened) {
      HANDLE hData = GetClipboardData(CF_UNICODETEXT);
      if (hData) {
        const wchar_t* ptr = (const wchar_t*)GlobalLock(hData);
        if (ptr) {
          clip = ptr;
          gotUnicode = true;
          GlobalUnlock(hData);
        }
      }
      CloseClipboard();
    }
    if (gotUnicode) {
      if (!clip.empty()) {
        const std::wstring crlf = NormalizeNewlinesToCrLf(clip);
        CallWindowProcW(g_editOldProc, hwnd, EM_REPLACESEL, TRUE, (LPARAM)crlf.c_str());
      }
      return 0;
    }
    const LRESULT pr = CallWindowProcW(g_editOldProc, hwnd, msg, wp, lp);
    return pr;
  }
  if (msg == WM_KILLFOCUS) {
    DWORD pid = 0;
    if (wp) GetWindowThreadProcessId((HWND)wp, &pid);
    g_editExternalFocusLoss = pid != GetCurrentProcessId();
    FinishTextEdit(hwnd, false);
    return 0;
  }
  const LRESULT result = CallWindowProcW(g_editOldProc, hwnd, msg, wp, lp);
  if (!IsWindow(hwnd)) return result;

  if (msg == EM_SETSEL || msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP ||
             msg == WM_LBUTTONDBLCLK || msg == WM_VSCROLL || msg == WM_HSCROLL ||
             msg == WM_MOUSEWHEEL || msg == EM_LINESCROLL ||
             (msg == WM_MOUSEMOVE && (wp & MK_LBUTTON))) {
    RedrawWindow(hwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
  return result;
}

static std::wstring EditTextAt(HWND owner, POINT point, const std::wstring& initial, int fontSize, COLORREF color, bool bold, int fixedWidth = 0);

static void EditTextOp(HWND hwnd, int index) {
  if (index < 0 || index >= (int)g_ops.size()) return;
  if (g_ops[index].type != TOOL_TEXT) return;
  const RECT box = NormalizedBox(g_ops[index].box);
  const std::wstring origin = g_ops[index].text;
  const int fontSize = g_ops[index].fontSize;
  const COLORREF color = g_ops[index].color;
  const int bold = g_ops[index].bold;
  const int prevTool = g_tool;
  g_tool = TOOL_TEXT;
  g_selectedOp = index;
  g_editingOpIndex = index;
  const std::wstring text = EditTextAt(hwnd, { (LONG)box.left, (LONG)box.top }, origin, fontSize, color, bold != 0,
                                       g_ops[index].manualWidth ? (box.right - box.left) : 0);
  g_editingOpIndex = -1;
  if (g_editOutcome == EDIT_COMMITTED && index < (int)g_ops.size() && text != origin) {
    PushHistory();
    if (text.find_first_not_of(L" \t\r\n") == std::wstring::npos) {
      g_ops.erase(g_ops.begin() + index);
      g_selectedOp = -1;
    } else {
      Op& op = g_ops[index];
      op.text = text;
      op.box = g_editRect;
      FitTextOpBox(op, op.manualWidth != 0, false, &g_editBounds);
    }
  }
  g_tool = prevTool;
  Render();
}

static std::wstring EditTextAt(HWND owner, POINT point, const std::wstring& initial, int fontSize, COLORREF color, bool bold, int fixedWidth) {
  g_editOutcome = EDIT_PENDING;
  g_editDone = g_editCanceled = g_editExternalFocusLoss = g_editImeComposing = false;
  g_editText.clear();
  g_editHwnd = nullptr;
  g_editFixedWidth = fixedWidth;
  g_editFontSize = fontSize;
  g_editColor = color;

  const OverlaySurface* surf = SurfaceFor(owner);
  const RECT surfRect = surf ? surf->rect : RECT{ 0, 0, g_width, g_height };
  RECT bounds = g_hasSelection ? g_selection : surfRect;
  bounds.left = std::max(bounds.left, surfRect.left);
  bounds.top = std::max(bounds.top, surfRect.top);
  bounds.right = std::min(bounds.right, surfRect.right);
  bounds.bottom = std::min(bounds.bottom, surfRect.bottom);
  if (IsRectEmpty(&bounds)) { g_editOutcome = EDIT_FAILED; return {}; }
  g_editBounds = bounds;

  HFONT font = CreateFontW(-fontSize, 0, 0, 0, bold ? FW_BOLD : FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                           OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                           DEFAULT_PITCH | FF_DONTCARE, L"Microsoft YaHei UI");
  if (!font) { g_editOutcome = EDIT_FAILED; return {}; }
  g_editFont = font;

  int lineHeight = fontSize + 4;
  if (HDC tmpDc = GetDC(owner)) {
    HGDIOBJ old = SelectObject(tmpDc, font);
    TEXTMETRICW tm{};
    if (GetTextMetricsW(tmpDc, &tm)) {
      lineHeight = std::max(fontSize, (int)tm.tmHeight + (int)tm.tmExternalLeading);
    }
    SelectObject(tmpDc, old);
    ReleaseDC(owner, tmpDc);
  }

  const RECT area = TextArea(bounds);
  const int minLeft = area.left, maxRight = area.right;
  const int minTop = area.top, maxBottom = area.bottom;
  const int availW = maxRight - minLeft;
  const int initH = std::min(lineHeight + 10, maxBottom - minTop);
  const int minW = std::min(availW, fixedWidth > 0 ? fixedWidth : std::max(96, fontSize * 5));

  g_editMinWidth = minW;
  g_editAnchorLeft = ClampInt((int)point.x, minLeft, std::max(minLeft, maxRight - minW));
  g_editAnchorTop = ClampInt((int)point.y, minTop, std::max(minTop, maxBottom - initH));
  g_editRect = { g_editAnchorLeft, g_editAnchorTop, g_editAnchorLeft + minW, g_editAnchorTop + initH };

  const int localX = (int)g_editRect.left - (int)surfRect.left;
  const int localY = (int)g_editRect.top - (int)surfRect.top;

  // Render clean canvas + dashed border into g_mem BEFORE creating the clipped child EDIT control,
  // so WS_CLIPCHILDREN keeps the child EDIT rock-steady with zero mouse-move flicker.
  g_textEditing = true;
  g_hoverVisible = false;
  Render();

  const std::wstring initialCrLf = NormalizeNewlinesToCrLf(initial);
  HWND edit = CreateWindowExW(0, L"EDIT", initialCrLf.c_str(),
                              WS_CHILD | WS_VISIBLE | ES_LEFT | ES_MULTILINE | ES_WANTRETURN | ES_AUTOVSCROLL | ES_NOHIDESEL,
                              localX, localY, g_editRect.right - g_editRect.left, g_editRect.bottom - g_editRect.top,
                              owner, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!edit) {
    g_editOutcome = EDIT_FAILED;
    g_textEditing = false;
    DeleteObject(font);
    g_editFont = nullptr;
    return {};
  }
  g_editHwnd = edit;
  SendMessageW(edit, WM_SETFONT, (WPARAM)font, TRUE);
  SendMessageW(edit, EM_SETLIMITTEXT, 65536, 0);
  SendMessageW(edit, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN, MAKELPARAM(4, 4));
  g_editOldProc = (WNDPROC)SetWindowLongPtrW(edit, GWLP_WNDPROC, (LONG_PTR)TextEditProc);
  if (!g_editOldProc) {
    g_editOutcome = EDIT_FAILED;
    DestroyWindow(edit);
    g_editHwnd = nullptr;
    g_textEditing = false;
    DeleteObject(g_editFont);
    g_editFont = nullptr;
    return {};
  }
  RefreshEditBackground(edit);
  if (!UpdateEditSize(edit)) {
    RedrawWindow(edit, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
  }
  const int initLen = GetWindowTextLengthW(edit);
  SendMessageW(edit, EM_SETSEL, (WPARAM)initLen, (LPARAM)initLen);

  SetFocus(edit);
  MSG msg{};
  while (!g_editDone && IsWindow(edit)) {
    const BOOL result = GetMessageW(&msg, nullptr, 0, 0);
    if (result <= 0) {
      if (!result) PostQuitMessage((int)msg.wParam);
      break;
    }
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  if (IsWindow(edit)) {
    g_editDone = true;
    DestroyWindow(edit);
  }
  if (g_editOutcome == EDIT_PENDING) g_editOutcome = EDIT_FAILED;
  g_editHwnd = nullptr;
  g_textEditing = false;
  DestroyEditBackground();
  if (g_editFont) { DeleteObject(g_editFont); g_editFont = nullptr; }
  if (!g_editExternalFocusLoss && owner && IsWindow(owner)) {
    SetForegroundWindow(owner);
    SetFocus(owner);
  }
  if (g_editOutcome != EDIT_COMMITTED) return {};
  return g_editText;
}

// ------------------------------------------------------------------

static void RequestAction(const char* action) {
  g_action = action;
  g_done = true;
  DestroySurfaces();
}

static void CancelCapture() {
  g_canceled = true;
  g_done = true;
  DestroySurfaces();
}

static void CopyText(const std::wstring& text) {
  if (!OpenClipboard(g_overlayHwnd)) return;
  EmptyClipboard();
  const size_t bytes = (text.size() + 1) * sizeof(wchar_t);
  HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
  if (mem) {
    void* dst = GlobalLock(mem);
    if (dst) {
      memcpy(dst, text.c_str(), bytes);
      GlobalUnlock(mem);
      SetClipboardData(CF_UNICODETEXT, mem);
    } else {
      GlobalFree(mem);
    }
  }
  CloseClipboard();
}

static void PickColorAtCursor() {
  const uint8_t* px = BasePixel(g_cursor.x, g_cursor.y);
  if (!px) return;
  wchar_t hex[16];
  swprintf_s(hex, L"#%02X%02X%02X", px[2], px[1], px[0]);
  CopyText(hex);
  SetToast(std::wstring(L"已复制 ") + hex);
}

// ------------------------------------------------------------------
static void ActivateTool(int tool);
static void ChangeTextSize(int delta) {
  Op* op = SelectedText();
  g_textSize = ClampInt((op ? op->fontSize : g_textSize) + delta, 12, 72);
  if (op && op->fontSize != g_textSize) {
    PushHistory();
    op->fontSize = g_textSize;
    FitTextOpBox(*op, op->manualWidth != 0);
  }
  SavePrefs();
}
static void ApplyStyleHit(int index) {
  if (index < 0 || index >= (int)g_styleHits.size()) return;
  const StyleHit& hit = g_styleHits[index];
  switch (hit.kind) {
    case ST_COLOR: {
      g_drawColor = (COLORREF)hit.value;
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        PushHistory();
        g_ops[g_selectedOp].color = g_drawColor;
      }
      SavePrefs();
      break;
    }
    case ST_WIDTH:
      g_drawWidth = hit.value;
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        PushHistory();
        g_ops[g_selectedOp].width = g_drawWidth;
      }
      SavePrefs();
      break;
    case ST_BLOCK:
      g_mosaicBlock = hit.value;
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
          g_ops[g_selectedOp].type == TOOL_MOSAIC) {
        PushHistory();
        g_ops[g_selectedOp].block = g_mosaicBlock;
      }
      SavePrefs();
      break;
    case ST_BRUSH: {
      const Op* px = SelectedPixelOp();
      if (px && px->shape != 2) break;
      const int st = StyleTool();
      if (st == TOOL_MOSAIC || st == TOOL_BLUR) g_regionShape = 2;
      if (st == TOOL_MOSAIC) g_mosaicBrush = hit.value;
      else if (st == TOOL_BLUR) g_blurBrush = hit.value;
      else g_eraserBrush = hit.value;
      if (px) {
        Op& op = g_ops[g_selectedOp];
        if (op.width != hit.value) {
          PushHistory();
          op.width = hit.value;
        }
      }
      SavePrefs();
      break;
    }
    case ST_STRENGTH: {
      g_blurStrength = ClampInt(hit.value, 2, 32);
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
          g_ops[g_selectedOp].type == TOOL_BLUR) {
        PushHistory();
        g_ops[g_selectedOp].block = g_blurStrength;
      }
      SavePrefs();
      break;
    }
    case ST_SHAPE: {
      // Region modes: freehand brush and rectangle
      const Op* px = SelectedPixelOp();
      const int curShape = px ? px->shape : g_regionShape;
      const int nextShape = (curShape == 0) ? 2 : 0;
      g_regionShape = nextShape;
      SetToast(g_regionShape == 0 ? L"矩形区域" : L"自由涂抹");
      if (px) {
        Op& op = g_ops[g_selectedOp];
        if (nextShape == 0 && op.shape == 2) {
          const RECT bounds = OpBounds(op);
          if (bounds.right > bounds.left && bounds.bottom > bounds.top) {
            PushHistory();
            op.shape = 0;
            op.box = bounds;
            op.points.clear();
          }
        } else if (nextShape == 2 && op.shape == 0) {
          // 矩形像素块无手绘轨迹，保持原矩形不变并切到该工具的自由涂抹模式以继续绘制
          const int toolType = op.type;
          g_pixelTool = toolType;
          ActivateTool(toolType);
        }
      }
      SavePrefs();
      break;
    }
    case ST_PIXELKIND: {
      const int st = StyleTool();
      const int target = (st == TOOL_MOSAIC) ? TOOL_BLUR : TOOL_MOSAIC;
      int keep = -1;
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
          (g_ops[g_selectedOp].type == TOOL_MOSAIC || g_ops[g_selectedOp].type == TOOL_BLUR)) {
        if (g_ops[g_selectedOp].type != target) {
          PushHistory();
          g_ops[g_selectedOp].type = target;
          g_ops[g_selectedOp].block = (target == TOOL_BLUR) ? g_blurStrength : g_mosaicBlock;
        }
        keep = g_selectedOp;
      }
      g_pixelTool = target;
      if (g_tool != TOOL_SELECT) {
        ActivateTool(target);
        g_selectedOp = keep;
      }
      SavePrefs();
      Render();
      break;
    }
    case ST_BOLD: {
      const bool onOp = g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
                        g_ops[g_selectedOp].type == TOOL_TEXT;
      g_textBold = onOp ? (g_ops[g_selectedOp].bold ? 0 : 1) : (g_textBold ? 0 : 1);
      if (onOp) {
        PushHistory();
        g_ops[g_selectedOp].bold = g_textBold;
        FitTextOpBox(g_ops[g_selectedOp], g_ops[g_selectedOp].manualWidth != 0);
      }
      SavePrefs();
      break;
    }
    case ST_FONT:
      if (hit.value == 0 || hit.value == 1) ChangeTextSize(hit.value ? 2 : -2);
      break;
    case ST_RADIUS: {
      g_penRadius = hit.value;
      const bool onOp = g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
                        (g_ops[g_selectedOp].type == TOOL_PEN || g_ops[g_selectedOp].type == TOOL_HIGHLIGHT);
      if (onOp) {
        PushHistory();
        g_ops[g_selectedOp].radius = g_penRadius;
      }
      SavePrefs();
      break;
    }
    case ST_CAPS_START:
    case ST_CAPS_END: {
      int& slot = (hit.kind == ST_CAPS_START) ? g_arrowStart : g_arrowEnd;
      slot = (slot + 1) % 3;
      const bool onOp = g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
                        g_ops[g_selectedOp].type == TOOL_ARROW;
      if (onOp) {
        PushHistory();
        if (hit.kind == ST_CAPS_START) g_ops[g_selectedOp].arrowStart = slot;
        else g_ops[g_selectedOp].arrowEnd = slot;
      }
      SetToast(hit.kind == ST_CAPS_START ? L"起点箭头" : L"终点箭头");
      SavePrefs();
      break;
    }
    case ST_OUTLINE: {
      g_textOutline = (SelectedText() ? SelectedText()->hasOutline : g_textOutline) ? 0 : 1;
      const bool onOp = g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
                        g_ops[g_selectedOp].type == TOOL_TEXT;
      if (onOp) {
        PushHistory();
        g_ops[g_selectedOp].hasOutline = g_textOutline;
        g_ops[g_selectedOp].outline = g_textOutlineColor;
      }
      SetToast(g_textOutline ? L"文字描边：已开启" : L"文字描边：已关闭");
      SavePrefs();
      break;
    }
    case ST_BG: {
      g_textBg = (SelectedText() ? SelectedText()->hasBg : g_textBg) ? 0 : 1;
      const bool onOp = g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
                        g_ops[g_selectedOp].type == TOOL_TEXT;
      if (onOp) {
        PushHistory();
        g_ops[g_selectedOp].hasBg = g_textBg;
        g_ops[g_selectedOp].bgColor = g_textBgColor;
      }
      SetToast(g_textBg ? L"文字背景框：已开启" : L"文字背景框：已关闭");
      SavePrefs();
      break;
    }
    case ST_ERASER_MODE: {
      g_eraserMode = (hit.value == 1) ? 1 : 0;
      SetToast(g_eraserMode == 0 ? L"划擦模式：点击或划过标注即可擦除" : L"框选擦除：框选区域内标注");
      SavePrefs();
      break;
    }
    case ST_CLEAR_OPS: {
      if (!g_ops.empty()) {
        ClearOps();
        SetToast(L"已清空全部标注 (Ctrl+Z 可撤销)");
      }
      break;
    }
    default:
      break;
  }
}

static void ActivateTool(int tool) {
  if (g_drawing) return;
  g_tool = tool;
  g_selectedOp = -1;
  SavePrefs();
}

static void ToolbarAction(int kind) {
  if (kind == B_SHAPE) {
    const Op* px = SelectedPixelOp();
    const int curShape = px ? px->shape : g_regionShape;
    const int nextShape = (curShape == 0) ? 2 : 0;
    g_regionShape = nextShape;
    SetToast(g_regionShape == 0 ? L"矩形区域" : L"自由涂抹");
    if (px) {
      Op& op = g_ops[g_selectedOp];
      if (nextShape == 0 && op.shape == 2) {
        const RECT bounds = OpBounds(op);
        if (bounds.right > bounds.left && bounds.bottom > bounds.top) {
          PushHistory();
          op.shape = 0;
          op.box = bounds;
          op.points.clear();
        }
      } else if (nextShape == 2 && op.shape == 0) {
        const int toolType = op.type;
        g_pixelTool = toolType;
        ActivateTool(toolType);
      }
    }
    SavePrefs();
    Render();
    return;
  }
  if (kind == B_MOSAIC) {
    // The toolbar button is always "mosaic"; the mosaic/blur switch
    // lives on the style row. Clicking the button must never land on blur.
    g_pixelTool = TOOL_MOSAIC;
    ActivateTool(TOOL_MOSAIC);
    Render();
    return;
  }
  if (kind >= B_SELECT && kind <= B_NUMBER) {
    ActivateTool(kind - B_SELECT);
    Render();
    return;
  }
  switch (kind) {
    case B_UNDO: UndoOp(); Render(); break;
    case B_REDO: RedoOp(); Render(); break;
    case B_PIN: RequestAction("pin"); break;
    case B_OCR: RequestAction("ocr"); break;
    case B_LONG: RequestAction("long"); break;
    case B_COPY: RequestAction("copy"); break;
    case B_SAVE: RequestAction("save"); break;
    case B_CLOSE: CancelCapture(); break;
    default: break;
  }
}

static void UpdateMouseUi(POINT p) {
  g_cursor = p;
  g_cursorInside = true;
}

static void HandleKey(WPARAM key);

// ------------------------------------------------------------------

// ------------------------------------------------------------------

static void ApplyCursorForPoint(POINT cp) {
  LayoutToolbar();
  if (g_toolbarVisible && PtInRect(&g_cardRect, cp)) {
    SetCursor(LoadCursor(nullptr, IDC_ARROW));
    return;
  }
  if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
    const int oh = HitOpHandle(cp, g_ops[g_selectedOp]);
    if (oh == 1 || oh == 8) { SetCursor(LoadCursor(nullptr, IDC_SIZENWSE)); return; }
    if (oh == 3 || oh == 6) { SetCursor(LoadCursor(nullptr, IDC_SIZENESW)); return; }
    if (oh == 4 || oh == 5) { SetCursor(LoadCursor(nullptr, IDC_SIZEWE)); return; }
    if (oh == 2 || oh == 7) { SetCursor(LoadCursor(nullptr, IDC_SIZENS)); return; }
    const POINT rh = RotateHandlePos(g_ops[g_selectedOp]);
    if (std::abs(cp.x - rh.x) <= 8 && std::abs(cp.y - rh.y) <= 8) {
      SetCursor(LoadCursor(nullptr, IDC_HAND));
      return;
    }
  }
  if (g_hasSelection) {
    const int h = HitSelection(cp);
    if (h == 11 || h == 14) { SetCursor(LoadCursor(nullptr, IDC_SIZENWSE)); return; }
    if (h == 12 || h == 13) { SetCursor(LoadCursor(nullptr, IDC_SIZENESW)); return; }
    if (h == 15 || h == 16) { SetCursor(LoadCursor(nullptr, IDC_SIZEWE)); return; }
    if (h == 17 || h == 18) { SetCursor(LoadCursor(nullptr, IDC_SIZENS)); return; }
    if (!h) { SetCursor(LoadCursor(nullptr, IDC_ARROW)); return; }
    // Only hide the OS cursor when DrawBrushCursor will actually draw a custom cursor.
    // Box-select mosaic/blur and box-eraser keep the crisp IDC_CROSS crosshair.
    if (g_tool == TOOL_TEXT) { SetCursor(LoadCursor(nullptr, IDC_IBEAM)); return; }
    if (ToolUsesCustomCursor() && PtInRect(&g_selection, cp)) {
      SetCursor(nullptr);
      return;
    }
    if (h == 1) {
      SetCursor(LoadCursor(nullptr, g_tool == TOOL_SELECT ? IDC_SIZEALL : IDC_CROSS));
      return;
    }
  }
  SetCursor(LoadCursor(nullptr, IDC_CROSS));
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  POINT p{ (short)LOWORD(lp), (short)HIWORD(lp) };
  p = ClientToVirtual(hwnd, p);
  switch (msg) {
    case WM_MOUSEACTIVATE:
      return MA_ACTIVATE;

    case WM_SETCURSOR: {
      POINT cp{};
      GetCursorPos(&cp);
      ScreenToClient(hwnd, &cp);
      cp = ClientToVirtual(hwnd, cp);
      ApplyCursorForPoint(cp);
      return TRUE;
    }

    case WM_TIMER: {
      if (wp == 3) {
        KillTimer(hwnd,3);
        if (!g_dragging && !g_drawing && g_hoverVisible && g_lastHoverRoot &&
            g_retries<2 && HwndUnderPoint(g_hoverCursorScreen)==g_lastHoverRoot) {
          ++g_retries;
          RequestProbe(g_hoverCursorScreen, g_lastHoverRoot, true);
        }
      }
      if (wp == 2) {
        KillTimer(hwnd, 2);
        if (g_deferredProbe && !g_dragging && !g_drawing) {
          const POINT pt = g_deferredProbePoint;
          g_deferredProbe = false;
          if (pt.x == g_hoverCursorScreen.x && pt.y == g_hoverCursorScreen.y) {
            RequestProbe(pt, g_hoverChain.count > 0 ? g_hoverChain.hwnd[0] : nullptr);
            g_lastProbePoint = pt;
            g_lastProbeTick = GetTickCount64();
            g_hasLastProbe = true;
          }
        }
      }
      return 0;
    }

    case WM_APP + 7: {
      // 异步 MSAA 探测结果到达：合并后重画悬停框/吸附参考线
      if (ApplyProbeResult()) Render();
      return 0;
    }
    case WM_APP + 8:
      ToolbarAction((int)wp);
      return 0;
    case WM_APP + 9:
      LayoutToolbar();
      for (int i = 0; i < (int)g_styleHits.size(); ++i) {
        if (g_styleHits[i].kind == (int)wp && g_styleHits[i].value == (int)lp) {
          ApplyStyleHit(i);
          Render();
          break;
        }
      }
      return 0;
    case WM_LBUTTONDOWN: {
      if (g_textEditing && g_editHwnd && IsWindow(g_editHwnd)) {
        const int button = g_toolbarVisible ? HitButton(p) : -1;
        const int style = g_toolbarVisible ? HitStyle(p) : -1;
        if (button >= 0) PostMessageW(hwnd, WM_APP + 8, g_buttonRects[button].kind, 0);
        else if (style >= 0) PostMessageW(hwnd, WM_APP + 9, g_styleHits[style].kind, g_styleHits[style].value);
        FinishTextEdit(g_editHwnd, false);
        return 0;
      }
      LayoutToolbar();
      Dbg("DOWN p=%d,%d sel=%d toolbar=%d card=%d,%d,%d,%d btn=%d style=%d",
          p.x, p.y, g_hasSelection ? 1 : 0, g_toolbarVisible ? 1 : 0,
          (int)g_cardRect.left, (int)g_cardRect.top, (int)g_cardRect.right, (int)g_cardRect.bottom,
          g_toolbarVisible ? HitButton(p) : -2, g_toolbarVisible ? HitStyle(p) : -2);
      if (g_kindMenuOpen) {
        if (PtInRect(&g_kindItems[0], p)) {
          g_pixelTool = TOOL_MOSAIC;
          g_kindMenuOpen = false;
          ActivateTool(TOOL_MOSAIC);
          Render();
          return 0;
        }
        if (PtInRect(&g_kindItems[1], p)) {
          g_pixelTool = TOOL_BLUR;
          g_kindMenuOpen = false;
          ActivateTool(TOOL_BLUR);
          Render();
          return 0;
        }
        if (PtInRect(&g_kindMenuRect, p)) return 0;
        g_kindMenuOpen = false;
        Render();
        //
      }
      if (g_toolbarVisible) {
        const int style = HitStyle(p);
        if (style >= 0 && g_styleHits[style].kind == ST_SLIDER) {
          g_sliderDrag = true;
          g_sliderPushedHistory = false;
          g_sliderRect = g_styleHits[style].rect;
          const int span = g_sliderRect.right - g_sliderRect.left - 4;
          int value = 2 + (int)std::lround((p.x - (g_sliderRect.left + 2)) * 30.0 / std::max(1, span));
          value = ClampInt(value, 2, 32);
          const int st = StyleTool();
          if (st == TOOL_BLUR) g_blurStrength = value; else g_mosaicBlock = value;
          if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
              (g_ops[g_selectedOp].type == TOOL_MOSAIC || g_ops[g_selectedOp].type == TOOL_BLUR)) {
            if (g_ops[g_selectedOp].block != value) {
              PushHistory();
              g_sliderPushedHistory = true;
              g_ops[g_selectedOp].block = value;
            }
          }
          SetCapture(hwnd);
          Render();
          return 0;
        }
        Dbg("STYLEHIT p=%d,%d style=%d card=%d,%d,%d,%d", p.x, p.y, style,
            (int)g_cardRect.left, (int)g_cardRect.top, (int)g_cardRect.right, (int)g_cardRect.bottom);
        if (style >= 0) {
          ApplyStyleHit(style);
          Dbg("STYLEAPPLY kind=%d value=%d shape=%d", (int)g_styleHits[style].kind,
              g_styleHits[style].value, g_regionShape);
          Render();
          return 0;
        }
        const int btn = HitButton(p);
        if (btn >= 0) {
          ToolbarAction(g_buttonRects[btn].kind);
          return 0;
        }
        if (PtInRect(&g_cardRect, p)) return 0;
      }

      auto beginSelection = [&]() {
        if (!g_hoverVisible || !PtInRect(&g_hoverRect,p)) UpdateHover(p);
        g_pressedHoverValid = g_hoverVisible;
        g_pressedHover = g_hoverRect;
        BuildSnapPool();
        g_hoverVisible = false;
        ClearGuides();
        g_snapLockXValid = g_snapLockYValid = false;
        if (g_hoverChain.count > 0) {
          g_dragWindow = g_hoverChain.rect[0];   // outermost window under the press
          g_dragWindowValid = true;
        } else {
          g_dragWindowValid = false;
        }
        POINT sp = SnapPoint(p, false);
        g_dragging = true;
        g_dragMode = 1;
        g_start = sp;
        SetRect(&g_selection, sp.x, sp.y, sp.x, sp.y);
        SetCapture(hwnd);
      };
      if (!g_hasSelection) { beginSelection(); return 0; }

      //
      const int selHit = HitSelection(p);
      if (selHit >= 11) {
        BuildSnapPool();
        g_dragMode = 3;
        g_snapLockXValid = g_snapLockYValid = false;
        g_resizeEdge = selHit;
        g_origSelection = g_selection;
        g_selectedOp = -1;
        SetCapture(hwnd);
        return 0;
      }

      if (SpaceDown() && selHit == 1) {
        g_dragMode = 2;
        g_origSelection = g_selection;
        g_start = p;
        SetCapture(hwnd);
        return 0;
      }

      if (g_tool == TOOL_SELECT) {
        if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
          const POINT rh = RotateHandlePos(g_ops[g_selectedOp]);
          if (std::abs(p.x - rh.x) <= 9 && std::abs(p.y - rh.y) <= 9) {
            g_opChanged = false;
            g_rotatingOp = true;
            g_origOp = g_ops[g_selectedOp];
            const RECT b = OpBounds(g_origOp);
            g_rotateStartPointer = std::atan2((double)p.y - (b.top + b.bottom) / 2.0,
                                              (double)p.x - (b.left + b.right) / 2.0);
            g_rotateStartAngle = g_origOp.angle;
            SetCapture(hwnd);
            return 0;
          }
          const int oh = HitOpHandle(p, g_ops[g_selectedOp]);
          if (oh) {
            g_opChanged = false;
            g_resizingOp = true;
            g_opResizeEdge = oh;
            g_origOp = g_ops[g_selectedOp];
            g_opOrigBounds = OpBounds(g_origOp);
            SetCapture(hwnd);
            return 0;
          }
        }
        if (selHit == 1) {
          const int op = FindOpAt(p);
          if (op >= 0) {
            g_opChanged = false;
            g_selectedOp = op;
            g_movingOp = true;
            g_opStart = p;
            g_origOp = g_ops[op];
            SetCapture(hwnd);
            Render();
            return 0;
          }
          g_selectedOp = -1;
          g_dragMode = 2;
          g_origSelection = g_selection;
          g_start = p;
          SetCapture(hwnd);
          Render();
          return 0;
        }
        return 0;
      }

      //
      if (selHit == 1) {
        if (g_tool == TOOL_TEXT) {
          ApplyCursorForPoint(p);
          UpdateMouseUi(p);
          Render();
          const std::wstring text = EditTextAt(hwnd, p, L"", g_textSize, g_drawColor, g_textBold != 0);
          if (g_editOutcome == EDIT_COMMITTED && text.find_first_not_of(L" \t\r\n") != std::wstring::npos) {
            Op op;
            op.type = TOOL_TEXT;
            op.points.push_back(p);
            op.text = text;
            op.color = g_drawColor;
            op.fontSize = g_textSize;
            op.bold = g_textBold;
            op.hasOutline = g_textOutline;
            op.outline = g_textOutlineColor;
            op.hasBg = g_textBg;
            op.bgColor = g_textBgColor;
            op.box = g_editRect;
            FitTextOpBox(op, false, false, &g_editBounds);
            PushHistory();
            g_ops.push_back(op);
            g_selectedOp = (int)g_ops.size() - 1;
            g_tool = TOOL_SELECT;
          }
          Render();
          return 0;
        }
        if (g_tool == TOOL_NUMBER) {
          Op op;
          op.type = TOOL_NUMBER;
          op.points.push_back(p);
          PushHistory();
          op.seqNum = ++g_number;
          op.color = g_drawColor;
          g_ops.push_back(op);
          Render();
          return 0;
        }
        if (g_tool == TOOL_MOSAIC || g_tool == TOOL_BLUR) {
          const int hitOp = FindOpAt(p);
          if (hitOp >= 0 && g_ops[hitOp].type == g_tool) {
            g_opChanged = false;
            g_selectedOp = hitOp;
            g_movingOp = true;
            g_opStart = p;
            g_origOp = g_ops[hitOp];
            SetCapture(hwnd);
            Render();
            return 0;
          }
        }
        if (g_tool == TOOL_ERASER && g_eraserMode == 0) {
          g_drawing = true;
          g_eraserPushedHistory = false;
          g_draft = Op();
          g_draft.type = TOOL_ERASER;
          g_draft.points.push_back(p);
          EraseStroke(p, p);
          SetCapture(hwnd);
          Render();
          return 0;
        }
        g_drawing = true;
        g_start = p;
        ResetDraftSurface();
        g_draft = Op();
        g_draft.type = g_tool;
        g_draft.color = g_drawColor;
        g_draft.alpha = (g_tool == TOOL_HIGHLIGHT) ? 120 : 255;
        const bool regionMode = (g_tool != TOOL_MOSAIC && g_tool != TOOL_BLUR) || g_regionShape != 2;
        g_draft.width = regionMode
          ? ((g_tool == TOOL_ERASER) ? g_eraserBrush : g_drawWidth)
          : ((g_tool == TOOL_BLUR) ? g_blurBrush : g_mosaicBrush);
        //
// block  /
        g_draft.block = (g_tool == TOOL_BLUR) ? g_blurStrength : g_mosaicBlock;
        g_draft.fontSize = g_textSize;
        g_draft.points.push_back(p);
        if (g_tool != TOOL_MOSAIC && g_tool != TOOL_BLUR && g_tool != TOOL_ERASER) {
          g_draft.points.push_back(p);
        }
        g_draft.shape = g_regionShape;
        g_draft.radius = g_penRadius;
        g_draft.arrowStart = g_arrowStart;
        g_draft.arrowEnd = g_arrowEnd;
        g_draft.hasOutline = g_textOutline;
        g_draft.outline = g_textOutlineColor;
        g_draft.hasBg = g_textBg;
        g_draft.bgColor = g_textBgColor;
        SetRect(&g_draft.box, p.x, p.y, p.x, p.y);
        SetCapture(hwnd);
        return 0;
      }

      return 0;
    }

    case WM_MOUSEMOVE: {
      // Do NOT repaint the overlay canvas while the child Win32 EDIT control is open;
      // otherwise moving the mouse before pressing Enter causes constant text flicker.
      if (g_textEditing) return 0;
      // Coalesce queued moves: a slow frame (large rectangle mosaic) used to let
      // hundreds of WM_MOUSEMOVE pile up, which is what felt like a 3-4s freeze.
      {
        MSG mm{};
        while (PeekMessageW(&mm, hwnd, WM_MOUSEMOVE, WM_MOUSEMOVE, PM_REMOVE)) {
          POINT np{ (short)LOWORD(mm.lParam), (short)HIWORD(mm.lParam) };
          p = ClientToVirtual(hwnd, np);
        }
      }
      UpdateMouseUi(p);
      LayoutToolbar();
      Dbg("MOVE p=%d,%d hasSel=%d dragging=%d dragMode=%d drawing=%d", p.x, p.y,
          g_hasSelection ? 1 : 0, g_dragging ? 1 : 0, g_dragMode, g_drawing ? 1 : 0);
      const int btn = HitButton(p);
      const int sty = (btn < 0 && g_toolbarVisible) ? HitStyle(p) : -1;
      if (btn != g_hoverBtn || sty != g_hoverStyle) {
        g_hoverBtn = btn;
        g_hoverStyle = sty;
        Render();
      }

      if (g_sliderDrag) {
        const int span = g_sliderRect.right - g_sliderRect.left - 4;
        int value = 2 + (int)std::lround((p.x - (g_sliderRect.left + 2)) * 30.0 / std::max(1, span));
        value = ClampInt(value, 2, 32);
        const int st = StyleTool();
        if (st == TOOL_BLUR) g_blurStrength = value; else g_mosaicBlock = value;
        if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
            (g_ops[g_selectedOp].type == TOOL_MOSAIC || g_ops[g_selectedOp].type == TOOL_BLUR)) {
          if (g_ops[g_selectedOp].block != value) {
            if (!g_sliderPushedHistory) {
              PushHistory();
              g_sliderPushedHistory = true;
            }
            g_ops[g_selectedOp].block = value;
          }
        }
        Render();
        return 0;
      }
      if (g_rotatingOp && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        const RECT b = OpBounds(g_origOp);
        const double angle = std::atan2((double)p.y - (b.top + b.bottom) / 2.0,
                                        (double)p.x - (b.left + b.right) / 2.0);
        const double deg = (angle - g_rotateStartPointer) * 180.0 / 3.14159265358979323846;
        int value = g_rotateStartAngle + (int)std::lround(deg);
        if (ShiftDown()) value = (int)(std::lround(value / 15.0) * 15);
        value = ((value % 360) + 360) % 360;
        if (!g_opChanged && value != g_origOp.angle) { PushHistory(); g_opChanged = true; }
        g_ops[g_selectedOp].angle = value;
        Render();
        return 0;
      }
      if (g_resizingOp && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        POINT sp = SnapPoint(p, true);
        Op resized = ResizeOp(g_origOp, g_opOrigBounds, g_opResizeEdge, sp);
        if (resized.type == TOOL_TEXT) {
          if (resized.box.left != g_origOp.box.left || resized.box.right != g_origOp.box.right)
            resized.manualWidth = 1;
          FitTextOpBox(resized, true, true, nullptr, g_opResizeEdge);
        }
        if (!g_opChanged && HashSingleOp(resized) != HashSingleOp(g_origOp)) {
          PushHistory();
          g_opChanged = true;
        }
        g_ops[g_selectedOp] = std::move(resized);
        Render();
        return 0;
      }
      if (g_movingOp && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        Op moved = g_origOp;
        int dx = p.x - g_opStart.x;
        int dy = p.y - g_opStart.y;
        if (ShiftDown()) {
          if (std::abs(dx) > std::abs(dy)) dy = 0; else dx = 0;
        }
        if (!g_opChanged && !dx && !dy) return 0;
        if (!AltDown()) {
          const RECT base = OpBounds(g_origOp);
          RECT target{ base.left + dx, base.top + dy, base.right + dx, base.bottom + dy };
          bool mx = false, my = false;
          int guideX = 0, guideY = 0;
          const int grab = ScaleSnap(g_snapGrabPx,SnapScale(p));
          dx += SnapRectShift((int)target.left, (int)target.right, SnapTargetsX(true), &mx, &guideX, grab);
          dy += SnapRectShift((int)target.top, (int)target.bottom, SnapTargetsY(true), &my, &guideY, grab);
          g_guideXValid = mx;
          g_guideX = guideX;
          g_guideYValid = my;
          g_guideY = guideY;
        } else {
          ClearGuides();
        }
        if (!g_opChanged && (dx || dy)) { PushHistory(); g_opChanged = true; }
        TranslateOp(moved, dx, dy);
        g_ops[g_selectedOp] = moved;
        Render();
        return 0;
      }
      if (g_drawing) {
        if (g_tool == TOOL_ERASER && g_eraserMode == 0) {
          EraseStroke(g_draft.points.back(), p);
          g_draft.points.back() = p;
          Render();
          return 0;
        }
        const bool freehand = (g_tool == TOOL_MOSAIC || g_tool == TOOL_BLUR) && g_regionShape == 2;
        if (g_tool == TOOL_PEN || g_tool == TOOL_HIGHLIGHT || freehand) {
          if (g_draft.points.empty() ||
              std::abs(p.x - g_draft.points.back().x) + std::abs(p.y - g_draft.points.back().y) >= 2) {
            g_draft.points.push_back(p);
          }
        } else {
          const POINT start = g_start;
          int dx = p.x - start.x;
          int dy = p.y - start.y;
          if (g_tool == TOOL_LINE || g_tool == TOOL_ARROW) {
            if (ShiftDown()) {
              const double angle = std::atan2((double)dy, (double)dx);
              const double snapped = std::round(angle / (3.14159265358979323846 / 4.0)) * (3.14159265358979323846 / 4.0);
              const double len = std::hypot((double)dx, (double)dy);
              dx = (int)std::lround(std::cos(snapped) * len);
              dy = (int)std::lround(std::sin(snapped) * len);
            }
            g_draft.points.resize(2);
            g_draft.points[0] = AltDown() ? POINT{start.x - dx, start.y - dy} : start;
            g_draft.points[1] = { start.x + dx, start.y + dy };
            g_draft.box = NormalizedBox({g_draft.points[0].x, g_draft.points[0].y, start.x + dx, start.y + dy});
          } else {
            if (ShiftDown()) {
              const int side = std::max(std::abs(dx), std::abs(dy));
              dx = dx < 0 ? -side : side;
              dy = dy < 0 ? -side : side;
            }
            if (AltDown()) {
              g_draft.points.resize(2);
              g_draft.points[0] = { start.x - dx, start.y - dy };
              g_draft.points[1] = { start.x + dx, start.y + dy };
            } else {
              g_draft.points.resize(2);
              g_draft.points[0] = start;
              g_draft.points[1] = { start.x + dx, start.y + dy };
            }
            RECT box{ g_draft.points[0].x, g_draft.points[0].y, g_draft.points[1].x, g_draft.points[1].y };
            g_draft.box = NormalizedBox(box);
          }
        }
        Render();
        return 0;
      }
      if (g_dragMode == 2) {
        const int dx = p.x - g_start.x;
        const int dy = p.y - g_start.y;
        const int w = (int)(g_origSelection.right - g_origSelection.left);
        const int h = (int)(g_origSelection.bottom - g_origSelection.top);
        int left = ClampInt((int)g_origSelection.left + dx, 0, std::max(0, g_width - w));
        int top = ClampInt((int)g_origSelection.top + dy, 0, std::max(0, g_height - h));
        if (!AltDown()) {
          bool mx = false, my = false;
          int guideX = 0, guideY = 0;
          const int grab = ScaleSnap(g_snapGrabPx,SnapScale(p));
          left += SnapRectShift(left, left + w, SnapTargetsX(false), &mx, &guideX, grab);
          top += SnapRectShift(top, top + h, SnapTargetsY(false), &my, &guideY, grab);
          left = ClampInt(left, 0, std::max(0, g_width - w));
          top = ClampInt(top, 0, std::max(0, g_height - h));
          g_guideXValid = mx;
          g_guideX = guideX;
          g_guideYValid = my;
          g_guideY = guideY;
        } else {
          ClearGuides();
        }
        SetRect(&g_selection, left, top, left + w, top + h);
        Render();
        return 0;
      }
      if (g_dragMode == 3) {
        int left = (int)g_origSelection.left;
        int top = (int)g_origSelection.top;
        int right = (int)g_origSelection.right;
        int bottom = (int)g_origSelection.bottom;
        POINT sp = SnapPoint(p, false);
        if (g_resizeEdge == 11 || g_resizeEdge == 13 || g_resizeEdge == 15) left = std::min(right - 8, (int)sp.x);
        if (g_resizeEdge == 12 || g_resizeEdge == 14 || g_resizeEdge == 16) right = std::max(left + 8, (int)sp.x);
        if (g_resizeEdge == 11 || g_resizeEdge == 12 || g_resizeEdge == 17) top = std::min(bottom - 8, (int)sp.y);
        if (g_resizeEdge == 13 || g_resizeEdge == 14 || g_resizeEdge == 18) bottom = std::max(top + 8, (int)sp.y);
        SelectRect({ left, top, right, bottom });
        Render();
        return 0;
      }
      if (g_dragging) {
        POINT sp = SnapPoint(p, false);
        SetRect(&g_selection, std::min(g_start.x, sp.x), std::min(g_start.y, sp.y),
                std::max(g_start.x, sp.x), std::max(g_start.y, sp.y));
        // Dragging over a window: once the selection covers most of a window (and stays
        // close to its bounds), magnetically snap to the whole window even if the drag
        // started slightly outside the window border.
        if (!AltDown() && !g_snapDisabled && g_snapEdges && g_snapWindowPx > 0) {
          auto trySnapWholeWindow = [&](RECT w) -> bool {
            w = ClipScreen(w);
            const int ww = (int)(w.right - w.left), wh = (int)(w.bottom - w.top);
            if (ww <= 48 || wh <= 48) return false;
            const int margin = ScaleSnap(28, SnapScale(p));
            if (g_selection.left < w.left - margin || g_selection.top < w.top - margin ||
                g_selection.right > w.right + margin || g_selection.bottom > w.bottom + margin) {
              return false;
            }
            const int ow = std::max(0, std::min((int)g_selection.right, (int)w.right) -
                                           std::max((int)g_selection.left, (int)w.left));
            const int oh = std::max(0, std::min((int)g_selection.bottom, (int)w.bottom) -
                                           std::max((int)g_selection.top, (int)w.top));
            if ((long long)ow * oh * 100 >= (long long)ww * wh * 62) {
              SetRect(&g_selection, w.left, w.top, w.right, w.bottom);
              g_guideXValid = g_guideYValid = false;
              g_snapHighlight = w;
              return true;
            }
            return false;
          };
          bool snappedWin = g_dragWindowValid && trySnapWholeWindow(g_dragWindow);
          if (!snappedWin) {
            for (const RECT& w : g_snapPool.rects) {
              if (trySnapWholeWindow(w)) break;
            }
          }
        }
        if ((g_tool == TOOL_MOSAIC || g_tool == TOOL_BLUR) && g_regionShape == 0) {
          g_draft.box = NormalizedBox({ g_start.x, g_start.y, sp.x, sp.y });
        }
        Dbg("MOVE drag p=%d,%d rect=%d,%d,%d,%d", p.x, p.y, (int)g_selection.left, (int)g_selection.top,
            (int)g_selection.right, (int)g_selection.bottom);
        Render();
        return 0;
      }

      ClearGuides();
      const bool prevVis = g_hoverVisible;
      const RECT prevRect = g_hoverRect;
      UpdateHover(p);
      const bool hoverChanged = (prevVis != g_hoverVisible) || !EqualRect(&prevRect, &g_hoverRect);
      const bool hasActiveToast = !g_toast.empty() && GetTickCount64() <= g_toastUntil;
      const bool needsCursorRepaint = MagnifierVisible(p) || (g_hasSelection && ToolUsesCustomCursor());
      if (hoverChanged || needsCursorRepaint || hasActiveToast) {
        Render();
      }
      return 0;
    }

    case WM_LBUTTONUP: {
      ClearGuides();
      Dbg("UP dragging=%d dragMode=%d sel=%d,%d,%d,%d hoverValid=%d drawing=%d",
          g_dragging ? 1 : 0, g_dragMode, (int)g_selection.left, (int)g_selection.top,
          (int)g_selection.right, (int)g_selection.bottom, g_pressedHoverValid ? 1 : 0, g_drawing ? 1 : 0);
      if (g_sliderDrag) {
        g_sliderDrag = false;
        g_sliderPushedHistory = false;
        ReleaseCapture();
        SavePrefs();
        Render();
        return 0;
      }
      if (g_rotatingOp) {
        g_rotatingOp = false;
        ReleaseCapture();
        Render();
        return 0;
      }
      if (g_resizingOp) {
        g_resizingOp = false;
        ReleaseCapture();
        Render();
        return 0;
      }
      if (g_movingOp) {
        g_movingOp = false;
        ReleaseCapture();
        Render();
        return 0;
      }
      if (g_drawing) {
        g_drawing = false;
        ReleaseCapture();
        if (g_draft.type == TOOL_ERASER) {
          if (g_eraserMode == 0 && !g_draft.points.empty()) EraseStroke(g_draft.points.back(), p);
          if (g_eraserMode == 1) {
            const RECT ebox = NormalizedBox(g_draft.box);
            bool changed = false;
            if (ebox.right > ebox.left && ebox.bottom > ebox.top) {
              for (int i = (int)g_ops.size() - 1; i >= 0; --i) {
                const RECT b = OpBounds(g_ops[i]);
                const bool overlap = !(b.right < ebox.left || b.left > ebox.right ||
                                       b.bottom < ebox.top || b.top > ebox.bottom);
                if (!overlap) continue;
                if (!changed) PushHistory();
                changed = true;
                g_ops.erase(g_ops.begin() + i);
                g_selectedOp = -1;
              }
            }
          }
          g_eraserPushedHistory = false;
          g_draft = Op();
          Render();
          return 0;
        }
        if (g_draft.type == TOOL_PEN || g_draft.type == TOOL_HIGHLIGHT ||
            ((g_draft.type == TOOL_MOSAIC || g_draft.type == TOOL_BLUR) && g_draft.shape == 2)) {
          if (g_draft.points.size() >= 2) {
            PushHistory();
            g_ops.push_back(g_draft);
          }
        } else if (g_draft.points.size() >= 2) {
          const int w = std::abs(g_draft.points[1].x - g_draft.points[0].x);
          const int h = std::abs(g_draft.points[1].y - g_draft.points[0].y);
          const bool linear = (g_draft.type == TOOL_LINE || g_draft.type == TOOL_ARROW);
          if (linear ? (w > 2 || h > 2) : (w > 2 && h > 2)) {
            g_draft.box = NormalizedBox({ g_draft.points[0].x, g_draft.points[0].y,
                                          g_draft.points[1].x, g_draft.points[1].y });
            PushHistory();
            g_ops.push_back(g_draft);
          }
        }
        g_draft = Op();
        Render();
        return 0;
      }
      if (g_dragMode == 2 || g_dragMode == 3) {
        g_dragMode = 0;
        RememberSelection();
        SavePrefs();
        ReleaseCapture();
        Render();
        return 0;
      }
      if (g_dragging) {
        g_dragging = false;
        g_dragMode = 0;
        g_dragWindowValid = false;
        ReleaseCapture();
        const int dragW = (int)(g_selection.right - g_selection.left);
        const int dragH = (int)(g_selection.bottom - g_selection.top);
        if (dragW <= 2 && dragH <= 2 && g_pressedHoverValid) {
          SelectRect(g_pressedHover);
        } else {
          SelectRect(g_selection);
        }
        SavePrefs();
        g_pressedHoverValid = false;
        BuildSnapPool();
        g_ops.clear();
        g_number = 0;
        g_selectedOp = -1;
        Render();
        return 0;
      }
      return 0;
    }

    case WM_LBUTTONDBLCLK: {
      if (g_hasSelection && PtInRect(&g_selection, p) && g_tool == TOOL_SELECT) {
        const int op = FindOpAt(p);
        if (op >= 0 && g_ops[op].type == TOOL_TEXT) {
          EditTextOp(hwnd, op);
          return 0;
        }
        RequestAction("copy");
      }
      return 0;
    }

    case WM_MOUSEWHEEL: {
      const int delta = GET_WHEEL_DELTA_WPARAM(wp);
      if (!g_hasSelection) {
        // Only cycle candidate elements before committing a selection.
        if (!g_hoverVisible || g_hoverChain.count <= 1) return 0;
        if (delta > 0) g_hoverPick = std::min(g_hoverChain.count - 1, g_hoverPick + 1);
        else g_hoverPick = std::max(0, g_hoverPick - 1);
        g_hoverRect = g_hoverChain.rect[g_hoverChain.count-1-g_hoverPick];
        g_hoverVisible = true;
        BuildSnapPool();
        Render();
        return 0;
      }
      if (!CtrlDown()) return 0;
      const int step = delta > 0 ? 1 : -1;
      if (SelectedText()) {
        ChangeTextSize(step * 2);
        SetToast(L"字号 " + std::to_wstring(g_textSize));
        Render();
        return 0;
      }
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() && g_ops[g_selectedOp].type == TOOL_NUMBER) return 0;
      if (const Op* px = SelectedPixelOp()) {
        if (px->shape != 2) return 0;
      }
      const int st = StyleTool();
      Op* selOp = (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) ? &g_ops[g_selectedOp] : nullptr;
      std::wstring label = L"粗细";
      int value = g_drawWidth;
      if (st == TOOL_TEXT) {
        g_textSize = ClampInt(g_textSize + step * 2, 12, 72);
        value = g_textSize;
        label = L"字号";
      } else if (st == TOOL_MOSAIC) {
        const int base = (selOp && selOp->width > 0) ? selOp->width : g_mosaicBrush;
        g_mosaicBrush = ClampInt(base + step * 4, 4, 96);
        value = g_mosaicBrush;
        label = L"马赛克";
      } else if (st == TOOL_BLUR) {
        const int base = (selOp && selOp->width > 0) ? selOp->width : g_blurBrush;
        g_blurBrush = ClampInt(base + step * 4, 4, 96);
        value = g_blurBrush;
        label = L"模糊";
      } else if (st == TOOL_ERASER) {
        g_eraserBrush = ClampInt(g_eraserBrush + step * 4, 4, 96);
        value = g_eraserBrush;
        label = L"橡皮擦";
      } else {
        const int base = (selOp && selOp->width > 0) ? selOp->width : g_drawWidth;
        g_drawWidth = ClampInt(base + step, 1, 16);
        value = g_drawWidth;
      }
      if (selOp) {
        if (selOp->width != value) {
          PushHistory();
          selOp->width = value;
        }
      }
      SavePrefs();
      SetToast(label + L" " + std::to_wstring(value));
      Render();
      return 0;
    }

    case WM_RBUTTONUP:
      if (g_textEditing && g_editHwnd && IsWindow(g_editHwnd)) {
        FinishTextEdit(g_editHwnd, false);
        return 0;
      }
      if (g_drawing) {
        g_drawing = false;
        g_draft = Op();
        ReleaseCapture();
        Render();
        return 0;
      }
      if (g_selectedOp >= 0) {
        g_selectedOp = -1;
        Render();
        return 0;
      }
      CancelCapture();
      return 0;

    case WM_KEYDOWN:
      HandleKey(wp);
      return 0;

    case WM_COMMAND: {
      if (g_textEditing && g_editHwnd && (HWND)lp == g_editHwnd) {
        const WORD code = HIWORD(wp);
        if (code == EN_CHANGE) {
          if (!UpdateEditSize(g_editHwnd)) {
            RedrawWindow(g_editHwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
          }
        }
      }
      return 0;
    }

    case WM_CTLCOLOREDIT: {
      HDC dc = (HDC)wp;
      SetBkMode(dc, TRANSPARENT);
      SetTextColor(dc, g_editColor);
      if (g_editBgBrush) {
        SetBrushOrgEx(dc, 0, 0, nullptr);
        return (LRESULT)g_editBgBrush;
      }
      return (LRESULT)GetStockObject(HOLLOW_BRUSH);
    }

    case WM_ERASEBKGND:
      return 1;

    case WM_PAINT: {
      PAINTSTRUCT ps{};
      HDC dc = BeginPaint(hwnd, &ps);
      const OverlaySurface* surface = SurfaceFor(hwnd);
      if (dc && surface) {
        const int w = (int)(surface->rect.right - surface->rect.left);
        const int h = (int)(surface->rect.bottom - surface->rect.top);
        BitBlt(dc, 0, 0, w, h, g_mem, surface->rect.left, surface->rect.top, SRCCOPY);
      }
      EndPaint(hwnd, &ps);
      return 0;
    }

    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;

    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

static void HandleKey(WPARAM key) {
  if (g_drawing && !CtrlDown() && key >= 'A' && key <= 'Z') return;
  const bool ctrl = CtrlDown();
  const bool shift = ShiftDown();

  //  Ctrl
  // Tool keys are stored lowercase in the prefs; WM_KEYDOWN delivers the
  // uppercase VK for letters, so compare case-insensitively (this is why
  // "press M to switch to mosaic" silently did nothing before).
  if (!ctrl) {
    for (int i = 0; i < TOOL_COUNT; ++i) {
      const wchar_t k = g_toolKeys[i];
      if (!k) continue;
      if (key == (WPARAM)towupper(k)) {
        ActivateTool(i);
        Render();
        return;
      }
    }
  }

  switch (key) {
    case VK_ESCAPE:
      if (g_drawing) {
        g_drawing = false;
        g_draft = Op();
        ReleaseCapture();
        Render();
        return;
      }
      if (g_selectedOp >= 0) {
        g_selectedOp = -1;
        Render();
        return;
      }
      CancelCapture();
      return;
    case VK_RETURN:
      if (g_hasSelection) { RequestAction("copy"); return; }
      break;
    case VK_TAB:
      g_showToolbar = !g_showToolbar;
      Render();
      return;
    case VK_F3:
      if (g_hasSelection) { RequestAction("pin"); return; }
      break;
    case VK_DELETE:
      if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        PushHistory();
        g_ops.erase(g_ops.begin() + g_selectedOp);
        g_selectedOp = -1;
        Render();
      }
      return;
    case 'Z':
      if (ctrl) {
        if (shift) ClearOps(); else UndoOp();
        Render();
        return;
      }
      break;
    case 'Y':
      if (ctrl) { RedoOp(); Render(); return; }
      break;
    case 'C':
      if (ctrl) {
        if (shift && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
          g_opClipboard = g_ops[g_selectedOp];
          g_hasOpClipboard = true;
          return;
        }
        if (g_hasSelection) { RequestAction("copy"); return; }
      }
      PickColorAtCursor();
      Render();
      return;
    case 'V':
      if (ctrl && g_hasOpClipboard) {
        PushHistory();
        Op copy = g_opClipboard;
        TranslateOp(copy, 12, 12);
        g_ops.push_back(copy);
        g_selectedOp = (int)g_ops.size() - 1;
        Render();
        return;
      }
      break;
    case VK_OEM_4:    // [
    case VK_OEM_6: {  // ]
      if (!g_hasSelection) return;
      if (g_tool != TOOL_MOSAIC && g_tool != TOOL_BLUR) return;
      {
        const int step = (key == VK_OEM_6) ? 1 : -1;
        wchar_t tip[64];
        if (g_tool == TOOL_MOSAIC) {
          g_mosaicBlock = ClampInt(g_mosaicBlock + step, 2, 32);
          swprintf_s(tip, L"马赛克 %dpx", g_mosaicBlock);
          if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
              g_ops[g_selectedOp].type == TOOL_MOSAIC) {
            PushHistory();
            g_ops[g_selectedOp].block = g_mosaicBlock;
          }
        } else {
          g_blurStrength = ClampInt(g_blurStrength + step * 2, 2, 32);
          swprintf_s(tip, L"模糊 %dpx", g_blurStrength);
          if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() &&
              g_ops[g_selectedOp].type == TOOL_BLUR) {
            PushHistory();
            g_ops[g_selectedOp].block = g_blurStrength;
          }
        }
        SetToast(tip);
        SavePrefs();
        Render();
      }
      return;
    }
    case 'W':
      if (!ctrl && g_hoverVisible && g_hoverChain.count > 0 && !g_hasSelection) {
        g_hoverPick = g_hoverChain.count - 1;
        g_hoverRect = g_hoverChain.rect[0];
        BuildSnapPool();
        SetToast(L"已锁定整个窗口（单击确认）");
        Render();
        return;
      }
      break;
    case 'G':
      if (!ctrl && g_hasSelection) { RequestAction("long"); return; }
      break;
    case 'D':
      if (ctrl && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        PushHistory();
        Op copy = g_ops[g_selectedOp];
        TranslateOp(copy, 12, 12);
        g_ops.push_back(copy);
        g_selectedOp = (int)g_ops.size() - 1;
        Render();
        return;
      }
      break;
    case 'S':
      if (ctrl && g_hasSelection) { RequestAction("save"); return; }
      break;
    case 'O':
      if (ctrl && g_hasSelection) { RequestAction("ocr"); return; }
      break;
    case 'R':
      if (ctrl && g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size()) {
        PushHistory();
        g_ops[g_selectedOp].angle = (g_ops[g_selectedOp].angle + 90) % 360;
        Render();
        return;
      }
      break;
    case 'A':
      if (ctrl) { SelectRect({ 0, 0, g_width, g_height }); Render(); return; }
      break;
    case 'M':
      if (ctrl) {
        g_kindMenuOpen = !g_kindMenuOpen;
        Render();
        return;
      }
      break;
    case VK_LEFT:
    case VK_RIGHT:
    case VK_UP:
    case VK_DOWN: {
      if (!g_hasSelection) return;
      const int step = shift ? 10 : 1;
      int dx = 0, dy = 0;
      if (key == VK_LEFT) dx = -step;
      if (key == VK_RIGHT) dx = step;
      if (key == VK_UP) dy = -step;
      if (key == VK_DOWN) dy = step;
      if (ctrl) {
        RECT r = g_selection;
        if (key == VK_LEFT) r.right = (LONG)std::max((int)r.left + 8, (int)r.right - step);
        if (key == VK_RIGHT) r.right = (LONG)std::min(g_width, (int)r.right + step);
        if (key == VK_UP) r.bottom = (LONG)std::max((int)r.top + 8, (int)r.bottom - step);
        if (key == VK_DOWN) r.bottom = (LONG)std::min(g_height, (int)r.bottom + step);
        SelectRect(r);
      } else if (g_selectedOp >= 0 && g_selectedOp < (int)g_ops.size() && g_tool == TOOL_SELECT) {
        PushHistory();
        TranslateOp(g_ops[g_selectedOp], dx, dy);
      } else {
        RECT r = g_selection;
        const int w = (int)(r.right - r.left);
        const int h = (int)(r.bottom - r.top);
        r.left = ClampInt((int)r.left + dx, 0, g_width - w);
        r.top = ClampInt((int)r.top + dy, 0, g_height - h);
        r.right = r.left + w;
        r.bottom = r.top + h;
        SelectRect(r);
      }
      SavePrefs();
      Render();
      return;
    }
    default:
      break;
  }
  Render();
}

// ------------------------------------------------------------------

static DWORD SaveBmp(const fs::path& path, const uint8_t* pixels, int width, int height, int stride) {
  BITMAPFILEHEADER file{};
  BITMAPINFOHEADER info{};
  file.bfType = 0x4D42;
  file.bfOffBits = sizeof(file) + sizeof(info);
  file.bfSize = file.bfOffBits + (DWORD)stride * height;
  info.biSize = sizeof(info);
  info.biWidth = width;
  info.biHeight = -height;
  info.biPlanes = 1;
  info.biBitCount = 32;
  info.biCompression = BI_RGB;
  info.biSizeImage = (DWORD)stride * height;
  HANDLE output = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (output == INVALID_HANDLE_VALUE) return GetLastError();
  DWORD error = ERROR_SUCCESS;
  auto write = [&](const void* data, DWORD size) {
    if (error) return;
    DWORD written = 0;
    if (!WriteFile(output, data, size, &written, nullptr)) error = GetLastError();
    else if (written != size) error = ERROR_WRITE_FAULT;
  };
  write(&file, sizeof(file));
  write(&info, sizeof(info));
  for (int y = 0; y < height && !error; ++y) write(pixels + (size_t)y * stride, stride);
  if (!CloseHandle(output) && !error) error = GetLastError();
  return error;
}

static bool ExportCrop(fs::path& path, int width, int height, int left, int top) {
  if (width <= 0 || height <= 0 || left < 0 || top < 0 ||
      left > g_width - width || top > g_height - height) return false;
  std::vector<uint8_t> crop((size_t)width * height * 4);
  for (int y = 0; y < height; ++y) {
    memcpy(crop.data() + (size_t)y * width * 4,
           g_base.data() + ((size_t)(top + y) * g_width + left) * 4, (size_t)width * 4);
  }

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = width;
  bmi.bmiHeader.biHeight = -height;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* cropBits = nullptr;
  HBITMAP cropBitmap = CreateDIBSection(g_screen, &bmi, DIB_RGB_COLORS, &cropBits, nullptr, 0);
  if (!cropBitmap || !cropBits) { if (cropBitmap) DeleteObject(cropBitmap); return false; }
  memcpy(cropBits, crop.data(), crop.size());
  //  alpha GDI+
  {
    uint8_t* pre = (uint8_t*)cropBits;
    for (size_t i = 3; i < crop.size(); i += 4) pre[i] = 255;
  }

  HDC cropDc = CreateCompatibleDC(g_screen);
  if (!cropDc) { DeleteObject(cropBitmap); return false; }
  HGDIOBJ old = SelectObject(cropDc, cropBitmap);
  if (!old || old == HGDI_ERROR) { DeleteDC(cropDc); DeleteObject(cropBitmap); return false; }
  bool rendered = false;
  {
    Graphics g(cropDc);
    if (g.GetLastStatus() == Ok) {
      g.SetSmoothingMode(SmoothingModeAntiAlias);
      g.SetPixelOffsetMode(PixelOffsetModeHalf);
      g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
      g_painter = { (uint8_t*)cropBits, width, height, left, top, { left, top, left + width, top + height } };
      GraphicsState st = g.Save();
      g.TranslateTransform((REAL)-left, (REAL)-top);
      g.SetClip(RectF((REAL)left, (REAL)top, (REAL)width, (REAL)height));
      for (const Op& op : g_ops) DrawOp(g, op);
      g.ResetClip();
      g.Restore(st);
      g.Flush(FlushIntentionSync);
      rendered = g.GetLastStatus() == Ok;
    }
  }
  SelectObject(cropDc, old);
  DeleteDC(cropDc);
  if (!rendered) { DeleteObject(cropBitmap); return false; }
  uint8_t* out = (uint8_t*)cropBits;
  for (size_t i = 3; i < crop.size(); i += 4) out[i] = 255;

  DWORD error = SaveBmp(path, out, width, height, width * 4);
  if (error == ERROR_ACCESS_DENIED) {
    // Low-integrity installations cannot write to the regular temp folder.
    PWSTR low = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppDataLow,0,nullptr,&low))) {
      fs::path dir = fs::path(low) / L"QiDian" / L"Temp";
      CoTaskMemFree(low);
      std::error_code ec;
      fs::create_directories(dir,ec);
      if (!ec) {
        path = dir / path.filename();
        error = SaveBmp(path, out, width, height, width * 4);
      } else error = ec.value();
    }
  }
  if (error) fprintf(stderr, "Cannot save capture (win32=%lu)\n", error);
  DeleteObject(cropBitmap);
  return error == ERROR_SUCCESS;
}

// ------------------------------------------------------------------ main

//  AttachThreadInput
static void ForceForeground(HWND hwnd) {
  const HWND foreground = GetForegroundWindow();
  const DWORD foregroundThread = foreground ? GetWindowThreadProcessId(foreground, nullptr) : 0;
  const DWORD currentThread = GetCurrentThreadId();
  const bool attached = foregroundThread && foregroundThread != currentThread &&
                        AttachThreadInput(currentThread, foregroundThread, TRUE);
  BringWindowToTop(hwnd);
  SetForegroundWindow(hwnd);
  SetActiveWindow(hwnd);
  SetFocus(hwnd);
  if (attached) AttachThreadInput(currentThread, foregroundThread, FALSE);
}

static void PrintRect(RECT r) { printf("[%ld,%ld,%ld,%ld]", r.left, r.top, r.right, r.bottom); }
static void PrintRects(const RECT* r, int count) {
  printf(",\"rects\":[");
  for (int i = 0; i < count; ++i) {
    if (i) putchar(',');
    PrintRect(r[i]);
  }
  puts("]}");
}
static int TestProbe(POINT pt) {
  ProbeSession session;
  auto start = GetTickCount64();
  HWND root = HwndUnderPoint(pt);
  RECT r{};
  wchar_t cls[256]{};
  if (root) {
    GetVisibleWindowRect(root, &r);
    GetClassNameW(root, cls, 256);
  }
  auto res = Probe(session.api, {pt, root, true, 1});

  printf("{\"ok\":%s,\"x\":%ld,\"y\":%ld,\"rootClass\":\"%s\",\"visibleRect\":", res.valid ? "true" : "false",
         pt.x, pt.y, JsonEscape(Utf8(cls)).c_str());
  PrintRect(r);
  printf(",\"engine\":\"%s\",\"probeMs\":%llu,\"count\":%d", res.engine, GetTickCount64() - start, res.count);
  PrintRects(res.rects, res.count);
  return res.valid ? 0 : 1;
}

int wmain(int argc, wchar_t** argv) {
  EnableBestDpiAwareness();
  g_monitor.left = GetSystemMetrics(SM_XVIRTUALSCREEN);
  g_monitor.top = GetSystemMetrics(SM_YVIRTUALSCREEN);
  g_width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  g_height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  g_monitor.right = g_monitor.left + g_width;
  g_monitor.bottom = g_monitor.top + g_height;
  if (g_width <= 0 || g_height <= 0) return 1;
  if (argc > 1 && !wcscmp(argv[1], L"--probe-test")) {
    POINT pt{};
    if (argc != 3 || swscanf_s(argv[2], L"%ld,%ld", &pt.x, &pt.y) != 2) {
      puts("{\"ok\":false}");
      return 1;
    }
    return TestProbe(pt);
  }
  if (argc > 1 && !wcscmp(argv[1], L"--snap-test")) {
    g_checkSnap = true;
    BuildSnapPool();
    printf("{\"ok\":%s,\"monitor\":", g_snapCloaked ? "false" : "true");
    PrintRect(g_monitor);
    printf(",\"rectCount\":%zu,\"cloakedCount\":%d,\"filteredCloaked\":%d,\"xsCount\":%zu,\"ysCount\":%zu", g_snapPool.rects.size(),
           g_snapCloaked, g_filteredCloaked, g_snapPool.xs.size(), g_snapPool.ys.size());
    PrintRects(g_snapPool.rects.data(), (int)g_snapPool.rects.size());
    return g_snapCloaked ? 1 : 0;
  }

  bool selftest = false;
  bool warm = false;
  bool cliFull = false;
  bool cliLast = false;
  RECT cliArea{ 0, 0, 0, 0 };
  bool cliHasArea = false;
  std::wstring cliTool;
  wchar_t dirty[8]{};
  if (GetEnvironmentVariableW(L"QIDIAN_DIRTY",dirty,8) && dirty[0]==L'0') g_dirtyOk=false;
  for (int i = 1; i < argc; ++i) {
    const wchar_t* a = argv[i];
    if (wcscmp(a, L"--selftest") == 0) selftest = true;
    else if (wcscmp(a, L"--warm") == 0) warm = true;
    else if (wcscmp(a, L"--full") == 0) cliFull = true;
    else if (wcscmp(a, L"--last") == 0) cliLast = true;
    else if (wcscmp(a, L"--no-snap") == 0) g_snapDisabled = true;
    else if (wcscmp(a, L"--shadow") == 0) g_pinShadow = true;
    else if (wcscmp(a, L"--no-shadow") == 0) g_pinShadow = false;
    else if (wcscmp(a, L"--clipboard") == 0) g_cliOutput = "copy";
    else if (wcscmp(a, L"--delay") == 0 && i + 1 < argc) g_cliDelayMs = _wtoi(argv[++i]);
    else if (wcscmp(a, L"--output") == 0 && i + 1 < argc) {
      char out[32]{};
      WideCharToMultiByte(CP_UTF8, 0, argv[++i], -1, out, 31, nullptr, nullptr);
      g_cliOutput = out;
    } else if (wcscmp(a, L"--tool") == 0 && i + 1 < argc) {
      cliTool = argv[++i];
    } else if (wcscmp(a, L"--area") == 0 && i + 1 < argc) {
      int l = 0, t = 0, w = 0, h = 0;
      if (swscanf_s(argv[++i], L"%d,%d,%d,%d", &l, &t, &w, &h) == 4 && w > 0 && h > 0) {
        cliArea = { l, t, l + w, t + h };
        cliHasArea = true;
      }
    }
  }

  {
    wchar_t flag[8]{};
    if (GetEnvironmentVariableW(L"QIDIAN_OVERLAY_DEBUG", flag, 8) > 0) {
      wchar_t tempPath[MAX_PATH]{};
      GetTempPathW(MAX_PATH, tempPath);
      std::wstring logFile = std::wstring(tempPath) + L"qidian-overlay-debug.log";
      g_debugLog = _wfsopen(logFile.c_str(), L"w", _SH_DENYNO);
    }
  }

  GdiplusStartupInput gdiInput;
  ULONG_PTR gdiToken = 0;
  GdiplusStartup(&gdiToken, &gdiInput, nullptr);
  g_fontFamily = new FontFamily(L"Microsoft YaHei UI");
  if (!g_fontFamily->IsAvailable()) {
    delete g_fontFamily;
    g_fontFamily = new FontFamily(L"Microsoft YaHei");
  }

  LoadPrefs();
  if (!cliTool.empty()) {
    if (cliTool == L"mosaic") g_tool = TOOL_MOSAIC;
    else if (cliTool == L"blur") g_tool = TOOL_BLUR;
    else if (cliTool == L"pen") g_tool = TOOL_PEN;
    else if (cliTool == L"eraser") g_tool = TOOL_ERASER;
    else if (cliTool == L"rect") g_tool = TOOL_RECT;
    else if (cliTool == L"select") g_tool = TOOL_SELECT;
  }

  if (g_cliDelayMs > 0 && !selftest && !warm) Sleep((DWORD)g_cliDelayMs);
  auto shutdown = [&]() {
    for (auto& item : g_fontCache) delete item.font;
    g_fontCache.clear();
    delete g_fontFamily;
    for (auto* bmp : g_iconBitmaps) delete bmp;
    DestroyToolbarCache();
    DestroyEditBackground();
    if (g_cacheDc) DeleteDC(g_cacheDc);
    if (g_cacheBmp) DeleteObject(g_cacheBmp);
    if (g_draftDc) DeleteDC(g_draftDc);
    if (g_draftBmp) DeleteObject(g_draftBmp);
    if (g_srcDc) DeleteDC(g_srcDc);
    if (g_srcBitmap) DeleteObject(g_srcBitmap);
    if (g_mem) DeleteDC(g_mem);
    if (g_bitmap) DeleteObject(g_bitmap);
    if (g_screen) ReleaseDC(nullptr, g_screen);
    GdiplusShutdown(gdiToken);
  };
  if (!CaptureScreen()) {
    shutdown();
    puts("{\"ok\":false,\"error\":\"capture failed\"}");
    return 1;
  }

  //
  POINT cursorPoint{};
  GetCursorPos(&cursorPoint);

  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.style = CS_DBLCLKS;
  wc.lpfnWndProc = WndProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.hCursor = LoadCursor(nullptr, IDC_CROSS);
  wc.lpszClassName = g_className.c_str();
  RegisterClassExW(&wc);

  struct MonitorCreate {
    static BOOL CALLBACK Proc(HMONITOR monitor, HDC, LPRECT, LPARAM) {
      MONITORINFO mi{};
      mi.cbSize = sizeof(mi);
      if (!GetMonitorInfoW(monitor, &mi)) return TRUE;
      OverlaySurface surface;
      surface.rect.left = (LONG)mi.rcMonitor.left - (LONG)g_monitor.left;
      surface.rect.top = (LONG)mi.rcMonitor.top - (LONG)g_monitor.top;
      surface.rect.right = (LONG)mi.rcMonitor.right - (LONG)g_monitor.left;
      surface.rect.bottom = (LONG)mi.rcMonitor.bottom - (LONG)g_monitor.top;
      const int w = (int)(surface.rect.right - surface.rect.left);
      const int h = (int)(surface.rect.bottom - surface.rect.top);
      if (w <= 0 || h <= 0) return TRUE;
      surface.hwnd = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, g_className.c_str(), L"QiDian Capture",
                                     WS_POPUP | WS_CLIPCHILDREN, mi.rcMonitor.left, mi.rcMonitor.top, w, h,
                                     nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
      if (surface.hwnd) g_surfaces.push_back(surface);
      return TRUE;
    }
  };
  EnumDisplayMonitors(nullptr, nullptr, MonitorCreate::Proc, 0);
  if (g_surfaces.empty()) { shutdown(); return 1; }
  g_overlayHwnd = g_surfaces.front().hwnd;
  g_probeWnd.store(g_overlayHwnd);

  g_cursor = { cursorPoint.x - (int)g_monitor.left, cursorPoint.y - (int)g_monitor.top };
  g_cursorInside = true;
  if (!selftest && !warm && g_cliOutput.empty()) UpdateHover(g_cursor);
  LayoutToolbar();

  // CLI starting selection: --area / --full / --last
  if (!selftest && !warm) {
    RECT initial{};
    bool hasInitial = false;
    if (cliHasArea) {
      initial = { (LONG)(cliArea.left - g_monitor.left), (LONG)(cliArea.top - g_monitor.top),
                  (LONG)(cliArea.right - g_monitor.left), (LONG)(cliArea.bottom - g_monitor.top) };
      hasInitial = true;
    } else if (cliFull) {
      initial = { 0, 0, (LONG)g_width, (LONG)g_height };
      hasInitial = true;
    } else if (cliLast && g_hasLastSel) {
      initial = g_lastSel;
      hasInitial = true;
    }
    if (hasInitial) {
      SelectRect(initial);
      g_hoverVisible = false;
      BuildSnapPool();
      LayoutToolbar();
    }

  }

  //  IME
  for (const OverlaySurface& item : g_surfaces) ImmAssociateContext(item.hwnd, nullptr);

  // 先把首帧画进内存位图，再显示窗口：避免冷启动时先亮出空白/未就绪的覆盖层，
  // 也让用户在窗口出现后的第一下拖动不会丢失起点。
  Render();
  if (!selftest && !warm) {
    SetTimer(g_overlayHwnd, 1, 120, nullptr);
    for (const OverlaySurface& item : g_surfaces) ShowWindow(item.hwnd, SW_SHOW);
    //
    HWND focus = g_overlayHwnd;
    POINT cursor{};
    if (GetCursorPos(&cursor)) {
      for (const OverlaySurface& item : g_surfaces) {
        RECT screen{ (LONG)(item.rect.left + g_monitor.left), (LONG)(item.rect.top + g_monitor.top),
                     (LONG)(item.rect.right + g_monitor.left), (LONG)(item.rect.bottom + g_monitor.top) };
        if (PtInRect(&screen, cursor)) { focus = item.hwnd; break; }
      }
    }
    ForceForeground(focus);
    RepaintAll();
  }

  // --output / --clipboard: act immediately once the selection is ready
  if (!g_cliOutput.empty() && !selftest && !warm) {
    if (g_hasSelection) RequestAction(g_cliOutput.c_str());
    else CancelCapture();
  }


  //
//  JSON
  if (selftest) {
    // /
    for (int y = 0; y < g_height; ++y) {
      for (int x = 0; x < g_width; ++x) {
        uint8_t* px = g_base.data() + ((size_t)y * g_width + x) * 4;
        const uint8_t v = ((x / 24) + (y / 24)) % 2 ? 200 : 70;
        px[0] = (uint8_t)(v - 20);
        px[1] = v;
        px[2] = (uint8_t)(v + 20);
        px[3] = 255;
      }
    }
    const int w = std::max(64, std::min(420, g_width - 40));
    const int h = std::max(64, std::min(260, g_height - 40));
    SelectRect({ 20, 20, 20 + w, 20 + h });
    Op rect;
    rect.type = TOOL_RECT;
    rect.box = { 30, 30, 60, 60 };
    rect.color = g_drawColor;
    g_ops.push_back(rect);
    Op text;
    text.type = TOOL_TEXT;
    text.text = L"selftest";
    text.fontSize = 18;
    text.box = { 80, 40, 220, 80 };
    g_ops.push_back(text);
    Op mos;
    mos.type = TOOL_MOSAIC;
    mos.shape = 2;
    mos.width = 26;
    mos.block = 4;
    for (int i = 0; i <= 20; ++i) mos.points.push_back({ 40 + i * 12, 120 + i * 3 });
    g_ops.push_back(mos);
    Op blur;
    blur.type = TOOL_BLUR;
    blur.shape = 2;
    blur.width = 30;
    blur.block = 12;
    for (int i = 0; i <= 20; ++i) blur.points.push_back({ 40 + i * 12, 190 + i * 2 });
    g_ops.push_back(blur);
    // Cover off-screen selection, text bounds, hit testing and history without desktop input.
    const RECT clipped = ClipScreen({-100, -100, g_width + 100, g_height + 100});
    bool checks = clipped.left == 0 && clipped.top == 0 &&
                  clipped.right == g_width && clipped.bottom == g_height;
    const auto sig = OpsSignature();
    ++g_ops.back().points[1].x;
    checks = checks && sig != OpsSignature();
    --g_ops.back().points[1].x;
    Op sample = text;
    sample.angle = 90;
    checks = checks && HitOp(sample, {150, 110}) && !HitOp(sample, {200, 60});
    sample.manualWidth = 1;
    const RECT limit{90, 45, 160, 105};
    FitTextOpBox(sample, true, true, &limit);
    checks = checks && sample.box.left >= limit.left && sample.box.top >= limit.top &&
             sample.box.right <= limit.right && sample.box.bottom <= limit.bottom &&
             !IsRectEmpty(&sample.box);
    PushHistory();
    ++g_number;
    UndoOp();
    checks = checks && g_number == 0;
    RedoOp();
    checks = checks && g_number == 1;
    Render();

    fs::path path = fs::temp_directory_path() /
      (L"qidian-native-selftest-" + std::to_wstring(GetCurrentProcessId()) + L".bmp");
    const bool ok = checks && ExportCrop(path, w, h, 20, 20);
    printf("{\"ok\":%s,\"check\":%s,\"path\":\"%s\",\"width\":%d,\"height\":%d}\n",
           ok ? "true" : "false", checks ? "true" : "false", JsonEscape(Utf8(path.wstring())).c_str(), w, h);
    fflush(stdout);
    DestroySurfaces();
    shutdown();
    return ok ? 0 : 1;
  }

  // DWM
  if (warm) {
    Render();
    Sleep(90);
    printf("{\"ok\":false,\"canceled\":true,\"warm\":true}\n");
    fflush(stdout);
    DestroySurfaces();
    shutdown();
    return 0;
  }

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  if (g_probeThread) {
    g_probeQuit.store(true);
    SetEvent(g_probeEvent);
  }

  int result = 0;
  if (g_canceled || !g_hasSelection) {
    printf("{\"ok\":false,\"canceled\":true}\n");
  } else {
    RememberSelection();
    SavePrefs();
    const int left = ClampInt((int)g_selection.left, 0, g_width - 1);
    const int top = ClampInt((int)g_selection.top, 0, g_height - 1);
    const int right = ClampInt((int)g_selection.right, left + 1, g_width);
    const int bottom = ClampInt((int)g_selection.bottom, top + 1, g_height);
    const int width = right - left;
    const int height = bottom - top;

    fs::path path = fs::temp_directory_path() /
      (L"qidian-native-" + std::to_wstring(GetCurrentProcessId()) + L"-" +
       std::to_wstring(GetTickCount64()) + L".bmp");
    if (!ExportCrop(path, width, height, left, top)) {
      printf("{\"ok\":false,\"error\":\"save bmp\"}\n");
      result = 1;
    } else {
      printf("{\"ok\":true,\"path\":\"%s\",\"width\":%d,\"height\":%d,\"left\":%d,\"top\":%d,\"action\":\"%s\",\"shadow\":%s}\n",
             JsonEscape(Utf8(path.wstring())).c_str(), width, height, g_monitor.left + left, g_monitor.top + top,
             JsonEscape(g_action).c_str(), g_pinShadow ? "true" : "false");
    }
  }
  fflush(stdout);
  if (g_probeThread) {
    const DWORD wait = WaitForSingleObject(g_probeThread, 500);
    CloseHandle(g_probeThread);
    if (wait != WAIT_OBJECT_0) {
      shutdown();
      ExitProcess((UINT)result);
    }
  }
  if (g_probeEvent) CloseHandle(g_probeEvent);
  if (g_probeLockReady) DeleteCriticalSection(&g_probeLock);
  shutdown();
  return result;
}
