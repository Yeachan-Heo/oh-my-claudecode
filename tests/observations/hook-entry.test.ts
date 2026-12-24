import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startObserverInBackground } from '../../scripts/lib/observer-launch.mjs';
import { closeEvents, eventsDbPath, insertObservation, memRowId, openEvents, pendingEvents } from '../../scripts/lib/observation-store.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

// The hook scripts run as real processes, with a payload on stdin and the environment of the test: the sandbox home and
// the observation switch only.
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string>): string {
  const result = spawnSync(process.execPath, [join(SCRIPTS, script)], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return result.stdout;
}

describe('observation hooks as processes', () => {
  let root: string;
  let home: string;
  let proj: string;
  const savedStateDir = process.env.OMC_STATE_DIR;
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;

  beforeEach(() => {
    delete process.env.OMC_STATE_DIR;
    root = mkdtempSync(join(tmpdir(), 'omc-hook-entry-'));
    home = join(root, 'home');
    proj = join(root, 'proj');
    mkdirSync(home);
    mkdirSync(proj);
    // A project without git keeps its state under the home folder. The test reads that state with the same home as the hook
    // processes (which get HOME from runHook), so both sides see one events database.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    rmSync(root, { recursive: true, force: true });
  });

  it('capture stores the row of a Bash call in the events database of the project', async () => {
    runHook('observation-capture.mjs', {
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { stdout: 'boom', stderr: '', interrupted: false, isImage: false },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home });

    const db = openEvents(await resolveOmcStateRoot(proj), { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 10)).toEqual([expect.objectContaining({ command: 'npm test', exit_code: null, result_tail: 'boom' })]);
    } finally {
      closeEvents(db);
    }
  });

  it('memory bridge adds the observation index to a read under CLAUDE_CONFIG_DIR', async () => {
    const config = join(root, 'claude-config');
    const db = openEvents(await resolveOmcStateRoot(proj))!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    const out = runHook('memory-bridge-pretool.mjs', {
      tool_name: 'Read',
      tool_input: { file_path: join(config, 'projects', '-proj', 'memory', 'MEMORY.md') },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home, CLAUDE_CONFIG_DIR: config });

    expect(out).toContain('<observation-evidence>');
    expect(out).toContain('auth token rotation');
  });

  it('memory bridge adds the observation index to a read under the default ~/.claude', async () => {
    const db = openEvents(await resolveOmcStateRoot(proj))!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    const out = runHook('memory-bridge-pretool.mjs', {
      tool_name: 'Read',
      tool_input: { file_path: join(home, '.claude', 'projects', '-proj', 'memory', 'MEMORY.md') },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home });

    expect(out).toContain('auth token rotation');
  });

  it('after a compaction the memory bridge adds the index to a read again, and a startup does not', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }
    const config = join(root, 'claude-config');
    const env = { OMC_OBSERVATIONS: '1', HOME: home, CLAUDE_CONFIG_DIR: config };
    const read = { session_id: 's-compact', tool_name: 'Read', tool_input: { file_path: join(config, 'projects', '-proj', 'memory', 'MEMORY.md') }, cwd: proj };
    const start = (source: string) => runHook('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's-compact', source, cwd: proj }, { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' });

    expect(runHook('memory-bridge-pretool.mjs', read, env)).toContain('auth token rotation');
    expect(runHook('memory-bridge-pretool.mjs', read, env)).toBe('');

    expect(start('startup')).toContain('[OBSERVATION INDEX]');
    expect(runHook('memory-bridge-pretool.mjs', read, env), 'a startup leaves the record: the block stays out').toBe('');

    expect(start('compact')).toContain('[OBSERVATION INDEX]');
    expect(runHook('memory-bridge-pretool.mjs', read, env), 'the block is lost in the compaction: it comes back once').toContain('auth token rotation');
    expect(runHook('memory-bridge-pretool.mjs', read, env)).toBe('');
  });

  it('session start lists the observations of the project with the mem ids of its events database', async () => {
    // A project with a .git entry is a workspace for session start; its state root is <project>/.omc, the same in both processes.
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    const db = openEvents(omcRoot)!;
    let id = 0;
    try {
      id = insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    // The background flag keeps session start from starting the observer (a model call) or any other background child.
    const out = runHook('session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup', cwd: proj }, {
      OMC_OBSERVATIONS: '1',
      OMC_HOOK_BACKGROUND_CHILD: '1',
      HOME: home,
    });

    expect(out).toContain('[OBSERVATION INDEX]');
    expect(out).toContain(`${memRowId('observation', eventsDbPath(omcRoot), id)} | `);
    expect(out).toContain('auth token rotation');
  });

  it('starts no observer without the switch or inside an observer child', () => {
    expect(startObserverInBackground({ directory: proj, env: {} })).toBe(false);
    expect(startObserverInBackground({ directory: proj, env: { OMC_OBSERVATIONS: '1', OMC_HOOK_BACKGROUND_CHILD: '1' } })).toBe(false);
  });
});
