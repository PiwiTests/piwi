; The other app that runs the tests a team instance asks for, refused beside
; this one: `!insertmacro PIWI_REFUSE_BESIDE "<name>" "<message>"` stops the
; installer, with `<message>`, while the app installed as `<name>` is on this
; computer. Piwi Desktop refuses Piwi Runner, and Piwi Runner refuses Piwi
; Desktop and its former name, Piwi Dashboard. Each app's installer hooks
; (`installer-hooks.nsh`, `runner-installer-hooks.nsh`) insert it in the
; function the Modern UI calls as the window opens, before any page, so the
; template's reinstall page never uninstalls anything first, and in
; NSIS_HOOK_PREINSTALL, for a silent install, which opens no window.
;
; The other app counts as installed when its per-user .exe left its uninstall
; key (HKCU, named after the app), or its per-machine .msi left one (HKLM, a
; product code, with the app's name as DisplayName and the same publisher). An
; update (`/UPDATE`, the updater's) is not refused. The macro reads the command
; line itself: the template declares `$UpdateMode` after the hooks file. In the
; install section, the folder the template made for the files is removed when
; empty.
;
; The template defines MANUFACTURER and PRODUCTNAME after the hooks file, and a
; function body reads a define where it is written, so the macro names neither:
; PIWI_PUBLISHER is the publisher Tauri gives both apps, the second part of
; their identifiers (`io.piwitests.*`), and `$(^Name)` the installer's product.
!define PIWI_PUBLISHER "piwitests"

!macro PIWI_REFUSE_BESIDE name message
  Push $0
  Push $1
  Push $2
  ClearErrors
  ${GetOptions} $CMDLINE "/UPDATE" $0
  ${If} ${Errors}
    StrCpy $2 ""
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${name}" "UninstallString"
    ${If} $0 != ""
      StrCpy $2 1
    ${Else}
      ; A 64-bit .msi writes its key in the 64-bit view, which a 32-bit
      ; installer reads only once it asks for it.
      ${If} ${RunningX64}
        SetRegView 64
      ${EndIf}
      StrCpy $0 0
      ${Do}
        EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
        ${IfThen} $1 == "" ${|} ${Break} ${|}
        IntOp $0 $0 + 1
        ReadRegStr $2 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
        ${If} $2 == "${name}"
          ReadRegStr $2 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
          ${If} $2 == "${PIWI_PUBLISHER}"
            StrCpy $2 1
            ${Break}
          ${EndIf}
        ${EndIf}
        StrCpy $2 ""
      ${Loop}
      SetRegView default
    ${EndIf}
    ${If} $2 == 1
      DetailPrint "${name} is installed on this computer: not installing $(^Name)."
      MessageBox MB_ICONSTOP|MB_OK "${message}" /SD IDOK
      Pop $2
      Pop $1
      Pop $0
      SetOutPath $TEMP
      RMDir $INSTDIR
      Abort "${name} is installed on this computer."
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend
