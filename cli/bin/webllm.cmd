@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
set "WEBLLM_EXE=%~dp0..\..\..\..\WebLLM.exe"
if not exist "%WEBLLM_EXE%" set "WEBLLM_EXE=%~dp0..\..\node_modules\electron\dist\electron.exe"
"%WEBLLM_EXE%" "%~dp0..\webllm.js" %*
