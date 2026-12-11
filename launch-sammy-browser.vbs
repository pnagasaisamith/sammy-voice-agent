' Opens Sammy Browser without a console window. Windows calls this for links
' when Sammy Browser is the default browser: wscript launch-sammy-browser.vbs "<url>"
Dim sh, dir, arg
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
arg = ""
If WScript.Arguments.Count > 0 Then arg = " """ & WScript.Arguments(0) & """"
sh.Run """" & dir & "\launch-sammy-browser.bat""" & arg, 0, False
