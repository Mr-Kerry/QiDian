# 编译 native/ 下的两个 Win32 组件（overlay / pin-window）
#
#   powershell -ExecutionPolicy Bypass -File scripts/build-native.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/build-native.ps1 overlay
#
# 需要 Visual Studio 2022（MSVC v143）+ Windows SDK。
param(
  [string[]]$Targets = @('overlay', 'pin-window', 'applist', 'longshot', 'focus')
)

$ErrorActionPreference = 'Stop'
if ($args.Count -gt 0) { $Targets = @($Targets) + @($args) }
$root = Split-Path -Parent $PSScriptRoot
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) { throw '未找到 vswhere.exe，请先安装 Visual Studio 2022' }
$vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vsPath) { throw '未找到带 C++ 工具集的 Visual Studio 2022' }
$vcvars = Join-Path $vsPath 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) { throw "未找到 $vcvars" }

$specs = @{
  'overlay'    = @{ Source = 'native\overlay\overlay.cpp';       Output = 'native\overlay\overlay.exe';       Libs = 'gdiplus.lib user32.lib gdi32.lib imm32.lib ole32.lib oleaut32.lib uuid.lib oleacc.lib dwmapi.lib' }
  'pin-window' = @{ Source = 'native\pin-window\pin-window.cpp'; Output = 'native\pin-window\pin-window.exe'; Libs = 'gdiplus.lib user32.lib gdi32.lib comdlg32.lib dwmapi.lib ole32.lib' }
  'applist'    = @{ Source = 'native\applist\applist.cpp';       Output = 'native\applist\applist.exe';       Libs = 'gdiplus.lib shell32.lib propsys.lib ole32.lib user32.lib gdi32.lib' }
  'longshot'   = @{ Source = 'native\longshot\longshot.cpp';     Output = 'native\longshot\longshot.exe';     Libs = 'gdiplus.lib user32.lib gdi32.lib ole32.lib' }
  'focus'      = @{ Source = 'native\focus\focus.cpp';           Output = 'native\focus\focus.exe';           Libs = 'user32.lib' }

}

$flags = '/nologo /utf-8 /EHsc /std:c++17 /O2 /MT /DUNICODE /D_UNICODE /W3'

$buildPath = $env:Path
Push-Location $root
try {
  # VS 2019 vcvars also invokes vswhere by name.
  $env:Path = "$(Split-Path -Parent $vswhere);$env:Path"
  foreach ($name in $Targets) {
    if (-not $specs.ContainsKey($name)) { throw "未知目标：$name（可选：$($specs.Keys -join ', ')）" }
    $t = $specs[$name]
    $obj = Join-Path $env:TEMP "qidian-$name-$PID.obj"
    try {
      $cmd = 'call "{0}" >nul && cl {1} "{2}" /Fo"{3}" /link {4} /OUT:"{5}"' -f `
        $vcvars, $flags, $t.Source, $obj, $t.Libs, $t.Output
      Write-Host "==> $name"
      $out = cmd /c $cmd 2>&1
      $code = $LASTEXITCODE
      $out | Where-Object { $_ -match 'error|warning C' } | ForEach-Object { Write-Host "   $_" }
      if ($code -ne 0) { throw "编译 $name 失败（exit $code）" }
      $info = Get-Item $t.Output
      Write-Host ("   OK  {0}  {1:N0} KB  {2}" -f $info.Name, ($info.Length / 1KB), $info.LastWriteTime.ToString('HH:mm:ss'))
    } finally {
      Remove-Item -LiteralPath $obj -Force -ErrorAction SilentlyContinue
    }
  }
} finally {
  $env:Path = $buildPath
  Pop-Location
}
