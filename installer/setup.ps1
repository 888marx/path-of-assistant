[CmdletBinding()]
param(
    [switch]$SkipShortcuts,
    [switch]$SkipLaunch,
    [switch]$NoPause
)

# Keep Continue so native tools writing warnings to stderr (pip, winget, agy)
# never trigger false terminating errors in Windows PowerShell 5.1.
$ErrorActionPreference = "Continue"

try {
    [Console]::Title = "Path of Assistant - Setup"
} catch {}

# Ensure TLS 1.2 for PowerShell 5.1 downloads (Python fallback installer)
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $ScriptDir
$BackendDir = Join-Path $RootDir "backend"
$DataDir = Join-Path $BackendDir "data"
$VenvDir = Join-Path $BackendDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$RequirementsFile = Join-Path $BackendDir "requirements.txt"
$EnvExampleFile = Join-Path $BackendDir ".env.example"
$EnvFile = Join-Path $BackendDir ".env"

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
$LogFile = Join-Path $DataDir "setup.log"

function Write-Log {
    param([string]$Message)
    $stamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    try {
        Add-Content -Path $LogFile -Value "[$stamp] $Message" -Encoding UTF8
    } catch {}
}

function Write-Step {
    param([string]$Number, [string]$Title)
    Write-Host ""
    Write-Host "[$Number] $Title" -ForegroundColor Yellow
    Write-Log "STEP [$Number] $Title"
}

function Write-Ok {
    param([string]$Message)
    Write-Host "  OK: $Message" -ForegroundColor Green
    Write-Log "OK: $Message"
}

function Write-Info {
    param([string]$Message)
    Write-Host "  $Message" -ForegroundColor Gray
    Write-Log "INFO: $Message"
}

function Write-WarnLine {
    param([string]$Message)
    Write-Host "  Note: $Message" -ForegroundColor DarkYellow
    Write-Log "WARN: $Message"
}

function Stop-WithError {
    param([string]$Headline, [string]$Details)
    Write-Host ""
    Write-Host "Setup could not finish: $Headline" -ForegroundColor Red
    if ($Details) {
        Write-Host ""
        Write-Host $Details -ForegroundColor White
    }
    Write-Host ""
    Write-Host "Setup log saved at: $LogFile" -ForegroundColor DarkGray
    Write-Log "ERROR: $Headline | $Details"
    if (-not $NoPause) {
        Write-Host ""
        Read-Host "Press Enter to close" | Out-Null
    }
    exit 1
}

function Update-SessionPath {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $extra = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\Scripts"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python311"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\Scripts")
    )
    $wgPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path $wgPkgs) {
        $agyDirs = Get-ChildItem -Path $wgPkgs -Directory -Filter "Google.AntigravityCLI*" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            Select-Object -ExpandProperty FullName
        if ($agyDirs) { $extra += $agyDirs }
    }
    $parts = @($userPath, $machinePath) + $extra + @($env:PATH) |
        Where-Object { $_ } |
        ForEach-Object { $_ -split ';' } |
        Where-Object { $_ -and (Test-Path $_) } |
        Select-Object -Unique
    if ($parts) {
        $env:PATH = ($parts -join ';')
    }
}

function Test-PythonCandidate {
    param([string]$ExePath)
    if (-not $ExePath -or -not (Test-Path $ExePath -PathType Leaf)) {
        return $null
    }
    if ($ExePath -like "*\Microsoft\WindowsApps\*") {
        return $null
    }
    try {
        $ver = & $ExePath -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $ver) { return $null }
        $ver = ($ver | Select-Object -First 1).Trim()
        if ($ver -match '^3\.(\d+)\.(\d+)$') {
            $minor = [int]$Matches[1]
            if ($minor -ge 11 -and $minor -le 13) {
                return @{ Path = $ExePath; Version = $ver }
            }
        }
    } catch {}
    return $null
}

function Find-PythonExe {
    $candidates = New-Object System.Collections.Generic.List[string]

    # 1. Windows py launcher (prefer 3.12, then 3.11, then 3.13)
    $pyCmd = Get-Command py -ErrorAction SilentlyContinue
    if ($pyCmd) {
        foreach ($tag in @("-3.12", "-3.11", "-3.13")) {
            try {
                $found = & $pyCmd.Source $tag -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $found) {
                    $candidates.Add(($found | Select-Object -First 1).Trim())
                }
            } catch {}
        }
    }

    # 2. python on PATH
    foreach ($cmd in (Get-Command python -All -ErrorAction SilentlyContinue)) {
        if ($cmd.Source) { $candidates.Add($cmd.Source) }
    }

    # 3. Standard user & system install locations
    foreach ($base in @(
        (Join-Path $env:LOCALAPPDATA "Programs\Python"),
        $env:ProgramFiles,
        "C:\"
    )) {
        foreach ($folder in @("Python312", "Python311", "Python313")) {
            $candidates.Add((Join-Path (Join-Path $base $folder) "python.exe"))
        }
    }

    $seen = @{}
    foreach ($cand in $candidates) {
        if (-not $cand) { continue }
        $key = $cand.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $hit = Test-PythonCandidate $cand
        if ($hit) { return $hit }
    }
    return $null
}

function Install-Python312 {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Info "Installing Python 3.12 via Windows Package Manager (winget)..."
        Write-Log "Running winget install Python.Python.3.12"
        # Out-Host keeps winget text on screen and out of the return value
        & $winget.Source install --id Python.Python.3.12 -e --source winget --scope user --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Host
        Update-SessionPath
        $found = Find-PythonExe
        if ($found) { return $found }
        Write-WarnLine "winget did not finish Python 3.12 setup; trying the official python.org installer..."
    }

    $pyUrl = "https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe"
    $pyInstaller = Join-Path $env:TEMP "poa-python-3.12.10-amd64.exe"
    Write-Info "Downloading Python 3.12 from python.org..."
    Write-Log "Downloading $pyUrl"
    try {
        Invoke-WebRequest -Uri $pyUrl -OutFile $pyInstaller -UseBasicParsing -TimeoutSec 180 -ErrorAction Stop
        Write-Info "Installing Python 3.12 for your user account (no admin needed)..."
        $proc = Start-Process -FilePath $pyInstaller `
            -ArgumentList "/quiet", "InstallAllUsers=0", "PrependPath=1", "Include_test=0", "Include_launcher=0" `
            -Wait -PassThru -ErrorAction Stop
        Write-Log "python.org installer exit code: $($proc.ExitCode)"
    } catch {
        Write-Log "Direct Python install failed: $($_.Exception.Message)"
    } finally {
        Remove-Item -Path $pyInstaller -Force -ErrorAction SilentlyContinue
    }

    Update-SessionPath
    return Find-PythonExe
}

function Find-AgyExe {
    $cmd = Get-Command agy -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }

    $linkPath = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\agy.exe"
    if (Test-Path $linkPath -PathType Leaf) {
        return $linkPath
    }

    $wgPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path $wgPkgs) {
        $found = Get-ChildItem -Path $wgPkgs -Directory -Filter "Google.AntigravityCLI*" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            ForEach-Object { Join-Path $_.FullName "agy.exe" } |
            Where-Object { Test-Path $_ -PathType Leaf } |
            Select-Object -First 1
        if ($found) { return $found }
    }

    $userBin = Join-Path $env:USERPROFILE ".antigravity\bin\agy.exe"
    if (Test-Path $userBin -PathType Leaf) {
        return $userBin
    }

    return $null
}

function Install-AgyCli {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        return $null
    }
    Write-Info "Installing Antigravity CLI (free Google AI engine)..."
    Write-Log "Running winget install Google.AntigravityCLI"
    # Out-Host keeps winget text on screen and out of the return value
    & $winget.Source install --id Google.AntigravityCLI -e --source winget --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Host
    Update-SessionPath
    return Find-AgyExe
}

function Get-ConfiguredProvider {
    # The AI chosen in an earlier setup; nothing on the first one
    if (-not (Test-Path $EnvFile)) { return $null }
    $line = Get-Content $EnvFile -ErrorAction SilentlyContinue | Where-Object { $_ -match '^CLI_PROVIDER=' } | Select-Object -Last 1
    $value = ("$line" -replace '^CLI_PROVIDER=', '').Trim()
    if ($value) { return $value }
    return "agy"
}

function Select-AiProvider {
    # The other tools are used as they are on this PC: Setup installs and signs in to Antigravity only
    $others = @{
        "2" = @{ Id = "codex"; Name = "Codex"; Install = "https://developers.openai.com/codex/cli"; SignIn = "codex login" }
        "3" = @{ Id = "opencode"; Name = "OpenCode"; Install = "https://opencode.ai/docs/"; SignIn = "opencode auth login" }
        "4" = @{ Id = "claude"; Name = "Claude Code"; Install = "https://code.claude.com/docs/en/setup"; SignIn = "claude" }
    }
    $guide = "https://github.com/888marx/path-of-assistant/blob/main/LOCAL-AI-GUIDE.md"
    $guideFile = Join-Path $RootDir "LOCAL-AI-GUIDE.md"
    while ($true) {
        Update-SessionPath
        $state = @{}
        foreach ($key in $others.Keys) {
            $found = Get-Command $others[$key].Id -CommandType Application, ExternalScript -ErrorAction SilentlyContinue
            $state[$key] = if ($found) { "found on this PC" } else { "not installed" }
        }
        Write-Host ""
        Write-Host "  Which AI should answer your questions?" -ForegroundColor Cyan
        Write-Host "    [1] Antigravity   free with a Google account, Setup installs it (recommended)"
        Write-Host "    [2] Codex         your own OpenAI Codex CLI ($($state['2']))"
        Write-Host "    [3] OpenCode      your own OpenCode CLI ($($state['3']))"
        Write-Host "    [4] Claude Code   your own Claude Code CLI ($($state['4']))"
        Write-Host "    [5] Local AI      runs on your own PC: no account, no limits (opens the guide)"
        Write-Host "        Guide:      $guide" -ForegroundColor Gray
        if (Test-Path $guideFile) { Write-Host "        Guide file: $guideFile" -ForegroundColor Gray }
        Write-Host "  You can change this later in the app's Settings." -ForegroundColor Gray
        $answer = "$(Read-Host '  Your choice (Enter = 1)')".Trim()
        if ($answer -eq "" -or $answer -eq "1") { return "agy" }
        if ($answer -eq "5") {
            Write-Info "The guide opens in your browser. It uses Ollama and OpenCode. When both are ready, choose 3 here."
            Write-Info "Or press Enter now and switch to it later in the app's Settings."
            try { Start-Process "$guide#option-b--want-to-run-100-locally-for-0-with-zero-limits" } catch {}
            continue
        }
        $choice = $others[$answer]
        if (-not $choice) {
            Write-WarnLine "Please type a number from 1 to 5."
            continue
        }
        if ($state[$answer] -eq "not installed") {
            Write-WarnLine "$($choice.Name) is not installed. Install it from $($choice.Install) and choose it again, or press Enter for Antigravity."
            continue
        }
        if ($choice.Id -eq "claude") {
            Write-Host ""
            Write-Host "  Anthropic does not allow Claude Pro/Max subscriptions in third-party apps and may" -ForegroundColor Yellow
            Write-Host "  suspend accounts. An Anthropic API key in Claude Code is the safe way." -ForegroundColor Yellow
            if ((Read-Host "  Use Claude Code anyway? [y/N]") -notmatch '^\s*[yY]') { continue }
        }
        Write-Info "If you are not signed in to $($choice.Name) yet, run '$($choice.SignIn)' in a terminal."
        if ($choice.Id -eq "opencode") { Write-Info "With a local model no sign-in is needed." }
        return $choice.Id
    }
}

function Write-DefaultEnvFile {
    param([string]$Provider = "agy")
    if (Test-Path $EnvFile) {
        Write-Ok "Keeping your existing backend/.env settings."
        return
    }
    if (-not (Test-Path $EnvExampleFile)) {
        Stop-WithError "Missing backend/.env.example." "Re-run the Path of Assistant installer to restore the app files."
    }
    $content = [System.IO.File]::ReadAllText($EnvExampleFile, [System.Text.Encoding]::UTF8)
    $content = $content -replace '(?m)^CLI_PROVIDER=.*$', "CLI_PROVIDER=$Provider"
    $content = $content -replace '(?m)^AGY_FAST_MODEL=.*$', 'AGY_FAST_MODEL=gemini-4-hydrogen-low'
    $content = $content -replace '(?m)^AGY_AUTO_MODEL=.*$', 'AGY_AUTO_MODEL=gemini-4-hydrogen-medium'
    $content = $content -replace '(?m)^AGY_DEEP_MODEL=.*$', 'AGY_DEEP_MODEL=gemini-4-hydrogen-high'
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($EnvFile, $content, $utf8NoBom)
    Write-Ok "Created backend/.env (AI: $Provider)."
}

function New-AppShortcuts {
    $wsh = New-Object -ComObject WScript.Shell
    $vbsPath = Join-Path $RootDir "launch_app.vbs"
    $iconPath = Join-Path $RootDir "assets\poe2-oracle.ico"
    $targets = @(
        [Environment]::GetFolderPath("Desktop"),
        (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs")
    )
    foreach ($dir in $targets) {
        if (-not $dir -or -not (Test-Path $dir)) { continue }
        $lnk = $wsh.CreateShortcut((Join-Path $dir "Path of Assistant.lnk"))
        $lnk.TargetPath = "wscript.exe"
        $lnk.Arguments = "`"$vbsPath`""
        $lnk.WorkingDirectory = $RootDir
        if (Test-Path $iconPath) {
            $lnk.IconLocation = "$iconPath,0"
        }
        $lnk.Description = "Path of Assistant - Path of Exile 2 Build & Mechanics Companion"
        $lnk.Save()
    }
    Write-Ok "Created Desktop and Start Menu shortcuts."
}

function Find-PoB2Install {
    $candidates = @(
        (Join-Path $env:APPDATA "Path of Building Community (PoE2)"),
        (Join-Path $env:LOCALAPPDATA "Programs\Path of Building Community (PoE2)"),
        (Join-Path $env:ProgramData "Path of Building Community (PoE2)"),
        (Join-Path $env:ProgramFiles "Path of Building Community (PoE2)")
    )
    foreach ($dir in $candidates) {
        if ($dir -and (Test-Path (Join-Path $dir "Launch.lua")) -and (Test-Path (Join-Path $dir "lua51.dll"))) {
            return $dir
        }
    }
    return $null
}

function Find-PoB2Exe {
    param([string]$PoB2Dir)
    if (-not $PoB2Dir -or -not (Test-Path $PoB2Dir)) { return $null }
    foreach ($name in @("Path of Building-PoE2.exe", "Path of Building.exe")) {
        $cand = Join-Path $PoB2Dir $name
        if (Test-Path $cand -PathType Leaf) { return $cand }
    }
    $any = Get-ChildItem -Path $PoB2Dir -Filter "Path of Building*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($any) { return $any.FullName }
    return $null
}

function Install-PoB2Portable {
    $dest = Join-Path $env:LOCALAPPDATA "Programs\Path of Building Community (PoE2)"
    $zipUrl = "https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/latest/download/PathOfBuildingCommunity-PoE2-Portable.zip"
    $zipPath = Join-Path $env:TEMP "poa-pob2-portable.zip"
    Write-Info "Downloading Path of Building 2 (portable, official GitHub release)..."
    Write-Log "Downloading $zipUrl"
    try {
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 300 -ErrorAction Stop
        Write-Info "Extracting Path of Building 2 to $dest..."
        if (Test-Path $dest) { Remove-Item -Path $dest -Recurse -Force -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Path $dest -Force | Out-Null
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $dest)
        if (-not (Test-Path (Join-Path $dest "Launch.lua"))) {
            $sub = Get-ChildItem -Path $dest -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($sub -and (Test-Path (Join-Path $sub.FullName "Launch.lua"))) {
                Get-ChildItem -Path $sub.FullName -Force | Move-Item -Destination $dest
                Remove-Item -Path $sub.FullName -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {
        Write-Log "PoB2 portable install failed: $($_.Exception.Message)"
        return $null
    } finally {
        Remove-Item -Path $zipPath -Force -ErrorAction SilentlyContinue
    }
    return Find-PoB2Install
}

function Set-EnvPoB2Dir {
    param([string]$PoB2Dir)
    if (-not $PoB2Dir -or -not (Test-Path $EnvFile)) { return }
    $content = [System.IO.File]::ReadAllText($EnvFile, [System.Text.Encoding]::UTF8)
    if ($content -match '(?m)^POB2_INSTALL_DIR=') {
        $content = $content -replace '(?m)^POB2_INSTALL_DIR=.*$', "POB2_INSTALL_DIR=$PoB2Dir"
    } else {
        $content = $content.TrimEnd() + "`nPOB2_INSTALL_DIR=$PoB2Dir`n"
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($EnvFile, $content, $utf8NoBom)
}

function Find-PoB2SavedBuild {
    param([string]$PoB2Dir)
    $docs = [Environment]::GetFolderPath("MyDocuments")
    $dirs = @(
        (Join-Path $docs "Path of Building (PoE2)\Builds"),
        (Join-Path $docs "Path of Building Community (PoE2)\Builds"),
        (Join-Path $env:APPDATA "Path of Building Community (PoE2)\Builds"),
        (Join-Path $env:APPDATA "Path of Building (PoE2)\Builds")
    )
    if ($PoB2Dir) {
        $dirs += (Join-Path $PoB2Dir "Builds")
        $dirs += (Join-Path $PoB2Dir "userdata\Path of Building (PoE2)\Builds")
    }
    foreach ($d in ($dirs | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique)) {
        $xml = Get-ChildItem -Path $d -Filter "*.xml" -Recurse -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1
        if ($xml) { return $xml.FullName }
    }
    return $null
}

# --- Main Setup Flow ---

Write-Host "==================================================" -ForegroundColor DarkYellow
Write-Host "  Path of Assistant - Windows Setup" -ForegroundColor Yellow
Write-Host "==================================================" -ForegroundColor DarkYellow
Write-Info "Install folder: $RootDir"
Write-Log "Starting setup in $RootDir"

Update-SessionPath

# [1/6] Python 3.11+
Write-Step "1/6" "Checking Python..."
$venvHealthy = $false
if (Test-Path $VenvPython) {
    $venvCheck = Test-PythonCandidate $VenvPython
    if ($venvCheck) {
        $venvHealthy = $true
        Write-Ok "Using existing app environment (Python $($venvCheck.Version))."
    }
}

$pythonInfo = $null
if (-not $venvHealthy) {
    $pythonInfo = Find-PythonExe
    if (-not $pythonInfo) {
        Write-Info "Python 3.11-3.13 was not found. Installing Python 3.12 (takes about 1 minute)..."
        $pythonInfo = Install-Python312
    }
    if (-not $pythonInfo) {
        Stop-WithError "Python 3.12 could not be installed automatically." `
            "Please download Python 3.12 from https://www.python.org/downloads/ (check 'Add python.exe to PATH'), then run Path of Assistant Setup again."
    }
    Write-Ok "Python $($pythonInfo.Version) found."
}

# [2/6] AI CLI: asked on the first setup only
Write-Step "2/6" "Choosing the AI..."
$provider = Get-ConfiguredProvider
$mayAsk = -not $provider -and -not $NoPause
if ($mayAsk) {
    $provider = Select-AiProvider
} elseif (-not $provider) {
    $provider = "agy"
}
$agyExe = $null
while ($provider -eq "agy") {
    $agyExe = Find-AgyExe
    if (-not $agyExe) { $agyExe = Install-AgyCli }
    if ($agyExe) {
        Write-Ok "Antigravity CLI found."
        break
    }
    if ($mayAsk) {
        Write-WarnLine "Antigravity could not be installed automatically. Install 'App Installer' from the Microsoft Store (or Antigravity CLI from https://antigravity.google/) and press Enter to try again, or choose another AI."
        $provider = Select-AiProvider
        continue
    }
    Stop-WithError "Antigravity CLI (agy) could not be installed automatically." `
        "Please install 'App Installer' from the Microsoft Store (or download Antigravity CLI from https://antigravity.google/), then run Path of Assistant Setup again."
}
if ($provider -ne "agy") {
    Write-Ok "Using $provider for the AI chat."
}

# [3/6] Python venv, packages & .env
Write-Step "3/6" "Setting up app environment..."
if (-not $venvHealthy) {
    if (Test-Path $VenvDir) {
        Write-Info "Recreating virtual environment..."
        Remove-Item -Path $VenvDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Info "Creating Python environment..."
    & $pythonInfo.Path -m venv $VenvDir
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $VenvPython)) {
        Stop-WithError "Could not create the Python virtual environment." `
            "Try closing any running Path of Assistant windows and running Setup again."
    }
}

Write-Info "Installing app packages (first time takes 1-2 minutes)..."
& $VenvPython -m pip install --upgrade pip --disable-pip-version-check --quiet 2>&1 | Out-Null
& $VenvPython -m pip install --disable-pip-version-check -r $RequirementsFile
if ($LASTEXITCODE -ne 0) {
    Stop-WithError "Could not install Python packages." `
        "Check your internet connection and run Path of Assistant Setup again."
}
Write-Ok "App packages installed."

Write-DefaultEnvFile -Provider $provider

# [4/6] Path of Building 2 & initial character import
Write-Step "4/6" "Checking Path of Building 2 & initial character..."
$pob2Dir = Find-PoB2Install
if (-not $pob2Dir) {
    $pob2Dir = Install-PoB2Portable
}
if ($pob2Dir) {
    Set-EnvPoB2Dir -PoB2Dir $pob2Dir
    Write-Ok "Path of Building 2 ready ($pob2Dir)."
    $savedBuild = Find-PoB2SavedBuild -PoB2Dir $pob2Dir
    if ($savedBuild) {
        Write-Ok "Saved character found ($(Split-Path -Leaf $savedBuild)) — Path of Assistant will auto-load it."
    } elseif (-not $NoPause) {
        $pob2Exe = Find-PoB2Exe -PoB2Dir $pob2Dir
        if ($pob2Exe) {
            Write-Host ""
            Write-Host "  No saved PoB2 character was found yet." -ForegroundColor Cyan
            Write-Host "  Path of Building 2 can open now so you can authorize with Path of Exile once," -ForegroundColor Gray
            Write-Host "  import your character (Import/Export Build -> Authorize -> Import), and press Ctrl+S." -ForegroundColor Gray
            Write-Host "  Path of Assistant will then load your character automatically on first launch." -ForegroundColor Gray
            $pobAnswer = "$(Read-Host '  Press Enter to open Path of Building 2 now, or type S to skip')".Trim()
            if ($pobAnswer -notmatch '^[sS]') {
                Write-Info "Opening Path of Building 2... Save your character (Ctrl+S), then close PoB2 or press Enter here."
                $pobProc = Start-Process -FilePath $pob2Exe -WorkingDirectory $pob2Dir -PassThru
                while (-not $pobProc.HasExited) {
                    Start-Sleep -Seconds 2
                    $savedBuild = Find-PoB2SavedBuild -PoB2Dir $pob2Dir
                    if ($savedBuild) {
                        Write-Ok "Detected saved character: $(Split-Path -Leaf $savedBuild)!"
                        break
                    }
                }
                if (-not $savedBuild) {
                    $savedBuild = Find-PoB2SavedBuild -PoB2Dir $pob2Dir
                }
                if ($savedBuild) {
                    Write-Ok "Character ready — Path of Assistant will load it automatically on startup."
                } else {
                    Write-Info "No character saved yet. Whenever you save one in PoB2 (Ctrl+S), Path of Assistant will pick it up automatically."
                }
            }
        } else {
            Write-Log "PoB2 executable not found in $pob2Dir."
        }
    }
} else {
    Write-WarnLine "Path of Building 2 could not be installed automatically. You can install it later for exact character DPS swaps."
}

# [5/6] Google Sign-In (only for Antigravity)
Write-Step "5/6" "Checking the AI sign-in..."
$signedIn = $false
if ($agyExe) {
    try {
        & $agyExe login --status 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { $signedIn = $true }
    } catch {}
}

if (-not $agyExe) {
    Write-Info "No Google sign-in needed for $provider."
} elseif ($signedIn) {
    Write-Ok "Already signed in to Google."
} else {
    Write-Host ""
    Write-Host "  A browser window will open so you can sign in with your free Google account." -ForegroundColor Cyan
    Write-Host "  No paid AI subscription or API key is needed." -ForegroundColor Gray
    Write-Host ""
    $loginArgs = @("login")
    while (-not $signedIn) {
        & $agyExe @loginArgs
        try {
            & $agyExe login --status 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) { $signedIn = $true }
        } catch {}
        if ($signedIn) {
            Write-Ok "Signed in to Google."
            break
        }
        if ($NoPause) {
            Write-WarnLine "Google sign-in was not completed. You can sign in later in the app's chat."
            break
        }
        Write-Host ""
        Write-Host "  Sign-in did not finish. What would you like to do?" -ForegroundColor Yellow
        Write-Host "    [Enter] Try again in the browser"
        Write-Host "    [C]     Sign in with a code (open a link yourself, then paste the code here)"
        Write-Host "    [N]     Skip for now"
        $answer = Read-Host "  Your choice"
        if ($answer -match '^[nN]') {
            Write-WarnLine "Skipped sign-in for now. The overlay still works, and you can sign in later in the app's chat."
            break
        }
        # Re-chosen on every failure, so Enter goes back to the browser after a code attempt
        $loginArgs = @("login")
        if ($answer -match '^\s*[cC]') { $loginArgs += "--no-browser" }
    }
}

# Verify agy models quietly so any first-run issue is logged
if ($signedIn) {
    try {
        $modelsOut = & $agyExe models 2>&1
        if ($LASTEXITCODE -eq 0) {
            Write-Log "agy models check succeeded."
        } else {
            Write-Log "agy models returned exit code ${LASTEXITCODE}: $modelsOut"
        }
    } catch {
        Write-Log "agy models check error: $($_.Exception.Message)"
    }
}

# [6/6] Shortcuts & Launch
Write-Step "6/6" "Finishing up..."
if (-not $SkipShortcuts) {
    New-AppShortcuts
}

if (-not $SkipLaunch) {
    Write-Info "Starting Path of Assistant..."
    $launchScript = Join-Path $RootDir "launch_app.ps1"
    & $launchScript

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:8765/api/health" -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) {
                $ready = $true
                break
            }
        } catch {}
        Start-Sleep -Milliseconds 500
    }

    Write-Host ""
    if ($ready) {
        Write-Host "All done! Path of Assistant is open." -ForegroundColor Green
        Write-Host "You can open it anytime from the Path of Assistant icon on your Desktop." -ForegroundColor White
    } else {
        Write-Host "Setup finished! Open Path of Assistant from your Desktop icon." -ForegroundColor Green
    }
    Write-Log "Setup finished (server_ready=$ready)."
    if (-not $NoPause) {
        Start-Sleep -Seconds 3
    }
} else {
    Write-Ok "Setup complete."
    Write-Log "Setup finished (SkipLaunch)."
}
