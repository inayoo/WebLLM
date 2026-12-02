# SPDX-License-Identifier: GPL-3.0-or-later
# LLM2Shell window capture for Windows. Prints one line of JSON.
#   -Mode list                      visible application windows
#   -Mode capture -Out file.png     the whole desktop (all monitors)
#   -Mode capture -Target x -Out f  one window, matched by process name or title
param(
  [ValidateSet('list', 'capture')][string]$Mode = 'list',
  [string]$Target = '',
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
# The bridge passes these through the environment so names that contain
# quotes or start with '-' are not parsed as PowerShell arguments.
if (-not $Target -and $env:LLM2SHELL_CAPTURE_TARGET) { $Target = $env:LLM2SHELL_CAPTURE_TARGET }
if (-not $Out -and $env:LLM2SHELL_CAPTURE_OUT) { $Out = $env:LLM2SHELL_CAPTURE_OUT }

function Write-Result($value) {
  [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 4))
}

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class L2SWin {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

  public static List<IntPtr> TopLevel() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }

  public static string Title(IntPtr hwnd) {
    int length = GetWindowTextLength(hwnd);
    if (length <= 0) return "";
    var text = new StringBuilder(length + 1);
    GetWindowText(hwnd, text, text.Capacity);
    return text.ToString();
  }

  public static bool Cloaked(IntPtr hwnd) {
    int value;
    return DwmGetWindowAttribute(hwnd, 14, out value, 4) == 0 && value != 0;
  }

  // The visible frame, without the invisible resize borders GetWindowRect adds.
  public static RECT Frame(IntPtr hwnd) {
    RECT rect;
    if (DwmGetWindowAttribute(hwnd, 9, out rect, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(hwnd, out rect);
    return rect;
  }
}
'@
  # Physical pixels on scaled displays. Fails harmlessly if already set.
  try { [void][L2SWin]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}

  function Get-AppWindows {
    $processNames = @{}
    $windows = @()
    $order = 0
    foreach ($hwnd in [L2SWin]::TopLevel()) {
      if (-not [L2SWin]::IsWindowVisible($hwnd)) { continue }
      if ([L2SWin]::GetWindow($hwnd, 4) -ne [IntPtr]::Zero) { continue }  # owned popups
      if ([L2SWin]::Cloaked($hwnd)) { continue }
      $title = [L2SWin]::Title($hwnd)
      if (-not $title) { continue }
      $minimized = [L2SWin]::IsIconic($hwnd)
      $frame = [L2SWin]::Frame($hwnd)
      $width = $frame.Right - $frame.Left
      $height = $frame.Bottom - $frame.Top
      # Skip tool and tray stubs that are a few pixels wide.
      if (-not $minimized -and ($width -lt 40 -or $height -lt 40)) { continue }
      [uint32]$processId = 0
      [void][L2SWin]::GetWindowThreadProcessId($hwnd, [ref]$processId)
      if (-not $processNames.ContainsKey($processId)) {
        $name = ''
        try { $name = (Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch {}
        $processNames[$processId] = $name
      }
      # The desktop itself; capture the screen for that.
      if ($processNames[$processId] -eq 'explorer' -and $title -eq 'Program Manager') { continue }
      $windows += [pscustomobject]@{
        hwnd = $hwnd; order = $order++; process = $processNames[$processId]; pid = [int]$processId
        title = $title; width = $width; height = $height; minimized = $minimized
      }
    }
    return $windows
  }

  function Find-AppWindow([string]$target) {
    $wanted = $target.Trim().ToLowerInvariant()
    if ($wanted.EndsWith('.exe')) { $wanted = $wanted.Substring(0, $wanted.Length - 4) }
    $best = $null
    $bestRank = 99
    foreach ($w in Get-AppWindows) {
      $process = $w.process.ToLowerInvariant()
      $title = $w.title.ToLowerInvariant()
      $rank = 99
      if ($process -eq $wanted) { $rank = 0 }
      elseif ($title -eq $wanted) { $rank = 1 }
      elseif ($title.Contains($wanted)) { $rank = 2 }
      elseif ($process.Contains($wanted)) { $rank = 3 }
      elseif ("$($w.pid)" -eq $wanted) { $rank = 4 }
      # Windows come in front-to-back order, so the first of a rank is the topmost.
      if ($rank -lt $bestRank) { $best = $w; $bestRank = $rank }
    }
    return $best
  }

  function Test-AllBlack([Drawing.Bitmap]$bitmap) {
    $stepX = [Math]::Max(1, [int]($bitmap.Width / 12))
    $stepY = [Math]::Max(1, [int]($bitmap.Height / 12))
    for ($x = 0; $x -lt $bitmap.Width; $x += $stepX) {
      for ($y = 0; $y -lt $bitmap.Height; $y += $stepY) {
        $pixel = $bitmap.GetPixel($x, $y)
        if ($pixel.R -or $pixel.G -or $pixel.B) { return $false }
      }
    }
    return $true
  }

  if ($Mode -eq 'list') {
    $list = @(Get-AppWindows | ForEach-Object {
      [pscustomobject]@{ process = $_.process; pid = $_.pid; title = $_.title; width = $_.width; height = $_.height; minimized = $_.minimized }
    })
    Write-Result ([pscustomobject]@{ ok = $true; windows = $list })
    exit 0
  }

  if (-not $Out) { throw 'An output path is required.' }

  if (-not $Target) {
    $left = [L2SWin]::GetSystemMetrics(76); $top = [L2SWin]::GetSystemMetrics(77)
    $width = [L2SWin]::GetSystemMetrics(78); $height = [L2SWin]::GetSystemMetrics(79)
    $bitmap = New-Object Drawing.Bitmap $width, $height
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($left, $top, 0, 0, $bitmap.Size)
    $graphics.Dispose()
    $bitmap.Save($Out, [Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    Write-Result ([pscustomobject]@{ ok = $true; scope = 'screen'; width = $width; height = $height })
    exit 0
  }

  $window = Find-AppWindow $Target
  if (-not $window) {
    $names = @(Get-AppWindows | ForEach-Object { "$($_.process): $($_.title)" } | Select-Object -First 25)
    Write-Result ([pscustomobject]@{ ok = $false; error = "No open window matches '$Target'."; windows = $names })
    exit 0
  }

  $hwnd = $window.hwnd
  $restored = $false
  if ([L2SWin]::IsIconic($hwnd)) {
    # Show it without taking focus, capture, then minimize it again.
    [void][L2SWin]::ShowWindow($hwnd, 4)
    Start-Sleep -Milliseconds 500
    $restored = $true
  }
  try {
    $outer = New-Object L2SWin+RECT
    [void][L2SWin]::GetWindowRect($hwnd, [ref]$outer)
    $frame = [L2SWin]::Frame($hwnd)
    $fullWidth = $outer.Right - $outer.Left
    $fullHeight = $outer.Bottom - $outer.Top
    $full = New-Object Drawing.Bitmap $fullWidth, $fullHeight
    $graphics = [Drawing.Graphics]::FromImage($full)
    $hdc = $graphics.GetHdc()
    # PW_RENDERFULLCONTENT (2) also renders GPU-drawn windows such as browsers.
    $printed = [L2SWin]::PrintWindow($hwnd, $hdc, 2)
    $graphics.ReleaseHdc($hdc)
    $graphics.Dispose()

    $crop = New-Object Drawing.Rectangle ([Math]::Max(0, $frame.Left - $outer.Left)), ([Math]::Max(0, $frame.Top - $outer.Top)), ($frame.Right - $frame.Left), ($frame.Bottom - $frame.Top)
    if ($crop.Width -lt 2 -or $crop.Height -lt 2 -or $crop.Right -gt $fullWidth -or $crop.Bottom -gt $fullHeight) {
      $crop = New-Object Drawing.Rectangle 0, 0, $fullWidth, $fullHeight
    }
    $bitmap = $full.Clone($crop, $full.PixelFormat)
    $full.Dispose()
    $method = 'window'

    # Some apps (hardware overlays, protected video) print black. Fall back to
    # the pixels on screen, which may include windows that overlap it.
    if (-not $printed -or (Test-AllBlack $bitmap)) {
      $bitmap.Dispose()
      $bitmap = New-Object Drawing.Bitmap $crop.Width, $crop.Height
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      $graphics.CopyFromScreen($frame.Left, $frame.Top, 0, 0, $bitmap.Size)
      $graphics.Dispose()
      $method = 'screen-region'
    }
    $bitmap.Save($Out, [Drawing.Imaging.ImageFormat]::Png)
    $width = $bitmap.Width; $height = $bitmap.Height
    $bitmap.Dispose()
  } finally {
    if ($restored) { [void][L2SWin]::ShowWindow($hwnd, 7) }
  }

  Write-Result ([pscustomobject]@{
    ok = $true; scope = 'window'; method = $method; process = $window.process; pid = $window.pid
    title = $window.title; width = $width; height = $height; restored = $restored
  })
} catch {
  Write-Result ([pscustomobject]@{ ok = $false; error = $_.Exception.Message })
}
