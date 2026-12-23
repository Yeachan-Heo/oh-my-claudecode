# Hardening changes that can cut access

## Hardening menu

These can cut access. Each needs approval; keep a second session open. Run item 5 in `hardening.md` before item 6.

6. **Disk encryption.** A remote reboot may need the console password. Verify: `lsblk -f`, `fdesetup status` or `Get-BitLockerVolume`. Rollback: `cryptsetup reencrypt --decrypt --header <file on another disk> <device>` (LUKS2), `fdesetup disable` or `Disable-BitLocker`, after item 5. Access: console only.
7. **Key-only SSH login.** Test a key login first. Back up each file: `sudo cp -p <file> <file>.$(date +%s).bak`; note it. Set `PasswordAuthentication no` and `KbdInteractiveAuthentication no`; `sudo sshd -t`; reload, never restart. Verify: `sudo sshd -T | grep -Ei 'passwordauthentication|kbdinteractiveauthentication'` shows `no` for both; `sshd_config.d` can override. Rollback: restore each backup, `sudo sshd -t`, reload. Access: keep the session open until a new key login works.
8. **Enable ufw.** Only if `sudo ufw status` shows `Status: inactive`, with no firewalld or nftables rules. First `sudo ufw allow` SSH (`sudo sshd -T | grep ^port`), each tunnel and service. Change: `sudo ufw enable`. Verify: `sudo ufw status verbose` shows `Status: active`; new SSH and tunnel sessions connect. Rollback: `sudo ufw disable`. Access: default deny blocks the rest.
9. **Block a port on Windows.** Check no session uses it. Change: `New-NetFirewallRule -DisplayName healthcheck-<port> -Direction Inbound -Protocol TCP -LocalPort <port> -Action Block`. Verify: `Get-NetFirewallProfile` shows Enabled True; `Get-NetFirewallRule -DisplayName healthcheck-<port>` lists the rule; the port fails from another host. Rollback: `Remove-NetFirewallRule -DisplayName healthcheck-<port>`. Access: never the session's own port.
