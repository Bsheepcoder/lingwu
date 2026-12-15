!ifndef BUILD_UNINSTALLER
  !include "LogicLib.nsh"
  !include "FileFunc.nsh"
  !include "getProcessInfo.nsh"

  Var /GLOBAL lingwuLockPath
  Var /GLOBAL lingwuLockError
  Var /GLOBAL lingwuProbeFlags
  Var /GLOBAL lingwuProbeAttempt
  Var /GLOBAL lingwuDiagEvent
  Var /GLOBAL lingwuDiagExitCode
  Var pid

  Function lingwuProbePath
    Exch $R0
    Push $R1
    Push $R2

    ClearErrors
    System::Call 'kernel32::CreateFileW(w "$R0", i 0x00010000, i 7, p 0, i 3, i $lingwuProbeFlags, p 0) i .R1 ?e'
    Pop $R2
    ${If} $R1 == -1
    ${AndIf} $R2 != 2
    ${AndIf} $R2 != 3
      StrCpy $lingwuLockPath "$R0"
      StrCpy $lingwuLockError "$R2"
    ${ElseIf} $R1 != -1
      System::Call 'kernel32::CloseHandle(i r1)'
    ${EndIf}

    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd

  Function lingwuProbeTree
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5

    FindFirst $R1 $R2 "$R0\*.*"
    lingwu_tree_loop:
      ${If} $R2 == ""
      ${OrIf} $lingwuLockPath != ""
        Goto lingwu_tree_done
      ${EndIf}

      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
      ${AndIf} $R2 != "Uninstall ${PRODUCT_FILENAME}.exe"
        StrCpy $R3 "$R0\$R2"
        System::Call 'kernel32::GetFileAttributesW(w "$R3") i .R4'
        ${If} $R4 != -1
          IntOp $R5 $R4 & 0x10
          ${If} $R5 != 0
            IntOp $R5 $R4 & 0x400
            ${If} $R5 == 0
              Push "$R3"
              Call lingwuProbeTree
            ${EndIf}
          ${Else}
            StrCpy $lingwuProbeFlags "0"
            Push "$R3"
            Call lingwuProbePath
          ${EndIf}
        ${EndIf}
      ${EndIf}

      FindNext $R1 $R2
      Goto lingwu_tree_loop
    lingwu_tree_done:
      FindClose $R1
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
  FunctionEnd

  Function lingwuProbeInstalledFiles
    StrCpy $lingwuLockPath ""
    StrCpy $lingwuLockError ""
    ${If} ${FileExists} "$INSTDIR\*.*"
      Push "$INSTDIR"
      Call lingwuProbeTree
    ${EndIf}
  FunctionEnd

  Function lingwuWriteInstallerDiag
    Push $R0
    Push $R1
    StrCpy $R0 "$APPDATA\Lingwu\diagnostics"
    CreateDirectory "$APPDATA\Lingwu"
    CreateDirectory "$R0"
    FileOpen $R1 "$R0\app-update-installer.log" a
    ${If} $R1 != ""
      FileWrite $R1 "==== Lingwu installer diagnostic ====$\r$\n"
      FileWrite $R1 "event=$lingwuDiagEvent$\r$\n"
      FileWrite $R1 "version=${VERSION}$\r$\n"
      FileWrite $R1 "installDir=$INSTDIR$\r$\n"
      FileWrite $R1 "blockedFile=$lingwuLockPath$\r$\n"
      FileWrite $R1 "win32Error=$lingwuLockError$\r$\n"
      FileWrite $R1 "exitCode=$lingwuDiagExitCode$\r$\n"
      FileWrite $R1 "command=$CMDLINE$\r$\n"
      FileClose $R1
    ${EndIf}
    Pop $R1
    Pop $R0
  FunctionEnd

  !macro customCheckAppRunning
    !insertmacro _CHECK_APP_RUNNING
    !define UniqueID ${__LINE__}

    ${If} ${isUpdated}
      StrCpy $R8 0
      lingwu_wait_old_app_${UniqueID}:
        !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R9
        ${If} $R9 != 0
          Goto lingwu_old_app_closed_${UniqueID}
        ${EndIf}
        IntOp $R8 $R8 + 1
        ${If} $R8 >= 20
          Goto lingwu_wait_old_app_done_${UniqueID}
        ${EndIf}
        Sleep 500
        Goto lingwu_wait_old_app_${UniqueID}
      lingwu_old_app_closed_${UniqueID}:
      lingwu_wait_old_app_done_${UniqueID}:
    ${EndIf}

    lingwu_scan_again_${UniqueID}:
      StrCpy $lingwuProbeAttempt 0
    lingwu_scan_${UniqueID}:
      Call lingwuProbeInstalledFiles
      ${If} $lingwuLockPath == ""
        Goto lingwu_scan_ok_${UniqueID}
      ${EndIf}
      IntOp $lingwuProbeAttempt $lingwuProbeAttempt + 1
      ${If} $lingwuProbeAttempt < 4
        Sleep 750
        Goto lingwu_scan_${UniqueID}
      ${EndIf}

      StrCpy $lingwuDiagEvent "install-blocked-by-locked-file"
      StrCpy $lingwuDiagExitCode ""
      Call lingwuWriteInstallerDiag
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST \
        "无法更新 Lingwu，因为旧版本文件正被其他程序占用。$\r$\n$\r$\n占用文件：$lingwuLockPath$\r$\nWindows 错误码：$lingwuLockError$\r$\n$\r$\n请关闭正在使用这些文件的程序（例如插件宿主、Agent、编辑器或文件扫描工具），然后点击“重试”。$\r$\n$\r$\n若取消，当前版本不会被破坏。$\r$\n诊断记录：$APPDATA\Lingwu\diagnostics\app-update-installer.log" \
        IDRETRY lingwu_scan_again_${UniqueID}
      SetErrorLevel 2
      Quit

    lingwu_scan_ok_${UniqueID}:
    !undef UniqueID
  !macroend

  !macro LINGWU_HANDLE_UNINSTALL_RESULT
    IfErrors 0 +3
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return

    ${If} $R0 != 0
      Push "$INSTDIR"
      Call lingwuProbeInstalledFiles
      StrCpy $lingwuDiagEvent "uninstall-old-version-failed"
      StrCpy $lingwuDiagExitCode "$R0"
      Call lingwuWriteInstallerDiag
      ${If} $lingwuLockPath != ""
        StrCpy $R3 "检测到占用文件：$lingwuLockPath"
      ${Else}
        StrCpy $R3 "未定位到具体占用文件"
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_TOPMOST \
        "旧版本卸载失败（退出码：$R0）。$\r$\n$\r$\n$R3$\r$\n$\r$\n当前版本未被破坏。请关闭可能占用 Lingwu 安装目录的程序后重新运行安装器。$\r$\n诊断记录：$APPDATA\Lingwu\diagnostics\app-update-installer.log"
      SetErrorLevel 2
      Quit
    ${EndIf}
  !macroend

  !macro customUnInstallCheck
    !insertmacro LINGWU_HANDLE_UNINSTALL_RESULT
  !macroend

  !macro customUnInstallCheckCurrentUser
    !insertmacro LINGWU_HANDLE_UNINSTALL_RESULT
  !macroend
!endif
