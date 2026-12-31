@echo off
rem Resolve the server next to this wrapper and use the Node on PATH, so the
rem checkout can live anywhere. This is an MCP stdio server: never write
rem diagnostics to stdout here.
node "%~dp0src\server.mjs" %*
exit /b %ERRORLEVEL%
