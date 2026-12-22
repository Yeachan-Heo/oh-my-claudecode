# Windows host checks

Read-only commands for a Windows host. Run them when requested or approved; they change nothing.

## Check commands

```powershell
systeminfo
Get-NetFirewallProfile
Get-BitLockerVolume
Get-NetTCPConnection -State Listen
Get-HotFix | Sort-Object InstalledOn | Select-Object -Last 1
Get-Service sshd
```
