'use strict';

// The WebLLM browser: the user's own Chromium browser started with a separate
// profile and with background throttling turned off, so AI chats keep working
// while they are out of view. Each chat gets a window of its own, which the
// app moves off the screen.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Without these, a hidden page's timers slow to once a minute after a few
// minutes and the AI site stops sending and receiving. They apply only to a
// browser started with them, hence the separate profile.
const BACKGROUND_FLAGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
  '--no-first-run',
  '--no-default-browser-check'
];

const MARK = /^[A-Za-z0-9]{16,64}$/;
const HOLD_MARKER = /^WebLLM-hold-[A-Za-z0-9]{8,40}$/;

// The mark the extension in the WebLLM browser keeps, so the app knows which
// connected browser is that one. Made once and kept in the app's data folder.
function readMark(dataDir) {
  const file = path.join(dataDir, 'webllm-browser.json');
  try {
    const mark = JSON.parse(fs.readFileSync(file, 'utf8')).mark;
    if (MARK.test(mark)) return mark;
  } catch (_) { /* first time */ }
  const mark = crypto.randomBytes(12).toString('hex');
  try { fs.writeFileSync(file, JSON.stringify({ mark })); } catch (_) { /* kept for this run */ }
  return mark;
}

// Each browser gets its own profile folder: Chrome and Edge must not share one.
function profileDir(dataDir, browserId) {
  return path.join(dataDir, 'webllm-browser', String(browserId).replace(/[^a-z0-9-]/gi, '') || 'browser');
}

function launchArgs({ dataDir, browserId, port, mark }) {
  return [
    '--user-data-dir=' + profileDir(dataDir, browserId),
    ...BACKGROUND_FLAGS,
    'http://127.0.0.1:' + (Number(port) || 8765) + '/webllm-browser#' + mark
  ];
}

// PowerShell that finds the window whose title has the marker (the
// extension's hold page) and puts it, restored but not activated, thousands of
// pixels left of every screen. It waits up to 10 seconds for the window.
function hideScript(marker) {
  if (!HOLD_MARKER.test(String(marker || ''))) throw new Error('Not a WebLLM window marker.');
  return `$Marker = '${marker}'
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class WebLLMWindows {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] public struct PLACEMENT { public int length, flags, showCmd; public POINT minPos, maxPos; public RECT normal; }
  [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref PLACEMENT p);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  public static IntPtr Find(string mark) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      if (sb.ToString().Contains(mark)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // Windows keeps a restored window on some screen, so: restore it, not
  // activated, with only a sliver showing at the desktop's right edge, then
  // move it far left of every screen (a plain move is not pulled back).
  public static bool Hide(IntPtr h, int w, int hh) {
    int vLeft = GetSystemMetrics(76), vTop = GetSystemMetrics(77), vWidth = GetSystemMetrics(78);
    var p = new PLACEMENT(); p.length = Marshal.SizeOf(p); p.showCmd = 7; // still minimized, not activated
    p.normal.l = vLeft + vWidth - 4; p.normal.t = vTop + 60; p.normal.r = p.normal.l + w; p.normal.b = p.normal.t + hh;
    SetWindowPlacement(h, ref p);
    ShowWindow(h, 4); // restored, not activated
    int left = vLeft - w - 6000;
    return SetWindowPos(h, IntPtr.Zero, left, vTop + 60, w, hh, 0x0010 | 0x0004); // no activate, keep z-order
  }
}
"@
$h = [IntPtr]::Zero
$deadline = (Get-Date).AddSeconds(10)
do {
  $h = [WebLLMWindows]::Find($Marker)
  if ($h -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 150
} while ((Get-Date) -lt $deadline)
if ($h -eq [IntPtr]::Zero) { 'not found'; exit 2 }
if ([WebLLMWindows]::Hide($h, 1280, 900)) { 'hidden' } else { 'failed'; exit 3 }
`;
}

function encodeCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

module.exports = { BACKGROUND_FLAGS, readMark, profileDir, launchArgs, hideScript, encodeCommand, HOLD_MARKER };
