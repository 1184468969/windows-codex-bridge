#requires -Version 7.4
param([ValidateSet('start','stop','restart','status')][string]$Action='status')
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'paths.ps1')
$privateDir=Join-Path $bridgeRoot 'private\paseo'
$nodeExe=Get-BridgeNode
$filterDir=Join-Path $PSScriptRoot 'filter'
$entry=Join-Path $filterDir 'server.mjs'
$pidPath=Join-Path $privateDir 'filter.pid'
function Get-VerifiedFilter {
    if(Test-Path -LiteralPath $pidPath){
        $pidValue=[int](Get-Content -LiteralPath $pidPath -Raw -Encoding UTF8)
        $p=Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue"
        if(Test-BridgeNodeEntry $p $nodeExe $entry){return $p}
    }
}
function Read-LocalSecret([string]$keyPath){
    [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($keyPath),$null,'CurrentUser'))
}
$proc=Get-VerifiedFilter
if($Action -in 'stop','restart' -and $proc){
    Stop-Process -Id $proc.ProcessId -ErrorAction Stop
    Wait-Process -Id $proc.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
    $proc=$null
}
if($Action -in 'start','restart' -and !$proc){
    if(!(Test-Path -LiteralPath $entry -PathType Leaf)){throw 'Filter entry missing.'}
    $listening=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if($listening.Port -contains 6768){throw 'Filter port 6768 already in use.'}
    $listeners=@(Get-NetTCPConnection -State Listen -LocalPort 6767)
    if($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1'){throw 'Check daemon loopback listener.'}
    $server=Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)"
    $daemonDir=(Join-Path $bridgeRoot 'tools\paseo')+'\'
    if($server.ExecutablePath -ne $nodeExe -or !$server.CommandLine.Contains($daemonDir,[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected Paseo process.'}
    $envs=@{}
    foreach($v in Get-ChildItem Env:){
        if($v.Name -match '^(CODEX_|CONTROL_PLANE_|TUNNEL_|OPENAI_|NODE_OPTIONS|PASEO_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NODE_USE_ENV_PROXY)'){$envs[$v.Name]=$null}
    }
    $envs.NO_PROXY='localhost,127.0.0.1,::1'
    $envs.PASEO_FILTER_TOKEN=Read-LocalSecret "$privateDir\filter.dpapi"
    $envs.PASEO_DAEMON_PASSWORD=Read-LocalSecret "$privateDir\daemon\secret.dpapi"
    $stamp=Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $p=Start-Process -FilePath $nodeExe -ArgumentList ('"{0}"' -f $entry) -WorkingDirectory $filterDir -Environment $envs -WindowStyle Hidden -RedirectStandardOutput "$privateDir\filter-$stamp.out.log" -RedirectStandardError "$privateDir\filter-$stamp.err.log" -PassThru
    $p.Id | Set-Content -LiteralPath $pidPath -Encoding ascii
    for($i=0;$i -lt 60;$i++){
        if($p.HasExited){throw "Filter exited. Check protected logs $stamp."}
        try { $null=Invoke-RestMethod -Uri 'http://127.0.0.1:6768/healthz' -NoProxy -TimeoutSec 2;break }catch{Start-Sleep -Milliseconds 250}
    }
    $proc=Get-VerifiedFilter
    if(!$proc){throw 'Unable to verify filter.'}
}
if(!$proc){'Filter stopped';return}
$bind=@(Get-NetTCPConnection -OwningProcess $proc.ProcessId -State Listen)
if($bind.Count -ne 1 -or $bind[0].LocalAddress -ne '127.0.0.1' -or $bind[0].LocalPort -ne 6768){throw 'Unexpected filter binding.'}
$null=Invoke-RestMethod -Uri 'http://127.0.0.1:6768/healthz' -NoProxy -TimeoutSec 4
"Filter PID $($proc.ProcessId) ready at http://127.0.0.1:6768/mcp"
