' Jarvis - Iniciador silencioso 1 clique (sem janela preta e sem admin)
' 1. Encerra instancias antigas travadas do proprio jarvis_chrome_agent.py
' 2. Encontra pythonw.exe automaticamente (PATH ou pastas padrao por usuario)
' 3. Preserva .env existente (cria a partir de .env.example apenas se nao existir)
' 4. Funciona com ou sem GEMINI_API_KEY (modo limitado multiprovedor se ausente)
' 5. Inicia pythonw.exe em segundo plano e confirma que permaneceu ativo

Option Explicit
Dim shell, fso, scriptDir, scriptPath, envPath, envExamplePath, lockPath, logPath
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(scriptDir, "jarvis_chrome_agent.py")
envPath = fso.BuildPath(scriptDir, ".env")
envExamplePath = fso.BuildPath(scriptDir, ".env.example")
lockPath = fso.BuildPath(scriptDir, "jarvis.lock")
logPath = fso.BuildPath(scriptDir, "jarvis_log.txt")

If Not fso.FileExists(scriptPath) Then
  MsgBox "Falta o arquivo jarvis_chrome_agent.py na pasta:" & vbCrLf & scriptDir & vbCrLf & vbCrLf & "Extraia novamente o arquivo jarvis-voz-local.zip completo.", vbExclamation, "Jarvis"
  WScript.Quit 1
End If

' Cria .env somente se ainda nao existir (nunca sobrescreve um .env existente)
If (Not fso.FileExists(envPath)) And fso.FileExists(envExamplePath) Then
  On Error Resume Next
  fso.CopyFile envExamplePath, envPath, False
  On Error GoTo 0
End If

' 1) Encerra instancias antigas do proprio agente (nao mexe no Chrome normal)
Dim killCmd
killCmd = "powershell -NoProfile -WindowStyle Hidden -Command ""Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*jarvis_chrome_agent.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"""
shell.Run killCmd, 0, True
WScript.Sleep 350

On Error Resume Next
If fso.FileExists(lockPath) Then fso.DeleteFile lockPath, True
On Error GoTo 0

' 2) Localiza pythonw.exe mesmo que o PATH da sessao ainda nao tenha sido atualizado
Function FindPythonW()
  Dim localApp, pf, pf86, versions, v, candidate, proc, outLine
  FindPythonW = ""
  On Error Resume Next
  Set proc = shell.Exec("cmd.exe /c where pythonw.exe")
  If Not proc.StdOut.AtEndOfStream Then
    outLine = Trim(proc.StdOut.ReadLine())
    If outLine <> "" And fso.FileExists(outLine) And InStr(LCase(outLine), "windowsapps") = 0 Then
      FindPythonW = outLine
      Exit Function
    End If
  End If
  On Error GoTo 0

  localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
  pf = shell.ExpandEnvironmentStrings("%ProgramFiles%")
  pf86 = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%")
  versions = Array("Python313", "Python312", "Python311", "Python310")
  For Each v In versions
    candidate = localApp & "\Programs\Python\" & v & "\pythonw.exe"
    If fso.FileExists(candidate) Then FindPythonW = candidate : Exit Function
    candidate = pf & "\" & v & "\pythonw.exe"
    If fso.FileExists(candidate) Then FindPythonW = candidate : Exit Function
    candidate = pf86 & "\" & v & "\pythonw.exe"
    If fso.FileExists(candidate) Then FindPythonW = candidate : Exit Function
  Next
End Function

' 3) Le GEMINI_API_KEY sem modificar nem sobrescrever o arquivo .env
Function ReadEnvKey(filePath)
  Dim tf, line, eqPos, k, v
  ReadEnvKey = ""
  If Not fso.FileExists(filePath) Then Exit Function
  On Error Resume Next
  Set tf = fso.OpenTextFile(filePath, 1, False)
  If Err.Number <> 0 Then Exit Function
  Do Until tf.AtEndOfStream
    line = Trim(Replace(tf.ReadLine, ChrW(&HFEFF), ""))
    If Len(line) > 0 And Left(line, 1) <> "#" Then
      eqPos = InStr(line, "=")
      If eqPos > 1 Then
        k = Trim(Left(line, eqPos - 1))
        If LCase(Left(k, 7)) = "export " Then k = Trim(Mid(k, 8))
        If UCase(k) = "GEMINI_API_KEY" Then
          v = Trim(Mid(line, eqPos + 1))
          If Left(v, 1) = """" And Right(v, 1) = """" And Len(v) >= 2 Then v = Mid(v, 2, Len(v) - 2)
          If Left(v, 1) = "'" And Right(v, 1) = "'" And Len(v) >= 2 Then v = Mid(v, 2, Len(v) - 2)
          ReadEnvKey = v
          Exit Do
        End If
      End If
    End If
  Loop
  tf.Close
  On Error GoTo 0
End Function

Dim pythonW
pythonW = FindPythonW()
If pythonW = "" Then
  MsgBox "O Python ainda nao esta instalado neste computador." & vbCrLf & vbCrLf & "De dois cliques em instalar_e_iniciar.bat para instalar tudo automaticamente.", vbExclamation, "Jarvis"
  WScript.Quit 1
End If

Dim apiKey, apiKeyUpper
apiKey = ReadEnvKey(envPath)
apiKeyUpper = UCase(apiKey)
If apiKeyUpper = "" Or apiKeyUpper = "MY_GEMINI_API_KEY" Or apiKeyUpper = "SUA_CHAVE_AQUI" Or apiKeyUpper = "YOUR_API_KEY" Or apiKeyUpper = "YOUR_GEMINI_API_KEY" Then
  ' Nao bloqueia a inicializacao: abre em modo limitado multiprovedor
  shell.Popup "GEMINI_API_KEY nao configurada. O Jarvis vai abrir em modo limitado multiprovedor." & vbCrLf & "Para ativar voz e visao completas, abra a aba Autonomia > Abrir .env.", 4, "Jarvis", 64
End If

' 4) Inicia pythonw.exe em segundo plano (completamente oculto)
shell.CurrentDirectory = scriptDir
On Error Resume Next
Err.Clear
shell.Run """" & pythonW & """ """ & scriptPath & """", 0, False
If Err.Number <> 0 Then
  MsgBox "Nao consegui iniciar o Python em segundo plano." & vbCrLf & "Execute instalar_e_iniciar.bat para reparar a instalacao.", vbCritical, "Jarvis"
  WScript.Quit 1
End If
On Error GoTo 0

' 5) Confirma que o processo permaneceu ativo (ate ~5.5s para arranque frio no Windows)
Dim checkExit, checkCmd, attempt
checkCmd = "powershell -NoProfile -WindowStyle Hidden -Command ""if (Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*jarvis_chrome_agent.py*' }) { exit 0 } else { exit 1 }"""
checkExit = 1
For attempt = 1 To 3
  WScript.Sleep 1800
  checkExit = shell.Run(checkCmd, 0, True)
  If checkExit = 0 Then Exit For
Next

If checkExit <> 0 Then
  Dim errTail, tfErr, lines, startIdx, i
  errTail = "Execute diagnosticar_jarvis.bat ou verifique jarvis_log.txt nesta pasta."
  If fso.FileExists(logPath) Then
    Set tfErr = fso.OpenTextFile(logPath, 1, False)
    If Not tfErr.AtEndOfStream Then
      lines = Split(tfErr.ReadAll, vbLf)
      startIdx = UBound(lines) - 8
      If startIdx < 0 Then startIdx = 0
      errTail = ""
      For i = startIdx To UBound(lines)
        errTail = errTail & lines(i) & vbCrLf
      Next
    End If
    tfErr.Close
  End If
  MsgBox "O Jarvis fechou logo ao abrir. Execute instalar_e_iniciar.bat (ou diagnosticar_jarvis.bat) para reparar:" & vbCrLf & vbCrLf & errTail, vbCritical, "Jarvis"
  WScript.Quit 1
End If

' 6) Notificacao rapida nao bloqueante ("Jarvis online")
Dim notifyCmd
notifyCmd = "powershell -NoProfile -WindowStyle Hidden -Command ""Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.BalloonTipTitle = 'Jarvis'; $n.BalloonTipText = 'Jarvis online! A janela de chat foi aberta.'; $n.Visible = $true; $n.ShowBalloonTip(3200); Start-Sleep -Milliseconds 3500; $n.Dispose()"""
shell.Run notifyCmd, 0, False
