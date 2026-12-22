# Hardening changes that can cut access

## Hardening menu

These can cut access. Each needs approval; keep a second session open. Run item 5 in `hardening.md` first.

6. **Disk encryption.** Console access only: a remote reboot may need the console password. Use LUKS, FileVault or BitLocker. Verify: `lsblk -f`, `fdesetup status` or `Get-BitLockerVolume`. Rollback: `cryptsetup reencrypt --decrypt --header <file on another disk>` (LUKS2), `fdesetup disable` or `Disable-BitLocker`, after item 5. Access: console only.
7. **Key-only SSH login.** Test a key login first. Back up each edited file: `sudo cp -p <file> <file>.$(date +%s).bak`; note it. Set `PasswordAuthentication no` and `KbdInteractiveAuthentication no`; `sudo sshd -t`; reload, never restart. Verify: `sudo sshd -T | grep -Ei 'passwordauthentication|kbdinteractiveauthentication'` shows `no` for both; `sshd_config.d` can override. Rollback: restore each backup, `sudo sshd -t`, reload. Access: keep the session open.
8. **Enable ufw.** Only if `sudo ufw status` shows `Status: inactive`. First `sudo ufw allow` SSH (its port: `sudo sshd -T | grep ^port`), each tunnel and service. Change: `sudo ufw enable`. Verify: `sudo ufw status verbose` shows `Status: active`; new SSH and tunnel sessions connect. Rollback: `sudo ufw disable`. Access: default deny blocks the rest.
9. **Block a port on Windows.** Check no session uses the port. Change: `New-NetFirewallRule -DisplayName healthcheck-<port> -Direction Inbound -Protocol TCP -LocalPort <port> -Action Block`. Verify: `Get-NetFirewallProfile` shows Enabled True; `Get-NetFirewallRule -DisplayName healthcheck-<port>` lists the rule; the port fails from another host. Rollback: `Remove-NetFirewallRule -DisplayName healthcheck-<port>`. Access: never the session's own port.
