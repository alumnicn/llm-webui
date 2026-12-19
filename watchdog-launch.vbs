' Strata WebUI watchdog launcher for the scheduled task: wscript allocates
' no console, so no WindowsTerminal window pops up every 2 minutes.
' Keep this file PURE ASCII (wscript decodes .vbs as ANSI/cp936).
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\Users\alumn\Documents\Strata\Workspace\llm-webui\watchdog.ps1""", 0, False