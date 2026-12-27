# Linux host checks

Read-only commands for a Linux host. Run them when requested or approved; they change nothing. Each line runs on its own. An inactive ufw prints `Status: inactive`; it is not a firewall, so read the firewalld and nftables lines too. A command that needs root and fails without it is a gap.

## Check commands

```bash
cat /etc/os-release
ss -ltnup || ss -ltnp
ufw status
firewall-cmd --state
nft list ruleset
systemctl status ssh sshd
lsblk -f
sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '
apt-config dump APT::Periodic
```
