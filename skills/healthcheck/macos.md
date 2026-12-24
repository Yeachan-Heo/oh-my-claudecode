# macOS host checks

Read-only commands for a macOS host. Run them when requested or approved; they change nothing. `netstat -an -p tcp` lists listeners of every user without sudo; SSH listens when `.22` shows in LISTEN state. `lsof` without sudo shows only your own processes, so it misses launchd-owned listeners. `tmutil` covers Time Machine only.

## Check commands

```bash
sw_vers
netstat -an -p tcp
/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate
pfctl -s info
sshd -T
tmutil status
fdesetup status
softwareupdate --schedule
tmutil latestbackup
```
