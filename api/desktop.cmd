@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
if not exist ".venv\Scripts\python.exe" (
    echo Missing Python environment. See docs/PERSONAL.md
    pause
    popd
    exit /b 1
)
".venv\Scripts\python.exe" -X utf8 -m tests.desktop %1 %2
set "code=%errorlevel%"
popd
if not "%code%"=="0" (
    pause
) else (
    if "%1"=="backup" pause
    if "%1"=="restore" pause
    if "%1"=="stop" timeout /t 2 /nobreak >nul
)
exit /b %code%
