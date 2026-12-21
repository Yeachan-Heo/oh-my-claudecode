import { execFileSync, spawn } from 'node:child_process';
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TempEntry } from '../../scripts/lib/temp-tracker.mjs';
import {
  classifyTempFile,
  forgetTempPath,
  readTempTracked,
  sweepTempCleanup,
  TEMP_CLEANUP_LOG,
  TEMP_CLEANUP_MAX_PER_RUN,
  tempCleanupMode,
  trackTempFile,
  writeTempTracked,
} from '../../scripts/lib/temp-tracker.mjs';
import { runForegroundSessionEndCleanup } from '../hooks/session-end/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const ATOMIC_WRITE = fileURLToPath(new URL('../../scripts/lib/atomic-write.mjs', import.meta.url));

/**
 * Starts a second process that holds the mutation lock of `file` (the session file) until the returned function is called.
 * The lock is re-entrant inside one process, so a lock held by the test itself would not block the code under test.
 */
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
      expect(entriesOf('lockT')).toEqual([]);
    } finally {
      release();
    }
  }, 30000);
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

    // The session scratchpad lives under a claude-* tree of the temp root, so the segment rule is what excludes it.
    const scratchpad = makeFile('test_s.py', join(root, 'claude-1000', 'session', 'scratchpad'));
    expect(classifyTempFile(scratchpad, { tmpRoot: root })).toBeNull();

    // The alternative root exists, so the refusal comes from the containment check and not from a missing root.
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    expect(classifyTempFile(makeFile('test_d.py'), { tmpRoot: join(root, 'elsewhere') })).toBeNull();
  });

  it('refuses a test file that lies outside the temp root, and tracks the same file when the root is its parent', () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    const outside = makeFile('test_o.py', join(root, 'outside'));

    expect(classifyTempFile(outside, { tmpRoot: elsewhere })).toBeNull();
    expect(classifyTempFile(outside, { tmpRoot: root })?.category).toBe('test');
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

  it('refuses a session id that could escape the state directory', () => {
    expect(trackTempFile({ stateDir, sessionId: '../escape', filePath: makeFile('test_a.py') })).toBe(false);
    expect(existsSync(join(stateDir, 'escape'))).toBe(false);
  });
});

describe('sweepTempCleanup', () => {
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
