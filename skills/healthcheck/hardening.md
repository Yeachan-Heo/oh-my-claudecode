# Hardening changes

## Hardening menu

Each change needs approval, runs alone and keeps the current access path (SSH, RDP or tunnel) working. Items 6 to 9 can cut access: `hardening-access.md`, section `Hardening menu`.

1. **Loopback listener.** No change: the gateway binds to 127.0.0.1. Stop any wider listener after approval (never sshd or a tunnel), noting its start command. Verify: gone from `ss -ltnp` or `netstat -an -p tcp`. Rollback: start it with that command. Access: not the current access path.
2. **Close a public port (Linux).** Needs `Status: active` (`sudo ufw status`); if inactive, do item 8 in `hardening-access.md`, section `Hardening menu`. Save `sudo ufw status numbered`. Change: `sudo ufw deny <port>/tcp` (replaces an allow rule). Docker-published ports bypass ufw. Verify: `nc -zv <public-ip> <port>` from another host fails. Rollback: `sudo ufw delete deny <port>/tcp`, then re-add the port's saved rules (`allow`/`limit`, with `from`/`on`). Access: never the current path. Windows: item 9 in `hardening-access.md`, section `Hardening menu`.
3. **Remote access.** No change: OMC has no remote gateway; add no tunnel or proxy. Verify: `ss -ltnp` or `netstat -an -p tcp` shows 127.0.0.1 only. Rollback: none needed. Access: unchanged.
4. **Automatic updates.** Debian: `sudo apt install unattended-upgrades`, then `sudo dpkg-reconfigure -plow unattended-upgrades`. macOS: System Settings, General, Software Update. Verify: `apt-config dump APT::Periodic`; macOS `softwareupdate --schedule` shows checks only; check installs by hand. Rollback: Debian: reconfigure, answer No; macOS: turn it off. Access: none.
5. **Verify backups.** Restore one file with your backup tool into a temp dir. Verify: `cmp` against the original. Rollback: `rm -rf <temp dir>`. Access: none.
