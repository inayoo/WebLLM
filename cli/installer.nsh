; The webllm command for terminals: on this user's PATH from the install on,
; and off it again when WebLLM is removed (not while it updates itself).
!macro customInstall
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\cli\path.ps1"'
  Pop $0
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\cli\path.ps1" -Remove'
    Pop $0
  ${endIf}
!macroend
