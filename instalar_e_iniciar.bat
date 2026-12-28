@echo off
setlocal EnableExtensions
title Jarvis - Instalacao Simples (ate 2 cliques)

set "SCRIPT_DIR=%~dp0"
set "SCRIPT_DIR_TRIM=%SCRIPT_DIR:~0,-1%"
set "AGENT_PATH=%SCRIPT_DIR%jarvis_chrome_agent.py"
set "REQ_PATH=%SCRIPT_DIR%requirements_voz.txt"
set "ENV_PATH=%SCRIPT_DIR%.env"
set "ENV_EXAMPLE=%SCRIPT_DIR%.env.example"
set "VBS_PATH=%SCRIPT_DIR%iniciar_jarvis_oculto.vbs"
set "INSTALL_LOG=%SCRIPT_DIR%jarvis_install_log.txt"

echo ========================================================
echo   JARVIS - INSTALADOR AUTOMATICO (ATE 2 CLIQUES)
echo ========================================================
echo Instalando e preparando tudo sozinho para voce...
echo.

if not exist "%AGENT_PATH%" (
  echo [FALTA ARQUIVO] O arquivo jarvis_chrome_agent.py nao esta nesta pasta.
  echo Extraia novamente o jarvis-voz-local.zip completo em uma unica pasta.
  echo.
  pause
  exit /b 1
)

rem -------------------------------------------------------
rem 1) Localiza ou instala Python 3.10+ automaticamente
rem -------------------------------------------------------
call :detect_python
if defined PYTHON_EXE goto :python_ok

echo Python nao encontrado. Instalando Python 3.12 automaticamente (sem admin)...
echo Aguarde alguns instantes...
echo.

where winget.exe >nul 2>&1
if not errorlevel 1 (
  winget install --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements >>"%INSTALL_LOG%" 2>&1
  call :detect_python
  if defined PYTHON_EXE goto :python_ok
)

echo Baixando instalador oficial do Python 3.12 (python.org)...
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $url='https://www.python.org/ftp/python/3.12.9/python-3.12.9-amd64.exe'; $out=Join-Path $env:TEMP 'jarvis_python_setup.exe'; Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing; Start-Process -FilePath $out -ArgumentList '/quiet InstallAllUsers=0 PrependPath=1 Include_test=0' -Wait; Remove-Item $out -Force -ErrorAction SilentlyContinue" >>"%INSTALL_LOG%" 2>&1
call :detect_python
if defined PYTHON_EXE goto :python_ok

echo.
echo ========================================================
echo   NAO FOI POSSIVEL INSTALAR O PYTHON AUTOMATICAMENTE
echo ========================================================
echo O que falta: Python 3.10 ou mais recente.
echo Motivo provavel: sem internet ou antivirus/rede bloqueou o download.
echo Como resolver: baixe em https://www.python.org/downloads/
echo                marque "Add Python to PATH" e clique neste .bat de novo.
echo.
pause
exit /b 1

:python_ok
"%PYTHON_EXE%" -c "import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if errorlevel 1 (
  echo.
  echo [VERSAO ANTIGA] O Python encontrado e anterior ao 3.10.
  echo Instale o Python 3.12 em https://www.python.org/downloads/ marcando "Add Python to PATH".
  echo.
  pause
  exit /b 1
)

for %%D in ("%PYTHON_EXE%") do set "PYTHON_DIR=%%~dpD"
set "PYTHONW=%PYTHON_DIR%pythonw.exe"
if not exist "%PYTHONW%" set "PYTHONW=%PYTHON_EXE%"

echo [OK] Python pronto!

rem -------------------------------------------------------
rem 2) Garante pip e instala dependencias COM PROGRESSO NA TELA
rem -------------------------------------------------------
"%PYTHON_EXE%" -m pip --version >nul 2>&1
if errorlevel 1 (
  echo Preparando gerenciador de pacotes pip...
  "%PYTHON_EXE%" -m ensurepip --upgrade
  echo.
)

echo [1/5] Verificando e instalando dependencias (modo idempotente)...
"%PYTHON_EXE%" -c "import google.genai, playwright, pydantic, PIL, pytesseract, pystray, sounddevice, numpy, websockets, pyautogui, mss, pyperclip" >nul 2>&1
if not errorlevel 1 (
  echo [OK] Todos os 12 modulos obrigatorios ja estao instalados ^(reinstalacao desnecessaria^)!
) else (
  echo       Instalando pacotes faltantes com progresso visivel - NAO feche esta janela ate concluir.
  echo.
  if exist "%REQ_PATH%" (
    "%PYTHON_EXE%" -m pip install --disable-pip-version-check -r "%REQ_PATH%"
  ) else (
    "%PYTHON_EXE%" -m pip install --disable-pip-version-check google-genai playwright pydantic pillow pytesseract pystray sounddevice numpy websockets pyautogui mss pyperclip
  )
  if errorlevel 1 (
    echo.
    echo [AVISO] O comando principal do pip terminou com alerta/erro.
    echo         Vou verificar cada modulo individualmente e tentar reinstalar o que faltar...
    echo.
  )
)

echo.
echo [Autoteste] Verificando todos os 12 modulos obrigatorios...
set "MISSING_MODULES="
set "FAILED_COUNT=0"
call :verify_and_fix_module google.genai google-genai
call :verify_and_fix_module playwright playwright
call :verify_and_fix_module pydantic pydantic
call :verify_and_fix_module PIL pillow
call :verify_and_fix_module pytesseract pytesseract
call :verify_and_fix_module pystray pystray
call :verify_and_fix_module sounddevice sounddevice
call :verify_and_fix_module numpy numpy
call :verify_and_fix_module websockets websockets
call :verify_and_fix_module pyautogui pyautogui
call :verify_and_fix_module mss mss
call :verify_and_fix_module pyperclip pyperclip

if not "%FAILED_COUNT%"=="0" goto :deps_failed

"%PYTHON_EXE%" -c "import google.genai, playwright, pydantic, PIL, pytesseract, pystray, sounddevice, numpy, websockets, pyautogui, mss, pyperclip; print('[OK] Importacao conjunta confirmada: todos os 12 modulos estao prontos!')"
if errorlevel 1 (
  echo.
  echo [FALHA] A verificacao conjunta final dos modulos falhou.
  set "MISSING_MODULES=%MISSING_MODULES% [verificacao_conjunta]"
  goto :deps_failed
)

echo.
echo [OK] Dependencias verificadas e 100%% instaladas!
echo.

rem -------------------------------------------------------
rem 3) Instala Tesseract OCR 100% local automaticamente (UB-Mannheim)
rem -------------------------------------------------------
echo [2/5] Verificando Tesseract OCR local...
call :detect_tesseract
if defined TESSERACT_EXE goto :tesseract_ok

where winget.exe >nul 2>&1
if not errorlevel 1 (
  winget install --id UB-Mannheim.TesseractOCR -e --silent --accept-package-agreements --accept-source-agreements
  call :detect_tesseract
  if defined TESSERACT_EXE goto :tesseract_ok
)

echo Baixando instalador oficial do Tesseract OCR (UB-Mannheim)...
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/UB-Mannheim/tesseract/releases/latest' -Headers @{'User-Agent'='jarvis-installer'}; $asset=($rel.assets | Where-Object { $_.name -match 'tesseract-ocr-w64-setup.*\.exe$' } | Select-Object -First 1); if (-not $asset) { throw 'Instalador w64 nao encontrado' }; $out=Join-Path $env:TEMP 'jarvis_tesseract_setup.exe'; Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out -UseBasicParsing; Start-Process -FilePath $out -ArgumentList '/S' -Wait; Remove-Item $out -Force -ErrorAction SilentlyContinue"
call :detect_tesseract

:tesseract_ok
if defined TESSERACT_EXE (
  for %%T in ("%TESSERACT_EXE%") do set "TESS_DIR=%%~dpT"
  if not exist "%TESS_DIR%tessdata\por.traineddata" (
    powershell -NoProfile -Command "try { if ($env:TESS_DIR) { [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://github.com/tesseract-ocr/tessdata_fast/raw/main/por.traineddata' -OutFile (Join-Path $env:TESS_DIR 'tessdata\por.traineddata') -UseBasicParsing } } catch {}"
  )
  echo [OK] Tesseract OCR pronto!
) else (
  echo [AVISO] Tesseract OCR opcional nao instalado agora — o Jarvis segue normal com screenshots.
)

rem -------------------------------------------------------
rem 4) Garante navegador Chromium (usado se nao houver Chrome)
rem -------------------------------------------------------
echo.
echo [3/5] Verificando navegador de automacao (Chrome/Chromium)...
"%PYTHON_EXE%" -c "import os, pathlib; cands=[r'C:\Program Files\Google\Chrome\Application\chrome.exe', r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe', os.path.expandvars(r'%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe')]; pw=list(pathlib.Path(os.path.expandvars(r'%LOCALAPPDATA%\ms-playwright')).glob('chromium-*/chrome-win/chrome.exe')) if os.path.isdir(os.path.expandvars(r'%LOCALAPPDATA%\ms-playwright')) else []; raise SystemExit(0 if (any(os.path.isfile(p) for p in cands) or pw) else 1)"
if not errorlevel 1 (
  echo [OK] Navegador ja instalado ^(evitada reinstalacao desnecessaria^)!
) else (
  "%PYTHON_EXE%" -m playwright install chromium
  if errorlevel 1 (
    echo [AVISO] Chromium do Playwright indisponivel — o Jarvis usa o Google Chrome/Edge instalado.
  ) else (
    echo [OK] Navegador Chromium pronto!
  )
)

rem -------------------------------------------------------
rem 5) Prepara .env automaticamente (so pede chave se faltar)
rem -------------------------------------------------------
echo.
echo [4/5] Verificando arquivo .env (chaves de API)...
if not exist "%ENV_PATH%" (
  if exist "%ENV_EXAMPLE%" (
    copy /y "%ENV_EXAMPLE%" "%ENV_PATH%" >nul
    echo [OK] Arquivo .env criado a partir de .env.example.
  ) else (
    echo GEMINI_API_KEY=>"%ENV_PATH%"
    echo [OK] Arquivo .env basico criado.
  )
) else (
  echo [OK] Arquivo .env existente preservado ^(nao foi sobrescrito^).
)

"%PYTHON_EXE%" -c "import os, pathlib, sys; p = pathlib.Path(os.environ['ENV_PATH']); lines = p.read_text(encoding='utf-8-sig').splitlines() if p.is_file() else []; bad = {'', 'MY_GEMINI_API_KEY', 'SUA_CHAVE_AQUI', 'YOUR_API_KEY', 'YOUR_GEMINI_API_KEY'}; val = ''; [None for ln in lines]; val = next((ln.split('=',1)[1].strip().strip(chr(34)).strip(chr(39)) for ln in lines if ln.strip() and not ln.strip().startswith('#') and '=' in ln and ln.split('=',1)[0].strip().lstrip(chr(65279)).removeprefix('export ').strip().upper() == 'GEMINI_API_KEY'), ''); sys.exit(0 if val.upper() not in bad else 1)"
if errorlevel 1 (
  echo.
  echo ========================================================
  echo   CHAVE GEMINI_API_KEY OPCIONAL ^(MODO LIMITADO DISPONIVEL^)
  echo ========================================================
  echo Copie gratis em: https://aistudio.google.com/apikey
  echo Se deixar em branco e apertar Enter, o Jarvis abre em
  echo modo limitado ^(OpenRouter/Ollama/atalhos locais/Autonomia^).
  echo.
  set "NEW_KEY="
  set /p "NEW_KEY=Cole sua GEMINI_API_KEY ^(ou Enter para pular^): "
  if defined NEW_KEY (
    "%PYTHON_EXE%" -c "import os, pathlib, re; p = pathlib.Path(os.environ['ENV_PATH']); k = os.environ['NEW_KEY'].strip().strip(chr(34)).strip(chr(39)); content = p.read_text(encoding='utf-8-sig') if p.is_file() else ''; pat = re.compile(r'(?im)^\s*(?:export\s+)?GEMINI_API_KEY\s*=.*$'); updated = pat.sub(lambda m: 'GEMINI_API_KEY=' + k, content, count=1) if pat.search(content) else ('GEMINI_API_KEY=' + k + '\n' + content); p.write_text(updated, encoding='utf-8', newline='\r\n')"
    echo [OK] Chave salva automaticamente no .env!
  ) else (
    echo [OK] Seguindo em modo limitado multiprovedor — voce pode configurar depois na aba Autonomia.
  )
) else (
  echo [OK] Chave GEMINI_API_KEY ja configurada!
)

rem -------------------------------------------------------
rem 6) Cria atalho na Area de Trabalho e inicia direto!
rem -------------------------------------------------------
echo.
echo [5/5] Executando autoteste inicial, criando atalho e iniciando...
"%PYTHON_EXE%" "%AGENT_PATH%" --self-test
if errorlevel 1 (
  echo [AVISO] Autoteste inicial apontou alguma falha - confira jarvis_diagnostico.txt nesta pasta.
) else (
  echo [OK] Relatorio salvo em jarvis_diagnostico.txt
)
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $q = [char]34; $sc = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Jarvis.lnk'); $sc.TargetPath = (Join-Path $env:SystemRoot 'System32\wscript.exe'); $sc.Arguments = $q + $env:VBS_PATH + $q; $sc.WorkingDirectory = $env:SCRIPT_DIR_TRIM; $sc.Description = 'Jarvis - Gemini Live + Chat + Bandeja'; $sc.Save()" >nul 2>&1

echo.
echo ========================================================
echo   INSTALACAO CONCLUIDA!
echo   - Todos os 12 modulos obrigatorios passaram no autoteste
echo   - Relatorio completo salvo em jarvis_diagnostico.txt
echo   - O chat e o checkup de inicializacao abrem ja ja
echo   - Fechar a janela (X) minimiza para a bandeja do Windows
echo   - Para encerrar de verdade: botao direito na bandeja ^> Sair
echo ========================================================
if exist "%VBS_PATH%" (
  start "" wscript.exe "%VBS_PATH%"
) else (
  start "" "%PYTHONW%" "%AGENT_PATH%"
)
echo.
echo Pressione qualquer tecla para fechar esta janela.
pause >nul
exit /b 0

:deps_failed
echo.
echo ========================================================
echo   INSTALACAO INCOMPLETA - MODULOS FALTANDO
echo ========================================================
echo Nao foi possivel instalar ou importar estes modulos
echo mesmo apos 2 tentativas extras automaticas:
echo   %MISSING_MODULES%
echo.
echo O Jarvis NAO foi iniciado para evitar abrir incompleto.
echo Possiveis causas: internet instavel, proxy, firewall ou antivirus.
echo Tente novamente mais tarde dando dois cliques em instalar_e_iniciar.bat.
echo.
pause
exit /b 1

:verify_and_fix_module
set "CHECK_MOD=%~1"
set "CHECK_PKG=%~2"
"%PYTHON_EXE%" -c "import %CHECK_MOD%" >nul 2>&1
if not errorlevel 1 (
  echo [OK] %CHECK_MOD% ^(%CHECK_PKG%^)
  exit /b 0
)

echo.
echo [FALTANDO] Modulo "%CHECK_MOD%" ^(pacote "%CHECK_PKG%"^) falhou ao importar:
"%PYTHON_EXE%" -c "import %CHECK_MOD%"
echo.

echo [Tentativa 1/2] Reinstalando "%CHECK_PKG%" com saida visivel...
"%PYTHON_EXE%" -m pip install --upgrade --disable-pip-version-check %CHECK_PKG%
"%PYTHON_EXE%" -c "import %CHECK_MOD%" >nul 2>&1
if not errorlevel 1 (
  echo [RECUPERADO] %CHECK_MOD% ^(%CHECK_PKG%^) instalado e funcionando!
  exit /b 0
)

echo.
echo [Tentativa 2/2] Reinstalando "%CHECK_PKG%" ^(forcando sem cache^)...
"%PYTHON_EXE%" -m pip install --upgrade --force-reinstall --no-cache-dir --disable-pip-version-check %CHECK_PKG%
"%PYTHON_EXE%" -c "import %CHECK_MOD%" >nul 2>&1
if not errorlevel 1 (
  echo [RECUPERADO] %CHECK_MOD% ^(%CHECK_PKG%^) instalado e funcionando!
  exit /b 0
)

echo [FALHA] Nao foi possivel instalar "%CHECK_PKG%" ^(modulo "%CHECK_MOD%"^) apos 2 tentativas.
set "MISSING_MODULES=%MISSING_MODULES% %CHECK_PKG%(%CHECK_MOD%)"
set /a FAILED_COUNT+=1
exit /b 1

:detect_python
set "PYTHON_EXE="
for /f "delims=" %%I in ('where python.exe 2^>nul') do (
  echo %%I | find /i "WindowsApps" >nul
  if errorlevel 1 (
    if not defined PYTHON_EXE set "PYTHON_EXE=%%I"
  )
)
if defined PYTHON_EXE exit /b 0
for %%V in (Python313 Python312 Python311 Python310) do (
  if exist "%LOCALAPPDATA%\Programs\Python\%%V\python.exe" (
    set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\%%V\python.exe"
    exit /b 0
  )
  if exist "%ProgramFiles%\%%V\python.exe" (
    set "PYTHON_EXE=%ProgramFiles%\%%V\python.exe"
    exit /b 0
  )
)
exit /b 1

:detect_tesseract
set "TESSERACT_EXE="
for /f "delims=" %%T in ('where tesseract.exe 2^>nul') do (
  if not defined TESSERACT_EXE set "TESSERACT_EXE=%%T"
)
if defined TESSERACT_EXE exit /b 0
if exist "%ProgramFiles%\Tesseract-OCR\tesseract.exe" (
  set "TESSERACT_EXE=%ProgramFiles%\Tesseract-OCR\tesseract.exe"
  exit /b 0
)
if exist "%ProgramFiles(x86)%\Tesseract-OCR\tesseract.exe" (
  set "TESSERACT_EXE=%ProgramFiles(x86)%\Tesseract-OCR\tesseract.exe"
  exit /b 0
)
if exist "%LOCALAPPDATA%\Programs\Tesseract-OCR\tesseract.exe" (
  set "TESSERACT_EXE=%LOCALAPPDATA%\Programs\Tesseract-OCR\tesseract.exe"
  exit /b 0
)
if exist "%LOCALAPPDATA%\Tesseract-OCR\tesseract.exe" (
  set "TESSERACT_EXE=%LOCALAPPDATA%\Tesseract-OCR\tesseract.exe"
  exit /b 0
)
exit /b 1
