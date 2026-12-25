/**
 * Public boundary guard of scripts/pre-tool-enforcer.mjs (OMC_PUBLIC_BOUNDARY=1).
 * Every hook run gets its own temporary home, state, config and repository.
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

let tmp = '';
let homeDir = '';
let configDir = '';
let stateDir = '';
let logDir = '';
let repo = '';
let branch = '';
let base = '';

function git(args: string[], dir = repo): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: homeDir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  });
}

function writeConfig(publicBoundary: Record<string, unknown>): void {
  writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ publicBoundary }));
}

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: configDir,
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    OMC_PUBLIC_BOUNDARY: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runHook(
  toolName: string,
  toolInput: Record<string, unknown>,
  extraEnv: Record<string, string | undefined> = {},
  cwd = repo,
) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: 'ses-public-boundary',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv(extraEnv),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function reasonOf(result: ReturnType<typeof runHook>): string | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  const output = JSON.parse(text);
  return output?.hookSpecificOutput?.permissionDecision === 'deny' ? output.hookSpecificOutput.permissionDecisionReason : null;
}

function bash(command: string, extraEnv?: Record<string, string | undefined>) {
  return runHook('Bash', { command }, extraEnv);
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'public-boundary-'));
  homeDir = join(tmp, 'home');
  configDir = join(tmp, 'claude');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  repo = join(tmp, 'repo');
  for (const dir of [homeDir, configDir, stateDir, logDir, repo]) mkdirSync(dir, { recursive: true });
  git(['init', '-q']);
  writeFileSync(join(repo, 'notes.md'), 'clean\n');
  git(['add', 'notes.md']);
  git(['commit', '-q', '-m', 'base']);
  base = git(['rev-parse', 'HEAD']).trim();
  // The upstream has the name of the local branch: with push.default=simple, @{push} is the same-named remote branch.
  branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  git(['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
  git(['remote', 'add', 'origin', 'git@example.org:priv/x']);
  git(['branch', `--set-upstream-to=origin/${branch}`]);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('public boundary guard: gh write commands', () => {
  it('denies a GitHub issue body with a local path and names the category, not the path', () => {
    const reason = reasonOf(bash('gh issue create --title t --body "log in /home/ala/proj"'));
    expect(reason).toContain('local_path');
    expect(reason).not.toContain('/home/ala');
  });

  it('allows a GitHub issue body without private text', () => {
    expect(reasonOf(bash('gh issue create --title t --body "see docs"'))).toBeNull();
  });

  it('does nothing when the switch is not set', () => {
    expect(reasonOf(bash('gh issue create --title t --body "log in /home/ala/proj"', { OMC_PUBLIC_BOUNDARY: undefined }))).toBeNull();
  });

  it('reads the body from a file given with --body-file', () => {
    const bodyFile = join(tmp, 'body.md');
    writeFileSync(bodyFile, 'C:\\Users\\ala\\x\n');
    const reason = reasonOf(bash(`gh pr comment 1 --body-file ${bodyFile}`));
    expect(reason).toContain('local_path');
  });

  it('reads a body given inline after a short flag, with = or attached', () => {
    expect(reasonOf(bash('gh issue create --title t -b=/home/ala/x'))).toContain('local_path');
    expect(reasonOf(bash('gh issue create --title t -b"/home/ala/x"'))).toContain('local_path');
  });

  it('reads the notes file of a release given with --notes-file, and a leading ~', () => {
    const notes = join(tmp, 'RELEASE-NOTES.md');
    writeFileSync(notes, 'C:\\Users\\ala\\x\n');
    expect(reasonOf(bash(`gh release create v1.2 --notes-file ${notes}`))).toContain('local_path');
    writeFileSync(join(homeDir, 'notes.md'), 'C:\\Users\\ala\\x\n');
    expect(reasonOf(bash('gh release create v1.2 --notes-file ~/notes.md'))).toContain('local_path');
  });

  it('reads the notes of a release whose -p switch is grouped with -n', () => {
    expect(reasonOf(bash('gh release create v1.0.0 -pn "log in /home/ala/x"'))).toContain('local_path');
  });

  it('reads the comment of gh issue close and the body of gh pr merge', () => {
    expect(reasonOf(bash('gh issue close 3 --comment "fixed in /home/ala/x"'))).toContain('local_path');
    expect(reasonOf(bash('gh pr merge 3 --body "merged from /home/ala/x"'))).toContain('local_path');
  });

  it('reads a gh write behind an environment prefix, an absolute path or the PowerShell tool', () => {
    expect(reasonOf(bash('GH_TOKEN=abc gh issue create --title t --body "/home/ala/x"'))).toContain('local_path');
    expect(reasonOf(bash('/usr/bin/gh issue create --title t --body "/home/ala/x"'))).toContain('local_path');
    expect(reasonOf(runHook('PowerShell', { command: "gh issue create --title t --body '/home/ala/x'" }))).toContain('local_path');
  });

  it('reads a gist description, and does not read the name given with -f as a file', () => {
    const clean = join(tmp, 'clean.md');
    writeFileSync(clean, 'clean\n');
    expect(reasonOf(bash(`gh gist create ${clean} -d "/home/ala/x"`))).toContain('local_path');
    expect(reasonOf(bash(`gh gist create ${clean} -f /home/ala/x`))).toBeNull();
  });

  it('does not read a /Users/ segment inside a repository path as a home directory', () => {
    expect(reasonOf(bash('gh issue create --title t --body "see src/models/Users/index.ts"'))).toBeNull();
    expect(reasonOf(bash('gh issue create --title t --body "route /api/Users/42"'))).toBeNull();
  });

  it('still reads a /Users/ home path after a scheme', () => {
    expect(reasonOf(bash('gh issue create --title t --body "see file:///Users/alice/x"'))).toContain('local_path');
  });

  it('denies a GitHub MCP write whose body carries private text', () => {
    const reason = reasonOf(runHook('mcp__github__create_issue', { title: 't', body: 'log in /home/ala/proj' }));
    expect(reason).toContain('local_path');
  });

  it('denies a GitHub MCP write whose nested files array carries private text', () => {
    const reason = reasonOf(
      runHook('mcp__github__push_files', {
        owner: 'o',
        repo: 'r',
        branch: 'main',
        message: 'add notes',
        files: [{ path: 'a.md', content: 'log in /home/ala/proj' }],
      }),
    );
    expect(reason).toContain('local_path');
    expect(reason).not.toContain('/home/ala');
  });

  it('denies a GitHub MCP write under a tool name the create, add, update, push and merge verbs do not start', () => {
    const reason = reasonOf(runHook('mcp__github__issue_write', { method: 'create', owner: 'o', repo: 'r', body: 'log in /home/ala/proj' }));
    expect(reason).toContain('local_path');
  });

  it('allows a GitHub MCP read that carries the same text', () => {
    expect(reasonOf(runHook('mcp__github__search_code', { query: '/home/ala/proj' }))).toBeNull();
  });
});

describe('public boundary guard: the OMC github_publish tool', () => {
  // github_publish writes to GitHub as the githubIdentity profile for every action, under either name the OMC server has.
  const TOOLS = ['mcp__plugin_oh-my-claudecode_t__github_publish', 'mcp__t__github_publish'];

  it.each(TOOLS)('denies a comment with a local path in %s', (tool) => {
    const reason = reasonOf(runHook(tool, { action: 'create_comment', issueNumber: 1, body: 'log in /home/alice/x' }));
    expect(reason).toContain('local_path');
    expect(reason).not.toContain('/home/alice');
  });

  it.each(TOOLS)('denies a local path in the title of an issue in %s', (tool) => {
    expect(reasonOf(runHook(tool, { action: 'create_issue', title: 'log in /home/alice/x', body: 'see docs' }))).toContain('local_path');
  });

  it.each(TOOLS)('allows clean text in %s', (tool) => {
    expect(reasonOf(runHook(tool, { action: 'create_comment', issueNumber: 1, body: 'see docs' }))).toBeNull();
  });

  it('does nothing while OMC_PUBLIC_BOUNDARY is off', () => {
    expect(reasonOf(runHook(TOOLS[0], { action: 'create_comment', issueNumber: 1, body: 'log in /home/alice/x' }, { OMC_PUBLIC_BOUNDARY: undefined }))).toBeNull();
  });
});

describe('public boundary guard: sandbox runs', () => {
  // A bash program of sandbox_run or sandbox_batch is judged as a Bash command, from the session directory and from the project root
  // (the runner's directory is not known). Each command of a batch is read on its own from the call directory: a cd in one does not move the next.
  const SANDBOX_RUN = 'mcp__t__sandbox_run';
  const SANDBOX_BATCH = 'mcp__t__sandbox_batch';

  beforeEach(() => {
    git(['reset', '-q', '--hard', base]);
    git(['clean', '-fdq']);
    git(['branch', `--set-upstream-to=origin/${branch}`]);
    writeConfig({});
  });

  it('denies a GitHub issue body with a local path in a sandbox_run bash program', () => {
    const reason = reasonOf(runHook(SANDBOX_RUN, { language: 'bash', code: 'gh issue create --title t --body "log in /home/ala/proj"' }));
    expect(reason).toContain('local_path');
    expect(reason).not.toContain('/home/ala');
  });

  it('denies a GitHub issue body with a local path in a sandbox_batch command', () => {
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: ['ls', 'gh issue create --title t --body "log in /home/ala/proj"'] }))).toContain('local_path');
  });

  it('allows the same sandbox calls without private text', () => {
    expect(reasonOf(runHook(SANDBOX_RUN, { language: 'bash', code: 'gh issue create --title t --body "see docs"' }))).toBeNull();
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: ['gh issue create --title t --body "see docs"'] }))).toBeNull();
  });

  it('denies a push of a commit with a local path in a sandbox_batch command', () => {
    git(['commit', '-q', '--allow-empty', '-m', 'fix the path /home/ala/x']);
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: [`git push origin ${branch}`] }))).toContain('local_path');
  });

  it('refuses a push after a commit in the same sandbox call, when the upstream is public', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(runHook(SANDBOX_RUN, { language: 'bash', code: 'git commit -q -m x && git push' }))).toContain('in the same command');
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: ['git commit -q -m x', 'git push'] }))).toContain('in the same command');
  });

  it('judges each batch command in the call directory: a cd in one command does not move the next', () => {
    const other = mkdtempSync(join(tmp, 'other-'));
    git(['init', '-q'], other);
    git(['commit', '-q', '--allow-empty', '-m', 'clean'], other);
    git(['remote', 'add', 'origin', 'git@example.org:priv/other'], other);
    git(['commit', '-q', '--allow-empty', '-m', 'fix the path /home/ala/x']);
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: [`cd ${other}`, `git push origin ${branch}`] }))).toContain('local_path');
  });

  it('judges a sandbox call in the project root too: a relative path of the runner is read there', () => {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'notes.md'), 'see docs\n');
    writeFileSync(join(repo, 'notes.md'), 'log in /home/ala/proj\n');
    const code = 'gh issue create --title t --body-file notes.md';
    expect(reasonOf(runHook(SANDBOX_RUN, { language: 'bash', code }, {}, join(repo, 'docs')))).toContain('local_path');
  });

  it('allows a sandbox call whose file is clean in the session directory and in the project root', () => {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'notes.md'), 'see docs\n');
    writeFileSync(join(repo, 'notes.md'), 'see docs\n');
    const code = 'gh issue create --title t --body-file notes.md';
    expect(reasonOf(runHook(SANDBOX_RUN, { language: 'bash', code }, {}, join(repo, 'docs')))).toBeNull();
  });
});

describe('public boundary guard: git push', () => {
  // Each push test starts from the same base commit, with the default configuration and the origin address.
  beforeEach(() => {
    git(['reset', '-q', '--hard', base]);
    git(['clean', '-fdq']);
    git(['checkout', '-q', branch]);
    git(['update-ref', `refs/remotes/origin/${branch}`, base]);
    git(['remote', 'set-url', 'origin', 'git@example.org:priv/x']);
    writeConfig({});
  });

  function commitNotes(content: string, message = 'notes'): void {
    writeFileSync(join(repo, 'notes.md'), content);
    git(['commit', '-q', '-am', message]);
  }

  it('denies a push to a remote that the public list does not restrict, when the outgoing diff holds a local path', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('reads the repository a push runs in (--git-dir, -C, a relative path, GIT_DIR, env -C, sudo -D), not the directory of the hook', () => {
    const other = join(tmp, 'other');
    mkdirSync(other, { recursive: true });
    const inOther = (args: string[]) =>
      execFileSync('git', ['-C', other, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: homeDir,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      });
    inOther(['init', '-q', '-b', 'main']);
    writeFileSync(join(other, 'notes.md'), 'clean\n/home/ala/proj/x\n');
    inOther(['add', 'notes.md']);
    inOther(['commit', '-q', '-m', 'notes']);
    inOther(['remote', 'add', 'origin', 'https://github.com/pub/r']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    const gitDir = join(other, '.git');
    expect(reasonOf(bash(`git --git-dir=${gitDir} push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`git --git-dir ${gitDir} push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`git --git-dir=${relative(repo, gitDir)} push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`git -C ${other} --git-dir=.git push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`GIT_DIR=${gitDir} git push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`env GIT_DIR=${gitDir} git push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`env -C ${other} git push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`sudo -D ${other} git push origin main`))).toContain('local_path');
    expect(reasonOf(bash(`env -C ${other} gh issue create --body-file notes.md`))).toContain('local_path');
    // A repository the command names only with an expansion, or one set by an earlier export, is not read from the hook's directory.
    expect(reasonOf(bash('git --git-dir=$GIT_REPO_DIR push origin main'))).not.toBeNull();
    expect(reasonOf(bash(`export GIT_DIR=${gitDir}; git push origin main`))).not.toBeNull();
  });

  // The repository named by the forms below. Its outgoing commit holds a local path, and its origin is public, so a push from it is
  // refused for that path. Its directory is called `env`, so the forms also read a directory whose name is a wrapper's.
  let named = '';
  beforeAll(() => {
    named = join(tmp, 'env');
    mkdirSync(named, { recursive: true });
    const run = (args: string[]) =>
      execFileSync('git', ['-C', named, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: homeDir,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      });
    run(['init', '-q', '-b', 'main']);
    writeFileSync(join(named, 'notes.md'), 'clean\n/home/ala/proj/x\n');
    run(['add', 'notes.md']);
    run(['commit', '-q', '-m', 'notes']);
    run(['remote', 'add', 'origin', 'https://github.com/pub/r']);
  });

  // Each form that names the repository a push reads, or sets GIT_DIR or GIT_WORK_TREE for the push after it. `@NAMED@` is that
  // repository, `@REPO@` the hook's own (clean), `@BRANCH@` its branch. An expected reason is a substring of the denial; null allows.
  it.each<[string, string, string, string | null]>([
    ['env --chdir=<dir>', 'Bash', 'env --chdir=@NAMED@ git push origin main', 'local_path'],
    ['env --chdir <dir>', 'Bash', 'env --chdir @NAMED@ git push origin main', 'local_path'],
    ['env -C<dir>', 'Bash', 'env -C@NAMED@ git push origin main', 'local_path'],
    ['sudo -D<dir>', 'Bash', 'sudo -D@NAMED@ git push origin main', 'local_path'],
    ['sudo --chdir=<dir>', 'Bash', 'sudo --chdir=@NAMED@ git push origin main', 'local_path'],
    ['sudo --chdir <dir>', 'Bash', 'sudo --chdir @NAMED@ git push origin main', 'local_path'],
    ['env --chdir=<dir> with a gh write', 'Bash', 'env --chdir=@NAMED@ gh issue create --body-file notes.md', 'local_path'],
    ['GIT_DIR=<dir> before the push', 'Bash', 'GIT_DIR=@NAMED@/.git git push origin main', 'local_path'],
    ['GIT_DIR=<dir> before a log, not the push after it', 'Bash', 'GIT_DIR=@NAMED@/.git git log && git push origin @BRANCH@', null],
    ['GIT_DIR=<dir> before a shell that runs no push, not the push after it', 'Bash', "GIT_DIR=@NAMED@/.git bash -c 'ls'; git push origin @BRANCH@", null],
    ['GIT_DIR=<dir> before bash -c with a push', 'Bash', "GIT_DIR=@NAMED@/.git bash -c 'git push origin main'", 'cannot be read'],
    ['GIT_WORK_TREE=<dir> before bash -c with a push', 'Bash', "GIT_WORK_TREE=@NAMED@ bash -c 'git push origin main'", 'cannot be read'],
    ['env GIT_DIR=<dir> before sh -c with a push', 'Bash', "env GIT_DIR=@NAMED@/.git sh -c 'git push origin main'", 'cannot be read'],
    ['env GIT_WORK_TREE=<dir> before sh -c with a push', 'Bash', "env GIT_WORK_TREE=@NAMED@ sh -c 'git push origin main'", 'cannot be read'],
    ['export GIT_DIR=<dir>', 'Bash', 'export GIT_DIR=@NAMED@/.git; git push origin main', 'cannot be read'],
    ['GIT_DIR=<dir> on its own line', 'Bash', 'GIT_DIR=@NAMED@/.git; git push origin main', 'cannot be read'],
    ['GIT_WORK_TREE=<dir> on its own line', 'Bash', 'GIT_WORK_TREE=@NAMED@; git push origin main', 'cannot be read'],
    ['declare -x GIT_DIR=<dir>', 'Bash', 'declare -x GIT_DIR=@NAMED@/.git; git push origin @BRANCH@', 'cannot be read'],
    ['read GIT_DIR', 'Bash', 'read GIT_DIR; git push origin @BRANCH@', 'cannot be read'],
    ['export GIT_WORK_TREE without a value', 'Bash', 'export GIT_WORK_TREE; git push origin @BRANCH@', 'cannot be read'],
    ['export of a name that an expansion makes', 'Bash', 'export $NAME=@NAMED@/.git; git push origin @BRANCH@', 'cannot be read'],
    ['printf -v GIT_DIR', 'Bash', 'printf -v GIT_DIR %s @NAMED@/.git; git push origin @BRANCH@', 'cannot be read'],
    ['builtin export GIT_DIR=<dir>', 'Bash', 'builtin export GIT_DIR=@NAMED@/.git; git push origin @BRANCH@', 'cannot be read'],
    ['eval export GIT_DIR=<dir>', 'Bash', 'eval export GIT_DIR=@NAMED@/.git; git push origin @BRANCH@', 'cannot be read'],
    ['read -p with an expansion as its value, then a push', 'Bash', 'read -p "$MSG" ans && git push origin @BRANCH@', null],
    ['read -u with an expansion as its value, then a push', 'Bash', 'read -u "$fd" line; git push origin @BRANCH@', null],
    ['mapfile -u with an expansion as its value, then a push', 'Bash', 'mapfile -t -u "$fd" lines; git push origin @BRANCH@', null],
    ['read with an expansion as its name', 'Bash', 'read -p "Ask: " "$NAME"; git push origin @BRANCH@', 'cannot be read'],
    ['PowerShell $env:GIT_DIR with spaces', 'PowerShell', "$env:GIT_DIR = '@NAMED@/.git'; git push origin main", 'cannot be read'],
    ['PowerShell $env:GIT_DIR without spaces', 'PowerShell', "$env:GIT_DIR='@NAMED@/.git'; git push origin main", 'cannot be read'],
    ['PowerShell $env:GIT_WORK_TREE', 'PowerShell', "$env:GIT_WORK_TREE = '@NAMED@'; git push origin main", 'cannot be read'],
    ['PowerShell ${env:GIT_DIR}', 'PowerShell', "${env:GIT_DIR} = '@NAMED@/.git'; git push origin main", 'cannot be read'],
    ['PowerShell $env:git_dir in another case', 'PowerShell', "$env:git_dir = '@NAMED@/.git'; git push origin @BRANCH@", 'cannot be read'],
    ['unset GIT_DIR', 'Bash', 'unset GIT_DIR && git push origin @BRANCH@', null],
    ['grep for GIT_DIR', 'Bash', 'grep -rn GIT_DIR scripts; git push origin @BRANCH@', null],
    ['echo GIT_DIR=', 'Bash', 'echo GIT_DIR=@NAMED@/.git >> .env && git push origin @BRANCH@', null],
    ['git_dir= in lower case', 'Bash', 'git_dir=$(git rev-parse --git-dir); git push origin @BRANCH@', null],
    ['git_work_tree= in lower case', 'Bash', 'git_work_tree=@NAMED@; git push origin @BRANCH@', null],
    ['a name that starts with GIT_DIR', 'Bash', 'GIT_DIRX=@NAMED@; git push origin @BRANCH@', null],
    ['export of another name', 'Bash', 'export OTHER_GIT_DIR=@NAMED@/.git; git push origin @BRANCH@', null],
    ['env --chdir to the hook repository', 'Bash', 'env --chdir=@REPO@ git push origin @BRANCH@', null],
    ['sudo -D to the hook repository', 'Bash', 'sudo -D@REPO@ git push origin @BRANCH@', null],
    ['PowerShell that reads no variable', 'PowerShell', 'Write-Output GIT_DIR; git push origin @BRANCH@', null],
    ['PowerShell that lists env:', 'PowerShell', 'Get-ChildItem env:; git push origin @BRANCH@', null],
  ])('%s', (_form, tool, template, expected) => {
    const command = template.replaceAll('@NAMED@', named).replaceAll('@REPO@', repo).replaceAll('@BRANCH@', branch);
    const reason = reasonOf(runHook(tool, { command }));
    if (expected === null) expect(reason).toBeNull();
    else expect(reason).toContain(expected);
  });

  it('does not leave out the commits on the tracking ref of a remote whose fetch URL is private, when its push URL is public', () => {
    commitNotes('clean\n/home/ala/x\n');
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    const ref = `refs/remotes/origin/${branch}`;
    const previous = git(['rev-parse', ref]).trim();
    git(['config', 'remote.origin.pushurl', 'https://github.com/pub/r']);
    git(['update-ref', ref, 'HEAD']);
    try {
      expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
    } finally {
      git(['config', '--unset', 'remote.origin.pushurl']);
      git(['update-ref', ref, previous]);
    }
  });

  it('allows the same push when publicRemotes lists other remotes only', () => {
    commitNotes('clean\n/home/ala/x\n');
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash(`git push origin ${branch}`))).toBeNull();
  });

  it('denies the same push when the remote matches publicRemotes', () => {
    commitNotes('clean\n/home/ala/x\n');
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    git(['remote', 'set-url', 'origin', 'https://github.com/pub/r']);
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('denies a push when a local path was added in one commit and removed in the next', () => {
    commitNotes('clean\n/home/ala/x\n', 'add the path');
    commitNotes('clean\n', 'remove the path');
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('denies a push whose pushed diff is larger than 1 MiB', () => {
    commitNotes(`${'lorem ipsum dolor sit amet '.repeat(40)}\n`.repeat(2048) + '/home/ala/x\n');
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('denies a push that carries a local path in the commit message', () => {
    git(['commit', '-q', '--allow-empty', '-m', 'fix the path /home/ala/x']);
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('does not read two separate hunks of one file as one text', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    commitNotes(`${lines.join('\n')}\n`, 'numbered lines');
    lines[4] = 'token';
    lines[14] = 'Abc123def456ghi789';
    commitNotes(`${lines.join('\n')}\n`, 'split credential');
    expect(reasonOf(bash(`git push origin ${branch}`))).toBeNull();
  });

  it('still reads two adjacent added lines of one hunk as one text', () => {
    commitNotes('clean\ntoken\nAbc123def456ghi789\n');
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('credential');
  });

  it('allows a git stash push while an unpushed commit holds a local path', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash('git stash push -m wip'))).toBeNull();
  });
});

describe('public boundary guard: reads, removals and a cd to the home directory', () => {
  // A command that only prints or reads, or that removes a file, writes no content into a place the guard cannot tell. A cd to the
  // home directory is followed for the content writes, so a write after it is placed in the home directory.
  const body = () => join(tmp, 'body.md');
  const run = (command: string) => reasonOf(bash(command));

  beforeAll(() => {
    mkdirSync(join(homeDir, 'repo'), { recursive: true });
    writeFileSync(join(homeDir, 'repo', 'body.md'), 'Zmiana w dokumentacji.\n');
    writeFileSync(body(), 'Zmiana w dokumentacji.\n');
  });

  it('lets a send through when a printing command, a read or a removal comes before it', () => {
    expect(run(`echo "exit $?"; gh pr create -F ${body()}`)).toBeNull();
    expect(run(`cd ~/repo && git status && echo ok && gh pr create -F body.md`)).toBeNull();
    expect(run(`cd ~/repo && find . -name x && gh pr create -F body.md`)).toBeNull();
    expect(run(`gh pr create -F ${body()} && rm -f "$tmp"`)).toBeNull();
    expect(run(`cd ~/repo && gh pr create -F body.md && rm body.md`)).toBeNull();
    expect(run(`cd ~/repo && npm test > test.log && gh pr create -F ${body()}`)).toBeNull();
  });

  it('still refuses a send whose body file is written by a heredoc after a cd to the home directory', () => {
    expect(run('cd ~/repo && cat > body.md <<EOF\nZmiana\nEOF\ngh pr create -F body.md')).not.toBeNull();
  });

  it('places a write after a cd to the home directory only for a plain path, and sends the body file of that directory', () => {
    expect(run('cd ~/repo && echo /home/ala/x > other.md && gh pr create -F body.md')).toBeNull();
    expect(run('cd ~/"$P" && echo /home/ala/x >> body.md && gh pr create -F body.md')).toContain('cannot be read');
    expect(run('cd ~/re* && echo /home/ala/x >> body.md && gh pr create -F body.md')).toContain('cannot be read');
  });

  it('lets a feeder print a home path, and a pipe into a command that only reads or removes it, through', () => {
    const send = `gh pr create -F ${body()}`;
    expect(run(`echo ~/repo/body.md && ${send}`)).toBeNull();
    expect(run(`find ~/repo -name body.md -print && ${send}`)).toBeNull();
    expect(run(`echo ~/repo/body.md | xargs cat && ${send}`)).toBeNull();
    expect(run(`echo ~/repo/body.md | xargs rm && ${send}`)).toBeNull();
  });

  it('refuses a write that xargs or find -exec sends to a home path or an expansion the guard cannot place', () => {
    const send = `gh pr create -F ${body()}`;
    expect(run(`echo ~/repo/body.md | xargs sed -i "s|Zmiana|/home/ala/x|" && ${send}`)).toContain('cannot be read');
    expect(run(`find ~/repo -name body.md -exec sed -i "s|Zmiana|/home/ala/x|" {} + && ${send}`)).toContain('cannot be read');
    expect(run(`echo "$F" | xargs sed -i "s|Zmiana|/home/ala/x|" && ${send}`)).toContain('cannot be read');
    expect(run(`find "$D" -name body.md -execdir sed -i "s|Zmiana|/home/ala/x|" {} + && ${send}`)).toContain('cannot be read');
  });
});

describe('public boundary guard: an invalid publicBoundary section', () => {
  afterEach(() => writeConfig({}));

  it('denies a gh write, with a reason that says the configuration cannot be read, when an orgMarkers expression does not compile', () => {
    writeConfig({ orgMarkers: ['acme('] });
    expect(reasonOf(bash('gh issue create --title t --body "see docs"'))).toContain('the configuration cannot be read');
  });

  it('denies the same write when an orgMarkers entry is an empty string', () => {
    writeConfig({ orgMarkers: [''] });
    expect(reasonOf(bash('gh issue create --title t --body "see docs"'))).toContain('the configuration cannot be read');
  });

  it('denies the same write when an allowPrivateDocUrls expression does not compile', () => {
    writeConfig({ allowPrivateDocUrls: ['[a-'] });
    expect(reasonOf(bash('gh issue create --title t --body "see docs"'))).toContain('the configuration cannot be read');
  });

  it('allows git status and git add while an expression does not compile', () => {
    writeConfig({ orgMarkers: ['acme('] });
    expect(reasonOf(bash('git status'))).toBeNull();
    expect(reasonOf(bash('git add notes.md'))).toBeNull();
  });

  it('still denies a git push while an expression does not compile', () => {
    writeConfig({ orgMarkers: ['acme('] });
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('the configuration cannot be read');
  });
});

describe('public boundary guard: gh flags, unreadable text, shell forms and push ranges', () => {
  beforeEach(() => {
    git(['reset', '-q', '--hard', base]);
    git(['clean', '-fdq']);
    git(['checkout', '-q', branch]);
    git(['update-ref', `refs/remotes/origin/${branch}`, base]);
    git(['remote', 'set-url', 'origin', 'git@example.org:priv/x']);
    writeConfig({});
  });

  function commitNotes(content: string, message = 'notes'): void {
    writeFileSync(join(repo, 'notes.md'), content);
    git(['commit', '-q', '-am', message]);
  }

  it('reads the body after a flag that takes no value in its command (review --comment, create -d, close -d)', () => {
    expect(reasonOf(bash('gh pr review 5 --comment --body "log in /home/ala/proj"'))).toContain('local_path');
    expect(reasonOf(bash('gh pr create --title t -d --body "log in /home/ala/proj"'))).toContain('local_path');
    expect(reasonOf(bash('gh pr close 5 -d -c "log in /home/ala/proj"'))).toContain('local_path');
  });

  it('allows a review whose --comment is a switch and whose body is clean', () => {
    expect(reasonOf(bash('gh pr review 5 --comment --body "see docs"'))).toBeNull();
  });

  it('reads the value of -p in gh issue create and gh pr create, which is --project', () => {
    expect(reasonOf(bash('gh issue create -p "log in /home/ala/proj" --title t'))).toContain('local_path');
    expect(reasonOf(bash('gh pr create -p "log in /home/ala/proj" --title t'))).toContain('local_path');
  });

  it('reads the body file of a short-flag cluster (-dF file)', () => {
    const bodyFile = join(tmp, 'cluster.md');
    writeFileSync(bodyFile, 'log in /home/ala/proj\n');
    expect(reasonOf(bash(`gh pr create -dF ${bodyFile}`))).toContain('local_path');
  });

  it('does not read the file name given with -f to gist create', () => {
    const named = join(tmp, 'named.md');
    writeFileSync(named, '/home/ala/x\n');
    expect(reasonOf(bash(`gh gist create -f ${named} -p`))).toBeNull();
  });

  it('refuses a short flag cluster whose next letter a shell expansion sets, when the letter before is a switch', () => {
    expect(reasonOf(bash('gh pr review 12 -a"$B" "log in /home/ala/proj"'))).toContain('cannot be read');
  });

  it('refuses a write whose text a shell expansion may change', () => {
    expect(reasonOf(bash('gh issue create --title t --body "$(cat /tmp/notes.md)"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh issue create --title t --body "$BODY"'))).toContain('cannot be read');
  });

  it('reads a body given with a flag and its value in one word, and refuses an unknown value', () => {
    expect(reasonOf(bash('gh issue create --title t --body="$BODY"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh issue create --title t -b"$BODY"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh pr create --title t --body-file="$F"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh issue create --title t -$F "see docs"'))).toContain('cannot be read');
  });

  it('reads a value that a shell expansion makes unknown when it is quoted with its flag, in Bash', () => {
    expect(reasonOf(bash('gh issue create --title t "--body=$BODY"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh issue create --title t "--body=$(cat notes.md)"'))).toContain('cannot be read');
    expect(reasonOf(bash('gh issue create --title t --body-file=$F'))).toContain('cannot be read');
  });

  it('reads a value that a shell expansion makes unknown in each flag form, in PowerShell', () => {
    expect(reasonOf(runHook('PowerShell', { command: 'gh issue create --title t --body="$x"' }))).toContain('cannot be read');
    expect(reasonOf(runHook('PowerShell', { command: 'gh issue create --title t "--body=$x"' }))).toContain('cannot be read');
    expect(reasonOf(runHook('PowerShell', { command: 'gh issue create --title t -b"$x"' }))).toContain('cannot be read');
    expect(reasonOf(runHook('PowerShell', { command: 'gh pr create --title t --body-file=$f' }))).toContain('cannot be read');
  });

  it('reads a quoted here-document after a flag in the same word, with the literal flag kept', () => {
    expect(reasonOf(bash("gh issue create --title t --body=\"$(cat <<'EOF'\nsee docs\nEOF\n)\""))).toBeNull();
    expect(reasonOf(bash("gh issue create --title t --body=\"$(cat <<'EOF'\nlog in /home/ala/proj\nEOF\n)\""))).toContain('local_path');
  });

  it('does not read a repository or label flag with its value attached as an unknown flag', () => {
    expect(reasonOf(bash('gh issue create -R"$REPO" --title t --body "see docs"'))).toBeNull();
    expect(reasonOf(bash('gh issue create -l"$LABEL" --title t --body "see docs"'))).toBeNull();
  });

  it('reads the body after the short switches of pr review and pr merge, in Bash and PowerShell', () => {
    expect(reasonOf(bash('gh pr review 12 -ab "log in /home/ala/proj"'))).toContain('local_path');
    expect(reasonOf(bash('gh pr review 12 -rb "log in /home/ala/proj"'))).toContain('local_path');
    expect(reasonOf(bash('gh pr merge 5 -sdb "log in /home/ala/proj"'))).toContain('local_path');
    expect(reasonOf(runHook('PowerShell', { command: 'gh pr review 12 -ab "log in /home/ala/proj"' }))).toContain('local_path');
  });

  it('does not take a here-document inside a word as the standard input of the command', () => {
    expect(reasonOf(bash("gh issue create --title t --body \"$(cat <<'EOF'\nsee docs\nEOF\n)\" -F - < notes.md"))).toContain('cannot be read');
  });

  it('refuses the standard input of a cat that also reads a file operand', () => {
    expect(reasonOf(bash("cat notes.md - <<'EOF' | gh issue create --title t -F -\nlog in /home/ala/proj\nEOF"))).toContain('cannot be read');
  });

  it('reads the body of a quoted here-document given as a command substitution', () => {
    expect(reasonOf(bash(`gh issue create --title t --body "$(cat <<'EOF'\nsee docs\nEOF\n)"`))).toBeNull();
    expect(reasonOf(bash(`gh issue create --title t --body "$(cat <<'EOF'\nlog in /home/ala/proj\nEOF\n)"`))).toContain('local_path');
  });

  it('ends a short-flag cluster at a letter that is not a switch, so the body after it is read', () => {
    expect(reasonOf(bash('gh pr create -Bmain --body "log in /home/ala/proj"'))).toContain('local_path');
  });

  it('does not read the gist id or the name given with --remove as files, and reads the file given with --add', () => {
    expect(reasonOf(bash('gh gist edit abc123 --remove /home/ala/x'))).toBeNull();
    const added = join(tmp, 'added.md');
    writeFileSync(added, 'log in /home/ala/proj\n');
    expect(reasonOf(bash(`gh gist edit abc123 --add ${added}`))).toContain('local_path');
  });

  it('reads standard input only from a here-document of its own command or of a cat piped into it', () => {
    expect(reasonOf(bash("cat > clean.txt <<'EOF'\nsee docs\nEOF\ncat private.txt | gh issue comment 1 -F -"))).toContain('cannot be read');
    expect(reasonOf(bash("cat <<'EOF' | gh issue create --title t -F -\nlog in /home/ala/proj\nEOF"))).toContain('local_path');
  });

  it('scans the here-document that feeds a gh write from standard input', () => {
    expect(reasonOf(bash("gh issue create --title t --body-file - <<'EOF'\nlog in /home/ala/proj\nEOF"))).toContain('local_path');
  });

  it('refuses a gh write whose standard input is a pipe, not a here-document', () => {
    expect(reasonOf(bash('echo "see docs" | gh issue comment 1 -F -'))).toContain('cannot be read');
  });

  it('reads a body file in the directory that pushd, popd or Set-Location leaves the command in', () => {
    const here = join(tmp, 'pushd-here');
    const there = join(tmp, 'pushd-there');
    mkdirSync(here, { recursive: true });
    mkdirSync(there, { recursive: true });
    writeFileSync(join(here, 'dir-body.md'), 'clean\n');
    writeFileSync(join(there, 'dir-body.md'), 'log in /home/ala/proj\n');
    const send = 'gh issue create --title t --body-file dir-body.md';
    const run = (command: string, tool = 'Bash') => reasonOf(runHook(tool, { command }, {}, here));
    expect(run(`pushd ${there} && ${send}`)).toContain('local_path');
    expect(run(`pushd ${there} > /dev/null && popd > /dev/null && ${send}`)).toBeNull();
    expect(run(`popd && ${send}`)).toContain('cannot be read');
    expect(run(`Set-Location ${there}; ${send}`, 'PowerShell')).toContain('local_path');
    expect(run(`Push-Location ${there}; Pop-Location; ${send}`, 'PowerShell')).toBeNull();
  });

  it('refuses a body file that the command writes where the scanner cannot follow the directory, and a ~ path it writes', () => {
    const dir = join(homeDir, 'unplaced-dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'body.md'), 'clean\n');
    const send = 'gh issue create --title t --body-file body.md';
    const run = (command: string) => reasonOf(runHook('Bash', { command }, {}, dir));
    expect(run(`cd ~/unplaced-dir && printf '/home/ala/x\\n' > body.md && ${send}`)).toContain('cannot be read');
    expect(run(`pushd ${dir} > /dev/null && popd > /dev/null && printf '/home/ala/x\\n' > body.md && ${send}`)).toContain('cannot be read');
    expect(run(`printf '/home/ala/x\\n' > ~/unplaced-dir/body.md && ${send}`)).toContain('cannot be read');
  });

  it('does not refuse a body file for a mode, owner or time change, or for a move after the send', () => {
    const dir = join(homeDir, 'unplaced-dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'body.md'), 'clean\n');
    const send = 'gh issue create --title t --body-file body.md';
    const run = (command: string) => reasonOf(runHook('Bash', { command }, {}, dir));
    expect(run(`cd ~/unplaced-dir && chmod 600 body.md && ${send}`)).toBeNull();
    expect(run(`touch body.md && ${send}`)).toBeNull();
    expect(run(`chmod +x ${join(dir, 'body.md')} && gh gist create ${join(dir, 'body.md')}`)).toBeNull();
    expect(run(`${send} && mv body.md ${join(dir, 'sent.md')}`)).toBeNull();
    expect(run(`printf '/home/ala/x\\n' > body.md && mv body.md sent.md && ${send}`)).toContain('cannot be read');
  });

  it('refuses a body file that the same command writes, since it holds the earlier text until the command runs', () => {
    const stale = join(tmp, 'stale-body.md');
    writeFileSync(stale, 'clean\n');
    const send = `gh issue create --title t --body-file ${stale}`;
    expect(reasonOf(bash(`cat > ${stale} <<'EOF'\nlog in /home/ala/proj\nEOF\n${send}`))).toContain('cannot be read');
    expect(reasonOf(bash(`printf x | tee ${stale} && ${send}`))).toContain('cannot be read');
    expect(reasonOf(bash(`cp notes.md ${stale} && bash -c '${send}'`))).toContain('cannot be read');
    expect(reasonOf(bash(`${send} && rm ${stale}`))).toBeNull();
  });

  it('refuses a body file over 256 KiB, even when its first 256 KiB are clean', () => {
    const big = join(tmp, 'big.md');
    writeFileSync(big, `${'clean\n'.repeat(50000)}log in /home/ala/proj\n`);
    expect(reasonOf(bash(`gh pr create --title t --body-file ${big}`))).toContain('cannot be read');
  });

  it('reads the text of bash -c and sh -c as a command line, and allows a shell text with a clean body', () => {
    expect(reasonOf(bash(`bash -c 'gh issue create --title t --body "log in /home/ala/proj"'`))).toContain('local_path');
    expect(reasonOf(bash(`sh -c 'gh issue create --title t --body "see docs"'`))).toBeNull();
    expect(reasonOf(bash(`bash -c 'echo "$HOME"'`))).toBeNull();
  });

  it('refuses a shell text whose command word a shell expansion sets', () => {
    expect(reasonOf(bash('bash -c "$CMD --title t --body see"'))).toContain('cannot be read');
  });

  it('reads the text of a bash -c whose expansion sits in a double-quoted word, once and to its end', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash(`bash -c "echo \\"$X\\"; git push origin ${branch}"`))).toContain('local_path');
    expect(reasonOf(bash("bash -c \"echo 'v $V'; gh issue create --title t --body /home/ala/x\""))).toContain('local_path');
    expect(reasonOf(bash('bash -c "cd \\"$D\\" && gh issue create --title t --body /home/ala/x"'))).toContain('cannot be read');
  });

  it('sends nothing for a delete, whether or not a local branch has the name', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash('git push origin --delete gone'))).toBeNull();
    expect(reasonOf(bash('git push -d origin gone'))).toBeNull();
    expect(reasonOf(bash('git push -qd origin gone'))).toBeNull();
    expect(reasonOf(bash(`git push -d origin ${branch}`))).toBeNull();
  });

  it('reads the refspecs past the options of git push, and a tag as the tag it names', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['tag', 'v0-leak']);
    try {
      expect(reasonOf(bash(`git push origin -o ci.skip ${branch}`))).toContain('local_path');
      expect(reasonOf(bash('git push origin tag v0-leak'))).toContain('local_path');
      expect(reasonOf(bash('git push origin tag v0-none'))).toContain('names no commit');
      expect(reasonOf(bash('git push origin HEAD:"$B"'))).toContain('local_path');
    } finally {
      git(['tag', '-d', 'v0-leak']);
    }
  });

  it('reads the branches of --branches as it reads those of --all', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash('git push origin --branches'))).toContain('local_path');
    expect(reasonOf(bash('git push origin --all'))).toContain('local_path');
  });

  it('maps a push to a URL onto the remote with that push URL, and leaves out the refs of a public remote', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['remote', 'add', 'pub', 'https://github.com/pub/r']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    try {
      expect(reasonOf(bash('git push https://github.com/pub/r HEAD'))).toContain('local_path');
      git(['update-ref', 'refs/remotes/pub/main', 'HEAD']);
      expect(reasonOf(bash('git push https://github.com/pub/r HEAD'))).toBeNull();
    } finally {
      git(['remote', 'remove', 'pub']);
    }
  });

  it('refuses a push whose source names no commit yet, a pattern or a brace list, and a ref the same command makes', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash('git push origin tag v9-none'))).toContain('names no commit');
    expect(reasonOf(bash("git push origin 'refs/heads/*:refs/heads/*'"))).toContain('names no commit');
    expect(reasonOf(bash("git push origin '{main,x}'"))).toContain('names no commit');
    expect(reasonOf(bash('git tag v1 && git push origin v1'))).toContain('in the same command');
    expect(reasonOf(bash('git branch kopia && git push origin kopia'))).toContain('in the same command');
    expect(reasonOf(bash('git worktree add ../wt x && cd ../wt && git push origin HEAD'))).toContain('cannot be read');
  });

  it('maps a push to a URL onto its remote when publicRemotes is empty, and leaves out that remote refs', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['remote', 'add', 'pub', 'https://github.com/pub/r']);
    try {
      expect(reasonOf(bash('git push https://github.com/pub/r HEAD'))).toContain('local_path');
      git(['update-ref', 'refs/remotes/pub/main', 'HEAD']);
      expect(reasonOf(bash('git push https://github.com/pub/r HEAD'))).toBeNull();
    } finally {
      git(['remote', 'remove', 'pub']);
    }
  });

  it('reads the only remote of a bare push with no upstream when that remote is not named origin', () => {
    git(['branch', '--unset-upstream']);
    git(['remote', 'rename', 'origin', 'github']);
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    try {
      commitNotes('clean\n/home/ala/x\n');
      expect(reasonOf(bash('git push'))).toContain('local_path');
    } finally {
      git(['remote', 'rename', 'github', 'origin']);
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  it('reads the remote that --repo names when no repository argument is given, and the argument when one is', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['remote', 'add', 'pub', 'https://github.com/pub/r']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    try {
      expect(reasonOf(bash('git push --repo=pub'))).toContain('local_path');
      expect(reasonOf(bash('git push --repo pub'))).toContain('local_path');
      expect(reasonOf(bash(`git push --repo=pub origin ${branch}`))).toBeNull();
    } finally {
      git(['remote', 'remove', 'pub']);
    }
  });

  it('leaves out the refs of another remote only when its fetch URL and its push URLs are public', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['remote', 'add', 'pub', 'https://github.com/pub/r']);
    git(['remote', 'add', 'mirror', 'git@example.org:priv/x']);
    git(['remote', 'set-url', '--push', 'mirror', 'https://github.com/pub/m']);
    git(['update-ref', 'refs/remotes/mirror/main', 'HEAD']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    try {
      expect(reasonOf(bash('git push pub HEAD'))).toContain('local_path');
    } finally {
      git(['remote', 'remove', 'pub']);
      git(['remote', 'remove', 'mirror']);
    }
  });

  it('refuses an xargs command whose action the input fills in: a replace string in a gh, git or eval action, or input with no action', () => {
    expect(reasonOf(bash("ls | xargs -I{} sh -c 'gh pr {} 1'"))).toContain('cannot be read');
    expect(reasonOf(bash("ls | xargs -I{} sh -c 'git {} origin HEAD'"))).toContain('cannot be read');
    expect(reasonOf(bash("ls | xargs -I{} sh -c 'eval {}'"))).toContain('cannot be read');
    expect(reasonOf(bash('ls | xargs -I{} git {} origin HEAD'))).toContain('cannot be read');
    expect(reasonOf(bash('echo push origin main | xargs git'))).toContain('cannot be read');
    expect(reasonOf(bash("echo 'git push' | xargs eval"))).toContain('cannot be read');
    expect(reasonOf(bash('ls | xargs -I{} gh issue view {}'))).toBeNull();
    expect(reasonOf(bash('echo x | xargs git log'))).toBeNull();
  });

  it('refuses a command name that an expansion sets, when a slash inside the expansion leaves no name', () => {
    expect(reasonOf(bash("bash -c '${GH:-/usr/bin/gh} issue create --title t --body x'"))).toContain('cannot be read');
    expect(reasonOf(bash("bash -c '$(cat /x/tool) issue create --title t --body x'"))).toContain('cannot be read');
  });

  it('allows xargs and shell texts that send nothing, and refuses a shell text without text under xargs', () => {
    expect(reasonOf(bash('ls | xargs -I{} sh -c "wc -l {}"'))).toBeNull();
    expect(reasonOf(bash('ls | xargs -0I{} sh -c "wc -l {}"'))).toBeNull();
    expect(reasonOf(bash("bash -c '$HOME/bin/lint src'"))).toBeNull();
    expect(reasonOf(bash("find . -print0 | xargs -0 -I{} sh -c 'grep x \"{}\"'"))).toBeNull();
    expect(reasonOf(bash("bash -c '$(npm bin)/eslint .'"))).toBeNull();
    expect(reasonOf(bash("bash -c '((i++))'"))).toBeNull();
    expect(reasonOf(bash('git ls-files | xargs grep x'))).toBeNull();
    expect(reasonOf(bash('ls | xargs -I{} grep x {}'))).toBeNull();
    expect(reasonOf(bash('echo "gh pr merge" | xargs -0 bash -c'))).toContain('cannot be read');
  });

  it('allows git -C, gh api, and gh -R or --repo under xargs when the input only names a directory, a path or a repository', () => {
    expect(reasonOf(bash('ls -d */ | xargs -I{} git -C {} status'))).toBeNull();
    expect(reasonOf(bash('ls | xargs -I{} sh -c "git -C {} status"'))).toBeNull();
    expect(reasonOf(bash('cat n | xargs -I{} gh api repos/o/r/pulls/{}'))).toBeNull();
    expect(reasonOf(bash('cat repos | xargs -I{} gh -R {} pr list'))).toBeNull();
    expect(reasonOf(bash('cat repos | xargs -I{} gh --repo {} issue view 1'))).toBeNull();
    expect(reasonOf(bash('echo repos/o/r | xargs gh api'))).toBeNull();
  });

  it('refuses a gh write whose repository flag holds the input, reads a gh write behind -R, and refuses input that completes a gh write', () => {
    expect(reasonOf(bash('ls | xargs -I{} gh -R {} issue create --title t --body x'))).toContain('cannot be read');
    expect(reasonOf(bash('gh -R o/r issue create --title t --body "log in /home/ala/x"'))).toContain('local_path');
    expect(reasonOf(bash('echo create | xargs gh issue'))).toContain('cannot be read');
  });

  it('reads a shell text with a brace group, a function, a case or a subshell as commands, not as an unknown name', () => {
    expect(reasonOf(bash("bash -c '[ -d a ] || { echo no; exit 1; }'"))).toBeNull();
    expect(reasonOf(bash("bash -c 'f() { echo hi; }; f'"))).toBeNull();
    expect(reasonOf(bash(`bash -c 'case "$1" in start) echo a;; esac' x start`))).toBeNull();
    expect(reasonOf(bash("bash -c '(cd /tmp && ls)'"))).toBeNull();
  });

  it('refuses a shell text whose command a variable names, and reads $DIR/gh as gh', () => {
    expect(reasonOf(bash("bash -c '$CMD issue create --title t --body x'"))).toContain('cannot be read');
    expect(reasonOf(bash("bash -c '$DIR/gh issue create --title t --body /home/ala/x'"))).toContain('local_path');
    expect(reasonOf(bash("bash -c '$DIR/gh pr view 1'"))).toBeNull();
  });

  it('refuses a shell text that xargs fills with its input when the text sends or names the input as a command', () => {
    expect(reasonOf(bash('ls | xargs -I{} sh -c "gh issue create --title t --body {}"'))).toContain('cannot be read');
    expect(reasonOf(bash("echo x | xargs -0I{} bash -c 'gh issue create --title t --body {}'"))).toContain('cannot be read');
    expect(reasonOf(bash('ls | xargs -I{} sh -c "{} --help"'))).toContain('cannot be read');
  });

  it('refuses a gh write or a git push that xargs runs, whose input is not read', () => {
    expect(reasonOf(bash('xargs gh issue create --title t --body "see docs"'))).toContain('cannot be read');
    expect(reasonOf(bash(`xargs -n 1 git push origin ${branch}`))).toContain('cannot be read');
    expect(reasonOf(bash('echo x | xargs cat'))).toBeNull();
  });

  it('refuses a body file that does not exist when the check runs', () => {
    expect(reasonOf(bash(`gh pr create --title t --body-file ${join(tmp, 'missing.md')}`))).toContain('cannot be read');
  });

  it('ends a PowerShell command at a line break, and a backtick before the break continues it', () => {
    expect(reasonOf(runHook('PowerShell', { command: "$b = 1\ngh issue create --title t --body '/home/ala/x'" }))).toContain('local_path');
    expect(reasonOf(runHook('PowerShell', { command: "gh issue create --title t `\n--body '/home/ala/x'" }))).toContain('local_path');
  });

  it('reads a single-quoted PowerShell here-string as text, and scans it', () => {
    expect(reasonOf(runHook('PowerShell', { command: "gh issue create --title t --body @'\nsee docs\n'@" }))).toBeNull();
    expect(reasonOf(runHook('PowerShell', { command: "gh issue create --title t --body @'\nlog in /home/ala/proj\n'@" }))).toContain('local_path');
  });

  it('reads a PowerShell body file given with a backslash path', () => {
    writeFileSync(join(repo, 'body.md'), 'log in /home/ala/proj\n');
    expect(reasonOf(runHook('PowerShell', { command: 'gh pr create --title t --body-file .\\body.md' }))).toContain('local_path');
  });

  it('reads a push after a reserved word or timeout', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash(`if true; then git push origin ${branch}; fi`))).toContain('local_path');
    expect(reasonOf(bash(`timeout 60 git push origin ${branch}`))).toContain('local_path');
  });

  it('refuses a push that follows a commit in the same command', () => {
    writeFileSync(join(repo, 'notes.md'), 'clean\n/home/ala/x\n');
    expect(reasonOf(bash(`git add notes.md && git commit -q -m notes && git push origin ${branch}`))).toContain('in the same command');
  });

  it('reads the directory set by a cd before the command', () => {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'only-here.md'), 'log in /home/ala/x\n');
    expect(reasonOf(bash('cd docs && gh pr create --title t -F only-here.md'))).toContain('local_path');
  });

  it('reads the directory of git -C given with a home path', () => {
    symlinkSync(repo, join(homeDir, 'rep'));
    try {
      commitNotes('clean\n/home/ala/x\n');
      expect(reasonOf(bash(`git -C ~/rep push origin ${branch}`))).toContain('local_path');
    } finally {
      rmSync(join(homeDir, 'rep'));
    }
  });

  it('checks a bare git push whose unpushed commit holds a local path', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash('git push'))).toContain('local_path');
  });

  it('checks a push to a push URL that publicRemotes names, not the fetch URL', () => {
    commitNotes('clean\n/home/ala/x\n');
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    git(['remote', 'set-url', '--push', 'origin', 'https://github.com/pub/r']);
    try {
      expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
    } finally {
      git(['config', '--unset', 'remote.origin.pushurl']);
    }
  });

  it('checks the commits a push to another remote would add, not those of the upstream', () => {
    commitNotes('clean\n/home/ala/x\n');
    git(['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
    git(['remote', 'add', 'public', 'https://github.com/pub/r']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    try {
      expect(reasonOf(bash(`git push public ${branch}`))).toContain('local_path');
    } finally {
      git(['remote', 'remove', 'public']);
    }
  });

  it('refuses a push whose repository is set by an unknown --git-dir value', () => {
    expect(reasonOf(bash(`git --git-dir="$D" push origin ${branch}`))).toContain('cannot be read');
  });

  it('checks a commit before a push only when the remote is one publicRemotes names', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash(`git add notes.md && git commit -q -m notes && git push origin ${branch}`))).toBeNull();
  });

  it('refuses a push whose commits cannot be read', () => {
    commitNotes('clean\nsecond line\n');
    const head = git(['rev-parse', 'HEAD']).trim();
    rmSync(join(repo, '.git', 'objects', head.slice(0, 2), head.slice(2)));
    const reason = reasonOf(bash(`git push origin ${branch}`));
    expect(reason).toContain('cannot be read');
    expect(reason).not.toContain('names no commit');
  });

  it('checks the commits of a first push that names its remote, when the branch has no upstream', () => {
    git(['branch', '--unset-upstream']);
    try {
      commitNotes('clean\n/home/ala/x\n');
      expect(reasonOf(bash(`git push -u origin ${branch}`))).toContain('local_path');
    } finally {
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  it('reads the source of a refspec that names another branch than the one checked out', () => {
    git(['checkout', '-q', '-b', 'leak']);
    commitNotes('clean\n/home/ala/x\n');
    git(['checkout', '-q', branch]);
    try {
      expect(reasonOf(bash('git push origin leak'))).toContain('local_path');
      expect(reasonOf(bash(`git push origin ${branch}`))).toBeNull();
    } finally {
      git(['branch', '-D', 'leak']);
    }
  });

  it('sends nothing for a deletion refspec, and refuses a refspec source that a shell expansion sets', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash('git push origin :gone'))).toBeNull();
    expect(reasonOf(bash('git push origin "$B"'))).toContain('cannot be read');
  });

  it('reads a configuration section that names no URL as no remote, and still reads the push to the remote that has one', () => {
    const globalConfig = join(tmp, 'upstream.gitconfig');
    writeFileSync(globalConfig, '[remote "upstream"]\n\tprune = true\n');
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash(`git push origin ${branch}`, { GIT_CONFIG_GLOBAL: globalConfig }))).toBeNull();
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash(`git push origin ${branch}`, { GIT_CONFIG_GLOBAL: globalConfig }))).toContain('local_path');
  });

  it('allows git branch and git tag that only list, show or delete refs before a push to a public remote, and refuses a ref the command creates', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash(`git branch --show-current && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch -vv; git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git tag -l && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch -d old && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch kopia && git push origin ${branch}`))).toContain('in the same command');
    expect(reasonOf(bash('git tag -a v9 -m m && git push origin v9'))).toContain('in the same command');
  });

  it('refuses a bare push after a branch command that sets or unsets the upstream, and reads a named push', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash('git branch --set-upstream-to=pub/main && git push'))).toContain('in the same command');
    expect(reasonOf(bash('git branch -upub/main && git push'))).toContain('in the same command');
    expect(reasonOf(bash('git branch -u pub/main && git push'))).toContain('in the same command');
    expect(reasonOf(bash('git branch --unset-upstream && git push'))).toContain('in the same command');
    expect(reasonOf(bash(`git branch --set-upstream-to=pub/main && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash('git branch -u pub/main'))).toBeNull();
  });

  it('makes a ref only for a name: listing, verifying and -a or -r make none, while --color, --abbrev, --sort or --format with a name create one', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash(`git tag -v v0 && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch -a --color never && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch -r newx && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch --sort refname && git push origin ${branch}`))).toBeNull();
    expect(reasonOf(bash(`git branch --color never && git push origin ${branch}`))).toContain('in the same command');
    expect(reasonOf(bash(`git branch --abbrev 7 && git push origin ${branch}`))).toContain('in the same command');
    expect(reasonOf(bash(`git branch --sort=refname newd && git push origin ${branch}`))).toContain('in the same command');
    expect(reasonOf(bash(`git tag --sort=refname tg1 && git push origin ${branch}`))).toContain('in the same command');
  });

  it('leaves out the refs of a partial-clone remote, whose fetch line carries its filter, so a push to another public remote reads only its own commits', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    commitNotes('/home/ala/x\n', 'old public history');
    git(['remote', 'add', 'mirror', 'git@example.org:priv/mirror']);
    git(['remote', 'add', 'fork', 'git@example.org:priv/fork']);
    git(['update-ref', 'refs/remotes/mirror/main', 'HEAD']);
    git(['config', 'remote.mirror.partialclonefilter', 'blob:none']);
    try {
      expect(reasonOf(bash('git push fork HEAD'))).toBeNull();
    } finally {
      git(['remote', 'remove', 'mirror']);
      git(['remote', 'remove', 'fork']);
    }
  });

  it('refuses a shell text whose command word is a brace list, since the shell runs the commands the list gives', () => {
    expect(reasonOf(bash("bash -c '{gh,pr,create,--body,/home/ala/x}'"))).toContain('cannot be read');
    expect(reasonOf(bash("bash -c '/usr/bin/{gh,pr} create --body /home/ala/x'"))).toContain('cannot be read');
    expect(reasonOf(bash("bash -c '{ echo hi; }'"))).toBeNull();
  });

  it('names the source of a push that names no commit, whatever the fetched refs are', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash('git push origin tag v0-none'))).toContain('names no commit');
  });

  it('refuses a push after a rebase --continue on a detached HEAD, which has no upstream', () => {
    git(['checkout', '-q', '--detach']);
    try {
      expect(reasonOf(bash('git rebase --continue && git push'))).toContain('a commit or a branch change comes before this push');
    } finally {
      git(['checkout', '-q', branch]);
    }
  });

  it('refuses a push after a commit on a branch without an upstream', () => {
    git(['branch', '--unset-upstream']);
    try {
      expect(reasonOf(bash('git commit -q -m x && git push'))).toContain('a commit or a branch change comes before this push');
    } finally {
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  // A bare push with no upstream has no known target before this change: it reads origin, the default remote, so it is
  // allowed only when no commit that origin lacks holds private text.
  it('checks a bare push with no upstream against origin, and allows it while nothing private is ahead of origin', () => {
    git(['branch', '--unset-upstream']);
    try {
      expect(reasonOf(bash('git push'))).toBeNull();
      commitNotes('clean\n/home/ala/x\n');
      expect(reasonOf(bash('git push'))).toContain('local_path');
    } finally {
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  it('takes the remote of a bare push from its push configuration, then the default remote, then the branch remote, then origin', () => {
    const unset = (key: string): void => {
      try {
        git(['config', '--unset', key]);
      } catch {
        // the key is not set
      }
    };
    git(['branch', '--unset-upstream']);
    git(['remote', 'add', 'pub', 'https://github.com/pub/r']);
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    commitNotes('clean\n/home/ala/x\n');
    try {
      expect(reasonOf(bash('git push'))).toBeNull();
      git(['config', `branch.${branch}.remote`, 'pub']);
      expect(reasonOf(bash('git push'))).toContain('local_path');
      git(['config', 'remote.pushDefault', 'origin']);
      expect(reasonOf(bash('git push'))).toBeNull();
      git(['config', `branch.${branch}.pushRemote`, 'pub']);
      expect(reasonOf(bash('git push'))).toContain('local_path');
    } finally {
      unset(`branch.${branch}.pushRemote`);
      unset('remote.pushDefault');
      unset(`branch.${branch}.remote`);
      git(['remote', 'remove', 'pub']);
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  it('reads a push behind time and its option', () => {
    commitNotes('clean\n/home/ala/x\n');
    expect(reasonOf(bash(`time -p git push origin ${branch}`))).toContain('local_path');
  });

  it('refuses a push whose repository is set by an unknown --git-dir value, in PowerShell', () => {
    expect(reasonOf(runHook('PowerShell', { command: `git --git-dir="$d" push origin ${branch}` }))).toContain('cannot be read');
  });

  it('refuses a bare push after a branch change, whatever the upstream of the branch before the change is', () => {
    git(['branch', '--unset-upstream']);
    try {
      expect(reasonOf(bash('git checkout -q main && git push'))).toContain('in the same command');
    } finally {
      git(['branch', `--set-upstream-to=origin/${branch}`]);
    }
  });

  it('refuses a bare push after a branch change when the upstream of the branch before it is private', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash('git switch -q -c other && git push'))).toContain('in the same command');
  });

  it('allows a bare push after a commit when the upstream is private', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash('git commit -q -m x && git push'))).toBeNull();
  });

  it('refuses a bare push after a commit when the upstream is public', () => {
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash('git commit -q -m x && git push'))).toContain('in the same command');
  });

  it('refuses a bare push after a switch or a rebase that names a branch, whatever the upstream is', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash('git switch -q main && git push'))).toContain('a branch change comes before this bare push');
    expect(reasonOf(bash('git rebase upstream main && git push'))).toContain('a branch change comes before this bare push');
    expect(reasonOf(bash('git rebase --root main && git push'))).toContain('a branch change comes before this bare push');
  });

  it('reads git rebase <upstream> as a commit, so the upstream decides a bare push after it', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash('git rebase main && git push'))).toBeNull();
    expect(reasonOf(bash('git rebase --onto main -X ours origin && git push'))).toBeNull();
    expect(reasonOf(bash('git rebase --empty drop origin/main && git push'))).toBeNull();
    expect(reasonOf(bash('git rebase --whitespace fix origin/main && git push'))).toBeNull();
    writeConfig({ publicRemotes: ['git@example.org:priv/*'] });
    expect(reasonOf(bash('git rebase -X ours --onto main origin && git push'))).toContain('a commit or a branch change comes before this push');
  });
});
