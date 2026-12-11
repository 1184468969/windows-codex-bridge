$bridgeRoot=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath

function Get-BridgeNode {
    if ($env:BRIDGE_NODE_EXE) {
        if (-not [IO.Path]::IsPathFullyQualified($env:BRIDGE_NODE_EXE) -or
            -not (Test-Path -LiteralPath $env:BRIDGE_NODE_EXE -PathType Leaf)) {
            throw 'BRIDGE_NODE_EXE must be the absolute path to the Node executable.'
        }
        return (Get-Item -LiteralPath $env:BRIDGE_NODE_EXE).FullName
    }
    return (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}

function Test-BridgeNodeEntry($Process,[string]$NodePath,[string]$Entry) {
    $escaped=[regex]::Escape($Entry)
    $scriptArg=if ($Entry -match '\s') { '"{0}"' -f $escaped } else { '(?:"{0}"|{0})' -f $escaped }
    return $null -ne $Process -and $Process.ExecutablePath -eq $NodePath -and
        $Process.CommandLine -match ('^\s*(?:"[^"]+"|\S+)\s+{0}(?=\s|$)' -f $scriptArg)
}
