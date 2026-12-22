# Hardening changes

## Hardening menu

Offer only fitting items. Each change needs approval, runs alone and keeps SSH and tunnel access working; keep a second session open. Items 6 and 7 can cut access: `hardening-access.md`, section `Hardening menu`.

1. **Loopback listener.** No change: the gateway binds to 127.0.0.1. Stop another wider listener after approval (never sshd or a tunnel), noting its start command first. Verify: it is gone from `ss -ltnp` or `netstat -an -p tcp`. Rollback: start it with the noted command. Access: not SSH or tunnel.
2. **Close a public port.** Requires `Status: active` (`sudo ufw status`); if inactive, allow SSH first, as its own approved step. Change: `sudo ufw deny <port>/tcp`. Docker-published ports bypass ufw. Verify: rule listed, port closed from outside. Rollback: `sudo ufw delete deny <port>/tcp`. Access: never SSH or a tunnel. Windows: `New-NetFirewallRule -DisplayName healthcheck-<port> -Direction Inbound -Protocol TCP -LocalPort <port> -Action Block`. Verify: `Get-NetFirewallRule -DisplayName healthcheck-<port>`. Rollback: `Remove-NetFirewallRule -DisplayName healthcheck-<port>`.
3. **Remote access.** No change: OMC has no remote gateway. Do not add a tunnel or proxy. Verify: the gateway listener stays on 127.0.0.1. Rollback: none needed. Access: unchanged.
4. **Automatic updates.** Debian: `sudo apt install unattended-upgrades`, then `sudo dpkg-reconfigure -plow unattended-upgrades`. macOS: System Settings, General, Software Update. Verify: `apt-config dump APT::Periodic` or `softwareupdate --schedule`. Rollback: reconfigure and answer No. Access: none.
5. **Verify backups.** Restore one file with your backup tool into an empty temp dir. Verify: `cmp` against the original. Rollback: `rm -rf <temp dir>`. Access: none.
