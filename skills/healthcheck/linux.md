# Linux host checks

Read-only commands for a Linux host. Run them when requested or approved; they change nothing.

## Check commands

```bash
cat /etc/os-release
ss -ltnup || ss -ltnp
ufw status || firewall-cmd --state || nft list ruleset
systemctl status ssh sshd
lsblk -f
sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication) '
apt-config dump APT::Periodic
```
