import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// Unchanged-file read placeholder (OMC_READ_DEDUP=1). Each case runs the real hook scripts in a sandbox:
// PostToolUse (post-tool-rules-injector.mjs) records a Read, PreToolUse (pre-tool-enforcer.mjs) refuses a repeat,
// SessionStart (session-start.mjs) forgets the session's records after compact, clear, resume or fork.

const REPO_ROOT = process.cwd();
const PRE_TOOL = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const POST_TOOL = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');

const SESSION = 'read-dedup-session';
const REASON = 'unchanged since your last Read';
const ON = { OMC_READ_DEDUP: '1' };
const OFF = { OMC_READ_DEDUP: '' };

interface HookOutput {
  continue?: boolean;
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string };
}
interface Call {
  input?: Record<string, unknown>;
  agent?: string;
  env?: Record<string, string>;
}

let base: string;
let proj: string;
let home: string;
let stateRoot: string;

function hostEnv(extra: Record<string, string>): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('OMC_')),
  );
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_STATE_DIR: stateRoot,
    CLAUDE_PLUGIN_ROOT: '',
    OMC_QUIET: '',
    ...extra,
  };
}

function run(script: string, payload: Record<string, unknown>, env: Record<string, string>): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [script], {
    cwd: proj,
    input: JSON.stringify({ session_id: SESSION, cwd: proj, ...payload }),
    encoding: 'utf-8',
    timeout: 30_000,
    env: hostEnv(env),
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

function parse(stdout: string): HookOutput {
  return JSON.parse(stdout.trim()) as HookOutput;
}

function readPost(file: string, call: Call = {}): HookOutput {
  const { stdout } = run(POST_TOOL, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: join(proj, file), ...call.input },
    tool_response: { type: 'text' },
    tool_use_id: 'toolu_read',
    ...(call.agent ? { agent_id: call.agent } : {}),
  }, call.env ?? ON);
  return parse(stdout);
}

function changePost(tool: string, file: string): void {
  run(POST_TOOL, {
    hook_event_name: 'PostToolUse',
    tool_name: tool,
    tool_input: { file_path: join(proj, file), old_string: 'a', new_string: 'b' },
    tool_response: {},
    tool_use_id: 'toolu_edit',
  }, ON);
}

function readPre(file: string, call: Call = {}): HookOutput {
  const { stdout } = run(PRE_TOOL, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: join(proj, file), ...call.input },
    tool_use_id: 'toolu_read',
    ...(call.agent ? { agent_id: call.agent } : {}),
  }, call.env ?? ON);
  return parse(stdout);
}

const denied = (out: HookOutput): boolean => out.hookSpecificOutput?.permissionDecision === 'deny';

// Every file the switch could have written under the sandbox.
function dedupFiles(dir: string = base): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (!entry.isDirectory()) return [];
    return entry.name === 'read-dedup' ? readdirSync(path).map((name) => join(path, name)) : dedupFiles(path);
  });
}

function seedUpdateCache(): void {
  mkdirSync(join(home, '.claude', '.omc'), { recursive: true });
  writeFileSync(join(home, '.claude', '.omc', 'update-check.json'), JSON.stringify({
    timestamp: Date.now(), latestVersion: '0.0.0', updateAvailable: false, source: 'npm',
    claudeCodeLatestVersion: '0.0.0', claudeCodeCheckedAt: Date.now(),
  }));
}

function runSessionStart(source: string): void {
  run(SESSION_START, { hook_event_name: 'SessionStart', source, model: 'claude-opus-4-7' }, {
    ...ON,
    OMC_HOOK_BACKGROUND_CHILD: '1',
    OMC_NOTIFY: '0',
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-read-dedup-')));
  proj = join(base, 'proj');
  home = join(base, 'home');
  stateRoot = join(base, 'state');
  mkdirSync(proj, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: proj });
  writeFileSync(join(proj, 'a.txt'), 'first line\nsecond line\n');
  writeFileSync(join(proj, 'c.txt'), 'other file\n');
  writeFileSync(join(proj, 'empty.txt'), '');
  writeFileSync(join(proj, 'big.txt'), `${'x'.repeat(49_999)}\n`);
  writeFileSync(join(proj, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('read-dedup: unchanged-file read placeholder (OMC_READ_DEDUP=1)', () => {
  it('refuses a repeated full read once, and lets the identical repeat through', () => {
    readPost('a.txt');
    const first = readPre('a.txt');
    expect(denied(first)).toBe(true);
    expect(first.hookSpecificOutput?.permissionDecisionReason).toContain(REASON);
    expect(denied(readPre('a.txt'))).toBe(false);

    readPost('a.txt');
    expect(denied(readPre('a.txt'))).toBe(true);
  });

  // Each case refuses once first (the control), then records the file again so the next Read is not the identical repeat of a refusal.
  it('lets a read through once the file changes size or mtime', () => {
    readPost('a.txt');
    expect(denied(readPre('a.txt'))).toBe(true);
    readPost('a.txt');
    writeFileSync(join(proj, 'a.txt'), 'changed content, longer than before\n');
    expect(denied(readPre('a.txt'))).toBe(false);

    readPost('c.txt');
    expect(denied(readPre('c.txt'))).toBe(true);
    readPost('c.txt');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(proj, 'c.txt'), later, later);
    expect(denied(readPre('c.txt'))).toBe(false);
  });

  it.each(['Edit', 'Write', 'MultiEdit'])('forgets the file after %s', (tool) => {
    readPost('a.txt');
    expect(denied(readPre('a.txt'))).toBe(true);
    readPost('a.txt');
    changePost(tool, 'a.txt');
    expect(denied(readPre('a.txt'))).toBe(false);
  });

  it('refuses the same targeted range once, and another range passes', () => {
    readPost('a.txt', { input: { offset: 1, limit: 1 } });
    expect(denied(readPre('a.txt', { input: { offset: 1, limit: 1 } }))).toBe(true);
    expect(denied(readPre('a.txt', { input: { offset: 2, limit: 1 } }))).toBe(false);
  });

  it('refuses a targeted read after a full read, and the identical repeat goes through', () => {
    readPost('a.txt');
    expect(denied(readPre('a.txt', { input: { offset: 1, limit: 1 } }))).toBe(true);
    expect(denied(readPre('a.txt', { input: { offset: 1, limit: 1 } }))).toBe(false);
  });

  it('keeps the records of each agent apart', () => {
    readPost('a.txt', { agent: 'sub-1' });
    expect(denied(readPre('a.txt'))).toBe(false);
    expect(denied(readPre('a.txt', { agent: 'sub-1' }))).toBe(true);
  });

  it('keeps a full read of a file over the budget only when allow_large is set', () => {
    readPost('big.txt');
    expect(denied(readPre('big.txt'))).toBe(false);

    readPost('big.txt', { input: { allow_large: true } });
    expect(readPre('big.txt').hookSpecificOutput?.permissionDecisionReason).toContain(REASON);
  });

  it('never refuses an empty file, an image, or a path in context.readDedup.allowPaths', () => {
    for (const file of ['empty.txt', 'pic.png']) {
      readPost(file);
      expect(denied(readPre(file))).toBe(false);
    }
    readPost('a.txt');
    expect(denied(readPre('a.txt'))).toBe(true);
    mkdirSync(join(proj, '.omc'), { recursive: true });
    writeFileSync(join(proj, '.omc', 'config.json'), JSON.stringify({ context: { readDedup: { allowPaths: ['a.txt'] } } }));
    readPost('a.txt');
    expect(denied(readPre('a.txt'))).toBe(false);
  });

  it('keeps no state and never refuses while the switch is unset', () => {
    readPost('a.txt', { env: OFF });
    expect(denied(readPre('a.txt', { env: OFF }))).toBe(false);
    expect(dedupFiles()).toEqual([]);
  });

  // No refusal happens before SessionStart: the record of the file is what the next Read is checked against.
  it.each(['compact', 'clear', 'resume', 'fork'])('forgets every file of the session on SessionStart source %s', (source) => {
    seedUpdateCache();
    readPost('a.txt');
    runSessionStart(source);
    expect(dedupFiles()).toEqual([]);
    expect(denied(readPre('a.txt'))).toBe(false);
  }, 90_000);

  it('keeps the records through a SessionStart from startup', () => {
    seedUpdateCache();
    readPost('a.txt');
    runSessionStart('startup');
    expect(dedupFiles()).not.toEqual([]);
    expect(denied(readPre('a.txt'))).toBe(true);
  }, 90_000);
});
