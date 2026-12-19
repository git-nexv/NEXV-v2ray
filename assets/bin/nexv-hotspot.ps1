# NEXV Ray: turns Windows Mobile Hotspot on/off, anchors the tethering NAT to the right
# connection (the physical internet, or with -Share tun the NEXV TUN adapter so hotspot
# devices go through the VPN), and reports SSID, password and the hotspot gateway as JSON.
param(
    [string]$Action = "status",
    # auto: never anchor the hotspot to the NEXV TUN adapter. tun: prefer the tunnel's
    # connection profile, so the tethering NAT routes hotspot devices through the VPN.
    [ValidateSet("auto", "tun")] [string]$Share = "auto"
)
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

    # The TUN adapter can be the "internet" profile while TUN is on, so it must never be
    # picked as the connection to share. Also the hotspot network is the ICS serving
    # adapter, which is not always 192.168.137.x (ICS may pick another 192.168.x.x).
    $tunGuid = $null
    try { $tunGuid = (Get-NetAdapter -Name 'NexVTun' -ErrorAction Stop).InterfaceGuid.Trim('{}').ToLower() } catch {}

    function Get-TunGuid {
        if ($tunGuid) { return $tunGuid }
        try {
            $tunGuid = (Get-NetAdapter -Name 'NexVTun' -ErrorAction Stop).InterfaceGuid.Trim('{}').ToLower()
        } catch { $tunGuid = '' }
        return $tunGuid
    }

    function Get-InternetProfile {
        # GetInternetConnectionProfile() returns $null while TUN owns the default route or
        # right after a reconnect, so fall back to every profile that has InternetAccess.
        $all = @([Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()) +
               @([Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles())
        $tug = Get-TunGuid
        $allowTun = $Share -eq 'tun'
        foreach ($p in $all) {
            if (-not $p -or -not $p.NetworkAdapter) { continue }
            if (-not $allowTun -and $tug -and $p.NetworkAdapter.NetworkAdapterId.ToString().ToLower() -eq $tug) { continue }
            if ($p.GetNetworkConnectivityLevel().ToString() -ne 'InternetAccess') { continue }
            return $p
        }
        return $null
    }

    function Get-HotspotGateway {
        # The IP that devices on the hotspot must use as their proxy: the IPv4 of the ICS
        # serving adapter (Microsoft Wi-Fi Direct Virtual Adapter), or 192.168.137.1.
        try {
            $alias = (Get-NetAdapter -ErrorAction Stop | Where-Object {
                $_.Name -like '*Wi-Fi Direct*' -or $_.InterfaceDescription -like '*Wi-Fi Direct*'
            } | Select-Object -First 1).Name
            if ($alias) {
                $hit = Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias $alias -ErrorAction Stop | Select-Object -First 1
                if ($hit) { return $hit.IPAddress }
            }
        } catch {}
        try {
            $hit = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object {
                $_.IPAddress -like '192.168.137.*' -and $_.InterfaceAlias -notlike 'NexVTun*'
            } | Select-Object -First 1
            if ($hit) { return $hit.IPAddress }
        } catch {}
        return '192.168.137.1'
    }

    $manager = $null
    $profile = Get-InternetProfile
    if ($profile) {
        try {
            if ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($profile).ToString() -eq 'Enabled') {
                $manager = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($profile)
            }
        } catch {}
    }
    if (-not $manager) {
        # Capability lookup can be strict about the profile; try every other profile too.
        $tug = Get-TunGuid
        $allowTun = $Share -eq 'tun'
        foreach ($p in @([Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles())) {
            if (-not $p -or -not $p.NetworkAdapter) { continue }
            if (-not $allowTun -and $tug -and $p.NetworkAdapter.NetworkAdapterId.ToString().ToLower() -eq $tug) { continue }
            try {
                if ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($p).ToString() -eq 'Enabled') {
                    $manager = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
                    break
                }
            } catch {}
        }
    }
    if (-not $manager) { Out-Json @{ ok = $false; error = 'This PC cannot share its connection (no Wi-Fi adapter that supports Mobile Hotspot, or no internet).' }; exit 0 }

    if ($Action -eq 'start' -and $manager.TetheringOperationalState.ToString() -ne 'On') {
        $r = Await ($manager.StartTetheringAsync()) $resultType
        if ($r.Status.ToString() -ne 'Success') { Out-Json @{ ok = $false; error = "Windows refused to start the hotspot ($($r.Status)). $($r.AdditionalErrorMessage)" }; exit 0 }
    } elseif ($Action -eq 'stop' -and $manager.TetheringOperationalState.ToString() -ne 'Off') {
        $null = Await ($manager.StopTetheringAsync()) $resultType
    }
    $cfg = $manager.GetCurrentAccessPointConfiguration()
    Out-Json @{ ok = $true; state = $manager.TetheringOperationalState.ToString(); ssid = $cfg.Ssid; pass = $cfg.Passphrase; clients = $manager.ClientCount; ip = (Get-HotspotGateway) }
} catch {
    Out-Json @{ ok = $false; error = $_.Exception.Message }
}
