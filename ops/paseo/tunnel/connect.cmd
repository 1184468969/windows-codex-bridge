@echo off
setlocal DisableDelayedExpansion
set "PWSH=%BRIDGE_PWSH_EXE%"
if not defined PWSH for %%P in (pwsh.exe) do set "PWSH=%%~$PATH:P"
if not defined PWSH set "PWSH=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe"
if not exist "%PWSH%" (
  echo Set BRIDGE_PWSH_EXE to the full path of pwsh.exe or add it to PATH.
  pause
  exit /b 1
)
"%PWSH%" -NoLogo -NoProfile -File "%~dp0tunnel.ps1" setup
if errorlevel 1 goto failed
"%PWSH%" -NoLogo -NoProfile -NonInteractive -File "%~dp0tunnel.ps1" start
if errorlevel 1 goto failed
pause
exit /b 0
:failed
echo Setup or startup failed. Review the message above.
pause
exit /b 1
