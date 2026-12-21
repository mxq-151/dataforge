@echo off
setlocal DisableDelayedExpansion
rem DataForge dsh launcher (Windows). Forwards to the bundled DeepSeek Harness CLI:
rem Resources\harness-runtime\resources\runtime\cli\bin\dsh.cmd starts the Harness
rem desktop CLI with ELECTRON_RUN_AS_NODE=1.
rem
rem IMPORTANT: keep this file ASCII-only with CRLF line endings. cmd.exe parses batch
rem files using the OEM code page (GBK on zh-CN systems); UTF-8 non-ASCII bytes get
rem misread as commands and break the script.
rem
rem Layout: this file lives in Resources\binaries, Harness in Resources\harness-runtime.

set "DF_HARNESS_DSH=%~dp0..\harness-runtime\resources\runtime\cli\bin\dsh.cmd"

if not exist "%DF_HARNESS_DSH%" (
  echo [DataForge] Bundled DeepSeek Harness not found: %DF_HARNESS_DSH% 1>&2
  exit /b 1
)

call "%DF_HARNESS_DSH%" %*
exit /b %errorlevel%
