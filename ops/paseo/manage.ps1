#requires -Version 7.4
param([ValidateSet('start','stop','restart','status','recover','enable','disable')][string]$Action='status')
$ErrorActionPreference='Stop'
$root=(Get-Item -LiteralPath $PSScriptRoot).Parent.Parent.FullName
$local=Join-Path $root 'private\paseo'
$pauseFile="$local\manual-stop"
$taskName='Paseo-Local-Dispatch'
$engine=(Get-Process -Id $PID).Path
$log="$local\recovery.log"
function Note([string]$text){
    $line="$(Get-Date -Format o) $text"
    Add-Content -LiteralPath $log -Value $line -Encoding utf8
    Write-Host $text
}
function Test-Listening([int]$port){
    return [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object {$_.Port -eq $port -and $_.Address.ToString() -eq '127.0.0.1'})
}
function Invoke-Component([string]$part,[string]$verb){
    $scriptPath=Join-Path $PSScriptRoot "$part.ps1"
    $nativeArgs=@('-NoProfile','-NonInteractive','-File',$scriptPath,$verb)
    & $engine @nativeArgs
    $rc=$LASTEXITCODE
    if($rc -ne 0 -and !($verb -eq 'status' -and $rc -eq 2)){throw "$part $verb failed (exit $rc)"}
}
if($Action -in 'enable','disable'){
    $old=Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    $cachedDeps=Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies'
    $cachedPython=Join-Path $cachedDeps 'python\pythonw.exe'
    $cachedShell=Join-Path $cachedDeps 'native\powershell\pwsh.exe'
    $pythonw=$env:BRIDGE_PYTHONW_EXE
    if(!$pythonw){
        $pythonw=(Get-Command pythonw.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if(!$pythonw){$pythonw=$cachedPython}
    }
    $launcher=Join-Path $PSScriptRoot 'run-recovery.pyw'
    $legacyArgs='-NoProfile -NonInteractive -WindowStyle Hidden -File "'+$PSCommandPath+'" recover'
    $silentArgs='-I "'+$launcher+'" "'+$engine+'" '+$legacyArgs
    $cachedArgs='-I "'+$launcher+'" "'+$cachedShell+'" '+$legacyArgs
    $legacy=$old -and $old.Actions.Count -eq 1 -and $old.Actions.Execute -in @($engine,$cachedShell) -and $old.Actions.Arguments -eq $legacyArgs
    $silent=$old -and $old.Actions.Count -eq 1 -and $old.Actions.Execute -in @($pythonw,$cachedPython) -and $old.Actions.Arguments -in @($silentArgs,$cachedArgs)
    if($old -and !$legacy -and !$silent){throw 'Task name already in use'}
    if($Action -eq 'disable'){
        if($old){Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false}
        Note 'Login recovery disabled';return
    }
    if(![IO.Path]::IsPathFullyQualified($pythonw) -or !(Test-Path -LiteralPath $pythonw -PathType Leaf)){throw 'Set BRIDGE_PYTHONW_EXE to the full path of pythonw.exe or add it to PATH.'}
    $job=New-ScheduledTaskAction -Execute $pythonw -Argument $silentArgs -WorkingDirectory $PSScriptRoot
    $account=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    $login=New-ScheduledTaskTrigger -AtLogOn -User $account
    if($old){
        $null=Set-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $job -Trigger $login
    }else{
        $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
        $who=New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
        $null=Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Principal $who -Action $job -Trigger $login -Settings $settings -Description 'Start the local Paseo lab after login and restore missing processes only. No task resubmission.'
    }
    Note 'Login recovery enabled';return
}
if($Action -eq 'status'){
    Invoke-Component daemon status
    Invoke-Component filter status
    Invoke-Component 'tunnel\tunnel' status
    "Recovery registered=$([bool](Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) paused=$(Test-Path -LiteralPath $pauseFile)"
    return
}
if($Action -eq 'recover' -and (Test-Path -LiteralPath $pauseFile)){return}
try{$lock=[IO.File]::Open("$local\manage.lock",'OpenOrCreate','ReadWrite','None')}catch{if($Action -eq 'recover'){return};throw 'Another local operation is in progress.'}
try{
    if($Action -in 'stop','restart'){
        Set-Content -LiteralPath $pauseFile -Value 'paused' -Encoding ascii
        Invoke-Component 'tunnel\tunnel' stop
        Invoke-Component filter stop
        Invoke-Component daemon stop
        Note 'Stopped, recovery paused'
        if($Action -eq 'stop'){return}
    }
    if($Action -in 'start','restart' -and (Test-Path -LiteralPath $pauseFile)){Remove-Item -LiteralPath $pauseFile}
    if(Test-Path -LiteralPath $pauseFile){return}
    if($Action -ne 'recover' -or !(Test-Listening 6767)){
        Invoke-Component daemon start
        Note 'Paseo checked'
    }
    if($Action -ne 'recover' -or !(Test-Listening 6768)){
        Invoke-Component filter start
        Note 'Dispatch checked'
    }
    $hasKey=Test-Path -LiteralPath "$local\tunnel\runtime.dpapi"
    $verified=$hasKey -and (Test-Path -LiteralPath "$local\tunnel\verified-runtime.txt") -and
      ((Get-Content -LiteralPath "$local\tunnel\verified-runtime.txt" -Raw -Encoding ascii).Trim() -eq (Get-FileHash -LiteralPath "$local\tunnel\runtime.dpapi").Hash)
    if($hasKey -and ($verified -or $Action -ne 'recover')){
        $alive=$false
        if(Test-Path -LiteralPath "$local\tunnel\process.json"){
            $record=Get-Content -LiteralPath "$local\tunnel\process.json" -Raw -Encoding UTF8 | ConvertFrom-Json
            $worker=Get-Process -Id ([int]$record.processId) -ErrorAction SilentlyContinue
            $alive=$worker -and $worker.Path -eq (Join-Path $root 'tools\tunnel-client\tunnel-client.exe') -and $worker.StartTime.ToUniversalTime().Ticks -eq $record.started
        }
        if(!$alive -and (Test-Listening 7897)){
            Invoke-Component 'tunnel\tunnel' start
            Note 'Tunnel started'
        }elseif(!$alive){Note 'Waiting for the local control-plane proxy'}
    }elseif($Action -ne 'recover'){'Tunnel credentials not configured.'}
    if($Action -eq 'recover' -and !(Test-Path -LiteralPath "$local\last-check.txt")){Note 'First protected recovery check'}
    Set-Content -LiteralPath "$local\last-check.txt" -Value (Get-Date -Format o) -Encoding ascii
}catch{Note "Service check failed at line $($_.InvocationInfo.ScriptLineNumber). Inspect component status.";throw}finally{$lock.Dispose()}
