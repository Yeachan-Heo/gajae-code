# GJC Coding Agent Installer for Windows (standalone binary, no Bun required)
# Usage: irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1 | iex
#
# Or with options:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1)))
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1))) -Channel nightly
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1))) -Ref v0.15.0
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1))) -Source
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1))) -Source -Ref main

param(
    [switch]$Source,
    [switch]$Binary,
    [ValidateSet("stable", "nightly")]
    [string]$Channel = "stable",
    [string]$Ref
)

$ErrorActionPreference = "Stop"

# Windows PowerShell 5.1 runs on .NET Framework, which may still default to
# TLS 1.0; GitHub requires TLS 1.2+, so opt in explicitly.
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Repo = "Yeachan-Heo/gajae-code"
$Package = "@gajae-code/coding-agent"
$InstallDir = if ($env:GJC_INSTALL_DIR) { $env:GJC_INSTALL_DIR } else { "$env:LOCALAPPDATA\gjc" }
$GithubApi = if ($env:GJC_GITHUB_API) { $env:GJC_GITHUB_API } else { "https://api.github.com" }
$GithubReleases = if ($env:GJC_GITHUB_RELEASES) { $env:GJC_GITHUB_RELEASES } else { "https://github.com/$Repo/releases/download" }
$MinimumBunVersion = "1.3.14"
$BinarySha256Asset = "gajae-release-binaries.sha256"
$BinaryManifestAsset = "gajae-release-binaries-v1.json"
$UserAgent = "gjc-install"
$script:TelegramTransitionLockFile = $null
$script:TelegramTransitionLockContent = $null

function Test-TrustedGithubUri {
    param([string]$Uri)
    try {
        $parsed = [Uri]$Uri
        return $parsed.Scheme -eq "https" -and ($parsed.Host -eq "api.github.com" -or $parsed.Host -eq "github.com")
    } catch {
        return $false
    }
}

function Assert-OfficialGithubOrigins {
    $api = $GithubApi.TrimEnd("/")
    $releases = $GithubReleases.TrimEnd("/")
    $expectedReleases = "https://github.com/$Repo/releases/download"
    if ($api -ne "https://api.github.com") {
        throw "GJC_GITHUB_API must be https://api.github.com (got $GithubApi)."
    }
    if ($releases -ne $expectedReleases) {
        throw "GJC_GITHUB_RELEASES must be $expectedReleases (got $GithubReleases)."
    }
}

function Get-GithubHeaders {
    param([string]$Uri)
    $headers = @{
        "User-Agent" = $UserAgent
        "Accept" = "application/vnd.github+json"
        "X-GitHub-Api-Version" = "2022-11-28"
    }
    $token = $env:GITHUB_TOKEN
    if (-not $token) { $token = $env:GH_TOKEN }
    if ($token -and (Test-TrustedGithubUri $Uri)) {
        $headers["Authorization"] = "Bearer $token"
    }
    return $headers
}

function Test-SafeReleaseTag {
    param([string]$Tag)
    if (-not $Tag) { return $false }
    if ($Tag -match '[/\\;|&`$]|(\.\.)') { return $false }
    return $Tag -match '^v[A-Za-z0-9][A-Za-z0-9._-]*$'
}

function Test-StableReleaseTag {
    param([string]$Tag)
    return $Tag -match '^v\d+\.\d+\.\d+$'
}

function Test-NightlyReleaseTag {
    param([string]$Tag)
    return $Tag -match '^v\d+\.\d+\.\d+-nightly\.\d+\.\d+\.g[0-9a-f]+$'
}

function Test-ReleaseTag {
    param([string]$Tag)
    return (Test-StableReleaseTag $Tag) -or (Test-NightlyReleaseTag $Tag)
}

function Get-WindowsBinaryName {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    if ($arch -eq "ARM64") {
        throw "Unsupported architecture: ARM64. Prebuilt Windows binaries are published for x64 only."
    }
    if ($arch -eq "x86") {
        throw "Unsupported architecture: x86. Prebuilt Windows binaries are published for x64 only."
    }
    if ($arch -and $arch -ne "AMD64") {
        throw "Unsupported architecture: $arch. Prebuilt Windows binaries are published for x64 only."
    }
    return "gjc-windows-x64.exe"
}

function Test-BunInstalled {
    try {
        $null = Get-Command bun -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Get-BunVersion {
    try {
        $versionText = (bun --version 2>$null)
        if (-not $versionText) {
            return $null
        }

        $clean = $versionText.Trim().Split("-")[0]
        return [version]$clean
    } catch {
        return $null
    }
}

function Test-BunVersion {
    param([string]$MinimumVersion)

    $currentVersion = Get-BunVersion
    if (-not $currentVersion) {
        return $false
    }

    return $currentVersion -ge [version]$MinimumVersion
}

function Assert-BunVersion {
    param([string]$MinimumVersion)

    if (-not (Test-BunVersion $MinimumVersion)) {
        $current = Get-BunVersion
        $currentText = if ($current) { $current.ToString() } else { "unknown" }
        throw @"
Bun $MinimumVersion or newer is required for -Source. Current version: $currentText.
Install or upgrade Bun yourself: https://bun.sh/docs/installation
This installer never downloads Bun.
"@
    }
}

function Test-GitInstalled {
    try {
        $null = Get-Command git -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Test-GitLfsInstalled {
    try {
        $null = Get-Command git-lfs -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Find-BashShell {
    $gitBash = "C:\Program Files\Git\bin\bash.exe"
    if (Test-Path $gitBash) {
        return $gitBash
    }

    try {
        $bashCmd = Get-Command bash.exe -ErrorAction Stop
        return $bashCmd.Source
    } catch {
        return $null
    }
}

function Configure-BashShell {
    try {
        $settingsDir = Join-Path $env:USERPROFILE ".gjc\agent"
        $settingsFile = Join-Path $settingsDir "settings.json"

        if (Test-Path $settingsFile) {
            try {
                $existingSettings = Get-Content $settingsFile -Raw | ConvertFrom-Json
                if ($existingSettings.shellPath) {
                    Write-Host "Bash shell already configured: $($existingSettings.shellPath)" -ForegroundColor Cyan
                    return
                }
            } catch {
                # Invalid JSON, we'll overwrite it
            }
        }

        $bashPath = Find-BashShell

        if ($bashPath) {
            Write-Host "Found bash shell: $bashPath" -ForegroundColor Cyan

            if (-not (Test-Path $settingsDir)) {
                New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
            }

            $settings = @{}
            if (Test-Path $settingsFile) {
                try {
                    $parsed = Get-Content $settingsFile -Raw | ConvertFrom-Json
                    if ($parsed) {
                        foreach ($prop in $parsed.PSObject.Properties) {
                            $settings[$prop.Name] = $prop.Value
                        }
                    }
                } catch {
                    $settings = @{}
                }
            }

            $settings["shellPath"] = $bashPath
            $settings | ConvertTo-Json -Depth 10 | Set-Content $settingsFile -Encoding UTF8
            Write-Host "Configured shell path in $settingsFile" -ForegroundColor Green
        } else {
            Write-Host ""
            Write-Host "No bash shell found." -ForegroundColor Yellow
            Write-Host "  GJC requires a bash shell on Windows. Options:" -ForegroundColor Yellow
            Write-Host "    1. Install Git for Windows: https://git-scm.com/download/win" -ForegroundColor Yellow
            Write-Host "    2. Use WSL, Cygwin, or MSYS2" -ForegroundColor Yellow
            Write-Host ""
            Write-Host "  After installing, you can set a custom path in:" -ForegroundColor Yellow
            Write-Host "    $settingsFile" -ForegroundColor Yellow
            Write-Host '    { "shellPath": "C:\\path\\to\\bash.exe" }' -ForegroundColor Yellow
        }
    } catch {
        Write-Host "Could not configure bash shell: $_" -ForegroundColor Yellow
    }
}

function Get-FileSha256Lower {
    param([string]$Path)
    return (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-ChecksumForAsset {
    param(
        [string]$SumsPath,
        [string]$AssetName
    )
    foreach ($line in Get-Content -Path $SumsPath) {
        $parts = $line.Trim() -split '\s+'
        if ($parts.Count -ge 2) {
            $name = $parts[1].TrimStart('*').TrimStart('.', '\', '/')
            $name = Split-Path -Leaf $name
            if ($name -eq $AssetName) {
                return $parts[0].ToLowerInvariant()
            }
        }
    }
    return $null
}

function Resolve-ReleaseTag {
    $headers = Get-GithubHeaders -Uri "$GithubApi/"
    if ($Ref) {
        if (-not (Test-ReleaseTag $Ref)) {
            throw "Invalid -Ref '$Ref'. Expected a GitHub release tag like v0.15.0 or v0.15.0-nightly.1.1.gabc."
        }
        Write-Host "Fetching release $Ref..."
        try {
            $Release = Invoke-RestMethod -Uri "$GithubApi/repos/$Repo/releases/tags/$Ref" -Headers $headers
        } catch {
            throw "Release tag not found: $Ref`nFor branch/commit source installs, use -Source with -Ref and an existing Bun."
        }
        return $Release.tag_name
    }

    if ($Channel -eq "nightly") {
        Write-Host "Fetching latest nightly GitHub prerelease..."
        $releases = Invoke-RestMethod -Uri "$GithubApi/repos/$Repo/releases?per_page=40" -Headers $headers
        foreach ($candidate in $releases) {
            if ($candidate.prerelease -eq $true -and $candidate.draft -eq $false -and (Test-SafeReleaseTag $candidate.tag_name) -and $candidate.tag_name -match '^v\d+\.\d+\.\d+-nightly\.\d+\.\d+\.g[0-9a-f]+$') {
                return $candidate.tag_name
            }
        }
        throw "The nightly channel has no published GitHub prerelease yet; it is populated by the scheduled nightly workflow."
    }

    Write-Host "Fetching latest stable GitHub release..."
    $Release = Invoke-RestMethod -Uri "$GithubApi/repos/$Repo/releases/latest" -Headers $headers
    return $Release.tag_name
}

function Get-WebExceptionStatus {
    param($ErrorRecord)
    try {
        if ($ErrorRecord.Exception.Data.Contains("HttpStatus")) { return [int]$ErrorRecord.Exception.Data["HttpStatus"] }
        return [int]$ErrorRecord.Exception.Response.StatusCode
    } catch {
        return 0
    }
}

function Get-DefaultProxyUri {
    param([string]$Uri)
    # The proxy Invoke-WebRequest would use for $Uri ([WebRequest]::DefaultWebProxy: the system setting
    # plus any session override), or $null for a direct connection. It is resolved once for the first
    # URL, so a PAC with different rules for the redirect host is not honoured by curl.exe.
    $target = [System.Uri]$Uri
    $proxy = [System.Net.WebRequest]::DefaultWebProxy
    if (-not $proxy -or $proxy.IsBypassed($target)) { return $null }
    $proxyUri = $proxy.GetProxy($target)
    if ($proxyUri -and $proxyUri.AbsoluteUri -ne $target.AbsoluteUri) { return $proxyUri.AbsoluteUri }
    return $null
}

function Save-ReleaseAsset {
    param(
        [string]$Uri,
        [string]$OutFile,
        [switch]$ShowProgress
    )
    # curl.exe, not powershell.exe, downloads: on one machine (AhnLab V3 installed; link unproven) every
    # download from the powershell.exe process was 0.3-0.55 MB/s while curl.exe ran at 46-84 MB/s.
    $curl = Join-Path $env:SystemRoot "System32\curl.exe"
    if (Test-Path -LiteralPath $curl) {
        $arguments = @("--location", "--show-error", "--connect-timeout", "30", "--speed-limit", "1024", "--speed-time", "120", "--user-agent", $UserAgent, "--output", $OutFile, "--write-out", "%{http_code}")
        $arguments += if ($ShowProgress) { "--progress-bar" } else { "--silent" }
        $proxyUri = Get-DefaultProxyUri -Uri $Uri
        $arguments += if ($proxyUri) { @("--proxy", $proxyUri, "--proxy-anyauth", "--proxy-user", ":") } else { @("--noproxy", "*") }
        # curl writes progress and errors to stderr. Hosts that turn native stderr into error records
        # (ISE, remoting, PSNativeCommandUseErrorActionPreference) would throw under the script's Stop
        # preference before the exit code is read, so both preferences are relaxed around the call only.
        $previousErrorAction = $ErrorActionPreference
        $previousNativeErrorAction = $PSNativeCommandUseErrorActionPreference
        $ErrorActionPreference = "Continue"
        $PSNativeCommandUseErrorActionPreference = $false
        try {
            $statusText = & $curl @arguments $Uri
            $curlExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorAction
            $PSNativeCommandUseErrorActionPreference = $previousNativeErrorAction
        }
        $status = 0
        [void][int]::TryParse([string]($statusText | Where-Object { $_ -is [string] } | Select-Object -Last 1), [ref]$status)
        if ($curlExit -eq 0 -and $status -ge 200 -and $status -lt 300) { return }
        Remove-Item -Force -LiteralPath $OutFile -ErrorAction SilentlyContinue
        $reason = "HTTP $status, curl exit $curlExit"
        if ($status -ge 400) {
            $failure = New-Object System.Exception "Download failed ($reason): $Uri"
            $failure.Data["HttpStatus"] = $status
            throw $failure
        }
        Write-Warning "curl.exe could not download $Uri ($reason); retrying with Invoke-WebRequest."
    }
    if ($ShowProgress) { Write-Host "Downloading with Invoke-WebRequest, which shows no progress; this can take several minutes." }
    $previousProgress = $ProgressPreference
    $ProgressPreference = "SilentlyContinue"
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile -Headers @{ "User-Agent" = $UserAgent }
    } finally {
        $ProgressPreference = $previousProgress
    }
}

function Get-IOErrorCode {
    param($ErrorRecord)
    $exception = $ErrorRecord.Exception
    while ($exception.InnerException) { $exception = $exception.InnerException }
    return $exception.HResult -band 0xFFFF
}

function Move-InstallFile {
    param(
        [string]$Source,
        [string]$Destination
    )
    # No-overwrite rename: fails if $Destination exists. Windows refuses to delete a running exe
    # but allows renaming it.
    [System.IO.File]::Move($Source, $Destination)
}

function Stop-OnUpdaterLockDirectory {
    param([string]$LockPath)
    # `gjc update` locks with a directory holding an `info` record (JSON with the owner pid). It
    # has no DeleteOnClose, so a killed update leaves it behind. Only the updater's identity-
    # checked removal may reclaim it; the installer reports who holds it and how to clear it.
    $ownerPid = 0
    $infoPath = Join-Path $LockPath "info"
    try {
        $stream = New-Object System.IO.FileStream($infoPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
        try {
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            $record = $reader.ReadToEnd() | ConvertFrom-Json
            if ($record -and $record.pid) { [void][int]::TryParse([string]$record.pid, [ref]$ownerPid) }
        } finally {
            $stream.Dispose()
        }
    } catch {}
    if ($ownerPid -gt 0) {
        $state = if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { "is still running" } else { "has exited" }
        $owner = "'gjc update' (pid $ownerPid, which $state)"
    } else {
        $owner = "'gjc update' (owner unreadable)"
    }
    throw "The GJC install lock in $InstallDir is held by $owner (lock directory: $LockPath). Wait for that update to finish and retry. If no gjc update is running, close every gjc process, delete the directory $LockPath yourself, and retry; this installer never removes it."
}

function Enter-InstallLock {
    param(
        [string]$LockFile,
        [string]$LockLine
    )
    # The lock is an open handle, not just a file. FileShare.None makes a second installer's open
    # fail while this one runs, and DeleteOnClose makes Windows remove the file whenever the handle
    # closes, including when the window is closed or the process is killed mid-download. So an
    # interrupted install never strands a lock that blocks every later install.
    $ERROR_FILE_NOT_FOUND = 2
    $ERROR_SHARING_VIOLATION = 32
    $ERROR_FILE_EXISTS = 80
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $stream = New-Object System.IO.FileStream($LockFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::DeleteOnClose)
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($LockLine + "`n")
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush()
            return $stream
        } catch {
            # `gjc update`'s lock is a directory at this path; creating a file there fails with access
            # denied. Classify after the failure rather than checking beforehand, so a directory
            # created at any moment is reported instead of surfacing as a raw .NET error.
            if ([System.IO.Directory]::Exists($LockFile)) { Stop-OnUpdaterLockDirectory -LockPath $LockFile }
            $code = Get-IOErrorCode $_
            if ($code -ne $ERROR_FILE_EXISTS -and $code -ne $ERROR_SHARING_VIOLATION) { throw }
        }
        # A lock file exists. Installers that hold it keep it unopenable; a file this one can open
        # was left by an installer that published its lock and closed the handle (releases before
        # this lock format). Reclaim it only when its recorded PID is no longer running: a live PID
        # may still be such an installer, so that case fails closed as before.
        $legacy = $null
        try {
            $legacy = New-Object System.IO.FileStream($LockFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Delete)
        } catch {
            if ([System.IO.Directory]::Exists($LockFile)) { Stop-OnUpdaterLockDirectory -LockPath $LockFile }
            if ((Get-IOErrorCode $_) -eq $ERROR_FILE_NOT_FOUND) { continue }
            throw "Another GJC installer is already running in $InstallDir (lock: $LockFile). Wait for it to finish, then retry."
        }
        try {
            $reader = New-Object System.IO.StreamReader($legacy, [System.Text.Encoding]::UTF8, $false, 1024, $true)
            $ownerLine = $reader.ReadLine()
            $ownerPid = 0
            if (-not ($ownerLine -match '^(\d+) [0-9a-f]{32}$') -or -not [int]::TryParse($Matches[1], [ref]$ownerPid)) {
                throw "Unrecognized GJC installer lock in $InstallDir (lock: $LockFile). Remove it only after confirming no installer is running."
            }
            if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) {
                throw "Another GJC installer (pid $ownerPid) may still be running in $InstallDir (lock: $LockFile). Wait for it to finish, or remove the lock after confirming that process is not an installer."
            }
            # $legacy is open without Read/Write sharing, so no other installer can open this file
            # during the PID check. The delete itself is by path; it cannot remove a lock a
            # successor created, because that lock is DeleteOnClose and held with FileShare.None.
            [System.IO.File]::Delete($LockFile)
            Write-Host "Removed a stale installer lock left by exited pid $ownerPid"
        } finally {
            $legacy.Dispose()
        }
    }
    throw "Another GJC installer is already running in $InstallDir (lock: $LockFile). Wait for it to finish, then retry."
}

function Assert-Checksum {
    param(
        [string]$Tag,
        [string]$AssetName,
        [string]$DownloadedPath
    )

    $sumsUrl = "$GithubReleases/$Tag/$BinarySha256Asset"
    $sumsTmp = Join-Path $InstallDir (".gjc.sha256." + [System.Guid]::NewGuid().ToString("N"))
    $manifestUrl = "$GithubReleases/$Tag/$BinaryManifestAsset"
    $manifestTmp = Join-Path $InstallDir (".gjc.manifest." + [System.Guid]::NewGuid().ToString("N"))
    try {
        $sumsMissing = $false
        try {
            Save-ReleaseAsset -Uri $sumsUrl -OutFile $sumsTmp
            $expected = Get-ChecksumForAsset -SumsPath $sumsTmp -AssetName $AssetName
            if (-not $expected -or $expected -notmatch '^[0-9a-f]{64}$') {
                throw "Release checksum file $BinarySha256Asset did not list $AssetName"
            }
            $actual = Get-FileSha256Lower $DownloadedPath
            if ($actual -ne $expected) {
                throw "Checksum mismatch for ${AssetName}: expected $expected, got $actual. Existing install was not changed."
            }
            Write-Host "Verified SHA-256 for $AssetName"
            return
        } catch {
            if ($_.Exception.Message -match "Checksum mismatch|did not list") { throw }
            $status = Get-WebExceptionStatus $_
            if ($status -eq 404) { $sumsMissing = $true }
            else { throw "Integrity asset $BinarySha256Asset could not be fetched (HTTP $status): $_. Existing install was not changed." }
        }

        try {
            Save-ReleaseAsset -Uri $manifestUrl -OutFile $manifestTmp
            $manifest = Get-Content $manifestTmp -Raw | ConvertFrom-Json
            foreach ($entry in $manifest.binaries) {
                if ($entry.name -eq $AssetName) {
                    $expected = [string]$entry.sha256
                    if ($expected -notmatch '^[0-9a-f]{64}$') {
                        throw "Release manifest listed an invalid checksum for $AssetName"
                    }
                    $actual = Get-FileSha256Lower $DownloadedPath
                    if ($actual -ne $expected) {
                        throw "Checksum mismatch for ${AssetName}: expected $expected, got $actual. Existing install was not changed."
                    }
                    Write-Host "Verified SHA-256 for $AssetName from $BinaryManifestAsset"
                    return
                }
            }
            throw "Release manifest $BinaryManifestAsset did not list $AssetName"
        } catch {
            if ($_.Exception.Message -match "Checksum mismatch|invalid checksum|did not list") { throw }
            $status = Get-WebExceptionStatus $_
            if ($status -eq 404 -and $sumsMissing) {
                throw "Release $Tag has no checksum assets. Existing install was not changed."
            }
            throw "Integrity asset $BinaryManifestAsset could not be fetched (HTTP $status): $_. Existing install was not changed."
        }
    } finally {
        Remove-Item -Force $sumsTmp -ErrorAction SilentlyContinue
        Remove-Item -Force $manifestTmp -ErrorAction SilentlyContinue
    }
}

function Test-InstallerElevated {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Test-PathAclTrusted {
    param(
        [string]$Path,
        [bool]$Directory = $false
    )
    try {
        $trusted = @(
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
            [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        )
        if ($PSVersionTable.PSVersion.Major -ge 6) {
            $sections = [Security.AccessControl.AccessControlSections]::Access
            if ($Directory) {
                $acl = [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]$Path, $sections)
            } else {
                $acl = [IO.FileSystemAclExtensions]::GetAccessControl([IO.FileInfo]$Path, $sections)
            }
        } elseif ($Directory) {
            $acl = [IO.Directory]::GetAccessControl($Path)
        } else {
            $acl = [IO.File]::GetAccessControl($Path)
        }
        $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
        if ($trusted -notcontains $owner.Value) { return $false }
        # Include inherited ACEs: a less-privileged principal can hold write or
        # replacement rights through the parent directory's inheritable ACL.
        $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        $trustedRuleSids = @($trusted) + @(
            "S-1-3-0",
            "S-1-3-4",
            "S-1-5-10"
        )
        # AddSubdirectory alone lets a principal create a sibling folder but not
        # replace an existing path component; WriteData/AddFile and delete/DAC
        # rights remain dangerous for directories.
        $dangerousRights = if ($Directory) { 0x520D0152 } else { 0x520D0156 }
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -ne 'Allow') { continue }
            if ([bool]($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
                continue
            }
            $rights = [long][int]$rule.FileSystemRights
            if (
                ($rights -band $dangerousRights) -ne 0 -and
                ($trustedRuleSids -notcontains $rule.IdentityReference.Value)
            ) {
                return $false
            }
        }
        return $true
    } catch {
        return $false
    }
}

function Test-TrustedExistingRuntimePath {
    param([string]$Path)
    if (-not $Path) { return $false }
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item -isnot [System.IO.FileInfo]) { return $false }
        if ([bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $item.LinkType) {
            return $false
        }
        if (-not (Test-PathAclTrusted -Path $Path -Directory $false)) { return $false }
        # A less-privileged principal that can modify any ancestor directory can
        # replace or rename the containing path, so check every path component.
        $directory = [System.IO.Path]::GetDirectoryName($item.FullName)
        while ($directory) {
            $dirItem = Get-Item -LiteralPath $directory -Force -ErrorAction Stop
            if ($dirItem -isnot [System.IO.DirectoryInfo]) { return $false }
            if ([bool]($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $dirItem.LinkType) {
                return $false
            }
            if (-not (Test-PathAclTrusted -Path $directory -Directory $true)) { return $false }
            $next = [System.IO.Path]::GetDirectoryName($directory)
            if (-not $next -or $next -eq $directory) { break }
            $directory = $next
        }
        return $true
    } catch {
        return $false
    }
}

function Assert-TrustedExistingRuntime {
    param([string]$Path)
    if (-not (Test-InstallerElevated)) { return }
    if (-not (Test-TrustedExistingRuntimePath -Path $Path)) {
        throw "Refusing to execute existing gjc runtime at ${Path}: destination is modifiable by a less-privileged principal under an elevated install."
    }
}

function Assert-InstalledBinary {
    param(
        [string]$ExePath,
        [string]$ExpectedVersion
    )
    if (-not (Test-Path $ExePath)) {
        throw "Installed file is missing: $ExePath"
    }
    $versionOutput = & $ExePath --version 2>$null
    $escaped = [regex]::Escape($ExpectedVersion)
    if (-not $versionOutput -or ($versionOutput -notmatch "(?m)^gjc/$escaped(\s|$)")) {
        throw "Installed binary --version mismatch (expected gjc/$ExpectedVersion, got: $versionOutput)"
    }
    & $ExePath --smoke-test | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Installed binary --smoke-test failed"
    }
}

# A replaced binary must retire an old-generation chat daemon before a resumed
# session can register with the previous daemon's opt-out-blind router.
function Invoke-PostInstallRecovery {
    param(
        [string]$ExePath,
        [string]$ExpectedVersion,
        [switch]$RestoredPrevious,
        [switch]$PreserveLegacyDaemons
    )
    if ($RestoredPrevious) { Assert-TrustedExistingRuntime -Path $ExePath }
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    if ($helpExit -eq 0 -and $help -match "update-recovery") {
        & $ExePath update update-recovery
        if ($LASTEXITCODE -eq 0) { return }
        $recoveryExit = $LASTEXITCODE
        if ($RestoredPrevious) {
            throw "Post-update daemon recovery failed for the restored previous gjc at $ExePath (exit $recoveryExit). Run '$ExePath' update update-recovery after resolving the reported problem."
        }
        throw "Installed gjc $ExpectedVersion to $ExePath, but post-update daemon recovery failed (exit $recoveryExit). Run '$ExePath' update update-recovery after resolving the reported problem."
    }
    # Deferred pre-publish retirement left the restored legacy runtime's live
    # daemons untouched; never stop them through the consent-unaware fallback.
    if ($PreserveLegacyDaemons) { return }
    # Older installed runtimes predate update-recovery. Retire any old daemon
    # owner best-effort without depending on session opt-out state.
    try { & $ExePath daemon stop --all --force | Out-Null } catch {}
    try { & $ExePath notify recovery | Out-Null } catch {}
}

function Test-UpdateRecoverySupported {
    param(
        [string]$ExePath
    )
    Assert-TrustedExistingRuntime -Path $ExePath
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    return $helpExit -eq 0 -and $help -match "update-recovery"
}

# Prefer the installed destination runtime, then any other installed runtime,
# but only when it can restore a daemon stopped by legacy pre-publish retirement.
function Resolve-PrePublishRecoveryRuntime {
    param(
        [string]$InstalledPath
    )
    if ($InstalledPath -and (Test-Path -LiteralPath $InstalledPath) -and (Test-UpdateRecoverySupported -ExePath $InstalledPath)) {
        return $InstalledPath
    }
    $installed = Resolve-InstalledGjc
    if ($installed -and (Test-UpdateRecoverySupported -ExePath $installed)) {
        return $installed
    }
    return $null
}

# Structured daemon stop results prove every selected target ended with no
# live owner, for both zero-exit success arrays and daemon_mixed error payloads.
function Test-LegacyDaemonStopResultsRetired {
    param(
        [object[]]$Results
    )
    if ($Results.Count -ne 3) { return $false }
    $seen = @{}
    foreach ($result in $Results) {
        if (-not $result.kind -or $result.action -ne "stop") { return $false }
        $kind = [string]$result.kind
        if ($kind -ne "telegram" -and $kind -ne "discord" -and $kind -ne "slack") { return $false }
        if ($seen.ContainsKey($kind)) { return $false }
        $seen[$kind] = $true
        if ($result.ok -eq $true) {
            $after = $result.after
            if ($null -eq $after -or $after.kind -ne $result.kind) { return $false }
            if ($after.health -ne "stopped" -and $after.health -ne "not_configured") { return $false }
            if ($after.configured -eq $false -or $after.health -eq "not_configured") {
                if (-not (Test-DaemonOwnerStateAbsent -Kind $kind)) { return $false }
            }
            continue
        }
        if ($result.ok -ne $false) { return $false }
        foreach ($phase in @($result.before, $result.after)) {
            if ($null -eq $phase) { return $false }
            if ($phase.kind -ne $result.kind -or $phase.configured -ne $false -or $phase.health -ne "not_configured") { return $false }
            if ($phase.PSObject.Properties.Name -contains "pid" -or $phase.PSObject.Properties.Name -contains "ownerId") { return $false }
        }
        if (-not (Test-DaemonOwnerStateAbsent -Kind $kind)) { return $false }
    }
    foreach ($kind in "telegram", "discord", "slack") {
        if (-not $seen.ContainsKey($kind)) { return $false }
    }
    return $true
}

function Test-LegacyDaemonStopSuccess {
    param(
        [string]$StopOutput
    )
    try {
        $parsed = $StopOutput | ConvertFrom-Json
        if ($parsed -isnot [Array]) { return $false }
        return (Test-LegacyDaemonStopResultsRetired -Results @($parsed))
    } catch {
        return $false
    }
}

# Structured daemon_mixed partialResults are authoritative: unconfigured
# providers are harmless no-ops, while any failed configured provider or
# unknown shape must fail closed.
function Test-LegacyDaemonStopOnlyUnconfigured {
    param(
        [string]$StopOutput
    )
    try {
        $parsed = $StopOutput | ConvertFrom-Json
        if ($parsed.schema -ne "gjc.command-error") { return $false }
        if (-not $parsed.complete) { return $false }
        if (-not $parsed.error -or $parsed.error.code -ne "daemon_mixed") { return $false }
        $results = @($parsed.error.partialResults)
        if ($results.Count -eq 0) { return $false }
        return (Test-LegacyDaemonStopResultsRetired -Results $results)
    } catch {
        return $false
    }
}

# A legacy candidate without retire-only performs a raw stop that can exit
# nonzero only after stopping an earlier configured provider. Without a
# recovery-capable installed runtime, only an inactive status is safe to stop.
function Test-LegacyStopSafeWithoutRecovery {
    param(
        [string]$ExePath
    )
    try {
        $statusOutput = (& $ExePath daemon status --all --json 2>$null | Out-String)
        if ($LASTEXITCODE -ne 0) { return $false }
        $statuses = @($statusOutput | ConvertFrom-Json)
        if ($statuses.Count -eq 0) { return $false }
        $seen = @{}
        foreach ($status in $statuses) {
            if (-not $status.kind) { return $false }
            $seen[[string]$status.kind] = $true
            if ($status.health -ne "not_configured" -and $status.health -ne "stopped") {
                return $false
            }
            if ($status.configured -eq $false -or $status.health -eq "not_configured") {
                if (-not (Test-DaemonOwnerStateAbsent -Kind ([string]$status.kind))) { return $false }
            }
        }
        foreach ($kind in "telegram", "discord", "slack") {
            if (-not $seen.ContainsKey($kind)) { return $false }
        }
        return $true
    } catch {
        return $false
    }
}

# Retire daemons with a staged candidate without starting any daemon from that
# candidate generation. Starting before the candidate is installed and verified
# would leave a newer daemon behind if replacement verification rolls back.
function Invoke-PrePublishRetirement {
    param(
        [string]$ExePath,
        [string]$InstalledPath = ""
    )
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    if ($helpExit -eq 0 -and $help -match "retire-only") {
        & $ExePath update update-recovery --retire-only
        if ($LASTEXITCODE -eq 0) { return }
        throw "Pre-publish daemon retirement failed (exit $LASTEXITCODE). Run '$ExePath update update-recovery --retire-only' after resolving the reported problem."
    }
    # A legacy candidate cannot serialize intent publication and its raw daemon
    # stop against startup recovery. Route retirement through any installed
    # opt-out-aware runtime, whose --retire-only holds the shared lock across
    # marker publication and daemon stop.
    $optOutRuntime = $null
    if ($InstalledPath -and $InstalledPath -ne $ExePath -and (Test-Path -LiteralPath $InstalledPath)) {
        if (Test-OptOutAwareRuntime -ExePath $InstalledPath) { $optOutRuntime = $InstalledPath }
    }
    if (-not $optOutRuntime) {
        $installed = Resolve-InstalledGjc
        if ($installed -and $installed -ne $ExePath -and (Test-OptOutAwareRuntime -ExePath $installed)) {
            $optOutRuntime = $installed
        }
    }
    if ($optOutRuntime) {
        & $optOutRuntime update update-recovery --retire-only
        if ($LASTEXITCODE -eq 0) { return }
        throw "Pre-publish daemon retirement failed for $ExePath (exit $LASTEXITCODE). Run '$optOutRuntime update update-recovery --retire-only' after resolving the reported problem."
    }
    # Serialize the legacy retirement protocol against the daemon transition
    # lock. The runtime rechecks the pending recovery intent under this lock
    # before publishing ownership, so intent publication here fences a startup
    # that already passed its earlier fence check.
    if (-not (Enter-TelegramDaemonTransitionLock -LockPath (Get-TelegramDaemonTransitionLockPath))) {
        throw "Pre-publish daemon retirement failed for $ExePath. Existing install was not changed. The Telegram daemon transition lock is held by another process."
    }
    try {
        $recoveryPath = Resolve-PrePublishRecoveryRuntime -InstalledPath $InstalledPath
        if (-not $recoveryPath -and -not (Test-LegacyStopSafeWithoutRecovery -ExePath $ExePath)) {
            throw "Pre-publish daemon retirement failed for $ExePath. Existing install was not changed. No installed gjc runtime supports update-recovery to restore a daemon stopped by legacy retirement, and a notification daemon is active."
        }
        # Fence ordinary daemon startup during the retirement/replacement window
        # whenever a consent-aware session host may observe the durable intent.
        Write-RecoveryIntentDirectly
    } finally {
        Exit-TelegramDaemonTransitionLock
    }
    try {
        $stopOutput = (& $ExePath daemon stop --all --force --json 2>&1 | Out-String)
        $stopExit = $LASTEXITCODE
        # Re-enter the transition lock for the final owner-state proof while the
        # pending intent is still present. An in-flight startup either holds this
        # lock (we fail closed) or must acquire it before publishing ownership,
        # where it rechecks the intent and refuses.
        if (-not (Enter-TelegramDaemonTransitionLock -LockPath (Get-TelegramDaemonTransitionLockPath))) {
            throw "The Telegram daemon transition lock is held by another process after legacy daemon stop."
        }
        try {
            $intentPath = Get-RecoveryIntentPath
            if (-not [System.IO.File]::Exists($intentPath)) {
                throw "The notification recovery intent is not pending after legacy daemon stop."
            }
            if ($stopExit -eq 0) {
                if (-not (Test-LegacyDaemonStopSuccess -StopOutput $stopOutput)) {
                    throw "daemon stop exited 0 without verified stopped final state`n$stopOutput"
                }
            } elseif (-not (Test-LegacyDaemonStopOnlyUnconfigured -StopOutput $stopOutput)) {
                throw "daemon stop exited $stopExit`n$stopOutput"
            }
        } finally {
            Exit-TelegramDaemonTransitionLock
        }
    } catch {
        throw "Pre-publish daemon retirement failed for $ExePath. Existing install was not changed. $($_.Exception.Message)"
    }
}

function Invoke-PrePublishRetirementWithRecovery {
    param(
        [string]$ExePath,
        [string]$InstalledPath,
        [string]$ExpectedVersion
    )
    try {
        Invoke-PrePublishRetirement -ExePath $ExePath -InstalledPath $InstalledPath
    } catch {
        $retirementError = $_.Exception.Message
        $recoveryPath = Resolve-PrePublishRecoveryRuntime -InstalledPath $InstalledPath
        if ($recoveryPath) {
            try {
                Invoke-PostInstallRecovery -ExePath $recoveryPath -ExpectedVersion $ExpectedVersion -RestoredPrevious
            } catch {
                throw "Pre-publish daemon retirement failed ($retirementError), and post-update daemon recovery failed for the existing install at $recoveryPath ($($_.Exception.Message)). Existing install was not changed."
            }
        }
        throw $retirementError
    }
}

function Restore-PreviousBinary {
    param(
        [string]$BackupPath,
        [string]$TargetPath
    )
    try {
        Move-InstallFile -Source $BackupPath -Destination $TargetPath
        Write-Host "Restored previous gjc binary at $TargetPath"
        return $true
    } catch {
        Write-Warning "Could not restore the previous gjc binary. It is preserved at $BackupPath; delete $TargetPath if it exists, then rename $BackupPath to $TargetPath to restore it. Restore error: $($_.Exception.Message)"
        return $false
    }
}

function Remove-OwnedFile {
    param([string]$Path)
    # Deletes a file if present and reports whether it is gone; callers pass only paths they created.
    try {
        if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Delete($Path) }
        return $true
    } catch {
        return $false
    }
}

function Publish-Binary {
    param(
        [string]$SourcePath,
        [string]$TargetPath,
        [string]$BackupPath,
        [string]$RejectedPath,
        [string]$ExpectedVersion,
        [scriptblock]$RecoverRestoredRuntime
    )
    # Replace by rename, never by delete: Windows refuses to delete a running gjc.exe (another
    # terminal, the daemon, a bash tool) but allows renaming it. The old binary is renamed aside,
    # the new one is moved in with no-overwrite semantics, and a failure at any point renames the
    # old one back. A kill between the two renames leaves the old binary at $BackupPath.
    $hadExisting = [System.IO.File]::Exists($TargetPath)
    $restoreFailed = $false
    try {
        if ($hadExisting) {
            try {
                Move-InstallFile -Source $TargetPath -Destination $BackupPath
            } catch {
                throw "Could not move the existing $TargetPath aside; it was not changed. $($_.Exception.Message)"
            }
        }
        try {
            Move-InstallFile -Source $SourcePath -Destination $TargetPath
        } catch {
            $publishError = $_.Exception.Message
            $recoveryError = $null
            if ($hadExisting) {
                $restored = Restore-PreviousBinary -BackupPath $BackupPath -TargetPath $TargetPath
                $restoreFailed = -not $restored
                if ($restored -and $RecoverRestoredRuntime) {
                    try { & $RecoverRestoredRuntime $TargetPath $SourcePath } catch { $recoveryError = $_.Exception.Message }
                }
            } elseif ($RecoverRestoredRuntime) {
                try { & $RecoverRestoredRuntime $null $SourcePath } catch { $recoveryError = $_.Exception.Message }
            }
            if ($recoveryError) {
                if ($hadExisting) {
                    throw "Failed to publish the downloaded binary. Existing install was preserved if one existed. $publishError Post-update daemon recovery failed after restoring the previous binary: $recoveryError"
                }
                throw "Failed to publish the downloaded binary. Existing install was preserved if one existed. $publishError Cleanup failed: $recoveryError"
            }
            throw "Failed to publish the downloaded binary. Existing install was preserved if one existed. $publishError"
        }
        try {
            Assert-InstalledBinary -ExePath $TargetPath -ExpectedVersion $ExpectedVersion
        } catch {
            $verifyError = $_.Exception.Message
            $retired = $false
            $recoveryError = $null
            try {
                Move-InstallFile -Source $TargetPath -Destination $RejectedPath
                $retired = $true
            } catch {
                $retired = Remove-OwnedFile -Path $TargetPath
            }
            $rejectedCandidate = if ($retired) { $RejectedPath } else { $null }
            if ($hadExisting) {
                if ($retired) {
                    $restored = Restore-PreviousBinary -BackupPath $BackupPath -TargetPath $TargetPath
                    $restoreFailed = -not $restored
                    if ($restored -and $RecoverRestoredRuntime) {
                        try { & $RecoverRestoredRuntime $TargetPath $rejectedCandidate } catch { $recoveryError = $_.Exception.Message }
                    }
                } else {
                    $restoreFailed = $true
                    Write-Warning "Could not retire the rejected binary at $TargetPath. The previous gjc binary is preserved at $BackupPath; delete $TargetPath, then rename $BackupPath to $TargetPath, after closing gjc."
                }
            } elseif (-not $retired) {
                Write-Warning "The binary that failed verification is still at $TargetPath; delete it after closing gjc."
            } elseif ($RecoverRestoredRuntime) {
                try { & $RecoverRestoredRuntime $null $rejectedCandidate } catch { $recoveryError = $_.Exception.Message }
            }
            if ($recoveryError) {
                if ($hadExisting) {
                    throw "Verification failed; existing install was preserved if one existed. $verifyError Post-update daemon recovery failed after restoring the previous binary: $recoveryError"
                }
                throw "Verification failed; existing install was preserved if one existed. $verifyError Cleanup failed: $recoveryError"
            }
            throw "Verification failed; existing install was preserved if one existed. $verifyError"
        }
    } finally {
        [void](Remove-OwnedFile -Path $RejectedPath)
        if (-not $restoreFailed -and [System.IO.File]::Exists($BackupPath)) {
            if (-not (Remove-OwnedFile -Path $BackupPath)) {
                Write-Host "The previous binary is still in use and was kept at $BackupPath; delete it after closing gjc."
            }
        }
    }
}

function Resolve-InstalledGjc {
    param([switch]$AllowBun)
    $bunBin = ""
    if ($AllowBun) {
        try { $bunBin = (& bun pm bin -g 2>$null | Out-String).Trim() } catch {}
    }
    $candidates = @()
    if ($bunBin) {
        $candidates += (Join-Path $bunBin "gjc.exe")
        $candidates += (Join-Path $bunBin "gjc")
    }
    $candidates += (Join-Path (Join-Path $env:USERPROFILE ".bun\bin") "gjc.exe")
    $cmd = Get-Command gjc -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return $null
}

function Get-DotenvLayerPathsForNode {
    param([string]$NodeEnvValue)
    $layer = "development"
    if ($NodeEnvValue) {
        if ($NodeEnvValue -match '^[A-Za-z0-9_-]+$') { $layer = $NodeEnvValue } else { $layer = "" }
    }
    $paths = @(".env")
    if ($layer) {
        $paths += ".env.$layer"
        if ($layer -ne "test") { $paths += ".env.local" }
        $paths += ".env.$layer.local"
    } else {
        $paths += ".env.local"
    }
    return $paths
}

function Get-DotenvLayerPaths {
    $nodeEnv = if ($null -ne $env:NODE_ENV) { $env:NODE_ENV } else { "" }
    $paths = @(Get-DotenvLayerPathsForNode -NodeEnvValue $nodeEnv)
    $bunModeSource = if ($null -ne $env:BUN_ENV) { $env:BUN_ENV } else { $nodeEnv }
    if ($bunModeSource -ne "production" -and $bunModeSource -ne "test") { $bunModeSource = "development" }
    $paths += @(Get-DotenvLayerPathsForNode -NodeEnvValue $bunModeSource)
    return ($paths | Select-Object -Unique)
}

function Test-ProjectDotenvBlocksKey {
    param(
        [string]$Key,
        [string]$LiveValue
    )
    $canonicalKey = $Key.ToUpperInvariant()
    foreach ($relative in (Get-DotenvLayerPaths)) {
        if (-not (Test-Path -LiteralPath $relative -PathType Leaf)) { continue }
        try { $content = Get-Content -LiteralPath $relative -Raw -ErrorAction Stop } catch { continue }
        if ($null -eq $content) { continue }
        foreach ($line in ($content -split '\r?\n')) {
            $s = $line.Trim()
            if (-not $s -or $s.StartsWith("#")) { continue }
            if ($s -match '^export\s+') { $s = $s -replace '^export\s+', '' }
            $match = [regex]::Match($s, '^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)(.*)$')
            if (-not $match.Success) { continue }
            if ($match.Groups[1].Value.ToUpperInvariant() -ne $canonicalKey) { continue }
            $rest = $match.Groups[2].Value
            $out = New-Object System.Text.StringBuilder
            $quote = [char]0
            for ($i = 0; $i -lt $rest.Length; $i++) {
                $c = $rest[$i]
                $nx = if ($i + 1 -lt $rest.Length) { $rest[$i + 1] } else { [char]0 }
                if ($quote -eq [char]0 -and $c -eq '\' -and ($nx -eq '"' -or $nx -eq "'")) {
                    [void]$out.Append($c).Append($nx); $i++; continue
                }
                if ($quote -ne [char]0) {
                    if ($c -eq '\') {
                        [void]$out.Append($c)
                        if ($i + 1 -lt $rest.Length) { [void]$out.Append($nx); $i++ }
                        continue
                    }
                    if ($c -eq $quote) { $quote = [char]0 }
                    [void]$out.Append($c); continue
                }
                if ($c -eq '"' -or $c -eq "'") { $quote = $c; [void]$out.Append($c); continue }
                if ($c -eq '#') { break }
                [void]$out.Append($c)
            }
            $val = $out.ToString().Trim()
            if ($val.Length -gt 0 -and ($val[0] -eq '"' -or $val[0] -eq "'")) {
                $opener = $val[0]
                $closer = -1
                for ($k = 1; $k -lt $val.Length; $k++) {
                    if ($val[$k] -eq '\') { $k++; continue }
                    if ($val[$k] -eq $opener) { $closer = $k; break }
                }
                if ($closer -lt 0) { return $true }
                $inner = if ($closer -gt 1) { $val.Substring(1, $closer - 1) } else { "" }
                if ($inner.Contains([string]$opener) -or $inner.Contains('`') -or $inner.Contains("`r") -or $inner.Contains("`n")) { return $true }
                if ($opener -eq '"' -and $inner -match '\\[nr]') { return $true }
                if ($inner -ne $inner.Trim()) { return $true }
                $val = $inner
            } elseif ($val -match '["''`\r]') {
                return $true
            }
            $dynamic = $false
            $literal = New-Object System.Text.StringBuilder
            for ($i = 0; $i -lt $val.Length; $i++) {
                $c = $val[$i]
                if ($c -eq '\' -and $i + 1 -lt $val.Length -and $val[$i + 1] -eq '$') {
                    [void]$literal.Append('$'); $i++; continue
                }
                if ($c -eq '$' -or $c -eq '`') { $dynamic = $true; break }
                [void]$literal.Append($c)
            }
            if ($dynamic) { return $true }
            if ($literal.ToString() -ceq $LiveValue) { return $true }
        }
    }
    return $false
}

function Test-TrustedOverrideValue {
    param(
        [string]$Name,
        [string]$Value,
        [bool]$Isolated = $false
    )
    if (-not $Value) { return $false }
    if (Test-ProjectDotenvBlocksKey -Key $Name -LiveValue $Value) {
        if ($Isolated -and $env:GJC_SKIP_PROJECT_SETTINGS -eq "1") { return $true }
        return $false
    }
    return $true
}

function Get-SanitizedConfigName {
    param([string]$Value)
    $trimmed = $Value.Trim()
    if (-not $trimmed) { return $null }
    $stack = New-Object System.Collections.Generic.List[string]
    foreach ($segment in (($trimmed -replace '\\', '/') -split '/')) {
        if (-not $segment -or $segment -eq ".") { continue }
        if ($segment -eq "..") {
            if ($stack.Count -eq 0) { return $null }
            $stack.RemoveAt($stack.Count - 1)
            continue
        }
        $stack.Add($segment)
    }
    if ($stack.Count -eq 0) { return "." }
    return ($stack -join "/")
}

function Test-UsableHomePath {
    param([string]$Value)
    if (-not $Value) { return $false }
    if (-not [System.IO.Path]::IsPathRooted($Value)) { return $false }
    try { $resolved = [System.IO.Path]::GetFullPath($Value) } catch { return $false }
    $root = [System.IO.Path]::GetPathRoot($resolved)
    if ($resolved -eq $root) { return $false }
    return ($resolved.Length -gt 0)
}

function Get-TrustedHomeDirectory {
    $homeValue = $env:USERPROFILE
    if (Test-UsableHomePath -Value $homeValue) {
        if (-not (Test-ProjectDotenvBlocksKey -Key "USERPROFILE" -LiveValue $homeValue)) {
            return $homeValue
        }
    }
    $accountHome = [System.Environment]::GetFolderPath("UserProfile")
    if (Test-UsableHomePath -Value $accountHome) { return $accountHome }
    throw "Unable to determine a trustworthy home directory for notification recovery intent."
}

function Get-RecoveryIntentPath {
    $agentDir = $null
    if ($env:GJC_CODING_AGENT_DIR -and (Test-TrustedOverrideValue -Name "GJC_CODING_AGENT_DIR" -Value $env:GJC_CODING_AGENT_DIR -Isolated $true)) {
        $agentDir = $env:GJC_CODING_AGENT_DIR
    } elseif ($env:PI_CODING_AGENT_DIR -and (Test-TrustedOverrideValue -Name "PI_CODING_AGENT_DIR" -Value $env:PI_CODING_AGENT_DIR -Isolated $true)) {
        $agentDir = $env:PI_CODING_AGENT_DIR
    }
    if ($agentDir) {
        if (-not [System.IO.Path]::IsPathRooted($agentDir)) {
            $agentDir = Join-Path (Get-Location).Path $agentDir
        }
    } else {
        $configName = $null
        if ($env:GJC_CONFIG_DIR -and (Test-TrustedOverrideValue -Name "GJC_CONFIG_DIR" -Value $env:GJC_CONFIG_DIR -Isolated $false)) {
            $configName = Get-SanitizedConfigName -Value $env:GJC_CONFIG_DIR
        }
        if (-not $configName -and $env:PI_CONFIG_DIR -and (Test-TrustedOverrideValue -Name "PI_CONFIG_DIR" -Value $env:PI_CONFIG_DIR -Isolated $false)) {
            $configName = Get-SanitizedConfigName -Value $env:PI_CONFIG_DIR
        }
        if (-not $configName) { $configName = ".gjc" }
        $homeDir = Get-TrustedHomeDirectory
        $agentDir = Join-Path (Join-Path $homeDir $configName) "agent"
    }
    $agentDir = [System.IO.Path]::GetFullPath($agentDir)
    return (Join-Path (Join-Path $agentDir "notifications") "notification-recovery-intent.json")
}

function Get-RecoveryAgentDir {
    $intentPath = Get-RecoveryIntentPath
    $notificationsDir = Split-Path -Parent $intentPath
    return (Split-Path -Parent $notificationsDir)
}

function Get-TelegramDaemonTransitionLockPath {
    $agentDir = Get-RecoveryAgentDir
    return (Join-Path (Join-Path $agentDir "notifications") "telegram-daemon.steal")
}

function Get-DaemonProcessIncarnation {
    param([int]$TargetProcessId)
    try {
        $process = Get-Process -Id $TargetProcessId -ErrorAction Stop
        $filetime = [UInt64]($process.StartTime.ToUniversalTime().ToFileTimeUtc())
        return "windows:$filetime"
    } catch {
        return $null
    }
}

# Hold the exact Telegram daemon transition marker used by the runtime so
# legacy retirement and ownership publication serialize on one lock.
function Enter-TelegramDaemonTransitionLock {
    param([string]$LockPath)
    Exit-TelegramDaemonTransitionLock
    $lockDir = Split-Path -Parent $LockPath
    New-Item -ItemType Directory -Force -Path $lockDir | Out-Null
    $incarnation = Get-DaemonProcessIncarnation -TargetProcessId $PID
    if (-not $incarnation) { $incarnation = "shell" }
    $epochMs = [long](([DateTime]::UtcNow - [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).TotalMilliseconds)
    $token = [System.Guid]::NewGuid().ToString("N")
    $content = '{"pid":' + $PID + ',"incarnation":"' + $incarnation + '","createdAt":' + $epochMs + ',"token":"' + $token + '"}'
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($content + "`n")
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
        $stream.Dispose()
        $stream = $null
        $script:TelegramTransitionLockFile = $LockPath
        $script:TelegramTransitionLockContent = $content
        return $true
    } catch {
        if ($stream) { try { $stream.Dispose() } catch {} }
        return $false
    }
}

function Exit-TelegramDaemonTransitionLock {
    try {
        if ($script:TelegramTransitionLockFile -and [System.IO.File]::Exists($script:TelegramTransitionLockFile)) {
            $existing = [System.IO.File]::ReadAllText($script:TelegramTransitionLockFile).TrimEnd([char[]]"`r`n")
            if ($script:TelegramTransitionLockContent -and $existing -eq $script:TelegramTransitionLockContent) {
                [System.IO.File]::Delete($script:TelegramTransitionLockFile)
            }
        }
    } finally {
        $script:TelegramTransitionLockFile = $null
        $script:TelegramTransitionLockContent = $null
    }
}

# v0.24.1 reports configured:false/not_configured without inspecting daemon
# owner state. Accept absent state or a strict stoppedAt tombstone once the
# provider's lock, ownership, and owner markers are absent; an empty Telegram
# owner-registry directory is tolerated. Every other shape stays fail-closed.
function Test-DaemonOwnerStateAbsent {
    param(
        [string]$Kind
    )
    try {
        $agentDir = Get-RecoveryAgentDir
        if ($Kind -eq "telegram") {
            $dir = Join-Path $agentDir "notifications"
            $hardPaths = @(
                (Join-Path $dir "telegram-daemon.lock"),
                (Join-Path $dir "telegram-daemon.ownership")
            )
            $ownersDir = Join-Path $dir "telegram-daemon-owners"
            $statePath = Join-Path $dir "telegram-daemon.state.json"
        } elseif ($Kind -eq "discord" -or $Kind -eq "slack") {
            $dir = Join-Path (Join-Path (Join-Path $agentDir "sdk") "daemons") $Kind
            $hardPaths = @(
                (Join-Path $dir "owner.lock")
            )
            $ownersDir = $null
            $statePath = Join-Path $dir "state.json"
        } else {
            return $false
        }

        $pathAbsent = {
            param([string]$Path)
            if (Test-Path -LiteralPath $Path -ErrorAction Stop) { return $false }
            if ([System.IO.File]::Exists($Path) -or [System.IO.Directory]::Exists($Path)) { return $false }
            $check = Split-Path -Parent $Path
            while ($check) {
                if (Test-Path -LiteralPath $check -ErrorAction Stop) {
                    $item = Get-Item -LiteralPath $check -Force -ErrorAction Stop
                    if ($item -isnot [System.IO.DirectoryInfo]) { return $false }
                }
                $parent = Split-Path -Parent $check
                if (-not $parent -or $parent -eq $check) { break }
                $check = $parent
            }
            return $true
        }

        foreach ($path in $hardPaths) {
            if (-not (& $pathAbsent $path)) { return $false }
        }

        if ($ownersDir) {
            if (Test-Path -LiteralPath $ownersDir -ErrorAction Stop) {
                $ownersItem = Get-Item -LiteralPath $ownersDir -Force -ErrorAction Stop
                if ($ownersItem -isnot [System.IO.DirectoryInfo]) { return $false }
                if ([bool]($ownersItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $ownersItem.LinkType) { return $false }
                $entries = @(Get-ChildItem -LiteralPath $ownersDir -Force -ErrorAction Stop)
                if ($entries.Count -ne 0) { return $false }
            } elseif (-not (& $pathAbsent $ownersDir)) {
                return $false
            }
        }

        if (Test-Path -LiteralPath $statePath -ErrorAction Stop) {
            $stateItem = Get-Item -LiteralPath $statePath -Force -ErrorAction Stop
            if ($stateItem -isnot [System.IO.FileInfo]) { return $false }
            if ([bool]($stateItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $stateItem.LinkType) { return $false }
        } else {
            return (& $pathAbsent $statePath)
        }

        # Every state file gjc writes is one flat JSON object. Accept only that
        # exact shape; nested, escaped, repeated or unknown syntax is refused.
        $raw = [string](Get-Content -LiteralPath $statePath -Raw -ErrorAction Stop)
        $pair = '\s*"[A-Za-z]+"\s*:\s*("[^"\\\x00-\x1f]*"|[0-9]+|true|false)\s*'
        if ($raw -cnotmatch "\A\s*\{$pair(,$pair)*\}\s*\z") { return $false }
        $fields = @{ stoppedAt = '[1-9][0-9]*'; version = '1'; pid = '[1-9][0-9]*'; ownerId = '"[^"]+"' }
        foreach ($field in $fields.Keys) {
            $key = '"' + $field + '"\s*:'
            if ([regex]::Matches($raw, $key).Count -ne 1) { return $false }
            if ($raw -cnotmatch ($key + '\s*' + $fields[$field] + '\s*[,}]')) { return $false }
        }
        return $true
    } catch {
        return $false
    }
}

function Write-RecoveryIntentDirectly {
    param(
        [string]$Version = "source"
    )
    $intentPath = Get-RecoveryIntentPath
    $intentDir = Split-Path -Parent $intentPath
    New-Item -ItemType Directory -Force -Path $intentDir | Out-Null
    $body = @{
        schema = "gjc.notification-recovery-intent.v1"
        version = $Version
        generation = [System.Guid]::NewGuid().ToString("N")
        createdAt = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($intentPath, $body)
}

function Test-OptOutAwareRuntime {
    param(
        [string]$ExePath
    )
    Assert-TrustedExistingRuntime -Path $ExePath
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    return $helpExit -eq 0 -and $help -match "retire-only"
}

function Test-InstalledRuntimeConsumesRecoveryIntent {
    param(
        [string]$InstalledPath = ""
    )
    if ($InstalledPath -and (Test-Path -LiteralPath $InstalledPath)) {
        return (Test-OptOutAwareRuntime -ExePath $InstalledPath)
    }
    $resolved = Resolve-InstalledGjc
    if (-not $resolved) { return $true }
    return (Test-OptOutAwareRuntime -ExePath $resolved)
}

function Test-PersistRecoveryIntentSupported {
    param(
        [string]$ExePath
    )
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    return $helpExit -eq 0 -and $help -match "persist-intent-only"
}

function Test-ClearRecoveryIntentSupported {
    param(
        [string]$ExePath
    )
    $help = ""
    $helpExit = 1
    try {
        $help = (& $ExePath update --help | Out-String)
        $helpExit = $LASTEXITCODE
    } catch {
        $helpExit = 1
    }
    return $helpExit -eq 0 -and $help -match "clear-intent-only"
}

function Invoke-PersistRecoveryIntent {
    param(
        [string]$ExePath
    )
    & $ExePath update update-recovery --persist-intent-only
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to persist the pre-update notification recovery intent (exit $LASTEXITCODE). Existing install was not changed."
    }
}

function Invoke-ClearRecoveryIntent {
    param(
        [string]$ExePath
    )
    if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) { return }
    if (-not (Test-ClearRecoveryIntentSupported -ExePath $ExePath)) { return }
    try {
        & $ExePath update update-recovery --clear-intent-only | Out-Null
        $clearExit = $LASTEXITCODE
    } catch {
        Write-Warning "Failed to clear the pre-update notification recovery intent after rollback; the next new gjc runtime start will consume it."
        return
    }
    if ($clearExit -ne 0) {
        Write-Warning "Failed to clear the pre-update notification recovery intent after rollback (exit $clearExit); the next new gjc runtime start will consume it."
    }
}

function Invoke-PreReplaceRecovery {
    $existingGjc = Resolve-InstalledGjc -AllowBun
    if (-not $existingGjc) { return }
    # Older opt-out-blind runtimes are left running here because a failed Bun
    # install must not leave the previous installation without notification
    # service and restarting an opt-out-blind daemon is unsafe. Persist the
    # durable recovery intent directly before package replacement so an
    # interruption after replacement still triggers startup recovery in the new
    # runtime, while the old service keeps running until replacement succeeds.
    # Runtimes that advertise retire-only persist the intent before stopping
    # daemons and never start a daemon from the soon-to-be-replaced package.
    if (-not (Test-OptOutAwareRuntime -ExePath $existingGjc)) {
        Write-RecoveryIntentDirectly
        return
    }
    & $existingGjc update update-recovery --retire-only
    if ($LASTEXITCODE -ne 0) {
        throw "Pre-install daemon retirement failed for $existingGjc. Existing install was not changed."
    }
}

# A failed Bun replacement can leave the pre-replace stop in place. Recover with
# the currently installed runtime only when its generation honors opt-out, which
# restores notification service safely after a rollback to that runtime or a
# partial replacement to the new runtime. Never restart an opt-out-blind daemon.
function Invoke-FailedSourceInstallRecovery {
    param(
        [string]$BaseMessage
    )
    $installedGjc = Resolve-InstalledGjc -AllowBun
    if (-not $installedGjc) { throw $BaseMessage }
    if (Test-OptOutAwareRuntime -ExePath $installedGjc) {
        try {
            Invoke-PostInstallRecovery -ExePath $installedGjc -ExpectedVersion "source" -RestoredPrevious
        } catch {
            throw "$BaseMessage Post-update daemon recovery failed for $installedGjc. $($_.Exception.Message)"
        }
    }
    throw $BaseMessage
}

function Install-ViaBun {
    Write-Host "Installing from source via existing bun..."
    if ($Ref) {
        if (-not (Test-GitInstalled)) {
            throw "git is required for -Source -Ref"
        }

        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("gjc-install-" + [System.Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

        try {
            $repoUrl = "https://github.com/$Repo.git"
            $cloneOk = $false
            try {
                git clone --depth 1 --branch $Ref $repoUrl $tmpRoot | Out-Null
                $cloneOk = $true
            } catch {
                $cloneOk = $false
            }

            if (-not $cloneOk) {
                git clone $repoUrl $tmpRoot | Out-Null
                Push-Location $tmpRoot
                try {
                    git checkout $Ref | Out-Null
                } finally {
                    Pop-Location
                }
            }

            if (Test-GitLfsInstalled) {
                Push-Location $tmpRoot
                try {
                    git lfs pull | Out-Null
                } finally {
                    Pop-Location
                }
            }

            $packagePath = Join-Path $tmpRoot "packages\coding-agent"
            if (-not (Test-Path $packagePath)) {
                throw "Expected package at $packagePath"
            }

            # Package-manager installs replace the installed package in place.
            # Retire any resident old-generation daemon before replacement so an
            # interruption before post-install recovery cannot leave an
            # opt-out-blind daemon attached to a resumed opted-out session.
            Invoke-PreReplaceRecovery
            $installError = $null
            try {
                bun install -g $packagePath
                if ($LASTEXITCODE -ne 0) {
                    $installError = "Failed to install from $packagePath via bun"
                }
            } catch {
                $installError = "Failed to install from $packagePath via bun: $($_.Exception.Message)"
            }
            if ($installError) { Invoke-FailedSourceInstallRecovery $installError }
        } finally {
            Remove-Item -Recurse -Force $tmpRoot -ErrorAction SilentlyContinue
        }
    } else {
        Invoke-PreReplaceRecovery
        $installError = $null
        try {
            bun install -g $Package
            if ($LASTEXITCODE -ne 0) {
                $installError = "Failed to install $Package via bun"
            }
        } catch {
            $installError = "Failed to install $Package via bun: $($_.Exception.Message)"
        }
        if ($installError) { Invoke-FailedSourceInstallRecovery $installError }
    }

    Write-Host ""
    $installedGjc = Resolve-InstalledGjc -AllowBun
    if (-not $installedGjc) {
        throw "Installed gjc binary was not found for post-install daemon recovery."
    }
    Invoke-PostInstallRecovery -ExePath $installedGjc -ExpectedVersion "source"
    Write-Host "Installed gjc via bun (development/source mode)" -ForegroundColor Green
    Configure-BashShell
    Write-Host "Run 'gjc' to get started!"
}

function Install-Binary {
    Assert-OfficialGithubOrigins
    $BinaryName = Get-WindowsBinaryName
    $Latest = Resolve-ReleaseTag
    if ($Ref) {
        if (-not (Test-ReleaseTag $Latest)) { throw "Refusing unsafe release tag: $Latest" }
    } elseif ($Channel -eq "nightly") {
        if (-not (Test-NightlyReleaseTag $Latest)) { throw "Refusing non-nightly release tag: $Latest" }
    } else {
        if (-not (Test-StableReleaseTag $Latest)) { throw "Refusing non-stable release tag: $Latest" }
    }
    $ExpectedVersion = $Latest.TrimStart("v")
    Write-Host "Using version: $Latest"

    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $lockFile = Join-Path $InstallDir ".gjc-install.lock"
    $lockLine = "$PID $([guid]::NewGuid().ToString('N'))"
    $lockStream = Enter-InstallLock -LockFile $lockFile -LockLine $lockLine
    $OutPath = Join-Path $InstallDir "gjc.exe"
    $DownloadTmp = Join-Path $InstallDir (".gjc.download." + [System.Guid]::NewGuid().ToString("N") + ".exe")
    $BackupPath = Join-Path $InstallDir (".gjc.bak." + [System.Guid]::NewGuid().ToString("N"))
    $RejectedPath = Join-Path $InstallDir (".gjc.rejected." + [System.Guid]::NewGuid().ToString("N") + ".exe")
    try {
        $existing = Get-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue
        $isReparse = $false
        if ($existing) {
            $isReparse = [bool]($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
            if (-not $isReparse -and $existing.LinkType) { $isReparse = $true }
        }
        if ($isReparse) {
            throw "Refusing to replace symlink $OutPath with a regular binary. Remove the symlink or set GJC_INSTALL_DIR."
        }
        $BinaryUrl = "$GithubReleases/$Latest/$BinaryName"
        Write-Host "Downloading $BinaryName..."
        try {
            Save-ReleaseAsset -Uri $BinaryUrl -OutFile $DownloadTmp -ShowProgress
        } catch {
            Remove-Item -Force $DownloadTmp -ErrorAction SilentlyContinue
            throw "Could not download the prebuilt GJC binary for windows-x64 in $Latest.`nExpected asset URL: $BinaryUrl`nCause: $($_.Exception.Message)`nRe-run with -Source only if you are developing GJC and already have Bun."
        }

        if (-not (Test-Path $DownloadTmp) -or ((Get-Item $DownloadTmp).Length -le 0)) {
            Remove-Item -Force $DownloadTmp -ErrorAction SilentlyContinue
            throw "Downloaded file was empty: $BinaryUrl. Existing install was not changed."
        }

        Assert-Checksum -Tag $Latest -AssetName $BinaryName -DownloadedPath $DownloadTmp

        # Retire old-generation notification daemons before publishing only when
        # the runtime left behind by an interruption can consume the persisted
        # recovery intent on startup. Base-era installs defer retirement until
        # after the verified replacement is published so an interrupted download
        # cannot strand them with stopped daemons and an unconsumable intent.
        $deferPrePublishRetirement = -not (Test-InstalledRuntimeConsumesRecoveryIntent -InstalledPath $OutPath)
        if (-not $deferPrePublishRetirement) {
            # Retirement only: the verified installed binary runs full recovery
            # only after verification succeeds.
            Invoke-PrePublishRetirementWithRecovery -ExePath $DownloadTmp -InstalledPath $OutPath -ExpectedVersion $ExpectedVersion
        } else {
            # Persist durable intent before publication without stopping the
            # legacy daemon, so an interruption after publication triggers startup
            # recovery in the new runtime while old daemons keep service until then.
            if (Test-PersistRecoveryIntentSupported -ExePath $DownloadTmp) {
                Invoke-PersistRecoveryIntent -ExePath $DownloadTmp
            }
        }

        Publish-Binary -SourcePath $DownloadTmp -TargetPath $OutPath -BackupPath $BackupPath -RejectedPath $RejectedPath -ExpectedVersion $ExpectedVersion -RecoverRestoredRuntime {
            param($RestoredPath, $CandidatePath)
            if ($RestoredPath) {
                Invoke-PostInstallRecovery -ExePath $RestoredPath -ExpectedVersion $ExpectedVersion -RestoredPrevious -PreserveLegacyDaemons:$deferPrePublishRetirement
                if ($CandidatePath) {
                    Invoke-ClearRecoveryIntent -ExePath $CandidatePath
                }
                return
            }
            # No destination binary was restored. If another compatible installed
            # runtime exists, recover daemon service through it before clearing the
            # marker. If none is trusted and available, retain the marker for the
            # next consent-aware startup to consume.
            $fallbackRuntime = $null
            try {
                $resolved = Resolve-InstalledGjc
                if ($resolved -and $resolved -ne $CandidatePath -and (Test-UpdateRecoverySupported -ExePath $resolved) -and (Test-OptOutAwareRuntime -ExePath $resolved)) {
                    $fallbackRuntime = $resolved
                }
            } catch {
                $fallbackRuntime = $null
            }
            if ($fallbackRuntime) {
                Invoke-PostInstallRecovery -ExePath $fallbackRuntime -ExpectedVersion $ExpectedVersion -RestoredPrevious
                if ($CandidatePath) {
                    Invoke-ClearRecoveryIntent -ExePath $CandidatePath
                }
            } else {
                Write-Warning "Pre-update notification recovery intent retained because no trusted compatible installed runtime was available to restore daemon service."
            }
        }
        if ($deferPrePublishRetirement) {
            # The verified replacement is now installed and can consume a persisted
            # recovery intent, so retirement may safely persist it before stopping
            # daemons and full recovery restarts them from this generation.
            try {
                Invoke-PrePublishRetirement -ExePath $OutPath -InstalledPath $OutPath
            } catch {
                $retirementError = $_.Exception.Message
                try {
                    Invoke-PostInstallRecovery -ExePath $OutPath -ExpectedVersion $ExpectedVersion
                } catch {
                    throw "Pre-update daemon retirement failed after publishing gjc $ExpectedVersion ($retirementError), and post-update daemon recovery failed ($($_.Exception.Message)). Run '$OutPath update update-recovery' after resolving the reported problem."
                }
                throw "Pre-update daemon retirement failed after publishing gjc $ExpectedVersion ($retirementError); post-update daemon recovery restored daemon service. Run '$OutPath update update-recovery --retire-only' after resolving the reported problem."
            }
        }
        Invoke-PostInstallRecovery -ExePath $OutPath -ExpectedVersion $ExpectedVersion

        Write-Host ""
        Write-Host "Installed gjc $ExpectedVersion to $OutPath" -ForegroundColor Green

        $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
        if (-not $UserPath) { $UserPath = "" }
        $pathParts = @()
        foreach ($part in $UserPath.Split(";")) {
            if ($part -and $part -ne $InstallDir) { $pathParts += $part }
        }
        $newUserPath = (@($InstallDir) + $pathParts) -join ";"
        if ($newUserPath -ne $UserPath) {
            Write-Host "Putting $InstallDir first on PATH..."
            [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
            $env:Path = "$InstallDir;" + $env:Path
            $needsRestart = $true
        }

        Configure-BashShell

        if ($needsRestart) {
            Write-Host "Restart your terminal, then run 'gjc' to get started!"
        } else {
            Write-Host "Run 'gjc' to get started!"
        }
    } finally {
        Remove-Item -Force $DownloadTmp -ErrorAction SilentlyContinue
        # DeleteOnClose removes the lock file as the handle closes.
        $lockStream.Dispose()
    }
}

if ($Source -and $Binary) {
    throw "Specify only one of -Source or -Binary."
}

if ($Source) {
    if (-not (Test-BunInstalled)) {
        throw @"
-Source requires an existing Bun $MinimumBunVersion+ on PATH.
This installer never downloads Bun. Install it from https://bun.sh/docs/installation
Ordinary installs should omit -Source and use the prebuilt binary.
"@
    }
    Assert-BunVersion $MinimumBunVersion
    Install-ViaBun
} else {
    Install-Binary
}
