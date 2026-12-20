/**
 * Public boundary guard of scripts/pre-tool-enforcer.mjs (OMC_PUBLIC_BOUNDARY=1).
 * Every hook run gets its own temporary home, state, config and repository.
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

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

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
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

function runHook(toolName: string, toolInput: Record<string, unknown>, extraEnv: Record<string, string | undefined> = {}) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: 'ses-public-boundary',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd: repo,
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

  it('denies a GitHub MCP write whose text carries private text', () => {
    const reason = reasonOf(runHook('mcp__github__create_issue', { title: 't', body: 'log in /home/ala/proj' }));
    expect(reason).toContain('local_path');
  });
});

describe('public boundary guard: git push', () => {
  it('denies a push to a remote that the public list does not restrict, when the outgoing diff holds a local path', () => {
    writeFileSync(join(repo, 'notes.md'), 'clean\n/home/ala/x\n');
    git(['commit', '-q', '-am', 'notes']);
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
  });

  it('allows the same push when publicRemotes lists other remotes only', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    expect(reasonOf(bash(`git push origin ${branch}`))).toBeNull();
  });

  it('denies the same push when the remote matches publicRemotes', () => {
    writeConfig({ publicRemotes: ['https://github.com/pub/*'] });
    git(['remote', 'set-url', 'origin', 'https://github.com/pub/r']);
    expect(reasonOf(bash(`git push origin ${branch}`))).toContain('local_path');
    git(['remote', 'set-url', 'origin', 'git@example.org:priv/x']);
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
});
