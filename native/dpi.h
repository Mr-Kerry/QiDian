#pragma once
#include <windows.h>

inline HMODULE ShcoreModule() {
  static HMODULE module = LoadLibraryExW(L"shcore.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  return module;
}

inline void EnableBestDpiAwareness() {
  using SetContext = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  auto context = user32 ? reinterpret_cast<SetContext>(
      GetProcAddress(user32, "SetProcessDpiAwarenessContext")) : nullptr;
  if (context && (context(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) ||
                  context(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE))) return;
  using SetAwareness = HRESULT(WINAPI*)(int);
  HMODULE shcore = ShcoreModule();
  auto awareness = shcore ? reinterpret_cast<SetAwareness>(GetProcAddress(shcore, "SetProcessDpiAwareness")) : nullptr;
  if (awareness && SUCCEEDED(awareness(2))) return;
  SetProcessDPIAware();
}
