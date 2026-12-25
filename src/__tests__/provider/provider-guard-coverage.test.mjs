import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Review 6145 cases for the Bash/PowerShell/MCP guard, the PEM mask and the include depth of the git digest.
const require = createRequire(import.meta.url);
const guard = require('../../../scripts/provider/provider-bash-guard.cjs');
const redact = require('../../../scripts/provider/lib/redact.cjs');
const gitIntegrity = require('../../../scripts/provider/lib/git-integrity.cjs');

const base = mkdtempSync(join(tmpdir(), 'guard-coverage-'));
const wt = join(base, 'wt');
const home = join(base, 'home');
mkdirSync(wt, { recursive: true });
mkdirSync(home, { recursive: true });
const ENV = { OMC_PROVIDER: 'worker', OMC_TEAM_WORKTREE_PATH: wt, OMC_PROVIDER_FILE_ROOT: wt, HOME: home };

const denied = (input) => guard.guardResponse(input, ENV) !== null;
const ps = (command) => ({ tool_name: 'PowerShell', tool_input: { command } });
const sh = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const mcp = (tool_input) => ({ tool_name: 'mcp__files__write', tool_input });
const encoded = (text) => Buffer.from(text, 'utf16le').toString('base64');
const HEADER = '-----BEGIN PRIVATE KEY-----\n';

describe('provider guard: PowerShell and cmd writes', () => {
  it('a backtick escape does not hide a write to .git', () => {
    expect(denied(ps('Set-Con`tent .git\\hooks\\pre-commit x'))).toBe(true);
  });

  it.each(['powershell.exe -EncodedCommand', 'pwsh -enc', 'pwsh -ec', 'pwsh -encodedc', 'pwsh -e'])('refuses %s', (flag) => {
    expect(denied(sh(`${flag} ${encoded('Set-Content .git/hooks/pre-commit x')}`))).toBe(true);
  });

  it('refuses a protected path built with Join-Path', () => {
    expect(denied(ps('$p = Join-Path $HOME ".claude" "settings.json"; Set-Content $p "x"'))).toBe(true);
  });

  it('refuses a protected path built by concatenation', () => {
    expect(denied(ps('$p = "$HOME/.claude"; Set-Content "$p/settings.json" "x"'))).toBe(true);
  });

  it.each(['%APPDATA%', '%USERPROFILE%'])('refuses cmd redirection into %s\\.claude', (variable) => {
    expect(denied(sh(`cmd /c "echo x > ${variable}\\.claude\\settings.json"`))).toBe(true);
  });

  it('refuses a write to a bare .git component', () => {
    expect(denied(ps('Set-Content .git x'))).toBe(true);
  });

  it('refuses a write to .claude.json', () => {
    expect(denied(ps('Set-Content $HOME\\.claude.json x'))).toBe(true);
  });

  it.each(['Set-Content .gitignore x', 'Set-Content README.md "text"', 'Set-Content my.git.txt x', 'Set-Content .github/workflows/x.yml "x"', 'Get-Content .git\\config'])(
    'lets %s through',
    (command) => {
      expect(denied(ps(command))).toBe(false);
    },
  );

  it('lets a PowerShell read or a plain -Command through', () => {
    expect(denied(sh('powershell -Command "Get-Date"'))).toBe(false);
  });
});

describe('provider guard: MCP arguments', () => {
  it('refuses a bare .git in a path argument', () => {
    expect(denied(mcp({ path: '.git' }))).toBe(true);
  });

  it('refuses a protected path inside an array under a path key', () => {
    expect(denied(mcp({ paths: ['README.md', '.git/hooks/x'] }))).toBe(true);
  });

  it('refuses a write to .git in a command argument', () => {
    expect(denied(mcp({ command: 'echo x > .git/hooks/pre-commit' }))).toBe(true);
  });

  it('refuses a protected path under a target key', () => {
    expect(denied(mcp({ source: 'x', target: '.claude.json' }))).toBe(true);
  });

  it('lets a .git/hooks URL in content through', () => {
    expect(denied(mcp({ path: 'README.md', content: 'See https://example.com/.git/hooks' }))).toBe(false);
  });

  it('lets a .git/hooks text in content through when the path is plain', () => {
    expect(denied(mcp({ path: 'x', content: '.git/hooks' }))).toBe(false);
  });

  it('lets credential file names in content through', () => {
    expect(denied(mcp({ path: 'README.md', content: 'reads .claude.json and .credentials.json' }))).toBe(false);
  });

  it('lets text and body through, and a plain .gitignore path', () => {
    expect(denied(mcp({ text: '.git', body: '.claude.json' }))).toBe(false);
    expect(denied(mcp({ path: '.gitignore' }))).toBe(false);
  });
});

describe('provider guard: PEM without an END line', () => {
  it('masks a body with a JSON-escaped slash', () => {
    const out = redact.mask(`{"k":"${HEADER.replace(/\n/g, '\\n')}MIIEAAAAAAAAAAAAAAAAAAAA\\/BBBBBBBBBBBBBBBBBBBB\\nDDDDDDDDDDDDDDDDDD"}`);
    expect(out).not.toMatch(/MIIE|BBBB|DDDD/);
  });

  it('masks a short last line', () => {
    expect(redact.mask(`${HEADER}MIIEAAAAAAAAAAAAAAAAAAAA\nQUFB`)).not.toContain('QUFB');
  });

  it('keeps a plain sentence after the header', () => {
    expect(redact.mask(`${HEADER}This is a plain sentence after the header.`)).toContain('This is a plain sentence after the header.');
  });
});

describe('provider git digest: include depth', () => {
  it('follows a chain of 6 include files, so a change in the 6th changes the digest', () => {
    const repo = join(base, 'chain');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const gitDir = join(repo, '.git');
    for (let i = 1; i <= 6; i += 1) {
      writeFileSync(join(gitDir, `inc${i}.cfg`), i < 6 ? `[include]\n\tpath = inc${i + 1}.cfg\n` : '[core]\n\tpager = cat\n');
    }
    execFileSync('git', ['-C', repo, 'config', '--local', 'include.path', 'inc1.cfg']);
    const before = gitIntegrity.gitDigest(repo);
    writeFileSync(join(gitDir, 'inc6.cfg'), '[core]\n\tpager = less\n');
    const after = gitIntegrity.gitDigest(repo);
    expect(before.digest).not.toBe(after.digest);
  });
});
