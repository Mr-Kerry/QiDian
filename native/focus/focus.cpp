// 前台窗口小工具：
//   focus.exe --watch            每 200ms 输出一行前台窗口句柄（十进制）
//   focus.exe --activate <hwnd>  尝试把指定窗口切到前台并抢焦点，成功输出 1，失败 0
#define NOMINMAX
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cwchar>

int wmain(int argc, wchar_t** argv) {
  if (argc >= 2 && wcscmp(argv[1], L"--watch") == 0) {
    for (;;) {
      const HWND fg = GetForegroundWindow();
      printf("%lld\n", (long long)(intptr_t)fg);
      fflush(stdout);
      if (ferror(stdout)) break;
      Sleep(200);
    }
    return 0;
  }

  if (argc >= 3 && wcscmp(argv[1], L"--activate") == 0) {
    const HWND target = (HWND)(intptr_t)_wcstoi64(argv[2], nullptr, 10);
    // Visibility belongs to Electron. A delayed helper must never reopen a
    // dismissed launcher or apply its own hidden startup state to the target.
    if (!target || !IsWindowVisible(target)) {
      printf("0\n");
      return 1;
    }
    const HWND fg = GetForegroundWindow();
    if (fg == target) {
      printf("1\n");
      return 0;
    }
    const DWORD fgThread = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
    const DWORD me = GetCurrentThreadId();
    if (fgThread && fgThread != me) AttachThreadInput(me, fgThread, TRUE);
    BringWindowToTop(target);
    SetForegroundWindow(target);
    SetActiveWindow(target);
    SetFocus(target);
    if (fgThread && fgThread != me) AttachThreadInput(me, fgThread, FALSE);
    Sleep(30);
    printf("%d\n", GetForegroundWindow() == target ? 1 : 0);
    fflush(stdout);
    return 0;
  }

  printf("0\n");
  return 1;
}
