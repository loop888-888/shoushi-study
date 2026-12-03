' Shoushi study app - quiet launcher
' Starts the server in a minimized window (logs stay in that window, close it to stop),
' then scripts\launch.mjs opens the browser once the port is ready.
Option Explicit

Dim fso, sh, baseDir

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = baseDir

' 7 = minimized, without stealing focus
sh.Run "cmd /c node --no-warnings scripts\launch.mjs", 7, False
