; The other app that runs the tests a team instance asks for, refused beside
; this one: `!insertmacro PIWI_REFUSE_BESIDE "<name>" "<message>"` stops the
; install, with `<message>`, while the app installed as `<name>` is on this
; computer. Piwi Desktop refuses Piwi Runner, and Piwi Runner refuses Piwi
; Desktop and its former name, Piwi Dashboard. Included by each app's installer
; hooks (`installer-hooks.nsh`, `runner-installer-hooks.nsh`), in its
; NSIS_HOOK_PREINSTALL.
;
; The other app counts as installed when its per-user .exe left its uninstall
; key (HKCU, named after the app), or its per-machine .msi left one (HKLM, a
; product code, with the app's name as DisplayName and the same publisher). An
; update (`/UPDATE`, the updater's) of an app that is already installed is not
; refused: it was installed beside the other before either installer checked.
; The folder the template made for the files is removed when empty.

!macro PIWI_REFUSE_BESIDE name message
  ${If} $UpdateMode <> 1
    Push $0
    Push $1
    Push $2
    StrCpy $2 ""
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${name}" "UninstallString"
    ${If} $0 != ""
      StrCpy $2 1
    ${Else}
      StrCpy $0 0
      ${Do}
        EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
        ${IfThen} $1 == "" ${|} ${Break} ${|}
        IntOp $0 $0 + 1
        ReadRegStr $2 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
        ${If} $2 == "${name}"
          ReadRegStr $2 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
          ${If} $2 == "${MANUFACTURER}"
            StrCpy $2 1
            ${Break}
          ${EndIf}
        ${EndIf}
        StrCpy $2 ""
      ${Loop}
    ${EndIf}
    ${If} $2 == 1
      DetailPrint "${name} is installed on this computer: not installing ${PRODUCTNAME}."
      MessageBox MB_ICONSTOP|MB_OK "${message}" /SD IDOK
      Pop $2
      Pop $1
      Pop $0
      SetOutPath $TEMP
      RMDir $INSTDIR
      Abort "${name} is installed on this computer."
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
