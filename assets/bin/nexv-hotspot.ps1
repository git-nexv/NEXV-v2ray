# NEXV Ray: turns Windows Mobile Hotspot on/off and reports its name and password as JSON.
param([string]$Action = "status")
$ErrorActionPreference = "Stop"
function Out-Json($obj) { Write-Output ($obj | ConvertTo-Json -Compress) }
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
    function Await($op, [Type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }

    $null = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager, Windows.Networking.NetworkOperators, ContentType = WindowsRuntime]
    $null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
    $resultType = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult]

    # Share the physical connection, never the NEXV TUN adapter (it can be the "internet" profile while TUN is on).
    $tunGuid = $null
    try { $tunGuid = (Get-NetAdapter -Name 'NexVTun' -ErrorAction Stop).InterfaceGuid.Trim('{}').ToLower() } catch {}
    $candidates = @([Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()) +
                  @([Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles())
    $manager = $null
    foreach ($p in $candidates) {
        if (-not $p -or -not $p.NetworkAdapter) { continue }
        if ($tunGuid -and $p.NetworkAdapter.NetworkAdapterId.ToString().ToLower() -eq $tunGuid) { continue }
        if ($p.GetNetworkConnectivityLevel().ToString() -ne 'InternetAccess') { continue }
        try {
            $cap = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($p)
            if ($cap.ToString() -ne 'Enabled') { continue }
            $manager = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
            break
        } catch {}
    }
    if (-not $manager) { Out-Json @{ ok = $false; error = 'This PC cannot share its connection (no Wi-Fi adapter that supports Mobile Hotspot, or no internet).' }; exit 0 }

    if ($Action -eq 'start' -and $manager.TetheringOperationalState.ToString() -ne 'On') {
        $r = Await ($manager.StartTetheringAsync()) $resultType
        if ($r.Status.ToString() -ne 'Success') { Out-Json @{ ok = $false; error = "Windows refused to start the hotspot ($($r.Status)). $($r.AdditionalErrorMessage)" }; exit 0 }
    } elseif ($Action -eq 'stop' -and $manager.TetheringOperationalState.ToString() -ne 'Off') {
        $null = Await ($manager.StopTetheringAsync()) $resultType
    }
    $cfg = $manager.GetCurrentAccessPointConfiguration()
    # The hotspot gateway is not always 192.168.137.1 (it follows the ICS
    # adapter address), so read it instead of assuming the default.
    $ip = '192.168.137.1'
    try {
        $hit = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { $_.IPAddress -like '192.168.137.*' } | Select-Object -First 1
        if ($hit) { $ip = $hit.IPAddress }
    } catch {}
    Out-Json @{ ok = $true; state = $manager.TetheringOperationalState.ToString(); ssid = $cfg.Ssid; pass = $cfg.Passphrase; clients = $manager.ClientCount; ip = $ip }
} catch {
    Out-Json @{ ok = $false; error = $_.Exception.Message }
}
