Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)
tmpDir = projectDir & "\tmp"

If Not fso.FolderExists(tmpDir) Then
  fso.CreateFolder(tmpDir)
End If

logFile = tmpDir & "\deskdeck.log"
logPrev = tmpDir & "\deskdeck.log.1"
stopFile = tmpDir & "\stop-deskdeck"
If fso.FileExists(stopFile) Then fso.DeleteFile stopFile, True

shell.CurrentDirectory = projectDir
cmd = "cmd.exe /c node server.js >> """ & logFile & """ 2>&1"
delaySec = 2

Do
  If fso.FileExists(stopFile) Then Exit Do
  If fso.FileExists(logFile) Then
    If fso.GetFile(logFile).Size > 5242880 Then
      If fso.FileExists(logPrev) Then fso.DeleteFile logPrev, True
      fso.MoveFile logFile, logPrev
    End If
  End If

  startAt = Now
  shell.Run cmd, 0, True
  If fso.FileExists(stopFile) Then Exit Do

  If DateDiff("s", startAt, Now) >= 60 Then
    delaySec = 2
  End If
  WScript.Sleep delaySec * 1000
  If delaySec < 60 Then
    delaySec = delaySec * 2
    If delaySec > 60 Then delaySec = 60
  End If
Loop
