# SPDX-License-Identifier: GPL-3.0-or-later
#
# Puts the webllm command (cli\bin) on this user's PATH, or takes it off with
# -Remove. The installer runs it. Every other entry stays exactly as it is:
# also %VARIABLES%, which setting PATH the usual way would replace.
param([switch]$Remove, [string]$Key = 'Environment')
$ErrorActionPreference = 'Stop'
$bin = Join-Path $PSScriptRoot 'bin'
$env = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Key, $true)
if (-not $env) { Write-Error "HKCU\$Key could not be opened."; exit 1 }
try {
  $has = $env.GetValueNames() -contains 'Path'
  $old = ''
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($has) {
    $kind = $env.GetValueKind('Path')
    if ($kind -ne 'String' -and $kind -ne 'ExpandString') { Write-Error "PATH is a $kind, not text."; exit 1 }
    $old = [string]$env.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  }
  $mine = @($old.Split(';') | Where-Object { $_.Trim().Trim('"').TrimEnd('\') -eq $bin })
  if ($Remove) {
    if (-not $mine.Count) { exit 0 }
    $new = @($old.Split(';') | Where-Object { $_.Trim().Trim('"').TrimEnd('\') -ne $bin }) -join ';'
  } else {
    if ($mine.Count) { exit 0 }
    $new = if ($old) { $old.TrimEnd(';') + ';' + $bin } else { $bin }
  }
  if ($new) { $env.SetValue('Path', $new, $kind) } else { $env.DeleteValue('Path') }
} finally { $env.Close() }
# Tells the programs that are open, so terminals opened from now on know it.
if ($Key -eq 'Environment') { [Environment]::SetEnvironmentVariable('WEBLLM_PATH_CHANGED', $null, 'User') }
exit 0
