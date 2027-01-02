import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { fileObservationRows } from '../../scripts/lib/read-gate-history.mjs';
import { closeEvents, eventsDbPath, insertObservation, memRowId, openEvents } from '../../scripts/lib/observation-store.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SESSION_START = join(REPO, 'scripts', 'session-start.mjs');
const MEMORY_BRIDGE = join(REPO, 'scripts', 'memory-bridge-pretool.mjs');
const PRE_TOOL_USE = join(REPO, 'scripts', 'pre-tool-enforcer.mjs');
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'OMC Test',
  GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
  GIT_COMMITTER_NAME: 'OMC Test',
  GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
};
// The variables the in-process resolvers read. They are isolated for each test and restored after it.
const ISOLATED_ENV = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT'] as const;
const ON = { OMC_OBSERVATIONS: '1', OMC_READ_GATE_HISTORY: '1' };
const MINUTE = 60_000;

interface Observation {
  session: string;
  ts: number;
  title: string;
  files: string;
}

// Stores observations in the events database of `omcRoot`, the way the observer writes them.
function storeObservations(omcRoot: string, rows: Observation[]): void {
  const db = openEvents(omcRoot)!;
  try {
    for (const row of rows) {
      insertObservation(db, row.session, row.ts, { type: 'decision', title: row.title, narrative: 'n', files: row.files, concepts: 'c' });
    }
  } finally {
    closeEvents(db);
  }
}

// The mem id of a stored observation: the rule of memRowId, over the events database of `omcRoot`.
function memIdOf(omcRoot: string, title: string): string {
  const db = openEvents(omcRoot, { create: false })!;
  try {
    const row = db.prepare('SELECT id FROM observations WHERE title = ?').get(title) as { id: number };
    return memRowId('observation', eventsDbPath(omcRoot), row.id);
  } finally {
    closeEvents(db);
  }
}

describe('observation readers on a linked worktree', () => {
  let base: string;
  let main: string;
  let worktree: string;
  let home: string;
  let claudeDir: string;
  let worktreeFile: string;
  let mainFile: string;
  let memoryRoot: string;
  let worktreeRoot: string;
  let saved: Record<string, string | undefined>;

  beforeEach(async () => {
    saved = Object.fromEntries(ISOLATED_ENV.map((name) => [name, process.env[name]]));
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-readers-')));
    main = join(base, 'main');
    worktree = join(base, 'worktree');
    home = join(base, 'home');
    claudeDir = join(home, '.claude');
    mkdirSync(join(main, 'src'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(main, 'src', 'a.ts'), 'export const a = 1;\n');
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_IDENTITY }, stdio: 'ignore' });
    git(main, ['init', '-q']);
    git(main, ['add', 'src/a.ts']);
    git(main, ['commit', '-q', '-m', 'init']);
    git(main, ['worktree', 'add', '-q', '--detach', worktree]);

    worktreeFile = join(worktree, 'src', 'a.ts');
    mainFile = join(main, 'src', 'a.ts');
    const past = new Date(Date.now() - 2 * MINUTE);
    utimesSync(worktreeFile, past, past);
    utimesSync(mainFile, past, past);

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.OMC_STATE_DIR;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    memoryRoot = (await memoryOmcRoot(worktree))!;
    worktreeRoot = await resolveOmcStateRoot(worktree);
  });

  afterEach(() => {
    for (const name of ISOLATED_ENV) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  // The additionalContext of a hook run with `payload` on stdin, or '' when the hook printed nothing.
  function hookContext(script: string, payload: Record<string, unknown>, env: Record<string, string>): string {
    const stdout = execFileSync(process.execPath, [script], {
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: claudeDir,
        OMC_NOTIFY: '0',
        NODE_ENV: 'test',
        ...env,
      },
      timeout: 15000,
    });
    const text = stdout.trim();
    if (text === '') return '';
    const parsed = JSON.parse(text) as { hookSpecificOutput?: { additionalContext?: string } };
    return parsed.hookSpecificOutput?.additionalContext ?? '';
  }

  it('resolves the memory location of a linked worktree to the .omc of its main checkout', () => {
    expect(memoryRoot).toBe(join(main, '.omc'));
    expect(worktreeRoot).toBe(join(worktree, '.omc'));
  });

  describe('file history (read-gate-history)', () => {
    it('reads the observations of the memory location, with the id mem_search computes for them', () => {
      storeObservations(memoryRoot, [{ session: 'session a', ts: Date.now() - MINUTE, title: 'noted in the project store', files: worktreeFile }]);

      const rows = fileObservationRows({ omcRoot: memoryRoot, absolutePath: worktreeFile, projectRoot: worktree, env: ON });

      expect(rows?.map((row) => row.title)).toEqual(['noted in the project store']);
      expect(rows?.[0]?.id).toBe(memIdOf(memoryRoot, 'noted in the project store'));
    });

    it('does not show the notes of the same path in another checkout', () => {
      storeObservations(memoryRoot, [{ session: 'session main', ts: Date.now() - MINUTE, title: 'noted in the main checkout', files: mainFile }]);

      expect(fileObservationRows({ omcRoot: memoryRoot, absolutePath: worktreeFile, projectRoot: worktree, env: ON })).toBeNull();
    });
  });

  describe('session start index (session-start.mjs)', () => {
    const payload = (cwd: string) => ({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'start-session', cwd });

    it('lists the observations of the memory location under OMC_MEMORY=1, with their mem ids', () => {
      storeObservations(memoryRoot, [{ session: 'session a', ts: Date.now() - MINUTE, title: 'noted in the project store', files: worktreeFile }]);

      const context = hookContext(SESSION_START, payload(worktree), { OMC_OBSERVATIONS: '1', OMC_MEMORY: '1' });

      expect(context).toContain('noted in the project store');
      expect(context).toContain(memIdOf(memoryRoot, 'noted in the project store'));
    });

    it('lists the observations of the worktree state root without OMC_MEMORY=1, as before', () => {
      storeObservations(worktreeRoot, [{ session: 'session w', ts: Date.now() - MINUTE, title: 'noted in the worktree', files: worktreeFile }]);

      const context = hookContext(SESSION_START, payload(worktree), { OMC_OBSERVATIONS: '1' });

      expect(context).toContain('noted in the worktree');
      expect(context).toContain(memIdOf(worktreeRoot, 'noted in the worktree'));
    });
  });

  describe('memory bridge (memory-bridge-pretool.mjs)', () => {
    const payload = (cwd: string) => ({
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: join(claudeDir, 'projects', 'project', 'memory', 'MEMORY.md') },
      cwd,
      session_id: 'bridge-session',
    });

    it('adds the observations of the memory location under OMC_MEMORY=1, with their mem ids', () => {
      storeObservations(memoryRoot, [{ session: 'session a', ts: Date.now() - MINUTE, title: 'noted in the project store', files: worktreeFile }]);

      const context = hookContext(MEMORY_BRIDGE, payload(worktree), { OMC_OBSERVATIONS: '1', OMC_MEMORY: '1' });

      expect(context).toContain('noted in the project store');
      expect(context).toContain(memIdOf(memoryRoot, 'noted in the project store'));
    });

    it('adds the observations of the worktree state root without OMC_MEMORY=1, as before', () => {
      storeObservations(worktreeRoot, [{ session: 'session w', ts: Date.now() - MINUTE, title: 'noted in the worktree', files: worktreeFile }]);

      const context = hookContext(MEMORY_BRIDGE, payload(worktree), { OMC_OBSERVATIONS: '1' });

      expect(context).toContain('noted in the worktree');
      expect(context).toContain(memIdOf(worktreeRoot, 'noted in the worktree'));
    });
  });

  describe('pre-tool hook (pre-tool-enforcer.mjs)', () => {
    const payload = (cwd: string) => ({
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: worktreeFile },
      cwd,
      session_id: 'pre-tool-session',
    });

    beforeEach(() => {
      // A full Read of a file of 8 KB or more, below the read budget, gets the timeline as context (HOOKS.md, read gate).
      writeFileSync(worktreeFile, 'export const a = 1;\n'.repeat(500));
      // The observations are newer than the file, so the timeline is not left out as out of date.
      const past = new Date(Date.now() - 2 * MINUTE);
      utimesSync(worktreeFile, past, past);
    });

    it('adds the timeline of the memory location under OMC_MEMORY=1, with the mem id', () => {
      storeObservations(memoryRoot, [{ session: 'session a', ts: Date.now() - MINUTE, title: 'noted in the project store', files: worktreeFile }]);

      const context = hookContext(PRE_TOOL_USE, payload(worktree), { OMC_OBSERVATIONS: '1', OMC_READ_GATE_HISTORY: '1', OMC_MEMORY: '1' });

      expect(context).toContain('noted in the project store');
      expect(context).toContain(memIdOf(memoryRoot, 'noted in the project store'));
    });

    it('does not add the observations of the worktree state root under OMC_MEMORY=1', () => {
      storeObservations(memoryRoot, [{ session: 'session a', ts: Date.now() - MINUTE, title: 'noted in the project store', files: worktreeFile }]);
      storeObservations(worktreeRoot, [{ session: 'session w', ts: Date.now() - MINUTE, title: 'noted only in the worktree', files: worktreeFile }]);

      const context = hookContext(PRE_TOOL_USE, payload(worktree), { OMC_OBSERVATIONS: '1', OMC_READ_GATE_HISTORY: '1', OMC_MEMORY: '1' });

      expect(context).toContain('noted in the project store');
      expect(context).not.toContain('noted only in the worktree');
    });

    it('adds the timeline of the worktree state root without OMC_MEMORY=1, as before', () => {
      storeObservations(worktreeRoot, [{ session: 'session w', ts: Date.now() - MINUTE, title: 'noted in the worktree', files: worktreeFile }]);

      const context = hookContext(PRE_TOOL_USE, payload(worktree), { OMC_OBSERVATIONS: '1', OMC_READ_GATE_HISTORY: '1' });

      expect(context).toContain('noted in the worktree');
      expect(context).toContain(memIdOf(worktreeRoot, 'noted in the worktree'));
    });
  });
});
