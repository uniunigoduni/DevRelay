[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$DialogHandledExitCode = 20
$MinNodeMajor = 20
$NodeWingetId = "OpenJS.NodeJS.LTS"
$NodeDownloadUrl = "https://nodejs.org/en/download"
$GuiPort = if ([string]$env:DEVRELAY_BOOTSTRAP_GUI_PORT -match '^\d+$') { [int]$env:DEVRELAY_BOOTSTRAP_GUI_PORT } else { 7318 }
$SetupPort = if ([string]$env:DEVRELAY_BOOTSTRAP_SETUP_PORT -match '^\d+$') { [int]$env:DEVRELAY_BOOTSTRAP_SETUP_PORT } else { 7319 }

$GuiRoot = $PSScriptRoot
$InternalRoot = Split-Path -Parent $GuiRoot
$StateDir = Join-Path $InternalRoot ".devrelay"
$LogPath = Join-Path $StateDir "launcher.log"
$FallbackLogPath = Join-Path ([IO.Path]::GetTempPath()) "devrelay-launcher.log"
$UpdateScript = Join-Path $InternalRoot "scripts\Update-DevRelayFromRelease.ps1"
$LauncherScript = Join-Path $InternalRoot "scripts\DevRelay-Launcher.ps1"
$GuiScript = Join-Path $GuiRoot "devrelay-gui.mjs"
$SetupStateScript = Join-Path $GuiRoot "setup\setup-state.mjs"
$SetupWizardScript = Join-Path $GuiRoot "setup\setup-wizard.mjs"
$GuiOutLog = Join-Path $StateDir "gui-startup.out.log"
$GuiErrLog = Join-Path $StateDir "gui-startup.err.log"
$script:ActiveLogPath = $LogPath

function Ensure-StateDir {
  try {
    [IO.Directory]::CreateDirectory($StateDir) | Out-Null
    $script:ActiveLogPath = $LogPath
    return $true
  } catch {
    $script:ActiveLogPath = $FallbackLogPath
    return $false
  }
}

function Write-BootstrapLog([string]$Level, [string]$Message) {
  $line = "{0} [{1}] {2}" -f (Get-Date).ToUniversalTime().ToString("o"), $Level.ToUpperInvariant(), $Message
  $targets = @($script:ActiveLogPath)
  if ($script:ActiveLogPath -ne $FallbackLogPath) { $targets += $FallbackLogPath }
  foreach ($target in $targets) {
    try {
      $parent = Split-Path -Parent $target
      if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        [IO.Directory]::CreateDirectory($parent) | Out-Null
      }
      if ((Test-Path -LiteralPath $target) -and ((Get-Item -LiteralPath $target).Length -gt 1048576)) {
        $backup = "$target.1"
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $target -Destination $backup -Force -ErrorAction SilentlyContinue
      }
      [IO.File]::AppendAllText($target, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      $script:ActiveLogPath = $target
      return
    } catch { }
  }
}

function Format-OutputTail([string]$Text, [int]$MaxLines = 15, [int]$MaxChars = 1200) {
  if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
  $lines = @($Text -split "\r?\n" | ForEach-Object { $_.TrimEnd() } | Where-Object { $_ -ne "" })
  if ($lines.Count -eq 0) { return "" }
  if ($lines.Count -gt $MaxLines) {
    $lines = $lines[($lines.Count - $MaxLines)..($lines.Count - 1)]
  }
  $joined = $lines -join [Environment]::NewLine
  if ($joined.Length -gt $MaxChars) {
    $joined = "...(truncated)" + [Environment]::NewLine + $joined.Substring($joined.Length - $MaxChars)
  }
  return $joined
}

function Read-Utf8TextSafe([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return "" }
  try { return [IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding($false))) }
  catch { return "" }
}

function Combine-ProcessOutput([string]$StdOut, [string]$StdErr) {
  $parts = @()
  if (-not [string]::IsNullOrWhiteSpace($StdOut)) { $parts += $StdOut.TrimEnd() }
  if (-not [string]::IsNullOrWhiteSpace($StdErr)) { $parts += $StdErr.TrimEnd() }
  return ($parts -join [Environment]::NewLine)
}

function Show-StartupDialog([string]$Message, [string]$Title = "DevRelay", [string]$Buttons = "OK", [string]$Icon = "Error") {
  Write-BootstrapLog "DIALOG" "$Title ($Buttons/$Icon): $($Message -replace '\r?\n', ' | ')"
  if ([string]$env:DEVRELAY_BOOTSTRAP_NO_DIALOG -eq "1") {
    $dialogLog = [string]$env:DEVRELAY_BOOTSTRAP_DIALOG_LOG
    if ($dialogLog) {
      try {
        $entry = [ordered]@{
          at = (Get-Date).ToUniversalTime().ToString("o")
          title = $Title
          buttons = $Buttons
          icon = $Icon
          message = $Message
        } | ConvertTo-Json -Compress -Depth 4
        [IO.File]::AppendAllText($dialogLog, $entry + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      } catch { }
    }
    if ($Buttons -eq "YesNo") { return "No" }
    return "OK"
  }

  try {
    Add-Type -AssemblyName System.Windows.Forms
    $mbButtons = if ($Buttons -eq "YesNo") { [Windows.Forms.MessageBoxButtons]::YesNo } else { [Windows.Forms.MessageBoxButtons]::OK }
    $mbIcon = if ($Icon -eq "Warning") {
      [Windows.Forms.MessageBoxIcon]::Warning
    } elseif ($Icon -eq "Information") {
      [Windows.Forms.MessageBoxIcon]::Information
    } else {
      [Windows.Forms.MessageBoxIcon]::Error
    }
    $owner = New-Object Windows.Forms.Form
    $owner.TopMost = $true
    $owner.StartPosition = [Windows.Forms.FormStartPosition]::CenterScreen
    $owner.ShowInTaskbar = $false
    $owner.Width = 0
    $owner.Height = 0
    try {
      $result = [Windows.Forms.MessageBox]::Show($owner, $Message, $Title, $mbButtons, $mbIcon)
      return [string]$result
    } finally {
      $owner.Dispose()
    }
  } catch {
    Write-BootstrapLog "WARN" "WinForms dialog failed ($($_.Exception.Message)); falling back to WScript.Shell.Popup."
    try {
      $btnFlag = if ($Buttons -eq "YesNo") { 4 } else { 0 }
      $iconFlag = if ($Icon -eq "Warning") { 48 } elseif ($Icon -eq "Information") { 64 } else { 16 }
      $popupFlags = $btnFlag + $iconFlag + 4096
      $shell = New-Object -ComObject WScript.Shell
      $code = $shell.Popup($Message, 0, $Title, $popupFlags)
      if ($code -eq 6) { return "Yes" }
      if ($code -eq 7) { return "No" }
      return "OK"
    } catch {
      Write-BootstrapLog "ERROR" "Fallback dialog failed: $($_.Exception.Message)"
      if ($Buttons -eq "YesNo") { return "No" }
      return "OK"
    }
  }
}

function Close-StartupSplash {
  $signalFile = $env:DEVRELAY_SPLASH_CLOSE_FILE
  if ($signalFile) {
    try { [IO.File]::WriteAllText($signalFile, "close`n", (New-Object Text.UTF8Encoding($false))) } catch { }
  }
}

function Show-AlreadyRunningDialog([string]$Kind, [int]$Port) {
  Close-StartupSplash
  $headline = if ($Kind -eq "setup") {
    "DevRelay Connection Setup is already running on 127.0.0.1:$Port."
  } else {
    "DevRelay is already running on 127.0.0.1:$Port."
  }
  $message = @(
    $headline,
    "",
    "If you do not see the window, it may be minimized, on another desktop, or running in another session (such as a background or SSH session). Close the existing DevRelay process and try again.",
    "",
    "Log: $($script:ActiveLogPath)"
  ) -join [Environment]::NewLine
  Write-BootstrapLog "INFO" $headline
  [void](Show-StartupDialog -Message $message -Title "DevRelay" -Buttons "OK" -Icon "Information")
  exit $DialogHandledExitCode
}

function Fail-WithDialog([string]$Summary, [string]$Details = "", [string]$Hint = "") {
  Close-StartupSplash
  $lines = @($Summary)
  $tail = Format-OutputTail $Details
  if ($tail) {
    $lines += ""
    $lines += $tail
  }
  if ($Hint) {
    $lines += ""
    $lines += $Hint
  }
  $lines += ""
  $lines += "Log: $($script:ActiveLogPath)"
  $message = $lines -join [Environment]::NewLine
  Write-BootstrapLog "ERROR" "$Summary$(if ($Details) { [Environment]::NewLine + $Details } else { '' })"
  [void](Show-StartupDialog -Message $message -Title "DevRelay" -Buttons "OK" -Icon "Error")
  exit $DialogHandledExitCode
}

function Quote-Arg([string]$Value) {
  if ($null -eq $Value -or $Value -eq "") { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + ($Value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

function Join-Args([string[]]$Arguments) {
  return (($Arguments | ForEach-Object { Quote-Arg $_ }) -join " ")
}

function Invoke-CapturedProcess([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory = $InternalRoot) {
  $tempDir = [IO.Path]::GetTempPath()
  $id = [Guid]::NewGuid().ToString("N")
  $outFile = Join-Path $tempDir "devrelay-bootstrap-$id.out.tmp"
  $errFile = Join-Path $tempDir "devrelay-bootstrap-$id.err.tmp"
  try {
    $argString = Join-Args $Arguments
    $proc = Start-Process -FilePath $FilePath -ArgumentList $argString -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput $outFile -RedirectStandardError $errFile -PassThru
    $null = $proc.Handle
    $proc.WaitForExit()
    $stdout = Read-Utf8TextSafe $outFile
    $stderr = Read-Utf8TextSafe $errFile
    return [pscustomobject]@{
      ExitCode = [int]$proc.ExitCode
      StdOut = $stdout
      StdErr = $stderr
      Combined = (Combine-ProcessOutput $stdout $stderr)
    }
  } finally {
    Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
  }
}

function Get-PowerShellExe {
  $cmd = Get-Command powershell.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $fallback = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
  if (Test-Path -LiteralPath $fallback) { return $fallback }
  return "powershell.exe"
}

function Refresh-ProcessPath {
  if ([string]$env:DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH -eq "1") { return }
  $segments = New-Object Collections.Generic.List[string]
  $seen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)

  $pfNode = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "nodejs" } else { "" }
  $pf86Node = if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} "nodejs" } else { "" }
  $localNode = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\nodejs" } else { "" }
  $sources = @(
    [Environment]::GetEnvironmentVariable("Path", "Machine"),
    [Environment]::GetEnvironmentVariable("Path", "User"),
    $env:Path,
    $pfNode,
    $pf86Node,
    $localNode
  )
  foreach ($source in $sources) {
    if ([string]::IsNullOrWhiteSpace($source)) { continue }
    foreach ($part in ($source -split ";")) {
      $trimmed = $part.Trim()
      if (-not $trimmed) { continue }
      if ($seen.Add($trimmed)) { $segments.Add($trimmed) }
    }
  }
  $env:Path = ($segments -join ";")
}

function Find-WingetExe {
  $cmd = Get-Command winget.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  if ($env:LOCALAPPDATA) {
    $candidate = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\winget.exe"
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

function Test-NodeToolchain {
  $node = Get-Command node.exe -ErrorAction SilentlyContinue
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $node -or -not $node.Source) {
    return [pscustomobject]@{
      Ok = $false
      Reason = "Node.js $MinNodeMajor or newer was not found."
      NodePath = $null
      NpmPath = if ($npm) { $npm.Source } else { $null }
      Version = $null
    }
  }

  $version = $null
  $major = -1
  try {
    $res = Invoke-CapturedProcess -FilePath $node.Source -Arguments @("-p", "process.versions.node")
    if ($res.ExitCode -ne 0) {
      return [pscustomobject]@{
        Ok = $false
        Reason = "Node.js ($($node.Source)) failed to run (exit code $($res.ExitCode))."
        NodePath = $node.Source
        NpmPath = if ($npm) { $npm.Source } else { $null }
        Version = $null
      }
    }
    $version = $res.StdOut.Trim()
    if ($version -match '^(\d+)\.') { $major = [int]$matches[1] }
  } catch {
    return [pscustomobject]@{
      Ok = $false
      Reason = "Node.js ($($node.Source)) could not be executed: $($_.Exception.Message)"
      NodePath = $node.Source
      NpmPath = if ($npm) { $npm.Source } else { $null }
      Version = $null
    }
  }

  if ($major -lt $MinNodeMajor) {
    $foundLabel = if ($version) { "Node.js $version" } else { "an unrecognized Node.js version" }
    return [pscustomobject]@{
      Ok = $false
      Reason = "Found $foundLabel at $($node.Source), but DevRelay requires Node.js $MinNodeMajor or newer."
      NodePath = $node.Source
      NpmPath = if ($npm) { $npm.Source } else { $null }
      Version = $version
    }
  }

  if (-not $npm -or -not $npm.Source) {
    return [pscustomobject]@{
      Ok = $false
      Reason = "Node.js $version was found, but npm (npm.cmd) is missing."
      NodePath = $node.Source
      NpmPath = $null
      Version = $version
    }
  }

  return [pscustomobject]@{
    Ok = $true
    Reason = ""
    NodePath = $node.Source
    NpmPath = $npm.Source
    Version = $version
  }
}

function Open-NodeDownloadPage {
  try { Start-Process $NodeDownloadUrl | Out-Null } catch { Write-BootstrapLog "WARN" "Could not open ${NodeDownloadUrl}: $($_.Exception.Message)" }
}

function Ensure-NodeToolchain {
  Refresh-ProcessPath
  $check = Test-NodeToolchain
  if ($check.Ok) { return $check }

  Write-BootstrapLog "ERROR" "Node.js toolchain check failed: $($check.Reason)"
  $wingetExe = if ([string]$env:DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH -eq "1") { $null } else { Find-WingetExe }

  if ($wingetExe) {
    $prompt = @(
      $check.Reason,
      "",
      "DevRelay requires Node.js $MinNodeMajor+ and npm to run.",
      "Install Node.js (LTS) using winget ($NodeWingetId) now?",
      "",
      "A console window and Windows permission prompt (UAC) may appear."
    ) -join [Environment]::NewLine
    $choice = Show-StartupDialog -Message $prompt -Title "DevRelay - Missing Dependency" -Buttons "YesNo" -Icon "Warning"
    if ($choice -ne "Yes") {
      Write-BootstrapLog "INFO" "User declined automatic Node.js installation."
      exit $DialogHandledExitCode
    }

    Write-BootstrapLog "INFO" "Launching winget to install $NodeWingetId."
    $wingetCode = -1
    try {
      $wingetArgs = Join-Args @("install", "--id", $NodeWingetId, "--accept-source-agreements", "--accept-package-agreements")
      $wingetProc = Start-Process -FilePath $wingetExe -ArgumentList $wingetArgs -Wait -PassThru
      $wingetCode = [int]$wingetProc.ExitCode
    } catch {
      Fail-WithDialog -Summary "Failed to launch winget to install Node.js." -Details $_.Exception.Message -Hint "Install Node.js $MinNodeMajor+ from $NodeDownloadUrl, then launch DevRelay again."
    }

    Write-BootstrapLog "INFO" "winget exited with code $wingetCode."
    Refresh-ProcessPath
    $recheck = Test-NodeToolchain
    if ($recheck.Ok) {
      Write-BootstrapLog "INFO" "Node.js $($recheck.Version) is now available at $($recheck.NodePath)."
      return $recheck
    }

    $failMessage = @(
      "Node.js installation did not complete successfully (winget exit code $wingetCode).",
      $recheck.Reason,
      "",
      "If a permission prompt was cancelled or a previous upgrade failed (for example MSI error 1603), close other Node.js processes and try installing manually.",
      "",
      "Open $NodeDownloadUrl in your browser?",
      "",
      "Log: $($script:ActiveLogPath)"
    ) -join [Environment]::NewLine
    Write-BootstrapLog "ERROR" "Node.js recheck failed after winget (exit code $wingetCode): $($recheck.Reason)"
    if ((Show-StartupDialog -Message $failMessage -Title "DevRelay - Dependency Setup Failed" -Buttons "YesNo" -Icon "Error") -eq "Yes") {
      Open-NodeDownloadPage
    }
    exit $DialogHandledExitCode
  }

  $manualMessage = @(
    $check.Reason,
    "",
    "DevRelay requires Node.js $MinNodeMajor+ and npm to run, and winget is not available on this machine.",
    "Open $NodeDownloadUrl to install Node.js manually?",
    "",
    "Log: $($script:ActiveLogPath)"
  ) -join [Environment]::NewLine
  if ((Show-StartupDialog -Message $manualMessage -Title "DevRelay - Missing Dependency" -Buttons "YesNo" -Icon "Warning") -eq "Yes") {
    Open-NodeDownloadPage
  }
  exit $DialogHandledExitCode
}

function Get-MissingRequiredFiles {
  $required = @(
    "scripts\DevRelay-Launcher.ps1",
    "gui\devrelay-gui.mjs",
    "gui\setup\setup-state.mjs",
    "gui\setup\setup-wizard.mjs",
    "gui\electron-host.cjs",
    "package.json",
    "package-lock.json"
  )
  $missing = @()
  foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $InternalRoot $relative))) {
      $missing += "internal\$relative"
    }
  }
  return $missing
}

function Test-LocalPortListening([int]$Port) {
  try {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($endpoint in $listeners) {
      if ($endpoint.Port -eq $Port) { return $true }
    }
    return $false
  } catch {
    return $true
  }
}

function Test-LocalHttpOk([string]$Url) {
  try {
    $uri = [Uri]$Url
    if ($uri.Port -gt 0 -and -not (Test-LocalPortListening $uri.Port)) {
      return $false
    }
    $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 1
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Invoke-DependencySetup([string]$PowerShellExe, [switch]$ForceSetup) {
  $args = @("-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $LauncherScript, "-SetupOnly", "-NoTunnel")
  if ($ForceSetup) { $args += "-ForceSetup" }
  Write-BootstrapLog "INFO" "Running dependency setup (ForceSetup=$([bool]$ForceSetup))."
  $result = Invoke-CapturedProcess -FilePath $PowerShellExe -Arguments $args -WorkingDirectory $InternalRoot
  if ($result.Combined) { Write-BootstrapLog "INFO" "Dependency setup output:$([Environment]::NewLine)$($result.Combined)" }
  return $result
}

function Test-RuntimeIntegrity([string]$NodeExe) {
  $issues = @()
  $entry = Join-Path $InternalRoot "dist\src\main.js"
  if (-not (Test-Path -LiteralPath $entry)) {
    $issues += "Built runtime entry is missing: internal\dist\src\main.js"
  }

  $checkScript = @'
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[2];
const missing = [];
let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
} catch (error) {
  console.error("Failed to read package.json: " + (error && error.message ? error.message : String(error)));
  process.exit(1);
}
for (const name of Object.keys(pkg.dependencies || {})) {
  const pkgJson = path.join(root, "node_modules", ...name.split("/"), "package.json");
  if (!fs.existsSync(pkgJson)) missing.push("Missing npm package: " + name);
}
try {
  const electronPath = require(require.resolve("electron", { paths: [root] }));
  if (typeof electronPath !== "string" || !electronPath || !fs.existsSync(electronPath)) {
    missing.push("Missing Electron executable: " + (electronPath || "(empty path)"));
  }
} catch (error) {
  missing.push("Electron check failed: " + (error && error.message ? error.message : String(error)));
}
if (missing.length > 0) {
  console.error(missing.join("\n"));
  process.exit(1);
}
'@
  $checkScriptPath = Join-Path ([IO.Path]::GetTempPath()) ("devrelay-integrity-" + [Guid]::NewGuid().ToString("N") + ".cjs")
  try {
    [IO.File]::WriteAllText($checkScriptPath, $checkScript, (New-Object Text.UTF8Encoding($false)))
    $res = Invoke-CapturedProcess -FilePath $NodeExe -Arguments @($checkScriptPath, $InternalRoot) -WorkingDirectory $InternalRoot
  } finally {
    Remove-Item -LiteralPath $checkScriptPath -Force -ErrorAction SilentlyContinue
  }
  if ($res.ExitCode -ne 0) {
    $detail = if ($res.Combined) { $res.Combined } else { "Dependency check exited with code $($res.ExitCode)." }
    $issues += @($detail -split "\r?\n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  }
  return [pscustomobject]@{
    Ok = ($issues.Count -eq 0)
    Details = ($issues -join [Environment]::NewLine)
  }
}

$mutex = $null
$ownsMutex = $false
try {
  Ensure-StateDir | Out-Null

  $mutex = New-Object Threading.Mutex($false, "Local\DevRelayGuiBootstrap")
  try {
    $ownsMutex = $mutex.WaitOne(0)
  } catch [Threading.AbandonedMutexException] {
    Write-BootstrapLog "WARN" "Recovered abandoned DevRelay bootstrap mutex."
    $ownsMutex = $true
  }
  if (-not $ownsMutex) { exit 0 }

  if (Test-LocalHttpOk "http://127.0.0.1:$GuiPort/api/state") {
    Show-AlreadyRunningDialog -Kind "gui" -Port $GuiPort
  }
  if (Test-LocalHttpOk "http://127.0.0.1:$SetupPort/api/progress") {
    Show-AlreadyRunningDialog -Kind "setup" -Port $SetupPort
  }

  Write-BootstrapLog "INFO" "Starting DevRelay desktop bootstrap."

  $missingFiles = @(Get-MissingRequiredFiles)
  if ($missingFiles.Count -gt 0) {
    Fail-WithDialog `
      -Summary "DevRelay cannot start because required application files are missing:" `
      -Details ($missingFiles -join [Environment]::NewLine) `
      -Hint "Restore the DevRelay checkout or reinstall DevRelay, then try again."
  }

  $powershellExe = Get-PowerShellExe

  if (Test-Path -LiteralPath $UpdateScript) {
    try {
      $updateResult = Invoke-CapturedProcess -FilePath $powershellExe -Arguments @("-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $UpdateScript) -WorkingDirectory $InternalRoot
      if ($updateResult.ExitCode -ne 0) {
        Write-BootstrapLog "WARN" "Release updater exited with code $($updateResult.ExitCode). $($updateResult.Combined)"
      } elseif ($updateResult.Combined) {
        Write-BootstrapLog "INFO" "Release updater output: $($updateResult.Combined)"
      }
    } catch {
      Write-BootstrapLog "WARN" "Release updater failed to run: $($_.Exception.Message)"
    }
  }

  $toolchain = Ensure-NodeToolchain

  # The Electron windows load from node_modules, so install and build before any window starts.
  # This also records the lockfile hash, so the first Start does not run npm ci under an open window.
  $setupResult = Invoke-DependencySetup -PowerShellExe $powershellExe
  if ($setupResult.ExitCode -ne 0) {
    Fail-WithDialog `
      -Summary "DevRelay could not install dependencies or build (exit code $($setupResult.ExitCode))." `
      -Details $setupResult.Combined `
      -Hint "Check your internet connection, Node.js/npm installation, and the log below."
  }

  $integrity = Test-RuntimeIntegrity -NodeExe $toolchain.NodePath
  if (-not $integrity.Ok) {
    Write-BootstrapLog "WARN" "Post-setup integrity check failed:$([Environment]::NewLine)$($integrity.Details)"
    $repairPrompt = @(
      "Some DevRelay runtime dependencies are missing or damaged:",
      "",
      (Format-OutputTail $integrity.Details),
      "",
      "Reinstall npm dependencies and rebuild now?",
      "",
      "Log: $($script:ActiveLogPath)"
    ) -join [Environment]::NewLine
    if ((Show-StartupDialog -Message $repairPrompt -Title "DevRelay - Damaged Dependencies" -Buttons "YesNo" -Icon "Warning") -ne "Yes") {
      Write-BootstrapLog "INFO" "User declined dependency repair."
      exit $DialogHandledExitCode
    }
    $repairResult = Invoke-DependencySetup -PowerShellExe $powershellExe -ForceSetup
    if ($repairResult.ExitCode -ne 0) {
      Fail-WithDialog `
        -Summary "DevRelay dependency repair failed (exit code $($repairResult.ExitCode))." `
        -Details $repairResult.Combined `
        -Hint "Check your internet connection and the log below."
    }
    $integrity = Test-RuntimeIntegrity -NodeExe $toolchain.NodePath
    if (-not $integrity.Ok) {
      Fail-WithDialog `
        -Summary "DevRelay runtime dependencies are still missing or damaged after repair." `
        -Details $integrity.Details `
        -Hint "Try running 'npm ci' and 'npm run build' in the internal directory, or check antivirus exclusions."
    }
  }

  $stateCheck = Invoke-CapturedProcess -FilePath $toolchain.NodePath -Arguments @($SetupStateScript, $InternalRoot) -WorkingDirectory $InternalRoot
  if ($stateCheck.ExitCode -eq 10) {
    Write-BootstrapLog "INFO" "Connection setup is incomplete; launching setup wizard."
    $wizardResult = Invoke-CapturedProcess -FilePath $toolchain.NodePath -Arguments @($SetupWizardScript) -WorkingDirectory $InternalRoot
    if ($wizardResult.ExitCode -ne 0) {
      Fail-WithDialog `
        -Summary "DevRelay Connection Setup failed to run (exit code $($wizardResult.ExitCode))." `
        -Details $wizardResult.Combined `
        -Hint "Check the log below for details."
    }
    $stateCheck = Invoke-CapturedProcess -FilePath $toolchain.NodePath -Arguments @($SetupStateScript, $InternalRoot) -WorkingDirectory $InternalRoot
    if ($stateCheck.ExitCode -eq 10) {
      Close-StartupSplash
      Write-BootstrapLog "INFO" "Setup wizard closed before completion; exiting."
      exit 0
    }
    if ($stateCheck.ExitCode -ne 0) {
      Fail-WithDialog `
        -Summary "DevRelay setup-state check failed after setup (exit code $($stateCheck.ExitCode))." `
        -Details $stateCheck.Combined
    }
  } elseif ($stateCheck.ExitCode -ne 0) {
    Fail-WithDialog `
      -Summary "DevRelay setup-state check failed (exit code $($stateCheck.ExitCode))." `
      -Details $stateCheck.Combined
  }

  Write-BootstrapLog "INFO" "Launching DevRelay GUI controller."
  $runtimeLogDir = Split-Path -Parent $script:ActiveLogPath
  $guiOutPath = if ($runtimeLogDir) { Join-Path $runtimeLogDir "gui-startup.out.log" } else { $GuiOutLog }
  $guiErrPath = if ($runtimeLogDir) { Join-Path $runtimeLogDir "gui-startup.err.log" } else { $GuiErrLog }
  $guiProc = Start-Process -FilePath $toolchain.NodePath -ArgumentList (Join-Args @($GuiScript)) -WorkingDirectory $InternalRoot -WindowStyle Hidden -RedirectStandardOutput $guiOutPath -RedirectStandardError $guiErrPath -PassThru
  $null = $guiProc.Handle

  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  $guiReady = $false
  while ([DateTime]::UtcNow -lt $deadline) {
    if (Test-LocalHttpOk "http://127.0.0.1:$GuiPort/api/state") {
      $guiReady = $true
      break
    }
    $guiProc.Refresh()
    if ($guiProc.HasExited) { break }
    Start-Sleep -Milliseconds 50
  }

  if ($guiReady) {
    Start-Sleep -Milliseconds 400
    $guiProc.Refresh()
    if ($guiProc.HasExited -and ($guiProc.ExitCode -ne 0 -or -not (Test-LocalHttpOk "http://127.0.0.1:$GuiPort/api/state"))) {
      $startupOutput = Combine-ProcessOutput (Read-Utf8TextSafe $guiOutPath) (Read-Utf8TextSafe $guiErrPath)
      Fail-WithDialog `
        -Summary "DevRelay closed immediately after starting (exit code $($guiProc.ExitCode))." `
        -Details $startupOutput `
        -Hint "Check the latest session folder under internal\.devrelay\logs\ as well as the log below."
    }
    Write-BootstrapLog "INFO" "DevRelay GUI controller is ready on 127.0.0.1:$GuiPort."
    exit 0
  }

  $guiProc.Refresh()
  if ($guiProc.HasExited) {
    if (Test-LocalHttpOk "http://127.0.0.1:$GuiPort/api/state") {
      Show-AlreadyRunningDialog -Kind "gui" -Port $GuiPort
    }
    $startupOutput = Combine-ProcessOutput (Read-Utf8TextSafe $guiOutPath) (Read-Utf8TextSafe $guiErrPath)
    Fail-WithDialog `
      -Summary "DevRelay exited before its window became ready (exit code $($guiProc.ExitCode))." `
      -Details $startupOutput `
      -Hint "Verify port $GuiPort is free, Electron can run, and check internal\.devrelay\logs\."
  }

  Write-BootstrapLog "WARN" "DevRelay GUI process (PID $($guiProc.Id)) did not answer on 127.0.0.1:$GuiPort within 15 seconds; leaving it running."
  exit 0
} catch {
  $detail = $_.Exception.Message
  if ($_.ScriptStackTrace) {
    $detail = $detail + [Environment]::NewLine + $_.ScriptStackTrace
  }
  Fail-WithDialog -Summary "DevRelay could not start due to an unexpected error." -Details $detail
} finally {
  if ($null -ne $mutex) {
    if ($ownsMutex) { try { $mutex.ReleaseMutex() } catch { } }
    $mutex.Dispose()
  }
}
