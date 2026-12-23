:; f="$0"; while [ -L "$f" ]; do d=`dirname "$f"`; l=`readlink "$f"`; if [ "${l#/}" = "$l" ]; then l="$d/$l"; fi; f="$l"; done; exec bun --config=/dev/null "`dirname "$f"`/gjc.js" "$@" #
@echo off
bun --config="%~dp0empty-bunfig.toml" "%~dp0gjc.js" %*
exit /b %ERRORLEVEL%
