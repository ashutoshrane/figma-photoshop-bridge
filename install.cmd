@echo off
REM Install the Figma <-> Photoshop bridge.
REM
REM A .cmd rather than a .ps1 on purpose: PowerShell's execution policy applies to script
REM FILES, so a .ps1 needs "-ExecutionPolicy Bypass" to run -- and that flag is a well
REM known indicator to enterprise security tooling. Batch files are outside that system
REM entirely, and Node is already required, so the installer is simply Node.
node "%~dp0scripts\install.mjs" %*
if errorlevel 1 pause
