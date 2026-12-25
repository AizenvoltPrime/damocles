; electron-builder's nsis.include: the damocles command's entry in the user's Path, which Damocles.exe edits itself
; (src/desktop/main/cli-path.ts, docs/invariants.md "The damocles command"), and the repair of broken shortcuts. nsExec waits for it
; to exit; a failure is shown in the details and the log, and never fails the install.

!include LogicLib.nsh
!include Win\COM.nsh

; Windows misreads a .lnk whose description is over 260 characters: it cuts it to 260 and loses the icon path. 3.6.0 and 3.7.0 wrote
; such links, and electron-builder keeps an existing shortcut through every update. Only a link cut to 260 is written again.
!macro repairShortcut link
  ${if} ${FileExists} "${link}"
    StrCpy $2 ""
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${if} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${if} $1 P<> 0
        ${IPersistFile::Load} $1 '("${link}",0).r3'
        ${if} $3 = 0
          ${IShellLink::GetDescription} $0 '(.r2,${NSIS_MAX_STRLEN})'
        ${endIf}
        ${IUnknown::Release} $1 ""
      ${endIf}
      ${IUnknown::Release} $0 ""
    ${endIf}
    StrLen $2 $2
    ${if} $2 = 260
      CreateShortCut "${link}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "${link}" "${APP_ID}"
      DetailPrint "Repaired the shortcut ${link}."
    ${endIf}
  ${endIf}
!macroend

!macro customInstall
  !insertmacro repairShortcut "$newStartMenuLink"
  !insertmacro repairShortcut "$newDesktopLink"
  !insertmacro repairShortcut "$QUICKLAUNCH\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
  ; SHCNE_ASSOCCHANGED: Explorer reads the icons again
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --cli-path add'
  Pop $0
  DetailPrint "Adding the damocles command to Path ended with exit code $0."
!macroend

!macro customUnInstall
  ; electron-builder runs the old uninstaller during every update, which must leave the entry to the new version
  ${ifNot} ${isUpdated}
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --cli-path remove'
    Pop $0
    DetailPrint "Removing the damocles command from Path ended with exit code $0."
    ; the damocles:// scheme this install registered for itself (app.setAsDefaultProtocolClient's command line, with the end-of-options marker main passes); another program's stays
    ReadRegStr $1 HKCU "Software\Classes\damocles\shell\open\command" ""
    ${if} $1 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--" "%1"'
      DeleteRegKey HKCU "Software\Classes\damocles"
      DetailPrint "Removed the damocles:// link registration."
    ${endIf}
  ${endIf}
!macroend
