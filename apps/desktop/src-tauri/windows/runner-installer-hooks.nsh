; NSIS installer hooks of Piwi Runner's per-user .exe (`bundle > windows > nsis >
; installerHooks` in runner.conf.json), inserted into Tauri's installer template.
; Runner has no pages of its own: the hooks refuse to install beside Piwi
; Desktop, and stop Runner's host, the `piwi-runner-node.exe` sidecar, before
; any file is written or removed.

!include "${__FILEDIR__}\stop-sidecar.nsh"
!include "${__FILEDIR__}\refuse-beside.nsh"

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PIWI_REFUSE_BESIDE "Piwi Desktop" "Piwi Desktop is installed on this computer, and it already runs the tests a team instance asks for. Use it, or uninstall it first, then install Piwi Runner."
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro PIWI_STOP_SIDECAR "$INSTDIR" "piwi-runner-node"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro PIWI_STOP_SIDECAR "$INSTDIR" "piwi-runner-node"
!macroend
