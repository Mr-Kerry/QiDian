// 枚举「开始菜单 / 所有应用」里的 UWP 应用（AppsFolder），输出 JSON。
// 只用 Win32 / COM，不依赖 PowerShell，避免安全软件把“启动 PowerShell 执行脚本”当成可疑行为。
//
// 用法：applist.exe --icons <图标输出目录> [--size 96]
// 输出：{"ok":true,"items":[{"name":"计算器","aumid":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App","icon":"C:\\...\\xxx.png"}]}

#include <windows.h>
#include "../dpi.h"
#include <shlobj.h>
#include <shobjidl.h>
#include <propkey.h>
#include <gdiplus.h>
#include <string>
#include <vector>
#include <cstdio>

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "propsys.lib")
#pragma comment(lib, "gdiplus.lib")

using namespace Gdiplus;

static std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string out((size_t)len, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), out.data(), len, nullptr, nullptr);
  return out;
}

static std::wstring Utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
  std::wstring out((size_t)len, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), out.data(), len);
  return out;
}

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
        if (c < 0x20) {
          char buf[8];
          sprintf_s(buf, "\\u%04x", c);
          out += buf;
        } else {
          out += (char)c;
        }
    }
  }
  return out;
}

static std::wstring SafeFileKey(const std::wstring& key) {
  unsigned long long hash = 14695981039346656037ull;
  for (unsigned char c : WideToUtf8(key)) hash = (hash ^ c) * 1099511628211ull;
  wchar_t file[32];
  swprintf_s(file, L"uwp-%016llx", hash);
  return file;
}

static bool GetEncoderClsid(const WCHAR* mime, CLSID* clsid) {
  UINT num = 0;
  UINT size = 0;
  GetImageEncodersSize(&num, &size);
  if (size == 0) return false;
  std::vector<BYTE> buffer(size);
  ImageCodecInfo* codecs = reinterpret_cast<ImageCodecInfo*>(buffer.data());
  if (GetImageEncoders(num, size, codecs) != Ok) return false;
  for (UINT i = 0; i < num; ++i) {
    if (wcscmp(codecs[i].MimeType, mime) == 0) {
      *clsid = codecs[i].Clsid;
      return true;
    }
  }
  return false;
}

static bool SaveBitmapAsPng(Bitmap* bmp, const std::wstring& file) {
  if (!bmp || bmp->GetLastStatus() != Ok) return false;
  CLSID png{};
  if (!GetEncoderClsid(L"image/png", &png)) return false;
  return bmp->Save(file.c_str(), &png, nullptr) == Ok;
}

static bool SaveIcon(IShellItem* item, const std::wstring& dir, const std::wstring& key, int size, std::wstring* outPath) {
  IShellItemImageFactory* factory = nullptr;
  if (FAILED(item->QueryInterface(IID_PPV_ARGS(&factory)))) return false;
  HBITMAP hbm = nullptr;
  SIZE sz{ size, size };
  HRESULT hr = factory->GetImage(sz, SIIGBF_ICONONLY, &hbm);
  factory->Release();
  if (FAILED(hr) || !hbm) return false;

  bool ok = false;
  {
    // Bitmap(HBITMAP) 会丢掉 32bpp DIB 的 alpha 通道（透明像素变黑），
    // 改为自己 GetDIBits 取 BGRA，保留 alpha 后用 PNG 保存。
    BITMAP bm{};
    if (GetObjectW(hbm, sizeof(bm), &bm) && bm.bmWidth > 0 && bm.bmHeight != 0) {
      const int w = bm.bmWidth;
      const int h = bm.bmHeight < 0 ? -bm.bmHeight : bm.bmHeight;
      BITMAPINFO bi{};
      bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
      bi.bmiHeader.biWidth = w;
      bi.bmiHeader.biHeight = -h;   // top-down
      bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 32;
      bi.bmiHeader.biCompression = BI_RGB;
      std::vector<BYTE> bits((size_t)w * (size_t)h * 4);
      HDC screenDc = GetDC(nullptr);
      const int lines = GetDIBits(screenDc, hbm, 0, (UINT)h, bits.data(), &bi, DIB_RGB_COLORS);
      ReleaseDC(nullptr, screenDc);
      if (lines == h) {
        bool hasAlpha = false;
        int transparentPixels = 0;
        for (size_t i = 3; i < bits.size(); i += 4) {
          if (bits[i] != 0) hasAlpha = true;
          if (bits[i] < 250) ++transparentPixels;
        }
        // 部分 UWP 图标是"透明底纯黑字形"（ChatGPT/Nahimic/Dolby 等），
        // 放在深色启动器上会看不见。仅对真正包含透明背景像素的纯暗字形补底反白。
        bool darkGlyph = hasAlpha && transparentPixels > 0;
        int visiblePixels = 0;
        for (size_t i = 0; i < bits.size(); i += 4) {
          if (bits[i + 3] < 8) continue;
          ++visiblePixels;
          const BYTE mx = bits[i] > bits[i + 1] ? bits[i] : bits[i + 1];
          const BYTE mm = mx > bits[i + 2] ? mx : bits[i + 2];
          if (mm >= 48) { darkGlyph = false; break; }
        }
        if (visiblePixels == 0) darkGlyph = false;
        if (darkGlyph) {
          const float radius = (w < h ? (float)w : (float)h) * 0.22f;
          for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
              const float px = x + 0.5f, py = y + 0.5f;
              const float cx = px < radius ? radius : (px > w - radius ? w - radius : px);
              const float cy = py < radius ? radius : (py > h - radius ? h - radius : py);
              const float dx = px - cx, dy = py - cy;
              const bool inside = dx * dx + dy * dy <= radius * radius;
              BYTE* q = bits.data() + ((size_t)y * w + x) * 4;
              if (!inside) {
                q[0] = q[1] = q[2] = q[3] = 0;
                continue;
              }
              const float ga = q[3] / 255.0f;
              q[0] = (BYTE)(52 * (1.0f - ga) + 255 * ga);
              q[1] = (BYTE)(47 * (1.0f - ga) + 255 * ga);
              q[2] = (BYTE)(45 * (1.0f - ga) + 255 * ga);
              q[3] = 255;
            }
          }
        }
        // HBITMAP 的 32bpp 数据是预乘 alpha；GDI+ 用 PARGB 解释后再编码 PNG。
        Bitmap bmp(w, h, w * 4, hasAlpha ? PixelFormat32bppPARGB : PixelFormat32bppRGB, bits.data());
        CLSID png{};
        if (GetEncoderClsid(L"image/png", &png) && bmp.GetLastStatus() == Ok) {
          std::wstring file = dir;
          if (!file.empty() && file.back() != L'\\' && file.back() != L'/') file += L'\\';
          file += SafeFileKey(key) + L".png";
          if (bmp.Save(file.c_str(), &png, nullptr) == Ok) {
            *outPath = file;
            ok = true;
          }
        }
      }
    }
  }
  DeleteObject(hbm);
  return ok;
}

int wmain(int argc, wchar_t** argv) {
  EnableBestDpiAwareness();
  std::wstring iconDir;
  std::wstring iconFile;
  std::wstring iconOut;
  int iconIndex = 0;
  int size = 96;
  for (int i = 1; i < argc; ++i) {
    if (wcscmp(argv[i], L"--icons") == 0 && i + 1 < argc) iconDir = argv[++i];
    else if (wcscmp(argv[i], L"--size") == 0 && i + 1 < argc) size = _wtoi(argv[++i]);
    else if (wcscmp(argv[i], L"--icon-file") == 0 && i + 1 < argc) iconFile = argv[++i];
    else if (wcscmp(argv[i], L"--icon-index") == 0 && i + 1 < argc) iconIndex = _wtoi(argv[++i]);
    else if (wcscmp(argv[i], L"--icon-out") == 0 && i + 1 < argc) iconOut = argv[++i];
  }
  if (size < 32) size = 32;
  if (size > 256) size = 256;
  if (!iconDir.empty()) CreateDirectoryW(iconDir.c_str(), nullptr);

  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  GdiplusStartupInput input;
  ULONG_PTR token = 0;
  GdiplusStartup(&token, &input, nullptr);

  // 任意文件（exe / dll / ico）图标提取，供启动器替代不可靠的 app.getFileIcon。
  if (!iconFile.empty() && !iconOut.empty()) {
    HICON hicon = nullptr;
    UINT got = PrivateExtractIconsW(iconFile.c_str(), iconIndex, (UINT)size, (UINT)size,
                                    &hicon, nullptr, 1, 0);
    if (!got || !hicon) {
      HICON large = nullptr;
      HICON smallIcon = nullptr;
      UINT e = ExtractIconExW(iconFile.c_str(), iconIndex, &large, &smallIcon, 1);
      if (large) {
        hicon = large;
        if (smallIcon && smallIcon != large) DestroyIcon(smallIcon);
      }
      else if (smallIcon) hicon = smallIcon;
      if (e == 0 && !hicon) {
        GdiplusShutdown(token);
        CoUninitialize();
        return 2;
      }
    }
    if (!hicon) {
      GdiplusShutdown(token);
      CoUninitialize();
      return 2;
    }
    bool ok = false;
    {
      Bitmap* bmp = Bitmap::FromHICON(hicon);
      if (bmp) {
        ok = SaveBitmapAsPng(bmp, iconOut);
        delete bmp;
      }
    }
    DestroyIcon(hicon);
    GdiplusShutdown(token);
    CoUninitialize();
    return ok ? 0 : 3;
  }

  std::vector<std::pair<std::wstring, std::pair<std::wstring, std::wstring>>> items;  // aumid -> (name, icon)
  bool complete = false;
  IShellItem* folder = nullptr;
  HRESULT hr = SHGetKnownFolderItem(FOLDERID_AppsFolder, KF_FLAG_DEFAULT, nullptr, IID_PPV_ARGS(&folder));
  if (SUCCEEDED(hr) && folder) {
    IEnumShellItems* enumerator = nullptr;
    if (SUCCEEDED(folder->BindToHandler(nullptr, BHID_EnumItems, IID_PPV_ARGS(&enumerator))) && enumerator) {
      IShellItem* child = nullptr;
      while ((hr = enumerator->Next(1, &child, nullptr)) == S_OK && child) {
        std::wstring name;
        std::wstring aumid;
        IShellItem2* item2 = nullptr;
        if (SUCCEEDED(child->QueryInterface(IID_PPV_ARGS(&item2))) && item2) {
          PWSTR value = nullptr;
          if (SUCCEEDED(item2->GetString(PKEY_ItemNameDisplay, &value)) && value) {
            name = value;
            CoTaskMemFree(value);
          }
          value = nullptr;
          if (SUCCEEDED(item2->GetString(PKEY_AppUserModel_ID, &value)) && value) {
            aumid = value;
            CoTaskMemFree(value);
          }
          item2->Release();
        }

        // 有文件系统的条目是传统快捷方式（由 Node 侧处理），这里只要虚拟的 UWP 项
        SFGAOF attrs = 0;
        bool isFileSystem = false;
        if (SUCCEEDED(child->GetAttributes(SFGAO_FILESYSTEM, &attrs))) {
          isFileSystem = (attrs & SFGAO_FILESYSTEM) != 0;
        }

        // AUMID 是路径的条目属于传统程序（Node 侧会从开始菜单 .lnk 收进来），这里跳过
        const bool looksLikePath = aumid.find(L":\\") != std::wstring::npos || aumid.find(L"/") != std::wstring::npos;
        if (!isFileSystem && !looksLikePath && !name.empty() && !aumid.empty()) {
          std::wstring icon;
          if (!iconDir.empty()) SaveIcon(child, iconDir, aumid, size, &icon);
          bool exists = false;
          for (const auto& item : items) {
            if (item.first == aumid) { exists = true; break; }
          }
          if (!exists) items.push_back({ aumid, { name, icon } });
        }
        child->Release();
      }
      complete = hr == S_FALSE;
      enumerator->Release();
    }
    folder->Release();
  }
  if (!complete) {
    puts("{\"ok\":false,\"items\":[]}");
    GdiplusShutdown(token);
    CoUninitialize();
    return 1;
  }
  std::string json = "{\"ok\":true,\"items\":[";
  bool first = true;
  for (const auto& item : items) {
    if (!first) json += ",";
    first = false;
    json += "{\"name\":\"" + JsonEscape(WideToUtf8(item.second.first)) + "\",";
    json += "\"aumid\":\"" + JsonEscape(WideToUtf8(item.first)) + "\",";
    json += "\"icon\":\"" + JsonEscape(WideToUtf8(item.second.second)) + "\"}";
  }
  json += "]}";
  fwrite(json.data(), 1, json.size(), stdout);
  fputc('\n', stdout);
  fflush(stdout);

  GdiplusShutdown(token);
  CoUninitialize();
  return 0;
}
