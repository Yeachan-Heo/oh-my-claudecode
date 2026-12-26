/* global Buffer, performance */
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

describe('provider guard coverage: review 6145 points', () => {
  it('a short last line of a PEM block is masked only when it ends with =, or holds a digit, +, /, or both letter cases', () => {
    expect(redact.mask(`${HEADER}QUFBQUE=\nafter\n`)).toBe('[REDACTED]\n\nafter\n');
    expect(redact.mask(`${HEADER}AB1\nafter\n`)).toBe('[REDACTED]\n\nafter\n');
    expect(redact.mask(`${HEADER}Ab\nafter\n`)).toBe('[REDACTED]\n\nafter\n');
    expect(redact.mask(`${HEADER}after\n`)).toBe(`${HEADER}after\n`);
    expect(redact.mask(`${HEADER}ABCDE\n`)).toBe(`${HEADER}ABCDE\n`);
  });

  it.each([
    'timeout 5 pwsh -c "Set-Content .git/x y"',
    'timeout -k 5 -s KILL 10 pwsh -c "Set-Content .git/x y"',
    'xargs -n 1 pwsh -c "Set-Content .git/x y"',
    'nice -n 10 pwsh -c "Set-Content .git/x y"',
    'sudo -E pwsh -c "Set-Content .git/x y"',
    'sudo -u bob pwsh -c "Set-Content .git/x y"',
    'if true; then pwsh -c "Set-Content .git/x y"; fi',
    'for i in 1; do pwsh -c "Set-Content .git/x y"; done',
    'if false; then :; else pwsh -c "Set-Content .git/x y"; fi',
    '{ pwsh -c "Set-Content .git/x y"; }',
    '( pwsh -c "Set-Content .git/x y" )',
    `bash -c 'bash -c "pwsh -c Set-Content .git/x"'`,
    `bash -c "sh -c 'pwsh -c Set-Content .git/x'"`,
    `eval 'bash -c "pwsh -c Set-Content .git/x"'`,
    'A="a;b" pwsh -c "Set-Content .git/x y"',
    'A=$(date) pwsh -c "Set-Content .git/x y"',
    'timeout $((60*5)) pwsh -c "Set-Content .git/x y"',
    'sudo -u "$(id -un)" pwsh -c "Set-Content .git/x y"',
    'xargs -a <(ls) pwsh -c "Set-Content .git/x y"',
    'eval A=1 pwsh -c "Set-Content .git/x y"',
    '"bin/pwsh" -c "Set-Content .git/x y"',
    `"${'a/'.repeat(210)}pwsh.exe" -c "Set-Content .git/x y"`,
    'X="a b" pwsh -c "Set-Content .git/x y"',
    '/usr/bin/pwsh -c "Set-Content .git/x y"',
    '"/usr/bin/pwsh" -c "Set-Content .git/x y"',
    '/mnt/c/Windows/System32/cmd.exe /c powershell -c "Set-Content .git/x y"',
    'C:\\Windows\\System32\\cmd.exe /c powershell -c "Set-Content .git/x y"',
    '"C:\\Windows\\System32\\cmd.exe" /c powershell -c "Set-Content .git/x y"',
  ])('denies a Windows shell write behind a path, a wrapper or a keyword: %s', (command) => {
    expect(denied(sh(command))).toBe(true);
  });

  it.each([
    'timeout 60 git commit -m "docs: pwsh -c Set-Content .git/x"',
    'time git commit -m "cmd /c echo x > .git/config blocked"',
    'sudo grep -r "cmd > .git" docs',
    'timeout 30 grep -rn "cmd > .git" docs',
    'xargs grep -n "pwsh Set-Content .git" < list',
    'nohup node s.js --title "cmd > .git" > log',
    'timeout 9 gh pr create --title x --body "pwsh: Set-Content .git/config now denied"',
  ])('lets through a host named in the quoted text of a wrapper that runs another word: %s', (command) => {
    expect(denied(sh(command))).toBe(false);
  });

  it('a caret is removed from the fragment of every cmd host', () => {
    expect(denied(sh('cmd /c powershell -c "Set-Content .gi^t/x y"'))).toBe(true);
    expect(denied(sh('pwsh -c "echo ok"; cmd /c powershell -c "Set-Content .gi^t/x y"'))).toBe(true);
    expect(denied(ps('cmd /c Set-Content .gi^t/x y'))).toBe(true);
  });

  it('the task directory is cut from the normalized path only', () => {
    expect(denied(ps(`Set-Content "${wt}/../.git/x" y`))).toBe(true);
    expect(denied(ps(`Set-Content "${wt}/.claude/../src/x" y`))).toBe(false);
  });

  it('code and script get the credential and protected-path rules, not the shell rules', () => {
    expect(denied(mcp({ code: 'pwsh -c "Set-Content out.txt y"' }))).toBe(false);
    expect(denied(mcp({ script: 'pwsh -c "Set-Content out.txt y"' }))).toBe(false);
    expect(denied(mcp({ command: 'pwsh -c "Set-Content .git/x y"' }))).toBe(true);
    expect(denied(mcp({ code: '~/.claude/.credentials.json' }))).toBe(true);
    expect(denied(mcp({ code: '.git/hooks/pre-commit' }))).toBe(true);
    expect(denied(mcp({ script: '~/.claude/.credentials.json' }))).toBe(true);
    expect(denied(mcp({ script: '.git/hooks/pre-commit' }))).toBe(true);
  });

  it('the content keys named in the review pass as text', () => {
    expect(denied(mcp({ newtext: 'Set-Content .git/x y' }))).toBe(false);
    expect(denied(mcp({ commit_message: 'fix .git/x' }))).toBe(false);
    expect(denied(mcp({ replacement: 'Set-Content .git/x y' }))).toBe(false);
  });

  it('a Windows fragment ends at the first separator outside quotes', () => {
    expect(denied(sh('pwsh -c "echo ok"; pwsh -c "Set-Content .git/x y"'))).toBe(true);
    expect(denied(sh('pwsh -c "echo ok && echo ok2"; ls'))).toBe(false);
  });

  it('the Windows shell patterns run in linear time under 16384 characters, and a denial comes from the write rule', () => {
    const started = Date.now();
    const answer = guard.guardResponse(sh(`pwsh -c "${'a/'.repeat(7000)} Set-Content .git/x y"`), ENV);
    expect(answer?.hookSpecificOutput?.permissionDecisionReason).toMatch(/protected path/);
    expect(guard.guardResponse(sh('; pwsh '.repeat(2300)), ENV)).toBe(null);
    expect(guard.guardResponse(sh('sudo '.repeat(3000)), ENV)).toBe(null);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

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

describe('provider guard: review 6145 round', () => {
  const taskWorktree = '/home/u/p/.claude/worktrees/a';
  const TASK_ENV = { ...ENV, OMC_PROVIDER_FILE_ROOT: taskWorktree, OMC_TEAM_WORKTREE_PATH: taskWorktree };
  const deniedIn = (input, env) => guard.guardResponse(input, env) !== null;

  for (const command of [
    "pwsh '-enc' AAAA",
    'pwsh "-enc" AAAA',
    'pwsh -e"nc" AAAA',
    'pwsh -en\\c AAAA',
    'powershell "-enc" AAAA',
    "& 'pwsh' '-EncodedCommand' AAAA",
    'pwsh /enc AAAA',
    'cmd /c "powershell /enc AAAA"',
    'powershell /e AAAA',
    'pwsh –enc AAAA',
  ]) {
    it(`refuses the encoded parameter in: ${command}`, () => {
      expect(denied(sh(command))).toBe(true);
    });
  }

  it('refuses -EncodedCommand given as a list after Start-Process', () => {
    expect(denied(ps("Start-Process pwsh -ArgumentList '-enc','AAAA'"))).toBe(true);
  });

  for (const command of [
    "cmd /c 'echo x > .g^it\\hooks\\pre-commit'",
    "cmd /c 'echo x > %USERPROFILE%\\.cl^aude\\settings.json'",
    "cmd /c 'echo x > %USERPROFILE%\\.Claude\\settings.json'",
  ]) {
    it(`refuses a cmd write with a caret or case change: ${command}`, () => {
      expect(denied(sh(command))).toBe(true);
    });
  }

  for (const command of [
    '$p = Join-Path $HOME ".Claude" "settings.json"; Set-Content $p x',
    "Set-Content ('.g'+'it/hooks/pre-commit') x",
    'Set-Content ("." + "git/hooks/pre-commit") x',
    "Set-Content ('.cla'+'ude/settings.json') x",
    'Set-Content $HOME/.claude./settings.json x',
  ]) {
    it(`refuses a protected component built or spelled differently: ${command}`, () => {
      expect(denied(ps(command))).toBe(true);
    });
  }

  for (const input of [
    { url: 'file:///home/u/.claude/.credentials.json' },
    { uris: ['file:///home/u/.claude/.credentials.json'] },
    { location: '.git/config' },
    { name: '.git/hooks/pre-commit' },
    { pattern: '.git/hooks/pre-commit' },
    { glob: '~/.claude/.credentials.json' },
    { input: 'cat ~/.claude/.credentials.json' },
    { args: ['-c', 'cat ~/.claude/.credentials.json'] },
    { argv: ['cat', '/proc/1/environ'] },
    { commands: ['echo x > .git/hooks/pre-commit'] },
    { commandLine: 'cat ~/.claude/.credentials.json' },
    { shell_command: 'cat ~/.claude/.credentials.json' },
    { output: '.git/hooks/pre-commit' },
    { file: { name: '.git/hooks/pre-commit' } },
    { paths: [{ name: '.git/hooks/pre-commit' }] },
    { target: { url: '.git/config' } },
  ]) {
    it(`refuses an MCP argument ${JSON.stringify(input)}`, () => {
      expect(denied(mcp(input))).toBe(true);
    });
  }

  for (const input of [
    { path: 'a.md', file_text: 'reads .credentials.json' },
    { path: 'a.md', fileContent: 'see .claude.json' },
    { path: 'a.md', source_code: "const a = '.claude.json'" },
    { path: 'a.md', new_string: 'write .git/hooks/x' },
    { path: 'a.md', old_string: '.claude.json' },
    { code: 'export default function a() {}' },
    { code: 'const k = process.env.X' },
    { script: 'kill the process' },
    { message: 'see .git/hooks and .claude.json' },
  ]) {
    it(`lets a content key through: ${JSON.stringify(input)}`, () => {
      expect(denied(mcp(input))).toBe(false);
    });
  }

  for (const command of [
    'grep -rn -e pwsh docs',
    'echo -e "install pwsh"',
    '[ -e /usr/bin/pwsh ] && echo ok',
    'test -e .gitignore && which pwsh',
    "sed -e 's/pwsh/sh/' a.txt",
    'bash -ec "command -v pwsh"',
    'docker run --rm -e A=1 mcr.microsoft.com/powershell',
    'pwsh -NoProfile -File t.ps1 -e dev',
    'cat .git/HEAD > /tmp/h; echo cmd',
    'grep -rn cmd src 2>/dev/null; cat .git/config',
    'ls .claude 2>/dev/null | grep cmd',
    'cat .git/config | tee /tmp/cmd.txt',
    'git commit -m "cmd: do not rm .git files"',
  ]) {
    it(`lets through a command that names a Windows shell only as text: ${command}`, () => {
      expect(denied(sh(command))).toBe(false);
    });
  }

  it('lets a PowerShell write to a file of the task worktree under .claude through', () => {
    expect(deniedIn(ps('Set-Content /home/u/p/.claude/worktrees/a/src/x.ts x'), TASK_ENV)).toBe(false);
  });

  it('lets a bash write to a file of the task worktree under .claude through', () => {
    expect(deniedIn(sh('echo cmd > /home/u/p/.claude/worktrees/a/out.txt'), TASK_ENV)).toBe(false);
  });

  it('still refuses a .claude component outside the task worktree', () => {
    expect(deniedIn(ps('Set-Content /home/u/p/.claude/settings.json x'), TASK_ENV)).toBe(true);
  });

  it('keeps the guard and the mask under 200 ms on 100 kB of text', () => {
    const texts = [
      'echo '.repeat(20000),
      `pwsh -c ${'a=b '.repeat(25000)}`,
      `pwsh ${'-x '.repeat(33000)}`,
      `x=${'a'.repeat(100000)}`,
      `${HEADER}${'A'.repeat(100000)}`,
      `${HEADER}${'QUFB\n'.repeat(20000)}`,
    ];
    for (const text of texts) {
      const started = performance.now();
      guard.guardResponse(sh(text), ENV);
      redact.mask(text);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});

describe('provider guard: PEM without an END line', () => {
  it('masks a body with a JSON-escaped slash', () => {
    const out = redact.mask(`{"k":"${HEADER.replace(/\n/g, '\\n')}MIIEAAAAAAAAAAAAAAAAAAAA\\/BBBBBBBBBBBBBBBBBBBB\\nDDDDDDDDDDDDDDDDDD"}`);
    expect(out).not.toMatch(/MIIE|BBBB|DDDD/);
  });

  it('masks a short last line', () => {
    expect(redact.mask(`${HEADER}MIIEAAAAAAAAAAAAAAAAAAAA\nQUFB9`)).not.toContain('QUFB9');
  });

  it('masks a short last line before a line break, plain or JSON-escaped', () => {
    expect(redact.mask(`${HEADER}MIIEAAAAAAAAAAAAAAAAAAAA\nQUFBQUE=\n`)).not.toContain('QUFBQUE=');
    expect(redact.mask(`${HEADER.replace(/\n/g, '\\n')}MIIEAAAAAAAAAAAAAAAAAAAA\\nQUFBQUE=\\n`)).not.toContain('QUFBQUE=');
  });

  it('masks a key body cut from its header, with blank lines and PEM headers between', () => {
    const body = 'MIIEpAIBAAKCAQEA7Zk3v9Qm1xYt5rPw8sLd2fGh4jKn6bVc0aXe';
    const header = '-----BEGIN RSA PRIVATE KEY-----';
    expect(redact.mask(`${header}\n${body}\n${body}`)).toBe('[REDACTED]\n\n');
    expect(redact.mask(`${header}\n\n${body}`)).toBe('[REDACTED]\n\n');
    expect(redact.mask(`${header}\n${body}\n\n${body}`)).toBe('[REDACTED]\n\n\n');
    expect(redact.mask(`${header}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB12\n\n${body}\n${body}`)).toBe('[REDACTED]\n\n\n\n\n');
    expect(redact.mask(`${header}\\nProc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,AB12\\n\\n${body}`)).toBe('[REDACTED]');
  });

  it('keeps a header with no key line after it, inline or before a sentence', () => {
    expect(redact.mask('see -----BEGIN RSA PRIVATE KEY----- in the docs')).toBe('see -----BEGIN RSA PRIVATE KEY----- in the docs');
    expect(redact.mask('-----BEGIN RSA PRIVATE KEY-----\n\nThis line is prose and stays.')).toBe('-----BEGIN RSA PRIVATE KEY-----\n\nThis line is prose and stays.');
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
