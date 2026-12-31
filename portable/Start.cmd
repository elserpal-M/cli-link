@echo off
chcp 65001 >nul
setlocal
for /d %%R in ("%~dp0releases\*") do if exist "%%~fR\runtime\node.exe" (
  set "AGENT_BRIDGE_BOOT_NODE=%%~fR\runtime\node.exe"
  goto run
)
echo Portable runtime is missing. Extract the complete package first.
pause
exit /b 1

:run
"%AGENT_BRIDGE_BOOT_NODE%" "%~dp0launcher.mjs" %*
set "AGENT_BRIDGE_EXIT_CODE=%errorlevel%"
if not "%AGENT_BRIDGE_EXIT_CODE%"=="0" pause
exit /b %AGENT_BRIDGE_EXIT_CODE%
