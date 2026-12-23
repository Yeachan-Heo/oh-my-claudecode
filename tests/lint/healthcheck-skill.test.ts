import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../../src/installer/index.js';

// The healthcheck skill is a read-only host audit. Its SKILL.md stays small, its read-on-request fragments stay small,
// the Check commands sections of the system fragments run only commands from an allowlist, every hardening item names
// a verification, a rollback (or says there is none) and its access-path condition, every fragment pointer
// resolves both in the source layout and in the plugin layout that compaction produces, and SKILL.md points to every fragment.

const ROOT = join(import.meta.dirname, '..', '..');
const SKILL_NAME = 'healthcheck';
const SKILL_DIR = join(ROOT, 'skills', SKILL_NAME);
const SKILL_LIMIT_BYTES = 3600;
const FRAGMENT_LIMIT_BYTES = 1800;
const FRAGMENTS = ['linux.md', 'macos.md', 'windows.md', 'hardening.md', 'hardening-access.md'];
const SYSTEM_FRAGMENTS = ['linux.md', 'macos.md', 'windows.md'];
const HARDENING_FRAGMENTS = ['hardening.md', 'hardening-access.md'];
// Each command line inside a Check commands section must equal one of these lines. Read-only is a property of this list:
// a new check command needs a new entry here, which is a review of what it does.
const ALLOWED_CHECK_COMMANDS: Record<string, readonly string[]> = {
  'linux.md': [
    'cat /etc/os-release',
    'ss -ltnup || ss -ltnp',
    'ufw status',
    'firewall-cmd --state',
    'nft list ruleset',
    'systemctl status ssh sshd',
    'lsblk -f',
    "sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '",
    'apt-config dump APT::Periodic',
  ],
  'macos.md': [
    'sw_vers',
    'netstat -an -p tcp',
    '/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate',
    'pfctl -s info',
    'sshd -T',
    'tmutil status',
    'fdesetup status',
    'softwareupdate --schedule',
    'tmutil latestbackup',
  ],
  'windows.md': [
    'systeminfo',
    'Get-NetFirewallProfile',
    'Get-BitLockerVolume',
    'Get-NetTCPConnection -State Listen',
    'Get-HotFix | Sort-Object InstalledOn | Select-Object -Last 1',
    'Get-Service sshd',
    'sshd -T',
  ],
};
// State-changing commands. Each one must be rejected when it is added to a Check commands section.
const MUTATIONS = [
  'Stop-Service sshd',
  'Restart-Service sshd',
  'Suspend-BitLocker -MountPoint C:',
  'softwareupdate --schedule off',
  'service ssh stop',
  'fdesetup disable',
  'ufw --force enable',
  'sudo apt upgrade -y',
  'systemctl mask ssh',
  'iptables -A INPUT -j DROP',
  'defaults write com.example.app key 1',
  'netsh advfirewall set allprofiles state on',
  'Enable-BitLocker -MountPoint C:',
  'Disable-NetFirewallRule -DisplayName ssh',
  'New-NetFirewallRule -DisplayName ssh -Direction Inbound',
  'pfctl -d',
  'launchctl load -w /Library/LaunchDaemons/ssh.plist',
  'systemsetup -setremotelogin on',
  'firewall-cmd --permanent --add-service=ssh',
];
const POINTER = /`([\w-]+\.md)`, section `([^`]+)`/g;

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const readText = (path: string): string => readFileSync(path, 'utf8');
const headings = (text: string): Set<string> =>
  new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => match[1].trim()));

// Body of the `## Check commands` section: from its heading up to the next level 1 or 2 heading, or the end of the file.
function checkSection(text: string): string | undefined {
  return text.match(/^## Check commands\n([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/m)?.[1];
}

// The command lines of a section: the trimmed lines inside its fenced code blocks. Prose is not a command.
function commandLines(section: string): string[] {
  return [...section.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].flatMap(([, body]) =>
    body.split('\n').map((line) => line.trim()).filter((line) => line !== ''),
  );
}

// A Check commands section is one fenced block and nothing else, so no command can sit in prose, in a second block or in
// an indented or ~~~ fence that commandLines does not read.
function isSingleCommandBlock(section: string): boolean {
  return /^\n*```[^\n]*\n[\s\S]*\n```\s*$/.test(section) && section.split('```').length === 3;
}

// Hardening items: each starts with a numbered bold title and runs to the next one.
function hardeningItems(text: string): string[] {
  return text.split(/^(?=\d+\. \*\*)/m).filter((item) => /^\d+\. \*\*/.test(item));
}

// Pointers that name a fragment file and a section in it; each must resolve inside `dir`.
function unresolvedPointers(dir: string, body: string): string[] {
  return [...body.matchAll(POINTER)].flatMap(([, file, section]) => {
    const path = join(dir, file);
    if (!existsSync(path)) return [`${file} is missing`];
    return headings(readText(path)).has(section) ? [] : [`${file} has no section ${section}`];
  });
}

describe('healthcheck skill', () => {
  it('keeps SKILL.md and each on-request fragment within their byte limits', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect(bytes(skill), 'SKILL.md bytes').toBeLessThanOrEqual(SKILL_LIMIT_BYTES);
    for (const file of FRAGMENTS) {
      expect(bytes(readText(join(SKILL_DIR, file))), `${file} bytes`).toBeLessThanOrEqual(FRAGMENT_LIMIT_BYTES);
    }
  });

  it('lists exactly the read-only commands in each Check commands section', () => {
    for (const file of SYSTEM_FRAGMENTS) {
      const section = checkSection(readText(join(SKILL_DIR, file)));
      expect(section, `${file} has a Check commands section`).toBeDefined();
      expect(isSingleCommandBlock(section!), `${file} Check commands is one fenced block`).toBe(true);
      const lines = commandLines(section!);
      const allowed = ALLOWED_CHECK_COMMANDS[file];
      expect(lines.filter((line) => !allowed.includes(line)), `${file} commands not on the allowlist`).toEqual([]);
      expect(allowed.filter((line) => !lines.includes(line)), `${file} allowlist entries missing from the section`).toEqual([]);
    }
  });

  it('rejects state-changing commands added to any Check commands section', () => {
    for (const file of SYSTEM_FRAGMENTS) {
      const original = readText(join(SKILL_DIR, file));
      const allowed = ALLOWED_CHECK_COMMANDS[file];
      for (const line of MUTATIONS) {
        // Insert the command as the last line of the first fenced block, which is the Check commands block.
        const mutated = original.replace(/^```\n/m, () => `${line}\n\`\`\`\n`);
        expect(mutated, `${file}: ${line}`).not.toBe(original);
        const unlisted = commandLines(checkSection(mutated) ?? '').filter((command) => !allowed.includes(command));
        expect(unlisted, `${file}: ${line}`).toContain(line);
      }
    }
  });

  it('checks macOS listeners with netstat rather than lsof', () => {
    const section = checkSection(readText(join(SKILL_DIR, 'macos.md'))) ?? '';
    const commands = commandLines(section).join('\n');
    expect(commands).toContain('netstat -an -p tcp');
    expect(commands).not.toMatch(/\blsof\b/);
    expect(commands).not.toMatch(/pgrep[^\n]*sshd/);
  });

  it('defines every mode named in the argument hint', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    const hint = skill.match(/^argument-hint: "\[([^\]]+)\]"/m)?.[1] ?? '';
    const modes = hint.split('|').map((mode) => mode.trim());
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) expect(skill, mode).toMatch(new RegExp(`^- \`${mode}\``, 'm'));
  });

  it('gives every hardening item a verification, a rollback or an explicit none, and an access condition', () => {
    for (const file of HARDENING_FRAGMENTS) {
      const items = hardeningItems(readText(join(SKILL_DIR, file)));
      expect(items.length, `${file} items`).toBeGreaterThan(0);
      for (const item of items) {
        const title = item.split('\n')[0];
        expect(item, title).toMatch(/Verify:/);
        expect(item, title).toMatch(/Rollback:/);
        expect(item, title).toMatch(/Access:/);
      }
    }
  });

  it('requires an active ufw before a port is closed, and names the Docker bypass', () => {
    const hardening = readText(join(SKILL_DIR, 'hardening.md'));
    expect(hardening).toContain('Status: active');
    expect(hardening).toContain('Docker-published ports bypass ufw');
  });

  it('rolls a closed port back to its saved rules, and keeps the access warnings and conditions of items 6 to 8', () => {
    const hardening = readText(join(SKILL_DIR, 'hardening.md'));
    const access = readText(join(SKILL_DIR, 'hardening-access.md'));
    expect(hardening).toContain("re-add the port's saved rules (`allow`/`limit`, with `from`/`on`).");
    expect(access).toContain('These can cut access.');
    expect(access).toContain('Run item 5 in `hardening.md` before item 6.');
    expect(access).toContain('`Disable-BitLocker`, after item 5.');
    expect(access).toContain('keep the session open until a new key login works.');
    expect(access).toContain('with no firewalld or nftables rules.');
    expect(access).toContain('--header <file on another disk> <device>');
  });

  it('verifies the effective SSH values after the key-only change', () => {
    const access = readText(join(SKILL_DIR, 'hardening-access.md'));
    expect(access).toMatch(/sshd -T[^\n]*passwordauthentication/i);
    expect(access).toMatch(/sshd -T[^\n]*kbdinteractiveauthentication/i);
    expect(access).toContain('sshd_config.d');
  });

  it('states the scope limit and the read-only and approval rules in SKILL.md', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect(skill).toContain('OMC does not manage your firewall, SSH or OS updates');
    expect(skill).toContain('read-only');
    expect(skill).toContain('approval');
  });

  it('points to every fragment from SKILL.md', () => {
    const pointed = [...readText(join(SKILL_DIR, 'SKILL.md')).matchAll(POINTER)].map(([, file]) => file);
    expect([...new Set(pointed)].sort()).toEqual([...FRAGMENTS].sort());
  });

  it('resolves every fragment pointer in the source layout', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect([...skill.matchAll(POINTER)].length).toBeGreaterThan(0);
    expect(unresolvedPointers(SKILL_DIR, skill)).toEqual([]);
  });

  it('resolves every fragment pointer in the plugin layout after compaction', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-healthcheck-skill-'));
    try {
      cpSync(SKILL_DIR, join(tempRoot, 'skills', SKILL_NAME), { recursive: true });
      const result = compactPluginSkillPayload(tempRoot);
      expect(result.errors).toEqual([]);

      const bodyDir = join(tempRoot, 'skill-bodies', SKILL_NAME);
      const body = readText(join(bodyDir, 'SKILL.md'));
      expect(body).toBe(readText(join(SKILL_DIR, 'SKILL.md')));
      expect(unresolvedPointers(bodyDir, body)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
