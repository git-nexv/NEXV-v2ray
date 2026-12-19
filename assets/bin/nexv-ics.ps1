# NEXV Ray: enables or disables Windows Internet Connection Sharing (ICS) between
# the physical internet adapter and the Wi-Fi Direct (hotspot) adapter, so devices
# on the hotspot actually get internet. Usage:
#   nexv-ics.ps1 -Action enable  [-Public <alias>] [-Private <alias>]
#   nexv-ics.ps1 -Action disable
#   nexv-ics.ps1 -Action list
param(
    [ValidateSet("enable", "disable", "list")]
    [string]$Action = "list",
    [string]$Public = "",
    [string]$Private = ""
)
$ErrorActionPreference = "Stop"

function Get-IcsConnections {
    $hnet = New-Object -ComObject HNetCfg.HNetShare
    $items = @()
    foreach ($conn in $hnet.EnumEveryConnection()) {
        $props = $hnet.NetConnectionProps($conn)
        $cfg = $hnet.INetSharingConfigurationForINetConnection($conn)
        $sharingType = ""
        if ($cfg.SharingEnabled) {
            switch ([int]$cfg.SharingConnectionType) {
                0 { $sharingType = "Public" }
                1 { $sharingType = "Private" }
                default { $sharingType = [string]$cfg.SharingConnectionType }
            }
        }
        $items += [PSCustomObject]@{
            Name = $props.Name; DeviceName = $props.DeviceName; Status = $props.Status;
            SharingEnabled = [bool]$cfg.SharingEnabled; SharingType = $sharingType;
            Guid = $props.Guid; _Conn = $conn; _Cfg = $cfg
        }
    }
    return $items
}

function Match-Text([string]$Text, [string]$Pattern) {
    if ([string]::IsNullOrWhiteSpace($Text) -or [string]::IsNullOrWhiteSpace($Pattern)) { return $false }
    if ($Pattern -match "[\*\?\[]") { return $Text -like $Pattern }
    return $Text -like ("*" + $Pattern + "*")
}

$conns = Get-IcsConnections
if ($Action -eq "list") {
    $conns | Sort-Object Name | Select-Object Name, DeviceName, Status, SharingEnabled, SharingType | Format-Table -AutoSize
    exit 0
}

if ($Action -eq "disable") {
    foreach ($c in ($conns | Where-Object { $_.SharingEnabled })) {
        try { $c._Cfg.DisableSharing() } catch {}
    }
    exit 0
}

if ([string]::IsNullOrWhiteSpace($Private)) {
    $hit = $conns | Where-Object { $_.Name -like "*Wi-Fi Direct*" -or $_.DeviceName -like "*Wi-Fi Direct*" } | Select-Object -First 1
    if ($hit) { $Private = $hit.Name }
}
if ([string]::IsNullOrWhiteSpace($Public)) {
    $r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Where-Object { $_.InterfaceAlias -ne 'NexVTun' -and $_.NextHop -ne '0.0.0.0' } |
        Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric } |
        Select-Object -First 1
    if ($r) { $Public = $r.InterfaceAlias }
}
$pub = $conns | Where-Object { (Match-Text $_.Name $Public) -or (Match-Text $_.DeviceName $Public) } | Select-Object -First 1
$priv = $conns | Where-Object { (Match-Text $_.Name $Private) -or (Match-Text $_.DeviceName $Private) } | Select-Object -First 1
if (-not $pub -or -not $priv) { Write-Output "ICS_ERROR: adapters not found (public='$Public' private='$Private')"; exit 1 }
if ($pub.Name -eq $priv.Name) { Write-Output "ICS_ERROR: public and private are the same adapter ($($pub.Name))"; exit 1 }
try {
    if ($pub.SharingEnabled -and [int]$pub._Cfg.SharingConnectionType -ne 0) { $pub._Cfg.DisableSharing() }
    if (-not $pub.SharingEnabled) { $pub._Cfg.EnableSharing(0) }
} catch { Write-Output "ICS_ERROR: public: $($_.Exception.Message)"; exit 1 }
try {
    if ($priv.SharingEnabled -and [int]$priv._Cfg.SharingConnectionType -ne 1) { $priv._Cfg.DisableSharing() }
    if (-not $priv.SharingEnabled) { $priv._Cfg.EnableSharing(1) }
} catch { Write-Output "ICS_ERROR: private: $($_.Exception.Message)"; exit 1 }
Write-Output "ICS_OK $($pub.Name) -> $($priv.Name)"
