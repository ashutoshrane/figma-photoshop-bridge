@echo off
REM Start the Figma <-> Photoshop bridge.
REM
REM This window stays open while the bridge runs. Close it to stop the bridge.
REM
REM The window is deliberate. An earlier version launched the process hidden via
REM wscript, which is a heavily flagged pattern in corporate EDR tooling and gave
REM security teams no way to see what was running. Visible and obvious is better.

title Figma - Photoshop bridge
cd /d "%~dp0packages\bridge"

if not exist "node_modules" (
    echo Dependencies are missing. Run this first:
    echo    install.cmd
    echo.
    pause
    exit /b 1
)

echo Figma - Photoshop bridge
echo Close this window to stop it.
echo.
node src/main.ts

echo.
echo Bridge stopped. Press any key to close.
pause >nul

