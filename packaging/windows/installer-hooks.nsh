; Hooks into Tauri's NSIS template (bundle.windows.nsis.installerHooks).
;
; The stock uninstaller deletes %APPDATA%\<identifier> and %LOCALAPPDATA%\<identifier> when
; "Delete the application data" is ticked or /DELETEAPPDATA is passed. Folio's default
; library lives in %APPDATA%\<identifier>\library, so that would delete the user's documents.
; Uninstall never deletes the library: the tick only removes the WebView2 profile in
; %LOCALAPPDATA%\<identifier> (cache and web storage, no documents).
; ponytail: the checkbox label still says "application data"; reword it with
; customLanguageFiles if users read it as "my documents".

Var FolioDeleteWebviewData

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $FolioDeleteWebviewData $DeleteAppDataCheckboxState
  StrCpy $DeleteAppDataCheckboxState 0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $FolioDeleteWebviewData = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}
!macroend
