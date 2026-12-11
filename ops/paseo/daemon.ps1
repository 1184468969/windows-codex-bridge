#requires -Version 7.4
param([ValidateSet('start','stop','restart','status')][string]$Action='status')
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'paths.ps1')
$root=Join-Path $bridgeRoot 'tools\paseo'
$dir=Join-Path $bridgeRoot 'private\paseo\daemon'
$node=Get-BridgeNode
$entry="$root\node_modules\@getpaseo\cli\bin\paseo"
$url='http://127.0.0.1:6767/mcp/agents'
$config=Get-Content -LiteralPath "$dir\config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if($Action -in 'start','restart'){
    $provider=$config.agents.providers.codex
    # Paseo supplies the selected sandbox and approval policy on each Codex turn.
    $fixedPolicy='^(?:(?:-c|--config=)?\s*(?:approval_policy|sandbox_mode|permissions)\s*=|(?:-a|-s|--sandbox|--ask-for-approval|--dangerously-bypass-approvals-and-sandbox|--full-auto)(?:=|$))'
    if(($provider.command -match $fixedPolicy) -or ($provider.options.PSObject.Properties.Name -match '^(approval_policy|sandbox_mode|permissions)$')){
        throw 'Remove fixed Codex approval/sandbox overrides before starting Paseo. Each task must use its selected mode.'
    }
}
$token=[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes("$dir\secret.dpapi"),$null,'CurrentUser'))
function Test-LocalListener {
    return [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq 6767)
}
function Test-DaemonIdentity {
    $listeners=@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq 6767)
    if($listeners.Count -ne 1 -or $listeners[0].Address.ToString() -ne '127.0.0.1'){throw 'Unexpected address for 6767'}
    $listener=Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 6767 -State Listen
    $child=Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    if($child.ExecutablePath -ne $node -or !$child.CommandLine.Contains(($root+'\'),[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected process, refusing credential use'}
    $probe=@{Uri=$url;NoProxy=$true;Method='Get';TimeoutSec=6;MaximumRedirection=0;SkipHttpErrorCheck=$true}
    $anon=Invoke-WebRequest @probe
    if($anon.StatusCode -ne 401){throw "Missing authentication challenge HTTP $($anon.StatusCode)"}
    $authenticated=Invoke-WebRequest @probe -Headers @{Authorization="Bearer $token"}
    if($authenticated.StatusCode -ne 405){throw "Unrecognized Paseo response HTTP $($authenticated.StatusCode)"}
    "Paseo PID $($child.ProcessId) 127.0.0.1:6767 anonymous=401 authenticated GET=405 (POST required)"
}
if($Action -in 'stop','restart' -and (Test-LocalListener)){
    Test-DaemonIdentity
    $nativeArgs=@($entry,'daemon','stop','--home',$dir,'--timeout','20')
    $prior=$env:PASEO_PASSWORD
    try{
        $env:PASEO_PASSWORD=$token
        $result=& $node @nativeArgs 2>&1
        $rc=$LASTEXITCODE
    }finally{$env:PASEO_PASSWORD=$prior}
    if($rc -ne 0){throw "Paseo stop exit $rc"}
    if(Test-LocalListener){throw 'Listener still running after stop'}
}
if($Action -in 'start','restart' -and !(Test-LocalListener)){
    if($config.daemon.listen -ne '127.0.0.1:6767' -or !$config.daemon.auth.password -or $config.daemon.relay.enabled -ne $false -or $config.daemon.tools.groups.browser -ne $false -or $config.daemon.tools.groups.schedules -ne $false -or $provider.paseoTools.enabled -ne $false -or $provider.options.sandbox_workspace_write.network_access -ne $false){throw 'Unsafe daemon configuration'}
    if(!(Test-Path -LiteralPath $provider.command[0] -PathType Leaf)){throw 'Check native Codex CLI path'}
    $map=@{}
    foreach($v in Get-ChildItem Env:){
        if($v.Name -match '^(CODEX_|PASEO_|CONTROL_PLANE_|TUNNEL_|OPENAI_|NODE_OPTIONS|MCP_DEBUG|MCP_AUTH|ANTHROPIC_)' -and $v.Name -notin 'CODEX_HOME','CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY'){$map[$v.Name]=$null}
    }
    $map.PASEO_HOME=$dir
    $map.PASEO_RELAY_ENABLED='false'
    $stamp=Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $log=Join-Path $bridgeRoot "logs\paseo-daemon-$stamp"
    $p=Start-Process -FilePath $node -ArgumentList ('"{0}" daemon run --home "{1}"' -f $entry,$dir) -WorkingDirectory $root -Environment $map -WindowStyle Hidden -RedirectStandardOutput "$log.out.txt" -RedirectStandardError "$log.err.txt" -PassThru
    for($i=0;$i -lt 120;$i++){
        if($p.HasExited){throw "Paseo CLI exited, see $log.err.txt"}
        if(Test-LocalListener){break}
        Start-Sleep -Milliseconds 500
    }
    if(!(Test-LocalListener)){throw 'Paseo is not ready after 60 seconds'}
}
if(Test-LocalListener){Test-DaemonIdentity}else{'Paseo stopped'}
