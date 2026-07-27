<#
.SYNOPSIS
  Read-only Agent Harbor diagnostics for Windows.
#>

$ErrorActionPreference = 'Continue'
$SkillDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$CtiHome = if ($env:AGENT_HARBOR_HOME) { $env:AGENT_HARBOR_HOME } elseif ($env:CTI_HOME) { $env:CTI_HOME } else { Join-Path $env:USERPROFILE '.agent-harbor' }
$ConfigFile = Join-Path $CtiHome 'config.env'
$BundleFile = Join-Path $SkillDir 'dist\daemon.mjs'
$Failures = 0

function Test-Check {
    param([string]$Label, [bool]$Passed, [string]$Detail = '')
    if ($Passed) {
        Write-Host "[OK]   $Label $Detail"
    } else {
        Write-Host "[FAIL] $Label $Detail"
        $script:Failures++
    }
}

$node = Get-Command node -ErrorAction SilentlyContinue
Test-Check 'Node.js is available' ($null -ne $node) $(if ($node) { "($($node.Source))" } else { '' })
if ($node) {
    $nodeVersion = (& node --version 2>$null)
    $major = [int](($nodeVersion -replace '^v', '').Split('.')[0])
    Test-Check 'Node.js version is at least 20' ($major -ge 20) "($nodeVersion)"
}

Test-Check 'config.env exists' (Test-Path $ConfigFile) "($ConfigFile)"
Test-Check 'daemon bundle exists' (Test-Path $BundleFile) "($BundleFile)"

$runtime = if ($env:CTI_RUNTIME) { $env:CTI_RUNTIME } else { 'claude' }
if (Test-Path $ConfigFile) {
    $runtimeLine = Get-Content $ConfigFile | Where-Object { $_ -match '^CTI_RUNTIME=' } | Select-Object -Last 1
    if ($runtimeLine) { $runtime = ($runtimeLine -split '=', 2)[1].Trim('"', "'") }
}
Write-Host "Runtime: $runtime"

if ($runtime -eq 'codex' -or $runtime -eq 'auto') {
    Test-Check 'Codex CLI is available' ($null -ne (Get-Command codex -ErrorAction SilentlyContinue))
}
if ($runtime -eq 'claude' -or $runtime -eq 'auto') {
    Test-Check 'Claude CLI is available' ($null -ne (Get-Command claude -ErrorAction SilentlyContinue))
}

if ($Failures -gt 0) {
    Write-Host "Diagnostics completed with $Failures failure(s)."
    exit 1
}

Write-Host 'Diagnostics completed successfully.'
exit 0
