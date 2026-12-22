# macOS host checks

Read-only commands for a macOS host. Run them when requested or approved; they change nothing.

## Check commands

```bash
sw_vers
lsof -nP -iTCP -sTCP:LISTEN
/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate
pfctl -s info
tmutil status
fdesetup status
softwareupdate --schedule
lsof -nP -iTCP:22 -sTCP:LISTEN
tmutil latestbackup
```
