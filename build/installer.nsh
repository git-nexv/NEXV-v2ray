!macro stopNexvProcesses
  nsExec::Exec 'taskkill /F /IM "NEXV Ray.exe" /T'
  nsExec::Exec 'taskkill /F /IM xray.exe /T'
  nsExec::Exec 'taskkill /F /IM tun2socks.exe /T'
  nsExec::Exec 'taskkill /F /IM nex-helper.exe /T'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="nex v2ray KillSwitch IPv4"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="nex v2ray KillSwitch IPv6"'
!macroend

!macro customInit
  !insertmacro stopNexvProcesses
!macroend

!macro customUnInit
  !insertmacro stopNexvProcesses
!macroend
