#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$ResolveNodePath = "",
    [switch]$SkipBuild,
    [string]$PluginDir = (Join-Path $env:PROGRAMDATA "Blackmagic Design\DaVinci Resolve\Support\Workflow Integration Plugins\com.canette.resolve")
)

$ErrorActionPreference = "Stop"

function Test-IsAdministrator {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Normalize-FullPath {
    param([string]$PathValue)

    $resolved = $PathValue
    if ($null -ne $ExecutionContext -and $null -ne $ExecutionContext.SessionState -and $null -ne $ExecutionContext.SessionState.Path) {
        $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PathValue)
    }
    $full = [System.IO.Path]::GetFullPath($resolved)
    $root = [System.IO.Path]::GetPathRoot($full)
    if (-not [string]::Equals($full, $root, [System.StringComparison]::OrdinalIgnoreCase)) {
        $full = $full.TrimEnd([char[]]@('\', '/'))
    }
    return $full
}

function Test-PathUnderDirectory {
    param(
        [string]$TargetPath,
        [string]$ParentPath
    )

    if ([string]::IsNullOrWhiteSpace($TargetPath) -or [string]::IsNullOrWhiteSpace($ParentPath)) {
        return $false
    }

    $targetFull = Normalize-FullPath -PathValue $TargetPath
    $parentFull = Normalize-FullPath -PathValue $ParentPath

    if ([string]::Equals($targetFull, $parentFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }

    $parentPrefix = $parentFull
    if (-not $parentPrefix.EndsWith('\')) {
        $parentPrefix = $parentPrefix + '\'
    }

    return $targetFull.StartsWith($parentPrefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Assert-AdminIfProgramData {
    param([string]$TargetDir)

    if ([string]::IsNullOrWhiteSpace($env:PROGRAMDATA)) {
        return
    }

    if ((Test-PathUnderDirectory -TargetPath $TargetDir -ParentPath $env:PROGRAMDATA) -and (-not (Test-IsAdministrator))) {
        throw "Installing into '$TargetDir' requires Administrator privileges. Please open PowerShell as Administrator and run this script again."
    }
}

function Test-AccessDeniedError {
    param($ErrorRecord)

    if ($null -eq $ErrorRecord) {
        return $false
    }
    if ($ErrorRecord.Exception -is [System.UnauthorizedAccessException]) {
        return $true
    }
    if ($ErrorRecord.CategoryInfo -and $ErrorRecord.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::PermissionDenied) {
        return $true
    }
    return $false
}

function Find-ResolveWorkflowIntegrationNode {
    param([string]$ExplicitPath)

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) {
            throw "WorkflowIntegration.node was not found at the specified -ResolveNodePath: '$ExplicitPath'"
        }
        return (Resolve-Path -LiteralPath $ExplicitPath).ProviderPath
    }

    $candidates = New-Object System.Collections.Generic.List[string]

    if (-not [string]::IsNullOrWhiteSpace($env:PROGRAMDATA)) {
        $candidates.Add((Join-Path $env:PROGRAMDATA "Blackmagic Design\DaVinci Resolve\Support\Developer\Workflow Integrations\Examples\SamplePlugin\WorkflowIntegration.node"))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:PROGRAMFILES)) {
        $candidates.Add((Join-Path $env:PROGRAMFILES "Blackmagic Design\DaVinci Resolve\Developer\Workflow Integrations\Examples\SamplePlugin\WorkflowIntegration.node"))
    }
    $programFilesX86 = ${env:ProgramFiles(x86)}
    if (-not [string]::IsNullOrWhiteSpace($programFilesX86)) {
        $candidates.Add((Join-Path $programFilesX86 "Blackmagic Design\DaVinci Resolve\Developer\Workflow Integrations\Examples\SamplePlugin\WorkflowIntegration.node"))
    }

    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return (Resolve-Path -LiteralPath $candidate).ProviderPath
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:PROGRAMDATA)) {
        $devWorkflowRoot = Join-Path $env:PROGRAMDATA "Blackmagic Design\DaVinci Resolve\Support\Developer\Workflow Integrations"
        if (Test-Path -LiteralPath $devWorkflowRoot -PathType Container) {
            $found = Get-ChildItem -LiteralPath $devWorkflowRoot -Filter "WorkflowIntegration.node" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $found) {
                return $found.FullName
            }
        }
    }

    $message = @(
        "Could not automatically locate WorkflowIntegration.node."
        ""
        "Canette requires Blackmagic Design's WorkflowIntegration.node from DaVinci Resolve Studio."
        "It is not bundled with Canette and must be copied from your local Resolve installation."
        ""
        "To locate it:"
        "  1. Open DaVinci Resolve Studio."
        "  2. Click Help > Documentation > Developer."
        "  3. Open the 'Workflow Integrations' folder and find WorkflowIntegration.node"
        "     (typically under Examples\SamplePlugin\WorkflowIntegration.node)."
        "  4. Re-run this installer with:"
        "       .\install.ps1 -ResolveNodePath `"<full path to WorkflowIntegration.node>`""
    ) -join [Environment]::NewLine

    throw $message
}

function Invoke-NativeStep {
    param(
        [string]$Label,
        [string]$WorkingDirectory,
        [scriptblock]$Command
    )

    Write-Host "==> $Label"
    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $Command
        if ($LASTEXITCODE -ne 0) {
            throw "$Label failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }
}

$stagedTempNode = $null

try {
    Assert-AdminIfProgramData -TargetDir $PluginDir

    $resolveProcess = Get-Process -Name "Resolve" -ErrorAction SilentlyContinue
    if ($resolveProcess) {
        Write-Warning "DaVinci Resolve (Resolve.exe) is currently running. Please restart DaVinci Resolve Studio after installation so the plugin registers."
    }

    $scriptDir = $PSScriptRoot
    $repoRoot = Split-Path -Parent $scriptDir
    $releaseBundleDir = Join-Path $scriptDir "com.canette.resolve"
    $isReleaseZip = Test-Path -LiteralPath $releaseBundleDir -PathType Container
    $isSourceCheckout = (-not $isReleaseZip) -and (Test-Path -LiteralPath (Join-Path $repoRoot "package.json") -PathType Leaf)

    if ($isReleaseZip) {
        $modeLabel = "prebuilt release package"
        $stagedDir = $releaseBundleDir
    } elseif ($isSourceCheckout) {
        $modeLabel = "source checkout"
        $stagedDir = Join-Path $repoRoot "dist\com.canette.resolve"

        if (-not $SkipBuild) {
            $helperDir = Join-Path $repoRoot "native\canette-helper"
            $helperManifest = Join-Path $helperDir "Cargo.toml"
            $releaseHelper = Join-Path $helperDir "target\release\canette-helper.exe"
            $stagedHelper = Join-Path $stagedDir "bin\canette-helper.exe"

            if ((-not (Test-Path -LiteralPath $stagedHelper -PathType Leaf)) -or (-not (Test-Path -LiteralPath $releaseHelper -PathType Leaf))) {
                if (-not (Test-Path -LiteralPath $helperManifest -PathType Leaf)) {
                    throw "Rust helper manifest not found at '$helperManifest'."
                }
                if (-not (Get-Command "cargo" -ErrorAction SilentlyContinue)) {
                    throw "Rust 'cargo' was not found on PATH. Install Rust (https://rustup.rs) or pass -SkipBuild if prebuilt binaries are already staged."
                }
                Invoke-NativeStep -Label "Building Rust helper (cargo build --release)" -WorkingDirectory $helperDir -Command {
                    cargo build --release
                }
            } else {
                Write-Host "==> Skipping Rust helper build (prebuilt helper already exists at '$stagedHelper')."
            }

            if (-not (Get-Command "npm" -ErrorAction SilentlyContinue)) {
                throw "'npm' was not found on PATH. Install Node.js 22+ or pass -SkipBuild if dist\com.canette.resolve is already staged."
            }

            $nodeModulesDir = Join-Path $repoRoot "node_modules"
            if (-not (Test-Path -LiteralPath $nodeModulesDir -PathType Container)) {
                Invoke-NativeStep -Label "Installing Node dependencies (npm ci)" -WorkingDirectory $repoRoot -Command {
                    npm ci
                }
            }

            Invoke-NativeStep -Label "Building and staging plugin (npm run build)" -WorkingDirectory $repoRoot -Command {
                npm run build
            }
        } else {
            Write-Host "==> -SkipBuild specified; using existing staged bundle at '$stagedDir'."
        }
    } else {
        throw "Could not find a prebuilt 'com.canette.resolve' folder next to '$scriptDir\install.ps1' or a Canette source checkout at '$repoRoot'."
    }

    if (-not (Test-Path -LiteralPath $stagedDir -PathType Container)) {
        throw "Staged plugin directory not found at '$stagedDir'. Run without -SkipBuild or extract the full release zip."
    }

    $nodeSource = Find-ResolveWorkflowIntegrationNode -ExplicitPath $ResolveNodePath
    Write-Host "==> Found WorkflowIntegration.node: $nodeSource"

    $stagedDirFull = Normalize-FullPath -PathValue $stagedDir
    $pluginDirFull = Normalize-FullPath -PathValue $PluginDir
    if ([string]::Equals($stagedDirFull, $pluginDirFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Target -PluginDir ('$pluginDirFull') cannot be the same as the source staged directory ('$stagedDirFull')."
    }

    if (Test-PathUnderDirectory -TargetPath $nodeSource -ParentPath $pluginDirFull) {
        $stagedTempNode = Join-Path ([System.IO.Path]::GetTempPath()) ("canette-workflow-integration-" + [guid]::NewGuid().ToString("N") + ".node")
        Copy-Item -LiteralPath $nodeSource -Destination $stagedTempNode -Force
        $nodeCopySource = $stagedTempNode
    } else {
        $nodeCopySource = $nodeSource
    }

    try {
        if (Test-Path -LiteralPath $PluginDir) {
            Write-Host "==> Removing existing plugin files from '$PluginDir'"
            Remove-Item -LiteralPath $PluginDir -Recurse -Force
        }

        Write-Host "==> Creating plugin directory '$PluginDir'"
        New-Item -ItemType Directory -Path $PluginDir -Force | Out-Null

        Write-Host "==> Copying plugin files from '$stagedDir'"
        $items = Get-ChildItem -LiteralPath $stagedDir -Force
        foreach ($item in $items) {
            Copy-Item -LiteralPath $item.FullName -Destination $PluginDir -Recurse -Force
        }

        $destNodePath = Join-Path $PluginDir "WorkflowIntegration.node"
        Copy-Item -LiteralPath $nodeCopySource -Destination $destNodePath -Force
    } catch {
        if (Test-AccessDeniedError -ErrorRecord $_) {
            throw "Access denied while writing to '$PluginDir'. Please run PowerShell as Administrator and try again. Details: $($_.Exception.Message)"
        }
        throw
    }

    $requiredFiles = @(
        "manifest.xml",
        "package.json",
        "main.js",
        "preload.js",
        "renderer\index.html",
        "WorkflowIntegration.node",
        "bin\canette-helper.exe"
    )

    $missingFiles = New-Object System.Collections.Generic.List[string]
    foreach ($relPath in $requiredFiles) {
        $fullCheckPath = Join-Path $PluginDir $relPath
        if (-not (Test-Path -LiteralPath $fullCheckPath -PathType Leaf)) {
            $missingFiles.Add($relPath)
        }
    }

    if ($missingFiles.Count -gt 0) {
        $missingList = ($missingFiles | ForEach-Object { "  - $_" }) -join [Environment]::NewLine
        throw "Installation verification failed. The following required files are missing from '$PluginDir':$([Environment]::NewLine)$missingList"
    }

    Write-Host ""
    Write-Host "Canette installed successfully!" -ForegroundColor Green
    Write-Host "  Source:                  $modeLabel ($stagedDir)"
    Write-Host "  Installed to:            $PluginDir"
    Write-Host "  WorkflowIntegration:     $nodeSource"
    Write-Host "  Verified required files: $($requiredFiles.Count)/$($requiredFiles.Count)"
    Write-Host ""
    Write-Host "Next step:"
    Write-Host "  Launch DaVinci Resolve Studio -> Workspace > Workflow Integrations > Canette"
    if ($resolveProcess) {
        Write-Host ""
        Write-Host "Note: DaVinci Resolve was running during installation. Restart it so Canette appears in the menu."
    }
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
} finally {
    if ($null -ne $stagedTempNode -and (Test-Path -LiteralPath $stagedTempNode -PathType Leaf)) {
        Remove-Item -LiteralPath $stagedTempNode -Force -ErrorAction SilentlyContinue
    }
}
