#requires -Version 7.4
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9-]{36}$')][string]$AgentId,
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9._:-]{1,300}$')][string]$RequestId
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\paths.ps1')
$secret=Join-Path $bridgeRoot 'private\paseo\daemon\secret.dpapi'
$node=Get-BridgeNode
$nativeArgs=@((Join-Path $PSScriptRoot 'server.mjs'),'--confirm',$AgentId,$RequestId)
$previous=$env:PASEO_DAEMON_PASSWORD
try {
    $env:PASEO_DAEMON_PASSWORD=[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($secret),$null,'CurrentUser'))
    & $node @nativeArgs
    $rc=$LASTEXITCODE
    if($rc -ne 0){throw 'No permission granted.'}
} finally {
    $env:PASEO_DAEMON_PASSWORD=$previous
}
