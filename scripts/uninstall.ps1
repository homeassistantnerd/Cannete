#Requires -Version 5.1

[CmdletBinding()]
param(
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

try {
    if ((-not [string]::IsNullOrWhiteSpace($env:PROGRAMDATA)) -and (Test-PathUnderDirectory -TargetPath $PluginDir -ParentPath $env:PROGRAMDATA) -and (-not (Test-IsAdministrator))) {
        throw "Removing '$PluginDir' requires Administrator privileges. Please open PowerShell as Administrator and run this script again."
    }

    $resolveProcess = Get-Process -Name "Resolve" -ErrorAction SilentlyContinue
    if ($resolveProcess) {
        Write-Warning "DaVinci Resolve (Resolve.exe) is currently running. Please restart DaVinci Resolve Studio after uninstalling so the plugin is unloaded."
    }

    if (-not (Test-Path -LiteralPath $PluginDir)) {
        Write-Host "Canette is already uninstalled (not found at '$PluginDir'). Nothing to remove."
        exit 0
    }

    try {
        Write-Host "==> Removing Canette plugin directory '$PluginDir'"
        Remove-Item -LiteralPath $PluginDir -Recurse -Force
    } catch {
        if (Test-AccessDeniedError -ErrorRecord $_) {
            throw "Access denied while removing '$PluginDir'. Please run PowerShell as Administrator and try again. Details: $($_.Exception.Message)"
        }
        throw
    }

    Write-Host "Canette uninstalled successfully from '$PluginDir'." -ForegroundColor Green
    if ($resolveProcess) {
        Write-Host "Note: Restart DaVinci Resolve Studio to complete unloading."
    }
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
}
