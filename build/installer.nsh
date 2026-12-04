!ifndef BUILD_UNINSTALLER
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Var createDesktopShortcutCheckbox
Var createDesktopShortcutOption
Var createStartMenuCheckbox
Var createStartMenuShortcutOption

!macro customPageAfterChangeDir
  Page custom ShortcutOptionsPage ShortcutOptionsPageLeave
!macroend

Function ShortcutOptionsPage
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 20u "Choose which shortcuts to create for MythicLogs Uploader:"
  Pop $0

  ${NSD_CreateCheckbox} 10u 28u 100% 14u "Create a Desktop shortcut"
  Pop $createDesktopShortcutCheckbox
  ${If} $createDesktopShortcutOption == ""
    StrCpy $createDesktopShortcutOption "1"
  ${EndIf}
  ${NSD_SetState} $createDesktopShortcutCheckbox $createDesktopShortcutOption

  ${NSD_CreateCheckbox} 10u 48u 100% 14u "Create a Start Menu entry"
  Pop $createStartMenuCheckbox
  ${If} $createStartMenuShortcutOption == ""
    StrCpy $createStartMenuShortcutOption "1"
  ${EndIf}
  ${NSD_SetState} $createStartMenuCheckbox $createStartMenuShortcutOption

  nsDialogs::Show
FunctionEnd

Function ShortcutOptionsPageLeave
  ${NSD_GetState} $createDesktopShortcutCheckbox $createDesktopShortcutOption
  ${NSD_GetState} $createStartMenuCheckbox $createStartMenuShortcutOption
FunctionEnd

!macro customInstall
  ${If} $createDesktopShortcutOption != 0
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${Else}
    Delete "$newDesktopLink"
    Delete "$DESKTOP\MythicLogs Uploader.lnk"
  ${EndIf}

  ${If} $createStartMenuShortcutOption != 0
    !insertmacro createMenuDirectory
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${Else}
    Delete "$newStartMenuLink"
    Delete "$SMPROGRAMS\MythicLogs Uploader.lnk"
  ${EndIf}
!macroend
!endif

!ifdef BUILD_UNINSTALLER
!macro customUnInstall
  Delete "$newDesktopLink"
  Delete "$DESKTOP\MythicLogs Uploader.lnk"
  Delete "$newStartMenuLink"
  Delete "$SMPROGRAMS\MythicLogs Uploader.lnk"
!macroend
!endif
