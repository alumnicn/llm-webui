' Strata WebUI watchdog launcher: wscript allocates no console, so no
' WindowsTerminal window pops up. Resolves watchdog.ps1 next to this file.
' Keep this file PURE ASCII (wscript decodes .vbs as ANSI/cp936).
Dim fso, scriptDir
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptDir & "\watchdog.ps1""", 0, False