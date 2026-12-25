import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TempEntry } from '../../scripts/lib/temp-tracker.mjs';
import {
  classifyTempFile,
  deleteDeepCandidates,
  forgetTempPath,
  markTempRewrite,
  readTempTracked,
  recordTempFile,
  sweepTempCleanup,
  TEMP_CLEANUP_LOG,
  TEMP_CLEANUP_MAX_PER_RUN,
  tempCleanupMode,
  trackTempFile,
  writeTempTracked,
} from '../../scripts/lib/temp-tracker.mjs';
import { runForegroundSessionEndCleanup } from '../hooks/session-end/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('tracking state is written under the session lock', () => {
  it('forgetTempPath keeps the row while another process holds the lock of the session file', async () => {
    const file = makeFile('test_locked_forget.py');
    expect(trackTempFile({ stateDir, sessionId: 'lockF', filePath: file })).toBe(true);
    const release = await holdLockInOtherProcess(sessionFile('lockF'));
    try {
      expect(forgetTempPath({ stateDir, filePath: file })).toBe(0);
      expect(entriesOf('lockF').map((entry) => entry.path)).toEqual([realpathSync(file)]);
    } finally {
      release();
    }
  }, 30000);

  it('sweepTempCleanup deletes no due file while another process holds the lock of its session file', async () => {
    const file = makeFile('test_locked_sweep.py');
    const now = new Date().toISOString();
    writeTempTrackedRows('lockS', [{ path: realpathSync(file), inode: statSync(file).ino, size: 1, category: 'test', trackedAt: now, sessionId: 'lockS' }], now);
    const release = await holdLockInOtherProcess(sessionFile('lockS'));
    try {
      const result = sweepTempCleanup({ stateDir, endingSessionId: 'another-session' });
      expect(result.deleted).toEqual([]);
      expect(existsSync(file)).toBe(true);
    } finally {
      release();
    }
  }, 30000);

  it('trackTempFile writes no row while another process holds the lock of its session file', async () => {
    const file = makeFile('test_locked_track.py');
    mkdirSync(join(stateDir, 'sessions', 'lockT'), { recursive: true });
    const release = await holdLockInOtherProcess(sessionFile('lockT'));
    try {
      expect(trackTempFile({ stateDir, sessionId: 'lockT', filePath: file })).toBe(false);
      expect(recordTempFile({ stateDir, sessionId: 'lockT', filePath: file })).toEqual({ ok: false, rule: 'locked' });
      expect(entriesOf('lockT')).toEqual([]);
    } finally {
      release();
    }
  }, 30000);

  it('deleteDeepCandidates keeps a large file and its row while another process holds the lock of its session file', async () => {
    const file = makeFile('test_locked_deep.py');
    truncateSync(file, 500 * 1024 * 1024 + 1);
    expect(trackTempFile({ stateDir, sessionId: 'lockD', filePath: file })).toBe(true);
    const path = realpathSync(file);
    const release = await holdLockInOtherProcess(sessionFile('lockD'));
    try {
      expect(deleteDeepCandidates({ stateDir, dirs: [], files: [path] })).toEqual([]);
      expect(existsSync(file)).toBe(true);
      expect(entriesOf('lockD').map((entry) => entry.path)).toEqual([path]);
      expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toContain('lock: held');
    } finally {
      release();
    }
  }, 30000);

  it('markTempRewrite puts no mark on the row while another process holds the lock of its session file', async () => {
    const file = makeFile('test_locked_mark.py');
    expect(trackTempFile({ stateDir, sessionId: 'lockM', filePath: file })).toBe(true);
    const release = await holdLockInOtherProcess(sessionFile('lockM'));
    try {
      markTempRewrite({ stateDir, sessionId: 'lockM', toolName: 'Edit', toolInput: { file_path: file }, toolUseId: 'u1' });
      expect(entriesOf('lockM').map((entry) => entry.rewriteTag)).toEqual([undefined]);
    } finally {
      release();
    }
  }, 30000);
});

describe('markTempRewrite on a file that left the tracked scope', () => {
  it('clears the mark of the row instead of throwing once the folder of the file holds a git repository', () => {
    const file = makeFile('test_left_scope.py');
    expect(trackTempFile({ stateDir, sessionId: 'scope', filePath: file })).toBe(true);
    markTempRewrite({ stateDir, sessionId: 'scope', toolName: 'Edit', toolInput: { file_path: file }, toolUseId: 'u1' });
    expect(entriesOf('scope').map((entry) => entry.rewriteTag)).toEqual(['u1']);
    initProject(join(root, 'work'));

    markTempRewrite({ stateDir, sessionId: 'scope', toolName: 'Edit', toolInput: { file_path: file }, toolUseId: 'u2' });

    expect(entriesOf('scope').map((entry) => entry.rewriteTag)).toEqual([undefined]);
  });
});

/** Writes the session file of `sessionId` with the given rows and an ended mark, as a previous session end would. */
function writeTempTrackedRows(sessionId: string, entries: TempEntry[], endedAt: string): void {
  writeTempTracked(sessionFile(sessionId), { endedAt, entries });
}

let root: string;
let stateDir: string;

function makeFile(name: string, dir = join(root, 'work')): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, 'x');
  return file;
}

// A git project, so the state root resolves to <project>/.omc the same way in the hooks and in the TypeScript code.
function initProject(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
}

function sessionFile(sessionId: string): string {
  return join(stateDir, 'sessions', sessionId, 'temp-tracked.json');
}

function entriesOf(sessionId: string): TempEntry[] {
  return existsSync(sessionFile(sessionId)) ? readTempTracked(sessionFile(sessionId)).entries : [];
}

const ATOMIC_WRITE = fileURLToPath(new URL('../../scripts/lib/atomic-write.mjs', import.meta.url));

/** Holds the state lock of `file` in a child process until the returned function is called. */
async function holdLockInOtherProcess(file: string): Promise<() => void> {
  const dir = mkdtempSync(join(root, 'holder-'));
  const script = join(dir, 'hold-lock.mjs');
  const ready = join(dir, 'ready');
  const release = join(dir, 'release');
  writeFileSync(script, [
    "import { existsSync, writeFileSync } from 'node:fs';",
    `import { withStateFileLockSync } from ${JSON.stringify(pathToFileURL(ATOMIC_WRITE).href)};`,
    `withStateFileLockSync(${JSON.stringify(file)}, () => {`,
    `  writeFileSync(${JSON.stringify(ready)}, 'held');`,
    '  const pause = new Int32Array(new SharedArrayBuffer(4));',
    `  const until = Date.now() + 20000;`,
    `  while (!existsSync(${JSON.stringify(release)}) && Date.now() < until) Atomics.wait(pause, 0, 0, 25);`,
    '});',
  ].join('\n'));
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  while (!existsSync(ready)) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error('the lock holder did not start');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return () => {
    writeFileSync(release, '');
    child.kill();
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-temp-tracker-'));
  stateDir = join(root, 'state');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('classifyTempFile', () => {
  it('names test_ and .test. files as test, and tmp_, .tmp and scratch_ files as temp', () => {
    expect(classifyTempFile(makeFile('test_a.py'))?.category).toBe('test');
    expect(classifyTempFile(makeFile('b.test.ts'))?.category).toBe('test');
    expect(classifyTempFile(makeFile('tmp_c.txt'))?.category).toBe('temp');
    expect(classifyTempFile(makeFile('d.tmp'))?.category).toBe('temp');
    expect(classifyTempFile(makeFile('scratch_e.md'))?.category).toBe('temp');
  });

  it('rejects other names, symlinks, claude-* trees, scratchpad paths and paths outside the temp root', () => {
    expect(classifyTempFile(makeFile('notes.md'))).toBeNull();

    const target = makeFile('test_target.py');
    const link = join(root, 'work', 'test_link.py');
    symlinkSync(target, link);
    expect(classifyTempFile(link)).toBeNull();

    expect(classifyTempFile(makeFile('test_c.py', join(root, 'claude-1000')))).toBeNull();

    const scratch = join(root, 'work', 'scratch-dir');
    const inScratch = makeFile('test_s.py', scratch);
    expect(classifyTempFile(inScratch, { scratchpadDir: scratch })).toBeNull();

    // The session scratchpad lives under a claude-* tree of the temp root, so the segment rule excludes it too.
    const scratchpad = makeFile('test_s.py', join(root, 'claude-1000', 'session', 'scratchpad'));
    expect(classifyTempFile(scratchpad, { tmpRoot: root })).toBeNull();

    // The alternative root exists and the file is real and outside it, so only the isInside rule refuses it.
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    const outside = makeFile('test_d.py');
    expect(classifyTempFile(outside, { tmpRoot: elsewhere })).toBeNull();
    // Control: the same file is tracked when its real parent is the temp root.
    expect(classifyTempFile(outside, { tmpRoot: join(root, 'work') })?.category).toBe('test');
  });

  it('refuses a test file that lies outside the temp root, and tracks the same file when the root is its parent', () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    const outside = makeFile('test_o.py', join(root, 'outside'));

    expect(classifyTempFile(outside, { tmpRoot: elsewhere })).toBeNull();
    expect(classifyTempFile(outside, { tmpRoot: root })?.category).toBe('test');
  });

  it('treats folders whose names start with two dots as inside, for the scope, scratchpad and .git checks', () => {
    // '..cache' is a folder name, not a parent step: only a relative path that is exactly '..' or starts with '../' leaves the folder.
    const dotted = makeFile('test_dotted.py', join(root, '..cache'));
    expect(classifyTempFile(dotted)?.category).toBe('test');

    const scratch = join(root, 'work', 'scratch-dir');
    const inDottedScratch = makeFile('test_ds.py', join(scratch, '..sub'));
    expect(classifyTempFile(inDottedScratch, { scratchpadDir: scratch })).toBeNull();

    const repo = join(root, '..repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(classifyTempFile(makeFile('test_r.py', join(repo, 'src')))).toBeNull();
  });

  it('rejects a file in the project directory under the temp root, and a file below a .git directory', () => {
    const projectDir = join(root, 'proj');
    const inProject = makeFile('test_p.py', join(projectDir, 'src'));
    expect(classifyTempFile(inProject, { tmpRoot: root, projectDir })).toBeNull();
    // Control: the same file without projectDir is tracked, so the rejection above is the projectDir rule's doing.
    expect(classifyTempFile(inProject, { tmpRoot: root })?.category).toBe('test');

    mkdirSync(join(root, 'repo', '.git'), { recursive: true });
    expect(classifyTempFile(makeFile('test_g.py', join(root, 'repo', 'src')), { tmpRoot: root })).toBeNull();
    // Control: a sibling directory without a .git entry is tracked.
    expect(classifyTempFile(makeFile('test_h.py', join(root, 'nogit', 'src')), { tmpRoot: root })?.category).toBe('test');
  });
});

describe('tracked files rewritten by tool calls (real PostToolUse hook)', () => {
  const POST_SCRIPT = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');
  const PRE_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
  const SID = 'sHook';
  let project: string;
  let hookStateDir: string;
  let work: string;

  beforeEach(() => {
    project = join(root, 'proj');
    initProject(project);
    hookStateDir = join(project, '.omc', 'state');
    work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    mkdirSync(join(root, 'home'), { recursive: true });
  });

  // One PostToolUse call of the hook, with tracking switched on.
  function hook(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown, toolUseId?: string): void {
    spawnSync(process.execPath, [POST_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: SID,
        cwd: project,
        tool_name: toolName,
        tool_input: toolInput,
        tool_response: toolResponse,
        tool_use_id: toolUseId,
      }),
      cwd: project,
      env: { ...process.env, HOME: join(root, 'home'), OMC_TEMP_CLEANUP: 'track' },
      encoding: 'utf8',
    });
  }

  function hookEntries(): TempEntry[] {
    const file = join(hookStateDir, 'sessions', SID, 'temp-tracked.json');
    return existsSync(file) ? readTempTracked(file).entries : [];
  }

  // One PreToolUse call of the hook, with tracking switched on.
  function pre(toolName: string, toolInput: Record<string, unknown>, toolUseId: string): void {
    spawnSync(process.execPath, [PRE_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: SID,
        cwd: project,
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: toolUseId,
      }),
      cwd: project,
      env: { ...process.env, HOME: join(root, 'home'), OMC_TEMP_CLEANUP: 'track' },
      encoding: 'utf8',
    });
  }

  // What Claude Code does to an Edit or a Write: the new content goes to a temp file in the same directory, which is renamed over the file.
  function toolRewrite(file: string, content: string): void {
    const tmp = `${file}.tmp-${Math.random().toString(36).slice(2)}`;
    writeFileSync(tmp, content);
    renameSync(tmp, file);
  }

  function endSession(): void {
    sweepTempCleanup({ stateDir: hookStateDir, endingSessionId: SID });
  }

  it('deletes a file that Write and Edit replaced by a temp file and a rename, once their PreToolUse marked the row', () => {
    const file = join(work, 'test_write.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' }, 'u0');
    expect(hookEntries().map((entry) => entry.path)).toEqual([realpathSync(file)]);

    pre('Write', { file_path: file }, 'u1');
    toolRewrite(file, 'second version, longer');
    hook('Write', { file_path: file }, { type: 'update' }, 'u1');

    pre('Edit', { file_path: file }, 'u2');
    toolRewrite(file, 'third version, longer still');
    hook('Edit', { file_path: file }, {}, 'u2');

    endSession();
    expect(existsSync(file)).toBe(false);
  });

  it('marks the row of a tracked file in the PreToolUse hook with the call id', () => {
    const file = join(work, 'test_pre.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' }, 'u0');
    pre('Edit', { file_path: file }, 'uPre');
    expect(hookEntries()[0].rewriteTag).toBe('uPre');
  });

  it('keeps a file another process put in place before the call, even when the call then rewrites it', () => {
    const file = join(work, 'test_foreign.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' }, 'u0');
    toolRewrite(file, 'a foreign file put in place before the call');

    pre('Edit', { file_path: file }, 'u3');
    toolRewrite(file, 'the edit');
    hook('Edit', { file_path: file }, {}, 'u3');

    endSession();
    expect(readFileSync(file, 'utf8')).toBe('the edit');
    expect(hookEntries()).toHaveLength(0);
  });

  it('uses a mark once: a second rewrite without a new PreToolUse mark is not followed', () => {
    const file = join(work, 'test_once.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' }, 'u0');

    pre('Write', { file_path: file }, 'u4');
    toolRewrite(file, 'first rewrite');
    hook('Write', { file_path: file }, { type: 'update' }, 'u4');

    toolRewrite(file, 'second rewrite, not marked');
    hook('Write', { file_path: file }, { type: 'update' }, 'u5');

    endSession();
    expect(existsSync(file)).toBe(true);
  });

  it('does not carry a mark of a failed call over to a later call', () => {
    const file = join(work, 'test_failed.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' }, 'u0');

    // The call u6 fails: its PreToolUse marks the row and it has no PostToolUse.
    pre('Edit', { file_path: file }, 'u6');
    toolRewrite(file, 'written by a later call');
    hook('Edit', { file_path: file }, {}, 'u7');

    endSession();
    expect(existsSync(file)).toBe(true);
  });

  it('tracks a mktemp file and keeps it through a Bash redirection into it', () => {
    const file = join(work, 'test_run.abcd');
    writeFileSync(file, '');
    hook('Bash', { command: 'mktemp /tmp/test_run.XXXX' }, { stdout: `${file}\n` });
    expect(hookEntries()).toHaveLength(1);

    writeFileSync(file, 'written by a redirection');
    hook('Bash', { command: `echo x > ${file}` }, { stdout: '' });

    // Without a birth time the size and mtime are the identity, so the rewritten file is kept (dropped from tracking), as the docs say.
    const hasBirthTime = lstatSync(file).birthtimeMs > 0;
    endSession();
    expect(existsSync(file)).toBe(!hasBirthTime);
  });

  it('drops a file that another file replaced at its path, and keeps the replacement', () => {
    const file = join(work, 'test_swap.py');
    writeFileSync(file, 'x');
    hook('Write', { file_path: file }, { type: 'create' });

    rmSync(file);
    writeFileSync(file, 'a foreign file of another size');
    hook('Edit', { file_path: file }, {});
    hook('Bash', { command: 'true' }, { stdout: '' });

    endSession();
    expect(readFileSync(file, 'utf8')).toBe('a foreign file of another size');
    expect(hookEntries()).toHaveLength(0);
  });

  it('does not add an untracked path on Edit or on a Write update', () => {
    const file = join(work, 'test_untracked.py');
    writeFileSync(file, 'x');
    hook('Edit', { file_path: file }, {});
    hook('Write', { file_path: file }, { type: 'update' });
    expect(hookEntries()).toHaveLength(0);
  });
});

describe('tempCleanupMode', () => {
  it('reads OMC_TEMP_CLEANUP and defaults to off for unset or unknown values', () => {
    expect(tempCleanupMode({})).toBe('off');
    expect(tempCleanupMode({ OMC_TEMP_CLEANUP: 'track' })).toBe('track');
    expect(tempCleanupMode({ OMC_TEMP_CLEANUP: 'clean' })).toBe('clean');
    expect(tempCleanupMode({ OMC_TEMP_CLEANUP: 'yes' })).toBe('off');
  });
});

describe('trackTempFile', () => {
  it('records one row per file in the session state, once', () => {
    const file = makeFile('test_a.py');

    expect(trackTempFile({ stateDir, sessionId: 'sA', filePath: file })).toBe(true);
    expect(trackTempFile({ stateDir, sessionId: 'sA', filePath: file })).toBe(false);

    const entries = entriesOf('sA');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: realpathSync(file), category: 'test', sessionId: 'sA' });
  });

  it('drops a tracked row without deleting the file when the file is replaced at the same path', () => {
    const file = makeFile('test_work.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    writeFileSync(file, 'SECOND VERSION THAT SHOULD SURVIVE');

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('SECOND VERSION THAT SHOULD SURVIVE');
    expect(entriesOf('sA')).toHaveLength(0);
  });

  it('takes the identity of a tracked path that is created again', () => {
    const file = makeFile('test_work.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    const content = 'SECOND VERSION THAT SHOULD BE DELETED';
    writeFileSync(file, content);

    expect(trackTempFile({ stateDir, sessionId: 'sA', filePath: file })).toBe(true);
    expect(entriesOf('sA')[0]).toMatchObject({ size: content.length });

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });
    expect(existsSync(file)).toBe(false);
  });

  it('drops a tracked row without deleting the file when the size stays the same and the mtime changes', () => {
    const file = makeFile('test_work.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    writeFileSync(file, 'y');
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(file, past, past);

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('y');
    expect(entriesOf('sA')).toHaveLength(0);
  });

  it('deletes a legacy row without mtimeMs when the size still matches', () => {
    const file = makeFile('test_legacy.py');
    const { ino, size } = lstatSync(file);
    const path = realpathSync(file);
    writeTempTracked(sessionFile('sA'), {
      endedAt: null,
      entries: [{ path, inode: ino, size, category: 'test', trackedAt: new Date().toISOString(), sessionId: 'sA' }],
    });

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([path]);
    expect(existsSync(file)).toBe(false);
  });

  it('refuses a session id that could escape the state directory', () => {
    expect(trackTempFile({ stateDir, sessionId: '../escape', filePath: makeFile('test_a.py') })).toBe(false);
    expect(existsSync(join(stateDir, 'escape'))).toBe(false);
  });
});

describe('sweepTempCleanup', () => {
  it('deletes a file tracked with a named category that its name does not give', () => {
    const file = makeFile('notes.md');
    const real = realpathSync(file);
    recordTempFile({ stateDir, sessionId: 'manual', filePath: file, category: 'temp', now: new Date(Date.now() - 8 * DAY_MS) });

    const result = sweepTempCleanup({ stateDir });

    expect(result.deleted).toEqual([real]);
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the row of a file in another temp folder, and deletes nothing', () => {
    const file = makeFile('test_other_root.py');
    const real = realpathSync(file);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    // The cleaner's temp folder does not hold the file, as with a TMPDIR set for the session only.
    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA', tmpRoot: join(tmpdir(), 'omc-other-temp-root') });

    expect(result.deleted).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(entriesOf('sA').map((entry) => entry.path)).toContain(real);
    expect(entriesOf('sA')[0]?.tmpRoot).toBe(realpathSync(tmpdir()));
  });

  it('deletes the test files of the ending session and logs the decision', () => {
    const file = makeFile('test_a.py');
    const real = realpathSync(file);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(file)).toBe(false);
    expect(result.deleted).toEqual([real]);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toMatch(/DELETED .*test_a\.py/);
    expect(entriesOf('sA')).toHaveLength(0);
  });

  it('removes the session tracking files once no row is left', () => {
    const first = makeFile('test_a.py');
    const second = makeFile('test_b.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: first });
    trackTempFile({ stateDir, sessionId: 'sA', filePath: second });
    expect(existsSync(`${sessionFile('sA')}.bak`)).toBe(true);

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(sessionFile('sA'))).toBe(false);
    expect(existsSync(`${sessionFile('sA')}.bak`)).toBe(false);
  });

  it('does not let another session delete the test files of a session that tracks a new file after it ended', () => {
    const kept = makeFile('tmp_kept.txt');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: kept, now: new Date(Date.now() - DAY_MS) });
    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });
    expect(readTempTracked(sessionFile('sA')).endedAt).not.toBeNull();

    // The same session id is live again (a resumed session) and tracks a new test file.
    const resumed = makeFile('test_resumed.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: resumed });
    sweepTempCleanup({ stateDir, endingSessionId: 'sB' });

    expect(existsSync(resumed)).toBe(true);
    expect(entriesOf('sA').map((entry) => entry.path)).toContain(realpathSync(resumed));
  });

  it('drops a row whose file is gone, without an error and without deleting anything', () => {
    const file = makeFile('test_gone.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    rmSync(file);

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([]);
    expect(entriesOf('sA')).toHaveLength(0);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toMatch(/DROPPED .*test_gone\.py missing/);
  });

  it('drops a row whose tracked file became a symlink or a directory, and leaves the target and the directory alone', () => {
    // The row is dropped as 'not a regular file' (lstat), so nothing behind the path is removed; the log pins that reason.
    const target = makeFile('test_target.py', join(root, 'user'));
    const linked = makeFile('test_linked.py');
    const replaced = makeFile('test_dir.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: linked });
    trackTempFile({ stateDir, sessionId: 'sA', filePath: replaced });
    rmSync(linked);
    symlinkSync(target, linked);
    rmSync(replaced);
    mkdirSync(replaced);

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([]);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(replaced)).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
    const log = readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8');
    expect(log).toMatch(/DROPPED .*test_linked\.py not a regular file/);
    expect(log).toMatch(/DROPPED .*test_dir\.py not a regular file/);
  });

  it('drops a row whose parent directory was swapped for a symlink, and keeps the file the symlink points to', () => {
    const project = join(root, 'work', 'proj');
    const file = makeFile('test_moved.py', project);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    const moved = join(root, 'user-proj');
    renameSync(project, moved);
    symlinkSync(moved, project);

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(result.deleted).toEqual([]);
    expect(existsSync(join(moved, 'test_moved.py'))).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toMatch(/DROPPED .*test_moved\.py path moved/);
  });

  it('drops a hand-written row whose file lies outside the temp root, and deletes nothing there', () => {
    // The state file is read back without a check, so a row can name any file. Only the scope rule can refuse this one.
    const tmpRoot = join(root, 'tmp-root');
    mkdirSync(tmpRoot, { recursive: true });
    const outside = makeFile('test_user.py', join(root, 'work'));
    const inside = makeFile('test_inside.py', tmpRoot);
    const row = (path: string): TempEntry => ({
      path: realpathSync(path),
      inode: lstatSync(path).ino,
      size: 1,
      category: 'test',
      trackedAt: new Date().toISOString(),
      sessionId: 'sA',
    });
    const insideReal = realpathSync(inside);
    writeTempTracked(sessionFile('sA'), { endedAt: null, entries: [row(outside), row(inside)] });

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA', tmpRoot });

    expect(existsSync(outside)).toBe(true);
    expect(result.deleted).toEqual([insideReal]);
    expect(entriesOf('sA')).toHaveLength(0);
  });

  it('keeps the test files of another session that is still running', () => {
    const file = makeFile('test_b.py');
    trackTempFile({ stateDir, sessionId: 'sB', filePath: file });

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(file)).toBe(true);
    expect(entriesOf('sB')).toHaveLength(1);
  });

  it('keeps a file whose inode differs from the tracked one and drops its row', () => {
    const file = makeFile('test_c.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    const tracked = readTempTracked(sessionFile('sA'));
    tracked.entries[0].inode = -1;
    writeTempTracked(sessionFile('sA'), tracked);

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(file)).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
  });

  it('drops a row whose file was removed before the sweep, without throwing', () => {
    const file = makeFile('test_gone.py');
    const real = realpathSync(file);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    rmSync(file);

    expect(() => sweepTempCleanup({ stateDir, endingSessionId: 'sA' })).not.toThrow();

    expect(entriesOf('sA')).toHaveLength(0);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toContain(`DROPPED ${real} missing`);
  });

  it('keeps the target of a tracked file that a symlink replaced, and drops the row', () => {
    const file = makeFile('test_link.py');
    const real = realpathSync(file);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    const outside = makeFile('keep.py', join(root, 'outside'));
    rmSync(file);
    symlinkSync(outside, file);

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(outside)).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toContain(`DROPPED ${real} not a regular file`);
  });

  it('keeps the file behind a tracked directory that a symlink replaced, and drops the row', () => {
    const dir = join(root, 'work', 'dir');
    const file = makeFile('test_moved.py', dir);
    const real = realpathSync(file);
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });
    renameSync(dir, join(root, 'work', 'dir-real'));
    symlinkSync(join(root, 'work', 'dir-real'), dir);

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });

    expect(existsSync(join(root, 'work', 'dir-real', 'test_moved.py'))).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toContain(`DROPPED ${real} path moved`);
  });

  it('deletes temp files older than eight days and keeps the ones tracked one day ago', () => {
    const old = makeFile('tmp_old.txt');
    const fresh = makeFile('tmp_new.txt');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: old, now: new Date(Date.now() - 8 * DAY_MS) });
    trackTempFile({ stateDir, sessionId: 'sA', filePath: fresh, now: new Date(Date.now() - DAY_MS) });

    sweepTempCleanup({ stateDir });

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(entriesOf('sA').map((e) => e.category)).toEqual(['temp']);
  });

  it('caps one run at the per-run limit and finishes the rest at the next session end', () => {
    const count = TEMP_CLEANUP_MAX_PER_RUN + 50;
    const files = Array.from({ length: count }, (_, i) => makeFile(`test_${i}.py`));
    for (const file of files) trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    sweepTempCleanup({ stateDir, endingSessionId: 'sA' });
    expect(files.filter((f) => existsSync(f))).toHaveLength(50);

    sweepTempCleanup({ stateDir, endingSessionId: 'sC' });
    expect(files.filter((f) => existsSync(f))).toHaveLength(0);
  });

  it('reports the candidates of a dry run and deletes nothing', () => {
    const file = makeFile('test_a.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    const result = sweepTempCleanup({ stateDir, endingSessionId: 'sA', dryRun: true });

    expect(result.candidates).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
    expect(entriesOf('sA')).toHaveLength(1);
  });
});

describe('markTempRewrite', () => {
  it('does not throw, marks no row and keeps the file when a tracked file no longer classifies as a temp file', () => {
    // A .git entry appears in the file's folder, so classifyTempFile refuses the file and dropReason takes its out-of-scope branch.
    // That branch needs the temp root the call passes; without it, realpathOr(undefined) throws a TypeError.
    const file = makeFile('tmp_rewrite.txt');
    trackTempFile({ stateDir, sessionId: 'sRewrite', filePath: file });
    expect(entriesOf('sRewrite')).toHaveLength(1);
    const before = lstatSync(file);
    mkdirSync(join(root, 'work', '.git'));

    expect(() =>
      markTempRewrite({ stateDir, sessionId: 'sRewrite', toolName: 'Edit', toolInput: { file_path: file }, toolUseId: 'uStale', tmpRoot: root }),
    ).not.toThrow();

    expect(entriesOf('sRewrite')).toHaveLength(1);
    expect(entriesOf('sRewrite')[0].rewriteTag).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe('x');
    expect(lstatSync(file).ino).toBe(before.ino);
  });
});

describe('forgetTempPath', () => {
  it('removes the row and keeps the file', () => {
    const file = makeFile('test_a.py');
    trackTempFile({ stateDir, sessionId: 'sA', filePath: file });

    expect(forgetTempPath({ stateDir, filePath: file })).toBe(1);

    expect(existsSync(file)).toBe(true);
    expect(entriesOf('sA')).toHaveLength(0);
  });
});

describe('readTempTracked', () => {
  it('restores the previous state from the .bak copy when the file is corrupt', () => {
    trackTempFile({ stateDir, sessionId: 'sA', filePath: makeFile('test_a.py') });
    trackTempFile({ stateDir, sessionId: 'sA', filePath: makeFile('test_b.py') });
    writeFileSync(sessionFile('sA'), '{ not json');

    expect(readTempTracked(sessionFile('sA')).entries).toHaveLength(1);
  });
});

describe('session end', () => {
  const saved: Record<string, string | undefined> = {
    OMC_TEMP_CLEANUP: process.env.OMC_TEMP_CLEANUP,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };

  beforeEach(() => {
    // The state anchor of a non-git project lives under HOME: keep it inside the temp root.
    process.env.HOME = root;
    process.env.USERPROFILE = root;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('deletes the ending session test file with the clean switch', async () => {
    const project = join(root, 'project');
    initProject(project);
    const projectState = join(project, '.omc', 'state');
    const file = makeFile('test_end.py');
    trackTempFile({ stateDir: projectState, sessionId: 'sEnd', filePath: file });

    process.env.OMC_TEMP_CLEANUP = 'clean';
    const outcome = await runForegroundSessionEndCleanup(project, 'sEnd', false);

    expect(existsSync(file)).toBe(false);
    expect(outcome).toHaveProperty('tempCleanup');
  });

  it('deleteDeepCandidates keeps a large file and its row while another process holds the lock of its session file', async () => {
    const stateDirOfFile = stateDir;
    const file = makeFile('test_locked_deep.py');
    truncateSync(file, 500 * 1024 * 1024 + 1);
    expect(trackTempFile({ stateDir: stateDirOfFile, sessionId: 'lockD', filePath: file })).toBe(true);
    const path = realpathSync(file);
    const release = await holdLockInOtherProcess(sessionFile('lockD'));
    try {
      expect(deleteDeepCandidates({ stateDir: stateDirOfFile, dirs: [], files: [path] })).toEqual([]);
      expect(existsSync(file)).toBe(true);
      expect(entriesOf('lockD').map((entry) => entry.path)).toEqual([path]);
      expect(readFileSync(join(stateDirOfFile, TEMP_CLEANUP_LOG), 'utf8')).toContain('lock: held');
    } finally {
      release();
    }
  }, 30000);

  it('neither tracks nor deletes a test file outside the temp directory', async () => {
    const project = join(root, 'project-outside');
    initProject(project);
    // os.tmpdir() reads TMPDIR (POSIX) or TEMP and TMP (Windows) on each call: the session's temp root is `tmp`, and the file lies beside it, not under it.
    const tmp = join(root, 'tmp');
    mkdirSync(tmp);
    process.env.TMPDIR = tmp;
    process.env.TMP = tmp;
    process.env.TEMP = tmp;
    const inside = makeFile('test_in.py', join(tmp, 'work'));
    const outside = makeFile('test_out.py', join(root, 'home-user'));
    const projectState = join(project, '.omc', 'state');
    // Control: the same kind of file under the temp directory is tracked, so the refusal below comes from the root check.
    expect(trackTempFile({ stateDir: projectState, sessionId: 'sOut', filePath: inside })).toBe(true);
    expect(trackTempFile({ stateDir: projectState, sessionId: 'sOut', filePath: outside })).toBe(false);

    process.env.OMC_TEMP_CLEANUP = 'clean';
    await runForegroundSessionEndCleanup(project, 'sOut', false);

    expect(existsSync(inside)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  it('keeps tracked files with the track switch, which records only, and adds no tempCleanup key', async () => {
    const project = join(root, 'project-track');
    initProject(project);
    const file = makeFile('test_track.py');
    trackTempFile({ stateDir: join(project, '.omc', 'state'), sessionId: 'sTrack', filePath: file });

    process.env.OMC_TEMP_CLEANUP = 'track';
    const outcome = await runForegroundSessionEndCleanup(project, 'sTrack', false);

    expect(existsSync(file)).toBe(true);
    expect(outcome).not.toHaveProperty('tempCleanup');
  });

  it('leaves tracked files alone with the switch off', async () => {
    const project = join(root, 'project-off');
    initProject(project);
    const file = makeFile('test_off.py');
    trackTempFile({ stateDir: join(project, '.omc', 'state'), sessionId: 'sOff', filePath: file });

    delete process.env.OMC_TEMP_CLEANUP;
    await runForegroundSessionEndCleanup(project, 'sOff', false);

    expect(existsSync(file)).toBe(true);
  });

  it('adds no tempCleanup key to the session-end outcome with the switch off', async () => {
    const project = join(root, 'project-no-key');
    initProject(project);

    delete process.env.OMC_TEMP_CLEANUP;
    const outcome = await runForegroundSessionEndCleanup(project, 'sNoKey', false);

    expect(outcome).not.toHaveProperty('tempCleanup');
  });
});
