#requires -Version 7.4
[CmdletBinding()]
param([Parameter(Position=0)][ValidateSet('setup','start','stop','status','restart','doctor')][string]$Action='status')

$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\paths.ps1')
$privateDir=Join-Path $bridgeRoot 'private\paseo\tunnel'
$config=Join-Path $privateDir 'tunnel.yaml'
$credentials=Join-Path $privateDir 'runtime.dpapi'
$stateFile=Join-Path $privateDir 'process.json'
$log=Join-Path $privateDir 'operations.log'
$bin=Join-Path $bridgeRoot 'tools\tunnel-client\tunnel-client.exe'
$filterSecret=Join-Path $bridgeRoot 'private\paseo\filter.dpapi'
$filterPid=Join-Path $bridgeRoot 'private\paseo\filter.pid'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()

function Write-Outcome([string]$Message) {
    $entry='[{0}] {1}' -f [DateTimeOffset]::Now.ToString('o'),$Message
    Add-Content -LiteralPath $log -Value $entry -Encoding utf8
    Write-Host $Message
}
function Assert-PrivateLocation {
    if ($identity.User.Value -ne '<DEPLOYMENT_USER_SID>') { throw '请使用部署时的 Windows 用户。' }
    foreach ($path in @($privateDir,$PSScriptRoot)) {
        $folder=Get-Item -LiteralPath $path
        while ($folder) {
            if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '拒绝使用链接目录。' }
            $folder=$folder.Parent
        }
        $rules=(Get-Acl -LiteralPath $path).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -ne $identity.User.Value }) {
            throw '脚本或密钥目录的用户访问限制已变化。'
        }
    }
}
function Assert-Credentials([string]$TunnelId,[string]$Key) {
    if ($TunnelId -cnotmatch '^tunnel_[A-Za-z0-9_-]{8,128}$' -or $TunnelId -match 'REPLACE|EXAMPLE|^tunnel_0123456789abcdef0123456789abcdef$') { throw 'Tunnel ID 格式不正确，请填入个人工作区的真实 ID。' }
    if ($Key -match '^sk-admin|^admin' -or $Key -cnotmatch '^sk-[A-Za-z0-9_-]{20,}$') { throw '只接受平台的运行密钥，禁止使用 Admin key。' }
}
function Save-LocalCredentials {
    Write-Host '请先在平台确认 Tunnel 仅关联预期的组织和工作区。下方两项输入均隐藏，仅由当前 Windows 用户解密。'
    $idInput=Read-Host '真实 Tunnel ID' -AsSecureString
    $keyInput=Read-Host '仅有 Tunnels Read + Use 权限的运行密钥' -AsSecureString
    try {
        $tid=[Net.NetworkCredential]::new('',$idInput).Password.Trim()
        $key=[Net.NetworkCredential]::new('',$keyInput).Password.Trim()
        Assert-Credentials $tid $key
        $data=[Text.Encoding]::UTF8.GetBytes((@{id=$tid;key=$key} | ConvertTo-Json -Compress))
        $cipher=[Security.Cryptography.ProtectedData]::Protect($data,$null,'CurrentUser')
        $tmp=Join-Path $privateDir ('runtime-{0}.tmp' -f [guid]::NewGuid().ToString('N'))
        [IO.File]::WriteAllBytes($tmp,$cipher)
        [IO.File]::Move($tmp,$credentials,$true)
    } finally {
        if ($data) { [Array]::Clear($data) }
        $idInput.Dispose(); $keyInput.Dispose()
        $tid=$key=$null
    }
    Write-Outcome '已保存当前用户的加密凭据，尚未验证平台权限。'
}
function Assert-LocalTarget {
    if ((Get-FileHash -LiteralPath $bin).Hash -ne 'DB5A5320D34E958DF3622C10F3C5419CC87FDFCEF4D902EB242FB2649C14107D') { throw '官方客户端文件变化，请重新核对版本和校验值。' }
    if ((Get-FileHash -LiteralPath $config).Hash -ne '9C72C73817EC70F6E569B37F7C8D0A871CC9841140B7003C4EC268B8293CF1F9') { throw 'Tunnel 配置变化，请核对目标和代理后重新验证。' }
    if (-not (Test-Path -LiteralPath $filterPid)) { throw '过滤层尚未启动，未发现 filter.pid。' }
    $targetId=[int]([IO.File]::ReadAllText($filterPid).Trim())
    $target=Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$targetId"
    $listen=@(Get-NetTCPConnection -State Listen -LocalPort 6768 -ErrorAction SilentlyContinue)
    if ($listen.Count -ne 1 -or $listen[0].LocalAddress -ne '127.0.0.1' -or $listen[0].OwningProcess -ne $targetId -or
        -not (Test-BridgeNodeEntry $target (Get-BridgeNode) (Join-Path $bridgeRoot 'ops\paseo\filter\server.mjs'))) {
        throw '6768 监听进程与受限过滤层不匹配，已停止连接。'
    }
    if ((Invoke-CimMethod -InputObject $target -MethodName GetOwnerSid).Sid -ne $identity.User.Value) { throw '过滤层不是当前用户启动的进程。' }
    $web=@{NoProxy=$true; MaximumRedirection=0; TimeoutSec=4; SkipHttpErrorCheck=$true}
    if ((Invoke-WebRequest @web -Uri 'http://127.0.0.1:6768/healthz').StatusCode -ne 200) { throw '过滤层健康检查失败。' }
    if ((Invoke-WebRequest @web -Method Post -ContentType 'application/json' -Body '{}' -Uri 'http://127.0.0.1:6768/mcp').StatusCode -ne 401) { throw '过滤层未拒绝匿名请求，已停止连接。' }
    if (-not (Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort 7897 -ErrorAction SilentlyContinue)) { throw '本地控制面代理 127.0.0.1:7897 未监听。' }
}
function New-ClientProcess([string[]]$Options,[switch]$Capture) {
    if (-not (Test-Path -LiteralPath $credentials)) { throw '尚未录入 Tunnel ID 和运行密钥。请本人运行 connect.cmd。' }
    Assert-LocalTarget
    $psi=[Diagnostics.ProcessStartInfo]::new($bin)
    $psi.WorkingDirectory=$privateDir
    $psi.UseShellExecute=$false
    $psi.CreateNoWindow=$true
    $psi.RedirectStandardOutput=$Capture.IsPresent
    $psi.RedirectStandardError=$Capture.IsPresent
    $psi.Environment.Clear()
    foreach ($name in @('SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','USERNAME','USERDOMAIN','COMPUTERNAME','ProgramData')) {
        $value=[Environment]::GetEnvironmentVariable($name)
        if ($value) { $psi.Environment[$name]=$value }
    }
    $psi.Environment['PATH']=Join-Path $env:SystemRoot 'System32'
    foreach ($opt in $Options) { $psi.ArgumentList.Add($opt) }
    try {
        $data=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($credentials),$null,'CurrentUser')
        $creds=[Text.Encoding]::UTF8.GetString($data) | ConvertFrom-Json
        Assert-Credentials $creds.id $creds.key
        $token=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($filterSecret),$null,'CurrentUser')
        if ($token.Length -lt 32) { throw '过滤层密钥不符合要求。' }
        $psi.Environment['CONTROL_PLANE_TUNNEL_ID']=$creds.id
        $psi.Environment['CONTROL_PLANE_API_KEY']=$creds.key
        $psi.Environment['CODEX_MCP_AUTH_HEADER']='Bearer '+[Convert]::ToBase64String($token)
        return [Diagnostics.Process]::Start($psi)
    } finally {
        $psi.Environment.Clear()
        if ($data) { [Array]::Clear($data) }
        if ($token) { [Array]::Clear($token) }
        $creds=$null
    }
}
function Invoke-ClientDoctor {
    $proc=New-ClientProcess -Options @('doctor','--config',$config,'--explain','--json') -Capture
    try {
        $outTask=$proc.StandardOutput.ReadToEndAsync()
        $errTask=$proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit(90000)) { $proc.Kill(); throw 'doctor 超时，已终止本次诊断。' }
        $code=$proc.ExitCode
        $null=$errTask.GetAwaiter().GetResult()
        try { $report=$outTask.GetAwaiter().GetResult() | ConvertFrom-Json -ErrorAction Stop }
        catch { throw "doctor 未返回有效的结构化报告，退出码 $code。" }
        foreach ($check in $report.checks) {
            if ($check.id -match '^[a-z0-9_.-]{1,80}$' -and $check.status -match '^(pass|fail|skip|warn)$') {
                Write-Outcome ('doctor {0} {1}' -f $check.id,$check.status)
            }
        }
        if ($code -ne 0 -or -not $report.checks -or $report.failed_checks) { throw "doctor 检查失败，退出码 $code。请查看上面的检查项。" }
    } finally { $proc.Dispose() }
}
function Get-TrackedProcess {
    if (-not (Test-Path -LiteralPath $stateFile)) { return }
    $info=Get-Content -LiteralPath $stateFile -Raw -Encoding utf8 | ConvertFrom-Json
    $proc=Get-Process -Id ([int]$info.processId) -ErrorAction SilentlyContinue
    if (-not $proc -or $proc.StartTime.ToUniversalTime().Ticks -ne [long]$info.started) { return }
    if ($proc.Path -ne $bin -or $info.runId -cnotmatch '^[a-f0-9]{32}$') { throw '进程身份不匹配，拒绝操作。' }
    $cim=Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$($proc.Id)"
    $healthFile=Join-Path $privateDir ('health-{0}.url' -f $info.runId)
    if ((Invoke-CimMethod -InputObject $cim -MethodName GetOwnerSid).Sid -ne $identity.User.Value -or
        -not $cim.CommandLine.Contains($healthFile) -or -not $cim.CommandLine.Contains($config)) { throw '进程来源不匹配，拒绝操作。' }
    return [pscustomobject]@{Process=$proc; HealthFile=$healthFile}
}
function Get-RunHealth($Tracked) {
    $status=[ordered]@{ready=$false;polling=$false;lastSuccess=$null;failures=$null;http=$null;reason=$null}
    if (-not (Test-Path -LiteralPath $Tracked.HealthFile)) { return [pscustomobject]$status }
    $url=[IO.File]::ReadAllText($Tracked.HealthFile).Trim().TrimEnd('/')
    if ($url -notmatch '^http://127\.0\.0\.1:[1-9][0-9]{0,4}$') { throw '健康检查地址不符合本机回环要求。' }
    try {
        $web=@{NoProxy=$true;MaximumRedirection=0;TimeoutSec=3;SkipHttpErrorCheck=$true}
        $status.ready=(Invoke-WebRequest @web -Uri "$url/readyz").StatusCode -eq 200
        $snapshot=Invoke-RestMethod @web -Uri "$url/health/control-plane"
        $detail=$snapshot.details
        if ($detail.last_success) { $status.lastSuccess=([DateTimeOffset]$detail.last_success).ToUniversalTime() }
        $status.failures=$detail.consecutive_failures
        if ($detail.http_status -match '^\d{3}$') { $status.http=[int]$detail.http_status }
        if ($detail.failure_category -match '^[a-z_]{1,30}$') { $status.reason=$detail.failure_category }
        $status.polling=($null -ne $status.lastSuccess -and $status.lastSuccess.UtcDateTime -ge $Tracked.Process.StartTime.ToUniversalTime().AddSeconds(-1) -and
            ([DateTimeOffset]::UtcNow-$status.lastSuccess).TotalSeconds -lt 100 -and $null -ne $status.failures -and $status.failures -eq 0 -and -not $detail.next_retry)
    } catch { $status.reason='health_unavailable' }
    return [pscustomobject]$status
}
function Show-RunHealth($Tracked,$Health) {
    Write-Outcome ('PID={0} ready={1} polling={2} lastSuccessUTC={3} failures={4} HTTP={5} reason={6}' -f $Tracked.Process.Id,$Health.ready,$Health.polling,$Health.lastSuccess,$Health.failures,$Health.http,$Health.reason)
}
function Stop-LocalTunnel {
    $tracked=Get-TrackedProcess
    if (-not $tracked) { Write-Outcome '此隧道未运行。'; return }
    $tracked.Process.Kill()
    if (-not $tracked.Process.WaitForExit(10000)) { throw '隧道未在 10 秒内停止。' }
    foreach ($f in @($tracked.HealthFile,$stateFile)) {
        if ((Test-Path -LiteralPath $f) -and [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($f)) -eq $privateDir) { Remove-Item -LiteralPath $f -Force }
    }
    Write-Outcome '已停止当前用户的 Paseo 隧道。'
}
function Start-LocalTunnel {
    $tracked=Get-TrackedProcess
    if ($tracked) {
        $health=Get-RunHealth $tracked
        Show-RunHealth $tracked $health
        if (-not ($health.ready -and $health.polling)) { throw '原进程尚未通过验收，未重复启动。' }
        return
    }
    Invoke-ClientDoctor
    $runId=[guid]::NewGuid().ToString('N')
    $healthFile=Join-Path $privateDir "health-$runId.url"
    $proc=New-ClientProcess -Options @('run','--config',$config,'--health.url-file',$healthFile,'--log.file','NUL')
    try {
        $state=@{processId=$proc.Id;started=$proc.StartTime.ToUniversalTime().Ticks;runId=$runId} | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($stateFile,$state)
        $tracked=[pscustomobject]@{Process=$proc;HealthFile=$healthFile}
        Write-Outcome '隧道已启动，等待就绪和首次成功轮询，最长约 95 秒。'
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do {
            if ($proc.WaitForExit(2000)) { throw "隧道已退出，退出码 $($proc.ExitCode)。" }
            $health=Get-RunHealth $tracked
            if ($health.ready -and $health.polling) {
                (Get-FileHash -LiteralPath $credentials).Hash | Set-Content -LiteralPath "$privateDir\verified-runtime.txt" -Encoding ascii
                Show-RunHealth $tracked $health
                return
            }
            if ($health.http -in 401,403,404) { break }
        } while ($timer.Elapsed.TotalSeconds -lt 95)
        Show-RunHealth $tracked $health
        throw '隧道未就绪或没有收到成功轮询，已停止本次启动。请核对关联、权限、密钥和代理。'
    } catch {
        if (-not $proc.HasExited) { $proc.Kill(); $null=$proc.WaitForExit(10000) }
        throw
    } finally { $proc.Dispose() }
}

$lock=$null
try {
    Assert-PrivateLocation
    if ($Action -ne 'status') {
        try { $lock=[IO.File]::Open((Join-Path $privateDir 'operations.lock'),'OpenOrCreate','ReadWrite','None') }
        catch { throw '其他隧道操作正在进行，或当前用户无法打开操作锁。' }
    }
    switch ($Action) {
        'setup' {
            if (Get-TrackedProcess) { throw '请先停止此隧道，再更换凭据。' }
            Save-LocalCredentials
        }
        'doctor' { Invoke-ClientDoctor }
        'start' { Start-LocalTunnel }
        'stop' { Stop-LocalTunnel }
        'restart' { Stop-LocalTunnel; Start-LocalTunnel }
        'status' {
            $tracked=Get-TrackedProcess
            if ($tracked) {
                $health=Get-RunHealth $tracked
                Show-RunHealth $tracked $health
                if (-not ($health.ready -and $health.polling)) { exit 2 }
            } else {
                Write-Host ('隧道未运行。已保存运行凭据 = {0}' -f (Test-Path -LiteralPath $credentials))
                exit 2
            }
        }
    }
} catch {
    if ($_.Exception -is [Management.Automation.RuntimeException] -and $_.Exception.WasThrownFromThrowStatement -and $_.FullyQualifiedErrorId -eq $_.Exception.Message) {
        [Console]::Error.WriteLine($_.Exception.Message)
    } else {
        [Console]::Error.WriteLine(('操作失败，步骤行 {0}，类型 {1}。未输出原始错误，以保护凭据。' -f $_.InvocationInfo.ScriptLineNumber,$_.Exception.GetType().Name))
    }
    exit 1
} finally { if ($lock) { $lock.Dispose() } }
