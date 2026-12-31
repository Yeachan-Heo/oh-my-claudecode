import { execFileSync, spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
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
const READ_DEDUP_MODULE = join(REPO_ROOT, 'scripts', 'lib', 'read-dedup.mjs');
const STATE_ROOT_HOOK = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');

// The canonical session state file of one read-dedup agent, resolved through the same hook adapter the module uses.
async function dedupPath(directory: string, sessionId: string, agent = 'main'): Promise<string> {
  const { resolveSessionStatePathsForHook } = (await import(pathToFileURL(STATE_ROOT_HOOK).href)) as {
    resolveSessionStatePathsForHook: (
      dir: string,
      stateName: string,
      sid: string,
      options?: { fileName?: string },
    ) => Promise<{ writePath: string }>;
  };
  return (await resolveSessionStatePathsForHook(directory, 'read-dedup', sessionId, {
    fileName: `read-dedup-${agent}.json`,
  })).writePath;
}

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
  session?: string;
  dir?: string;
  // The transcript of the call: its last assistant message id names the model response, which the denial counter counts once.
  transcript?: string;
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

function run(script: string, payload: Record<string, unknown>, env: Record<string, string>, cwd: string = proj): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [script], {
    cwd,
    input: JSON.stringify({ session_id: SESSION, cwd, ...payload }),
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
    tool_input: { file_path: join(call.dir ?? proj, file), ...call.input },
    tool_response: { type: 'text' },
    tool_use_id: 'toolu_read',
    session_id: call.session ?? SESSION,
    ...(call.agent ? { agent_id: call.agent } : {}),
  }, call.env ?? ON, call.dir ?? proj);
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
    tool_input: { file_path: join(call.dir ?? proj, file), ...call.input },
    tool_use_id: 'toolu_read',
    session_id: call.session ?? SESSION,
    ...(call.agent ? { agent_id: call.agent } : {}),
    ...(call.transcript ? { transcript_path: call.transcript } : {}),
  }, call.env ?? ON, call.dir ?? proj);
  return parse(stdout);
}

const denied = (out: HookOutput): boolean => out.hookSpecificOutput?.permissionDecision === 'deny';

// A read-dedup state file of an agent: <omc root>/state/sessions/<session>/read-dedup-<agent>.json, or the legacy <omc root>/state/read-dedup-<agent>.json.
const READ_DEDUP_FILE = /[\\/]state[\\/](?:sessions[\\/][^\\/]+[\\/])?read-dedup-[^\\/]*\.json$/;

function filesUnder(dir: string, match: (path: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path, match);
    return match(path) ? [path] : [];
  });
}

// Every read-dedup state file the switch could have written under the sandbox. The README record of a session
// (directory-readme/<session>.json) is not one, even when the session id starts with read-dedup-.
function dedupFiles(dir: string = base): string[] {
  return filesUnder(dir, (path) => READ_DEDUP_FILE.test(path));
}

function seedUpdateCache(): void {
  mkdirSync(join(home, '.claude', '.omc'), { recursive: true });
  writeFileSync(join(home, '.claude', '.omc', 'update-check.json'), JSON.stringify({
    timestamp: Date.now(), latestVersion: '0.0.0', updateAvailable: false, source: 'npm',
    claudeCodeLatestVersion: '0.0.0', claudeCodeCheckedAt: Date.now(),
  }));
}

function runSessionStart(source: string, cwd: string = proj): void {
  run(SESSION_START, { hook_event_name: 'SessionStart', source, model: 'claude-opus-4-7' }, {
    ...ON,
    OMC_HOOK_BACKGROUND_CHILD: '1',
    OMC_NOTIFY: '0',
  }, cwd);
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

  // After a full read every targeted read is refused once, so the refusal must not advise another range: that range is refused too.
  it('after a full read, the refusal of a targeted read advises the identical repeat only', () => {
    readPost('a.txt');
    const reason = readPre('a.txt', { input: { offset: 1, limit: 1 } }).hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(reason).toContain('repeat the identical call right away');
    expect(reason).not.toContain('different offset and limit');
  });

  // With the denial counter on, the refusal keeps its own advice: the identical repeat is the way out, so no do-not-repeat sentence is added.
  it('adds no do-not-repeat sentence to the refusal when the denial counter is on', () => {
    const env = { ...ON, OMC_JEV_DENIAL_COUNTER: '1' };
    readPost('a.txt', { env });
    const reason = readPre('a.txt', { env }).hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(reason).toContain(REASON);
    // The counter ran: its own sentence is in the reason, so the check above is not a pass on a missing counter.
    expect(reason).toContain('Action NOT performed');
    expect(reason).not.toContain('Do not repeat the same call');
  });

  // The counter escalates a repeated refusal of this guard. Its reminder and block texts must not tell the model to stop repeating the call,
  // since the identical repeat is the way out of this refusal.
  it('keeps the counter escalation of a read-dedup refusal from saying to stop repeating the call', () => {
    const env = { ...ON, OMC_JEV_DENIAL_COUNTER: '1', OMC_JEV_DENIAL_K: '1' };
    const reasons: string[] = [];
    // Each refusal is a separate model response (its own transcript message id): repeats within one response do not move the counter.
    for (let i = 0; i < 3; i += 1) {
      const transcript = join(base, `transcript-${i}.jsonl`);
      writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: `msg_${i}` } })}\n`);
      readPost('a.txt', { env, transcript });
      reasons.push(readPre('a.txt', { env, transcript }).hookSpecificOutput?.permissionDecisionReason ?? '');
    }
    expect(reasons[0]).toContain('[DENIAL COUNTER] ');
    expect(reasons[2]).toContain('[DENIAL COUNTER: BLOCK]');
    for (const reason of reasons) {
      expect(reason).not.toContain('Do not repeat the same call');
      expect(reason).not.toContain('further repeats of the same call change nothing');
    }
  });

  it('keeps the records of each agent apart', () => {
    readPost('a.txt', { agent: 'sub-1' });
    expect(denied(readPre('a.txt'))).toBe(false);
    expect(denied(readPre('a.txt', { agent: 'sub-1' }))).toBe(true);
  });

  // The Read tool has no allow_large parameter: a call that sets one is read like any other, so a file over the budget is not held after it.
  // The read-budget preflight may still refuse this file (it warns, then denies, a full read of an oversized file): the check is that dedup does not hold it.
  it('does not hold a full read of a file over the budget, whatever the call says about allow_large', () => {
    readPost('big.txt');
    expect(readPre('big.txt').hookSpecificOutput?.permissionDecisionReason ?? '').not.toContain(REASON);

    readPost('big.txt', { input: { allow_large: true } });
    expect(readPre('big.txt').hookSpecificOutput?.permissionDecisionReason ?? '').not.toContain(REASON);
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

  // After a compaction the README files the directory injector put into the context are gone: the main session's README record is emptied.
  it('leaves the README record of the main session empty on SessionStart source compact', () => {
    seedUpdateCache();
    runSessionStart('compact');
    const records = filesUnder(base, (path) => path.endsWith(join('directory-readme', `${SESSION}.json`)));
    expect(records).toHaveLength(1);
    expect(JSON.parse(readFileSync(records[0]!, 'utf8'))).toMatchObject({ injectedPaths: [] });
  }, 90_000);

  // The records belong to one session: another session's first Read of the same file is not refused.
  it('keeps the records of one session apart from another session', () => {
    readPost('a.txt');
    expect(denied(readPre('a.txt', { session: 'other-session' }))).toBe(false);
    expect(denied(readPre('a.txt'))).toBe(true);
  });

  // A session outside a repository writes its records under the root the hooks resolve for that directory: SessionStart clears that root.
  it('forgets the records of a session outside a repository on SessionStart source compact', () => {
    const notes = join(base, 'notes');
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, 'a.txt'), 'first line\n');
    seedUpdateCache();
    readPost('a.txt', { dir: notes });
    expect(dedupFiles()).not.toEqual([]);

    runSessionStart('compact', notes);
    expect(dedupFiles()).toEqual([]);
    expect(denied(readPre('a.txt', { dir: notes }))).toBe(false);
  }, 90_000);

  // A state file that no session has touched for a month is removed when a new session creates its file; a recent file is kept. The stale
  // file is older than the window by a day, so the test does not sit on the cutoff. The file keeps at most 500 records.
  it('resolves read-dedup state through the canonical session path helper and rejects an invalid session id', async () => {
    const { recordReadDedup } = (await import(pathToFileURL(READ_DEDUP_MODULE).href)) as {
      recordReadDedup: (args: Record<string, unknown>) => Promise<void>;
    };
    await recordReadDedup({ directory: proj, sessionId: 'canon-session', toolName: 'Read', toolInput: {}, filePath: join(proj, 'a.txt'), env: ON });
    const path = await dedupPath(proj, 'canon-session');
    expect(path).toContain(join('state', 'sessions', 'canon-session', 'read-dedup-main.json'));
    expect(existsSync(path)).toBe(true);

    await recordReadDedup({ directory: proj, sessionId: '../escape', toolName: 'Read', toolInput: {}, filePath: join(proj, 'a.txt'), env: ON });
    expect(dedupFiles(proj)).toHaveLength(1);
  });

  it('removes the state files of long-gone sessions when a new session records a read', async () => {
    const { recordReadDedup } = (await import(pathToFileURL(READ_DEDUP_MODULE).href)) as {
      recordReadDedup: (args: Record<string, unknown>) => Promise<void>;
    };
    const stale = await dedupPath(proj, 'old-session');
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, '{}');
    const monthAgo = new Date(Date.now() - 31 * 24 * 3600 * 1000);
    utimesSync(stale, monthAgo, monthAgo);
    const recent = await dedupPath(proj, 'recent-session');
    mkdirSync(dirname(recent), { recursive: true });
    writeFileSync(recent, '{}');

    await recordReadDedup({ directory: proj, sessionId: 'new-session', toolName: 'Read', toolInput: {}, filePath: join(proj, 'a.txt'), env: ON });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(await dedupPath(proj, 'new-session'))).toBe(true);
  });

  it('keeps at most 500 records in one state file, dropping the oldest', async () => {
    const { recordReadDedup } = (await import(pathToFileURL(READ_DEDUP_MODULE).href)) as {
      recordReadDedup: (args: Record<string, unknown>) => Promise<void>;
    };
    const files = Array.from({ length: 501 }, (_, i) => {
      const path = join(proj, `many-${i}.txt`);
      writeFileSync(path, `${i}\n`);
      return path;
    });
    for (const path of files) {
      await recordReadDedup({ directory: proj, sessionId: 'cap-session', toolName: 'Read', toolInput: {}, filePath: path, env: ON });
    }

    const keys = Object.keys(JSON.parse(readFileSync(await dedupPath(proj, 'cap-session'), 'utf8')) as object);
    expect(keys).toHaveLength(500);
    expect(keys).not.toContain(realpathSync(files[0]!));
    expect(keys).toContain(realpathSync(files[500]!));
  }, 60_000);

  // Several hook processes record reads of one session at the same time: each read must stay in the state file. Without a lock the
  // last writer of each round overwrites the records of the others.
  it('keeps every record when several writers record reads of one session at once', async () => {
    const writer = join(base, 'writer.mjs');
    writeFileSync(writer, `import { pathToFileURL } from 'node:url';\nconst { recordReadDedup } = await import(pathToFileURL(${JSON.stringify(READ_DEDUP_MODULE)}).href);\nfor (const filePath of JSON.parse(process.argv[2])) {\n  await recordReadDedup({ directory: ${JSON.stringify(proj)}, sessionId: 'race-session', toolName: 'Read', toolInput: {}, filePath, env: { OMC_READ_DEDUP: '1' } });\n}\n`);
    const writers = 8;
    const perWriter = 25;
    const lists = Array.from({ length: writers }, (_, w) => Array.from({ length: perWriter }, (_, i) => {
      const path = join(proj, `race-${w}-${i}.txt`);
      writeFileSync(path, `${w}:${i}\n`);
      return realpathSync(path);
    }));
    await Promise.all(lists.map((list) => new Promise<void>((resolveDone, reject) => {
      const child = spawn(process.execPath, [writer, JSON.stringify(list)], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolveDone() : reject(new Error(`writer exited ${code}`))));
    })));

    const keys = Object.keys(JSON.parse(readFileSync(await dedupPath(proj, 'race-session'), 'utf8')) as object);
    expect(keys).toHaveLength(writers * perWriter);
  }, 90_000);

  it('keeps the records through a SessionStart from startup', () => {
    seedUpdateCache();
    readPost('a.txt');
    runSessionStart('startup');
    expect(dedupFiles()).not.toEqual([]);
    expect(denied(readPre('a.txt'))).toBe(true);
  }, 90_000);
});
