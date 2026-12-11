@echo off
setlocal DisableDelayedExpansion
set "SHELL7=%BRIDGE_PWSH_EXE%"
if not defined SHELL7 for %%P in (pwsh.exe) do set "SHELL7=%%~$PATH:P"
if not defined SHELL7 set "SHELL7=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe"
if not exist "%SHELL7%" (
  echo Set BRIDGE_PWSH_EXE to the full path of pwsh.exe or add it to PATH.
  exit /b 1
)
if "%~1"=="" goto status
for %%A in (start stop restart status enable disable) do if /i "%~1"=="%%A" (
  "%SHELL7%" -NoLogo -NoProfile -NonInteractive -File "%~dp0manage.ps1" %%A
  goto done
)
echo Usage: manage.cmd start / stop / restart / status / enable / disable
exit /b 2
:status
"%SHELL7%" -NoLogo -NoProfile -NonInteractive -File "%~dp0manage.ps1" status
pause
:done
exit /b %errorlevel%
