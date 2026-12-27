:; f="$0"; while [ -L "$f" ]; do d=`dirname "$f"`; l=`readlink "$f"`; if [ "${l#/}" = "$l" ]; then l="$d/$l"; fi; f="$l"; done; unset BUN_OPTIONS BUN_INSPECT_PRELOAD; exec bun --config=/dev/null --no-env-file "`dirname "$f"`/gjc.js" "$@" #
@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "BUN_OPTIONS="
set "BUN_INSPECT_PRELOAD="
for %%B in (bun.exe) do set "GJC_BUN=%%~$PATH:B"
if not defined GJC_BUN goto :gjc_missing_bun
"%GJC_BUN%" --config="%~dp0empty-bunfig.toml" --no-env-file "%~dp0gjc.js" %*
exit /b %ERRORLEVEL%

:gjc_missing_bun
>&2 echo gjc: bun.exe was not found on PATH.
exit /b 127
