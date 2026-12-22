# Hardening changes that can cut access

## Hardening menu

These change how you log in or how the disk unlocks. Each needs explicit approval and runs alone. Keep a second session open. Run item 5 in `hardening.md` before item 6.

6. **Disk encryption.** Only with console access: a reboot of a remote host may ask for the console password, which cuts SSH. Use LUKS, FileVault or BitLocker. Verify: `lsblk -f`, `fdesetup status` or `Get-BitLockerVolume`. Rollback: decrypt with the OS tool (`cryptsetup reencrypt --decrypt`, `fdesetup disable`, `Disable-BitLocker`) after item 5 passes; it runs in place and is slow. Access: console only.
7. **Key-only SSH login.** Test a key login first. Back up with `sudo cp -n /etc/ssh/sshd_config /etc/ssh/sshd_config.bak`; `-n` keeps an earlier backup. Set `PasswordAuthentication no` and `KbdInteractiveAuthentication no`; run `sudo sshd -t`; reload, never restart or stop sshd. Verify: `sudo sshd -T | grep -Ei 'passwordauthentication|kbdinteractiveauthentication'` shows `no` for both; `sshd_config.d` can override them. Rollback: restore `sshd_config.bak`, `sudo sshd -t`, reload. Access: keep the session open until a new key login works.
