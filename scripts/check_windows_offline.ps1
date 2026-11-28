# Run the installed package verifier under a separate, network-blocked CI account.
[CmdletBinding(DefaultParameterSetName = 'Runner')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Runner')][string]$Code141,
    [Parameter(Mandatory, ParameterSetName = 'Runner')][string]$Code142,
    [Parameter(Mandatory, ParameterSetName = 'Child')][string]$Configuration,
    [Parameter(Mandatory, ParameterSetName = 'Child')][ValidateSet('Control', 'Verify')][string]$Mode
)

$ErrorActionPreference = 'Stop'

function Test-RegistryConnection([string]$Address) {
    $socket = [Net.Sockets.TcpClient]::new()
    try {
        $null = $socket.ConnectAsync([Net.IPAddress]::Parse($Address), 443).WaitAsync([TimeSpan]::FromSeconds(5)).GetAwaiter().GetResult()
    } finally {
        $socket.Dispose()
    }
}

if ($PSCmdlet.ParameterSetName -eq 'Child') {
    $config = Get-Content -Raw -LiteralPath $Configuration | ConvertFrom-Json
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.User.Value -ne $config.sid -or [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Package verification must run as the disposable standard user'
    }
    if ($Mode -eq 'Control') {
        Test-RegistryConnection $config.address
        return
    }
    try {
        Test-RegistryConnection $config.address
        throw 'The package user can still connect to the registry'
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -isnot [Net.Sockets.SocketException] -or $cause.SocketErrorCode -ne [Net.Sockets.SocketError]::AccessDenied) { throw }
    }
    Write-Host "Windows denied the package user's direct connection to $($config.address):443 (WSAEACCES)."
    Set-Location -LiteralPath $config.root
    $env:PATH = $config.path
    $env:NPM_CONFIG_CACHE = $config.npmCache
    $env:UV_CACHE_DIR = $config.uvCache
    $env:TEMP = $env:TMP = Join-Path $config.root '.tmp'
    $env:UV_PYTHON_DOWNLOADS = 'never'
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $env:GIT_CONFIG_COUNT = '1'
    $env:GIT_CONFIG_KEY_0 = 'safe.directory'
    $env:GIT_CONFIG_VALUE_0 = $config.root
    & $config.python -B -m scripts.check_vsix --activate --code $config.code141 --code $config.code142
    exit $LASTEXITCODE
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or (Get-CimInstance Win32_OperatingSystem).ProductType -ne 3) {
    throw 'This check requires a disposable GitHub-hosted Windows Server runner'
}
$root = (Resolve-Path -LiteralPath $env:GITHUB_WORKSPACE).Path
if ((Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path -ne $root) { throw 'Unexpected workspace' }
$id = [guid]::NewGuid().ToString('N')
$name = 'gqloff' + $id.Substring(0, 12)
$rule = 'GraphQLDeskOffline-' + $id
$python = Join-Path $root '.venv/Scripts/python.exe'
$task = New-Item -ItemType Directory -Path (Join-Path $root ".graphql-desk-local/windows-offline-$id")
$configFile = Join-Path $task.FullName 'runner.json'
$password = ConvertTo-SecureString ('Gql!' + [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))) -AsPlainText -Force
$account = $null
$registered = $false
$granted = @()
$runError = $null
try {
    $account = New-LocalUser -Name $name -Password $password
    $sid = $account.SID.Value
    $credential = [PSCredential]::new("$env:COMPUTERNAME\$name", $password)
    $address = & $python -B -m scripts.check_offline_network observe
    if ($LASTEXITCODE -ne 0 -or !$address) { throw 'The Windows runner could not reach the public registry' }
    @{
        sid = $sid; address = $address; root = $root; python = $python; path = $env:PATH
        code141 = $Code141; code142 = $Code142; npmCache = $env:NPM_CONFIG_CACHE; uvCache = $env:UV_CACHE_DIR
    } | ConvertTo-Json | Set-Content -LiteralPath $configFile
    $pythonBase = & $python -B -c 'import sys; print(sys.base_prefix)'
    if ($LASTEXITCODE) { throw 'Could not locate Python' }
    $grants = @{
        (Join-Path $root '.tmp') = 'M'; $env:UV_CACHE_DIR = 'M'; $pythonBase = 'RX'
        (Split-Path -Parent (Get-Command uv.exe).Source) = 'RX'; $task.FullName = 'RX'
    }
    foreach ($directory in $grants.Keys) {
        & icacls.exe $directory /grant "*${sid}:(OI)(CI)$($grants[$directory])" | Out-Null
        if ($LASTEXITCODE) { throw "Cannot grant the verifier access to $directory" }
        $granted += $directory
    }
    function Invoke-Child([string]$ChildMode) {
        $outFile = Join-Path $task.FullName "$ChildMode.stdout"
        $errFile = Join-Path $task.FullName "$ChildMode.stderr"
        $process = Start-Process -FilePath (Get-Process -Id $PID).Path -Credential $credential -LoadUserProfile -UseNewEnvironment `
            -ArgumentList @('-NoLogo', '-NoProfile', '-File', "`"$PSCommandPath`"", '-Configuration', "`"$configFile`"", '-Mode', $ChildMode) `
            -WorkingDirectory $root -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        Get-Content -LiteralPath $outFile, $errFile
        if ($process.ExitCode -ne 0) { throw "Package user $ChildMode failed with exit code $($process.ExitCode)" }
    }
    Invoke-Child Control
    New-NetFirewallRule -Name $rule -DisplayName $rule -Direction Outbound -Action Block -Profile Any -LocalUser "D:(A;;CC;;;$sid)" | Out-Null
    $registered = $true
    Test-RegistryConnection $address
    Invoke-Child Verify
} catch {
    $runError = $_
}
try {
    if ($account) {
        Disable-LocalUser -SID $account.SID
        # Start-Process -Wait normally waits for descendants. If a helper survived,
        # leave its deny rule active until GitHub destroys this dedicated runner.
        $remaining = @(Get-Process -IncludeUserName | Where-Object UserName -eq $credential.UserName)
        if ($remaining) { throw "The disabled package user still owns processes: $($remaining.Id -join ', ')" }
        foreach ($directory in $granted) {
            & icacls.exe $directory /remove:g "*$($account.SID.Value)" | Out-Null
            if ($LASTEXITCODE) { throw "Could not remove the package user's grant on $directory" }
        }
        Remove-LocalUser -SID $account.SID
        if ($registered) { Remove-NetFirewallRule -Name $rule }
    }
    if ($task.Parent.FullName -ne (Join-Path $root '.graphql-desk-local') -or $task.Name -ne "windows-offline-$id") { throw 'Unexpected control directory during cleanup' }
    $task.Delete($true)
} catch {
    if (!$runError) { throw }
    Write-Warning "Cleanup also failed: $($_.Exception.Message)"
}
if ($runError) { throw $runError }
