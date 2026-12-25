/**
 * Lock of the public boundary (OMC_PUBLIC_BOUNDARY=1 with OMC_PUBLIC_BOUNDARY_LOCK=1): the external rules file, the rules
 * snapshot taken at SessionStart, the refusal of writes to the rules, the fail-closed body file, and `omc public-check`
 * over a directory and a file. Every test builds its own temporary home, state, configuration and repository.
 */

import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { acceptPublicBoundaryRulesCommand, publicCheckCommand } from '../cli/commands/public-check.js';
import {
  publicBoundaryLockDenial,
  publicBoundarySnapshotPath,
  snapshotPublicBoundaryRules,
} from '../../scripts/lib/public-boundary.mjs';

const PRE_TOOL_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_START_SCRIPT = join(process.cwd(), 'scripts', 'session-start.mjs');
const SESSION_ID = 'ses-public-lock';

let tmp = '';
let homeDir = '';
let configDir = '';
let stateDir = '';
let logDir = '';
let repo = '';
let rulesPath = '';

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function writeRules(rules: Record<string, unknown>): void {
  writeFileSync(rulesPath, JSON.stringify(rules));
}

function lockEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { OMC_PUBLIC_BOUNDARY_LOCK: '1', OMC_PUBLIC_BOUNDARY_CONFIG: rulesPath, ...extra };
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
    OMC_NOTIFY: '0',
    OMC_PUBLIC_BOUNDARY: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// SessionStart takes the rules snapshot of the session; the hook compares against it.
function startSession(extraEnv: Record<string, string | undefined> = lockEnv(), source = 'startup'): void {
  const result = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: SESSION_ID, cwd: repo }),
    env: hookEnv(extraEnv),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  expect(result.status, result.stderr).toBe(0);
}

function runHook(
  toolName: string,
  toolInput: Record<string, unknown>,
  extraEnv: Record<string, string | undefined> = lockEnv(),
  omitSession = false,
  cwd = repo,
) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    ...(omitSession ? {} : { session_id: SESSION_ID }),
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  return spawnSync(process.execPath, [PRE_TOOL_SCRIPT], {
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

// Gives stdin and stdout the TTY flag for one test; the returned function puts both streams back.
function stubTty(value: boolean): () => void {
  const streams = [process.stdin, process.stdout];
  const before = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, 'isTTY'));
  for (const stream of streams) Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  return () => {
    streams.forEach((stream, index) => {
      const descriptor = before[index];
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete (stream as { isTTY?: boolean }).isTTY;
    });
  };
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'public-boundary-lock-'));
  homeDir = join(tmp, 'home');
  configDir = join(tmp, 'claude');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  repo = join(tmp, 'repo');
  rulesPath = join(tmp, 'rules', 'public-rules.json');
  for (const dir of [homeDir, configDir, stateDir, logDir, repo, join(tmp, 'rules')]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, 'notes.md'), 'clean\n');
  execFileSync('git', ['add', 'notes.md'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base'], { cwd: repo });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('public boundary lock: external rules file', () => {
  it('denies a gh write that matches an organization marker of the external file, without naming the marker', () => {
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    const reason = reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'));
    expect(reason).toContain('org_marker');
    expect(reason).not.toContain('Projekt-Tajny');
  });

  it('denies with rules-changed when the external file changes after SessionStart', () => {
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toContain('rules-changed');
  });

  it('keeps the snapshot on compact and resume, and takes the current rules on a new startup', () => {
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    for (const source of ['compact', 'resume']) {
      startSession(lockEnv(), source);
      expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"')), source).toContain('rules-changed');
    }
    startSession();
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toBeNull();
  });

  it('denies every send when the external file lies inside the project, and says to move it', () => {
    writeRules({ orgMarkers: [] });
    const inside = join(repo, 'public-rules.json');
    writeFileSync(inside, JSON.stringify({ orgMarkers: [] }));
    try {
      const env = lockEnv({ OMC_PUBLIC_BOUNDARY_CONFIG: inside });
      startSession(env);
      expect(reasonOf(bash('gh pr comment 5 --body "see docs"', env))).toContain('inside the project');
    } finally {
      rmSync(inside, { force: true });
    }
  });

  it('denies every send when the external file lies in the project root, though the hook runs in a subdirectory', () => {
    writeRules({ orgMarkers: [] });
    const inside = join(repo, 'public-rules.json');
    const sub = join(repo, 'sub');
    writeFileSync(inside, JSON.stringify({ orgMarkers: [] }));
    mkdirSync(sub, { recursive: true });
    try {
      const env = lockEnv({ OMC_PUBLIC_BOUNDARY_CONFIG: inside });
      startSession(env);
      expect(reasonOf(runHook('Bash', { command: 'gh pr comment 5 --body "see docs"' }, env, false, sub))).toContain('inside the project');
    } finally {
      rmSync(inside, { force: true });
      rmSync(sub, { recursive: true, force: true });
    }
  });

  it('denies a body file that cannot be read, and allows the same call once the file is readable', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash(`gh pr comment 1 --body-file ${join(tmp, 'missing.md')}`))).toContain('cannot be read');
    const readable = join(tmp, 'readable.md');
    writeFileSync(readable, 'clean\n');
    expect(reasonOf(bash(`gh pr comment 1 --body-file ${readable}`))).toBeNull();
  });

  it('denies a gh body read from standard input when it cannot be read', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash('gh pr comment 1 -F -'))).toContain('cannot be read');
  });

  it('denies a Write to the external rules file', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(runHook('Write', { file_path: rulesPath, content: '{}' }))).toContain('rules-locked');
  });

  it('denies a Bash redirect into the external rules file', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash(`echo x > ${rulesPath}`))).toContain('rules-locked');
  });

  it('denies an Edit of the configuration file of the Claude config directory', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const edit = { file_path: join(configDir, '.omc-config.json'), old_string: 'a', new_string: 'b' };
    expect(reasonOf(runHook('Edit', edit))).toContain('rules-locked');
  });

  it('denies a Bash command that writes the rules with tee, cp, sed -i or mv', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const snapshot = join(stateDir, 'sessions', SESSION_ID, 'public-boundary-rules.json');
    for (const command of [`echo x | tee ${rulesPath}`, `cp /dev/null ${rulesPath}`, `sed -i s/a/b/ ${rulesPath}`, `mv /dev/null ${snapshot}`]) {
      expect(reasonOf(bash(command)), command).toContain('rules-locked');
    }
  });

  it('denies a Write to the owner of the rules, public-safe-text.mjs', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const owner = join(process.cwd(), 'scripts', 'lib', 'public-safe-text.mjs');
    expect(reasonOf(runHook('Write', { file_path: owner, content: '' }))).toContain('rules-locked');
  });

  it('denies every send with rules-changed when the owner of the rules changes after SessionStart', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const owner = join(process.cwd(), 'scripts', 'lib', 'public-safe-text.mjs');
    const original = readFileSync(owner);
    writeFileSync(owner, `${original}\n// lock test: owner change\n`);
    try {
      expect(reasonOf(bash('gh pr comment 5 --body "see docs"'))).toContain('rules-changed');
    } finally {
      writeFileSync(owner, original);
    }
  });

  it('denies every send with rules-changed when the publicBoundary section of the configuration changes', () => {
    const config = join(configDir, '.omc-config.json');
    writeFileSync(config, JSON.stringify({ publicBoundary: { publicRemotes: ['origin'] } }));
    try {
      writeRules({ orgMarkers: [] });
      startSession();
      writeFileSync(config, JSON.stringify({ publicBoundary: { publicRemotes: ['upstream'] } }));
      expect(reasonOf(bash('gh pr comment 5 --body "see docs"'))).toContain('rules-changed');
    } finally {
      rmSync(config, { force: true });
    }
  });

  it('denies every send when the call carries no session id, since it has no snapshot', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(runHook('Bash', { command: 'gh pr comment 5 --body "see docs"' }, lockEnv(), true))).toContain('no rules snapshot');
  });

  it('refuses with the reason when the external rules file has an unknown key', () => {
    writeRules({ orgMarkers: [], extra: [] });
    startSession();
    expect(reasonOf(bash('gh pr comment 5 --body "see docs"'))).toContain('unknown key: extra');
  });

  it('refuses with the reason when a rule of the external rules file is not a valid regular expression', () => {
    writeRules({ orgMarkers: ['('] });
    startSession();
    expect(reasonOf(bash('gh pr comment 5 --body "see docs"'))).toContain('not a valid regular expression');
  });

  it('refuses with the reason when OMC_PUBLIC_BOUNDARY_CONFIG is a relative path', () => {
    writeRules({ orgMarkers: [] });
    const env = lockEnv({ OMC_PUBLIC_BOUNDARY_CONFIG: 'public-rules.json' });
    startSession(env);
    expect(reasonOf(bash('gh pr comment 5 --body "see docs"', env))).toContain('must be an absolute path');
  });

  it('denies a gh body that names a private path of the external rules file as local_path', () => {
    writeRules({ orgMarkers: [], privatePaths: ['acme-internal/private-tree'] });
    startSession();
    const reason = reasonOf(bash('gh pr comment 5 --body "see acme-internal/private-tree/notes"'));
    expect(reason).toContain('local_path');
    expect(reason).not.toContain('acme-internal/private-tree');
  });

  it('allows the same gh body when the external rules file names no private path', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash('gh pr comment 5 --body "see acme-internal/private-tree/notes"'))).toBeNull();
  });

  it('denies a Bash interpreter one-liner that names the external rules file', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash(`python3 -c "open('${rulesPath}','w').write('{}')"`))).toContain('rules-locked');
  });

  it('denies a Write to a session rules snapshot', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const snapshot = join(stateDir, 'sessions', SESSION_ID, 'public-boundary-rules.json');
    expect(reasonOf(runHook('Write', { file_path: snapshot, content: '{}' }))).toContain('rules-locked');
  });

  it('denies a Bash redirect into a session rules snapshot', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const snapshot = join(stateDir, 'sessions', SESSION_ID, 'public-boundary-rules.json');
    expect(reasonOf(bash(`echo '{}' > ${snapshot}`))).toContain('rules-locked');
  });

  it('denies a Bash command that runs --accept-rules from inside the session', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash('omc public-check --accept-rules'))).toContain('rules-locked');
  });

  it('denies a Bash command that names the owner of the rules by full path, or the configuration file by name', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const owner = join(process.cwd(), 'scripts', 'lib', 'public-safe-text.mjs');
    expect(reasonOf(bash(`cat ${owner}`))).toContain('rules-locked');
    expect(reasonOf(bash('cat .omc-config.json'))).toContain('rules-locked');
  });

  it('denies a Bash command that names the owner of the rules by its project-relative path, reading or writing it', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(bash('cat scripts/lib/public-safe-text.mjs'))).toContain('rules-locked');
    expect(reasonOf(bash("python3 -c \"open('scripts/lib/public-safe-text.mjs','a').write('x')\""))).toContain('rules-locked');
    expect(reasonOf(bash('cat scripts/lib/public-boundary.mjs'))).toBeNull();
  });

  it('denies a Write to a project file named like a session snapshot', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(runHook('Write', { file_path: join(repo, 'public-boundary-rules.json'), content: '{}' }))).toContain('rules-locked');
  });

  const sandboxRun = (code: string) =>
    runHook('mcp__plugin_oh-my-claudecode_t__sandbox_run', { language: 'bash', code });
  const sandboxBatch = (commands: string[]) => runHook('mcp__plugin_oh-my-claudecode_t__sandbox_batch', { commands });

  it('denies a sandbox_run program that rewrites the external rules file', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(sandboxRun(`echo '{}' > ${rulesPath}`))).toContain('rules-locked');
  });

  it('denies a sandbox_batch call whose second program rewrites the external rules file', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(sandboxBatch(['ls', `echo '{}' > ${rulesPath}`]))).toContain('rules-locked');
  });

  it('reads a sandbox program from the project root too, when the session is in a subdirectory', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const sub = join(repo, 'sub');
    mkdirSync(sub, { recursive: true });
    try {
      // The relative path reaches the rules file from the project root only.
      const input = { language: 'bash', code: 'echo x > ../rules/public-rules.json' };
      const result = runHook('mcp__plugin_oh-my-claudecode_t__sandbox_run', input, lockEnv(), false, sub);
      expect(reasonOf(result)).toContain('rules-locked');
    } finally {
      rmSync(sub, { recursive: true, force: true });
    }
  });

  it('allows a harmless sandbox_run program and sandbox_batch call under the lock', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(sandboxRun('ls'))).toBeNull();
    expect(reasonOf(sandboxBatch(['ls', 'git status']))).toBeNull();
  });

  it('denies a sandbox send with rules-changed when the external file changes after SessionStart', () => {
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    const send = 'gh pr comment 5 --body "Projekt-Tajny"';
    expect(reasonOf(sandboxRun(send))).toContain('rules-changed');
    expect(reasonOf(sandboxBatch(['ls', send]))).toContain('rules-changed');
  });

  it('does not take an empty configuration name for a rules file, so a plain command is not denied', () => {
    const denial = publicBoundaryLockDenial({
      toolName: 'Bash',
      toolInput: { command: 'ls' },
      data: { tool_name: 'Bash', tool_input: { command: 'ls' } },
      cwd: repo,
      configPath: '',
      env: { OMC_PUBLIC_BOUNDARY_CONFIG: rulesPath },
      snapshotPath: null,
    });
    expect(denial).toBeNull();
  });

  it('with the lock unset the external file is not read and a write to it is allowed', () => {
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    const off = { OMC_PUBLIC_BOUNDARY_LOCK: undefined };
    startSession(lockEnv(off));
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"', lockEnv(off)))).toBeNull();
    expect(reasonOf(runHook('Write', { file_path: rulesPath, content: '{}' }, lockEnv(off)))).toBeNull();
  });

  it('with the lock unset the Bash name checks, the accept-rules check and the snapshot-name check stay inert', () => {
    writeRules({ orgMarkers: [] });
    const off = { OMC_PUBLIC_BOUNDARY_LOCK: undefined };
    startSession(lockEnv(off));
    expect(reasonOf(bash('cat .omc-config.json', lockEnv(off)))).toBeNull();
    expect(reasonOf(bash('omc public-check --accept-rules', lockEnv(off)))).toBeNull();
    expect(reasonOf(runHook('Write', { file_path: join(repo, 'public-boundary-rules.json'), content: '{}' }, lockEnv(off)))).toBeNull();
  });
});

describe('public boundary lock: sandbox runs', () => {
  const SANDBOX_RUN = 'mcp__t__sandbox_run';
  const SANDBOX_BATCH = 'mcp__t__sandbox_batch';

  it('denies a sandbox_batch program that writes the configuration file with rules-locked', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    const config = join(configDir, '.omc-config.json');
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: ['ls', `echo {} > ${config}`] }))).toContain('rules-locked');
  });

  it('denies a sandbox_run gh write with rules-changed when the session has no snapshot', () => {
    writeRules({ orgMarkers: [] });
    const call = { language: 'bash', code: 'gh issue create --title t --body "see docs"' };
    expect(reasonOf(runHook(SANDBOX_RUN, call, lockEnv(), true))).toContain('rules-changed');
  });

  it('denies a github_publish write with rules-changed when the session has no snapshot', () => {
    writeRules({ orgMarkers: [] });
    const input = { action: 'create_comment', issueNumber: 1, body: 'see docs' };
    expect(reasonOf(runHook('mcp__plugin_oh-my-claudecode_t__github_publish', input, lockEnv(), true))).toContain('rules-changed');
  });

  it('allows the read action inspect_pr of github_publish when the session has no snapshot', () => {
    writeRules({ orgMarkers: [] });
    const input = { action: 'inspect_pr', prNumber: 1 };
    expect(reasonOf(runHook('mcp__plugin_oh-my-claudecode_t__github_publish', input, lockEnv(), true))).toBeNull();
  });

  it('allows a sandbox_batch of plain commands under the lock when the snapshot matches', () => {
    writeRules({ orgMarkers: [] });
    startSession();
    expect(reasonOf(runHook(SANDBOX_BATCH, { commands: ['ls', 'git status'] }))).toBeNull();
  });
});

describe('public boundary lock: omc public-check and the rules acceptance', () => {
  it('public-check --root reports a credential in a file and leaves the file unchanged', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const scan = join(tmp, 'scan');
    mkdirSync(scan, { recursive: true });
    const file = join(scan, 'a.txt');
    writeFileSync(file, 'key AKIAIOSFODNN7EXAMPLE\n');
    const before = sha256(file);
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    expect(publicCheckCommand({ root: scan })).toBe(1);
    expect(logged.join('\n')).toContain('a.txt:1 credential');
    expect(sha256(file)).toBe(before);
  });

  it.each([
    ['little-endian', false],
    ['big-endian', true],
  ])('public-check --file reports a credential in a UTF-16 %s file with a byte order mark', (_order, bigEndian) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const file = join(tmp, 'draft-utf16.md');
    const body = Buffer.from('key AKIAIOSFODNN7EXAMPLE\n', 'utf16le');
    if (bigEndian) body.swap16();
    writeFileSync(file, Buffer.concat([Buffer.from(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]), body]));
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    expect(publicCheckCommand({ file })).toBe(1);
    expect(logged.join('\n')).toContain('draft-utf16.md:1 credential');
  });

  it('public-check --file refuses a binary file instead of reporting it clean', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const file = join(tmp, 'blob.bin');
    writeFileSync(file, Buffer.from([0x50, 0x00, 0x01, 0x02, 0x03]));
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    expect(publicCheckCommand({ file })).toBe(2);
    expect(errors.join('\n')).toContain('is a binary file');
  });

  it('--accept-rules takes the changed rules into the session, so the gh write goes on', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_LOCK', '1');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', rulesPath);
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toContain('rules-changed');
    const restore = stubTty(true);
    try {
      expect(await acceptPublicBoundaryRulesCommand({ cwd: repo })).toBe(0);
    } finally {
      restore();
    }
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toBeNull();
  });

  it('--accept-rules refuses to run without a terminal and leaves the snapshot as it was', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_LOCK', '1');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', rulesPath);
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    const snapshot = await publicBoundarySnapshotPath(repo, SESSION_ID);
    expect(snapshot).not.toBeNull();
    const before = sha256(snapshot as string);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const restore = stubTty(false);
    try {
      expect(await acceptPublicBoundaryRulesCommand({ cwd: repo })).toBe(2);
    } finally {
      restore();
    }
    expect(errors.join('\n')).toContain('runs only from a terminal');
    expect(sha256(snapshot as string)).toBe(before);
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toContain('rules-changed');
  });

  it('--accept-rules refuses when stdout is piped, even from a terminal, and leaves the snapshot as it was', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_LOCK', '1');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', rulesPath);
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    const snapshot = await publicBoundarySnapshotPath(repo, SESSION_ID);
    expect(snapshot).not.toBeNull();
    const before = sha256(snapshot as string);
    const restore = stubTty(true);
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    try {
      expect(await acceptPublicBoundaryRulesCommand({ cwd: repo })).toBe(2);
    } finally {
      restore();
    }
    expect(sha256(snapshot as string)).toBe(before);
    expect(reasonOf(bash('gh pr comment 5 --body "Projekt-Tajny"'))).toContain('rules-changed');
  });

  it('--accept-rules refuses a session whose external rules file the environment does not name, and writes nothing', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_LOCK', '1');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', rulesPath);
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    startSession();
    writeRules({ orgMarkers: [] });
    const snapshot = await publicBoundarySnapshotPath(repo, SESSION_ID);
    expect(snapshot).not.toBeNull();
    const before = sha256(snapshot as string);
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', '');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const restore = stubTty(true);
    try {
      expect(await acceptPublicBoundaryRulesCommand({ cwd: repo })).toBe(2);
    } finally {
      restore();
    }
    expect(errors.join('\n')).toContain('OMC_PUBLIC_BOUNDARY_CONFIG');
    expect(sha256(snapshot as string)).toBe(before);
  });
});

describe('public boundary lock: a linked worktree of the repository', () => {
  it('finds from the worktree the snapshot that SessionStart wrote in the primary checkout', async () => {
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_LOCK', '1');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY_CONFIG', rulesPath);
    writeRules({ orgMarkers: ['Projekt-Tajny'] });
    const primary = join(tmp, 'repo-primary');
    mkdirSync(primary, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: primary });
    writeFileSync(join(primary, 'notes.md'), 'clean\n');
    execFileSync('git', ['add', 'notes.md'], { cwd: primary });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base'], { cwd: primary });
    const linked = join(tmp, 'repo-linked');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked-session', linked], { cwd: primary });

    await snapshotPublicBoundaryRules({ directory: primary, sessionId: SESSION_ID, configPath: join(configDir, '.omc-config.json') });
    const fromPrimary = await publicBoundarySnapshotPath(primary, SESSION_ID);
    const fromLinked = await publicBoundarySnapshotPath(linked, SESSION_ID);
    expect(fromLinked).toBe(fromPrimary);
    expect(existsSync(fromLinked as string)).toBe(true);
    expect(
      publicBoundaryLockDenial({
        toolName: 'Bash',
        toolInput: { command: 'gh pr comment 5 --body hello' },
        data: {},
        cwd: linked,
        configPath: join(configDir, '.omc-config.json'),
        env: { OMC_PUBLIC_BOUNDARY_LOCK: '1', OMC_PUBLIC_BOUNDARY_CONFIG: rulesPath },
        snapshotPath: fromLinked,
      }),
    ).toBeNull();
  });
});
