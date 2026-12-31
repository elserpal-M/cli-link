@echo off
setlocal DisableDelayedExpansion
rem Capture only the validated pointer. PowerShell never carries MCP stdio.
set "CLI_LINK_MCP_RELEASE="
set "CLI_LINK_MCP_SHA="
rem Pass the path through the environment so FOR /F never reparses its symbols.
rem The selector must not consume the client's pending initialize request.
set "CLI_LINK_MCP_SELECTOR=%~dp0mcp-runtime.ps1"
for /f "tokens=1,2" %%R in ('call "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& $env:CLI_LINK_MCP_SELECTOR" ^<nul') do (
  set "CLI_LINK_MCP_RELEASE=%%R"
  set "CLI_LINK_MCP_SHA=%%S"
)
set "CLI_LINK_MCP_SELECTOR="
if not defined CLI_LINK_MCP_RELEASE (
  >&2 echo CLI Link MCP could not select a verified portable runtime.
  exit /b 1
)
"%~dp0..\releases\%CLI_LINK_MCP_RELEASE%\runtime\node.exe" "%~dp0mcp-launcher.mjs" "%CLI_LINK_MCP_RELEASE%" "%CLI_LINK_MCP_SHA%"
exit /b %ERRORLEVEL%
