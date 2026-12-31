@echo off
rem Resolve the coordinator next to this wrapper and use the Node on PATH, so
rem the checkout can live anywhere. Caller arguments and the real exit code of
rem the coordinator are forwarded unchanged.
node "%~dp0src\coordinator.mjs" %*
exit /b %ERRORLEVEL%
