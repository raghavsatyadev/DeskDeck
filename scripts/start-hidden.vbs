Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)
tmpDir = projectDir & "\tmp"

If Not fso.FolderExists(tmpDir) Then
  fso.CreateFolder(tmpDir)
End If

logFile = tmpDir & "\deskdeck.log"
shell.CurrentDirectory = projectDir
cmd = "cmd.exe /c node server.js >> """ & logFile & """ 2>&1"
shell.Run cmd, 0, False
