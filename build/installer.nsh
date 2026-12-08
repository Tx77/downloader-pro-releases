; Marathon Industrial HUD — Frameless Animated Dark Installer for Downloader Pro (with Directory Picker)
; 1) Native HiDPI awareness
ManifestDPIAware true

; 2) Keep fallback dark palette for uninstaller
!define MUI_BGCOLOR "0C0F0E"
!define MUI_TEXTCOLOR "E6EBE4"
!define MUI_INSTFILESPAGE_COLORS "E6EBE4 0C0F0E"

!ifndef BUILD_UNINSTALLER
  ; Launch our custom 60fps frameless dark WPF installer UI before extraction begins.
  ; Users can pick any target folder, then seamlessly transition into the animated progress bar.
  !macro customInit
    ${IfNot} ${Silent}
      InitPluginsDir
      File "/oname=$PLUGINSDIR\downloader-splash.exe" "${PROJECT_DIR}\build\downloader-splash.exe"
      System::Call 'kernel32::GetCurrentProcessId()i.r0'
      Exec '"$PLUGINSDIR\downloader-splash.exe" "$PLUGINSDIR\splash.done" "$0" "$INSTDIR" "$PLUGINSDIR\install-dir.txt" "$PLUGINSDIR\splash.cancel"'

      ; Wait until user clicks "EXECUTE // 立即安装" (install-dir.txt) or closes the window (splash.cancel)
      _DlWaitChoice:
        IfFileExists "$PLUGINSDIR\splash.cancel" _DlUserCancelled 0
        IfFileExists "$PLUGINSDIR\install-dir.txt" _DlUserConfirmed 0
        Sleep 80
        Goto _DlWaitChoice

      _DlUserCancelled:
        Quit

      _DlUserConfirmed:
        FileOpen $1 "$PLUGINSDIR\install-dir.txt" r
        FileRead $1 $2
        FileClose $1
        ${If} $2 != ""
          StrCpy $INSTDIR $2
        ${EndIf}
    ${EndIf}
  !macroend

  ; Hide the native Win32 NSIS progress dialog off-screen so only our custom dark WPF UI is visible
  !define MUI_CUSTOMFUNCTION_GUIINIT DlHideNativeWindow
  Function DlHideNativeWindow
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i -32000, i -32000, i 0, i 0, i 0x0085)'
    ShowWindow $HWNDPARENT 0
  FunctionEnd
!else
  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.DlDarkUninstaller
  Function un.DlDarkUninstaller
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)i.r0'
    IntCmp $0 0 +2
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, *i 1, i 4)'
    SetCtlColors $HWNDPARENT 0xE6EBE4 0x0C0F0E
  FunctionEnd
!endif

; 3) Refresh Windows Explorer icon cache & signal custom splash to fade out cleanly
!macro customInstall
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  FileOpen $0 "$PLUGINSDIR\splash.done" w
  FileClose $0
!macroend
