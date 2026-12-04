param(
    [ValidateSet("enable", "disable", "refresh")]
    [string]$Action = "refresh",
    [string]$ProxyServer = "127.0.0.1:10809",
    [string]$ProxyOverride = "localhost;127.*;[::1];10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>"
)

$regPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings"

if ($Action -eq "enable") {
    Set-ItemProperty -Path $regPath -Name ProxyEnable -Value 1 -Type DWord
    Set-ItemProperty -Path $regPath -Name ProxyServer -Value $ProxyServer -Type String
    Set-ItemProperty -Path $regPath -Name ProxyOverride -Value $ProxyOverride -Type String
    if (Get-ItemProperty -Path $regPath -Name AutoConfigURL -ErrorAction SilentlyContinue) {
        Remove-ItemProperty -Path $regPath -Name AutoConfigURL -ErrorAction SilentlyContinue
    }
} elseif ($Action -eq "disable") {
    Set-ItemProperty -Path $regPath -Name ProxyEnable -Value 0 -Type DWord
}

$signature = @"
[DllImport("wininet.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
"@

$wininet = Add-Type -MemberDefinition $signature -Name "WinINetRefresh" -Namespace "NexV2Ray" -PassThru
# INTERNET_OPTION_SETTINGS_CHANGED = 39, INTERNET_OPTION_REFRESH = 37
$null = $wininet::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
$null = $wininet::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
Write-Output "OK"
