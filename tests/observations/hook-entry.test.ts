import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startObserverInBackground } from '../../scripts/lib/observer-launch.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { appendEvent, closeEvents, eventSessions, eventsDbPath, insertObservation, isSessionEnded, markSessionEnded, memRowId, observationRows, observationsDir, openEvents, pendingEvents } from '../../scripts/lib/observation-store.mjs';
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

// The claude binary of the observer in these tests: it logs the prompt it gets and answers with one observation.
const FAKE_CLAUDE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
let prompt = '';
try { prompt = fs.readFileSync(0, 'utf8'); } catch { prompt = ''; }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ prompt }) + '\\n');
const answer = '<observation><type>decision</type><title>Fake observation</title><narrative>one</narrative><files>a.ts</files><concepts>test</concepts></observation>';
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer }) + '\\n');
`;

const bashPayload = (session: string, command: string, cwd: string) => ({
  session_id: session,
  cwd,
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout: 'ok', stderr: '', interrupted: false, isImage: false },
});

// The observer environment: the switch, the sandbox home and the stand-in binary, which logs its prompts to calls.jsonl in root.
function observerEnv(home: string, root: string, extra: Record<string, string> = {}): Record<string, string> {
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  return { OMC_OBSERVATIONS: '1', HOME: home, OMC_CLAUDE_CHILD_BIN: bin, FAKE_LOG: join(root, 'calls.jsonl'), ...extra };
}

// The prompts the stand-in received, one per observer call.
function observerPrompts(root: string): string {
  const log = join(root, 'calls.jsonl');
  if (!existsSync(log)) return '';
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).prompt as string).join('\n');
}

// The observer releases the lease file after its last observation write. After the release it only closes the events database
// (WAL checkpoint). Waiting for the release does not cover other writers under home.
async function waitForObserverRelease(omcRoot: string): Promise<void> {
  const lease = join(observationsDir(omcRoot), 'lease.json');
  await vi.waitFor(() => expect(existsSync(lease)).toBe(false), { timeout: 20_000, interval: 250 });
}

// The observations of one session in the events database of a project.
function observationsOf(omcRoot: string, session: string) {
  const db = openEvents(omcRoot, { create: false });
  if (!db) return [];
  try {
    return observationRows(db, 100).filter((row) => row.session === session);
  } finally {
    closeEvents(db);
  }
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-hook-entry-')));
    home = join(root, 'home');
    proj = join(root, 'proj');
    mkdirSync(home);
    mkdirSync(proj);
    // A project without git keeps its state under the home folder. The test reads that state with the same home as the hook
    // processes (which get HOME from runHook), so both sides see one events database.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(async () => {
    try {
      // A detached session-end worker may also write under home while the tree is removed, and it may recreate its provenance key
      // there. Each attempt lists the tree again, so the whole removal is retried until it succeeds.
      await vi.waitFor(() => {
        rmSync(root, { recursive: true, force: true });
      }, { timeout: 8_000, interval: 250 });
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
    }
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

  it('memory bridge leaves the observations of an off-record session out of the index', async () => {
    setOffRecord({ sessionId: 's-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home });
    const db = openEvents(await resolveOmcStateRoot(proj))!;
    try {
      insertObservation(db, 's-off', 1000, { type: 'decision', title: 'off record title', narrative: '', files: '', concepts: '' });
      insertObservation(db, 's-on', 2000, { type: 'decision', title: 'on record title', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    // The switch is off here: the marker of the session still keeps its rows out of the index.
    const out = runHook('memory-bridge-pretool.mjs', {
      tool_name: 'Read',
      tool_input: { file_path: join(home, '.claude', 'projects', '-proj', 'memory', 'MEMORY.md') },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home });

    expect(out).toContain('on record title');
    expect(out).not.toContain('off record title');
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

  it('session start leaves the observations of an off-record session out of the index', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    setOffRecord({ sessionId: 's-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home });
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's-off', 1000, { type: 'decision', title: 'off record title', narrative: '', files: '', concepts: '' });
      insertObservation(db, 's-on', 2000, { type: 'decision', title: 'on record title', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    const out = runHook('session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup', cwd: proj }, {
      OMC_OBSERVATIONS: '1',
      OMC_HOOK_BACKGROUND_CHILD: '1',
      HOME: home,
    });

    expect(out).toContain('[OBSERVATION INDEX]');
    expect(out).toContain('on record title');
    expect(out).not.toContain('off record title');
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

  it('a SessionStart with source resume removes the end mark of the session', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    const db = openEvents(omcRoot)!;
    try {
      markSessionEnded(db, 's-resume');
      expect(isSessionEnded(db, 's-resume')).toBe(true);
    } finally {
      closeEvents(db);
    }

    runHook('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's-resume', source: 'resume', cwd: proj }, { OMC_OBSERVATIONS: '1', OMC_HOOK_BACKGROUND_CHILD: '1', HOME: home });

    const after = openEvents(omcRoot, { create: false })!;
    try {
      expect(isSessionEnded(after, 's-resume')).toBe(false);
    } finally {
      closeEvents(after);
    }
  });

  it('starts no observer without the switch or inside an observer child', () => {
    expect(startObserverInBackground({ directory: proj, env: {} })).toBe(false);
    expect(startObserverInBackground({ directory: proj, env: { OMC_OBSERVATIONS: '1', OMC_HOOK_BACKGROUND_CHILD: '1' } })).toBe(false);
  });

  it('capture stores nothing for an off-record session, marked on disk', async () => {
    const omcRoot = await resolveOmcStateRoot(proj);
    setOffRecord({ sessionId: 's-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home });

    runHook('observation-capture.mjs', bashPayload('s-off', 'npm test', proj), { OMC_OBSERVATIONS: '1', OMC_OFF_RECORD: '1', HOME: home });

    expect(openEvents(omcRoot, { create: false })).toBeNull();
  });

  it('session end starts the observer, which stores the observations of the ended session', async () => {
    const omcRoot = await resolveOmcStateRoot(proj);
    const env = observerEnv(home, root);
    for (const command of ['npm test', 'npm run lint', 'git status']) {
      runHook('observation-capture.mjs', bashPayload('s-end', command, proj), env);
    }

    runHook('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 's-end', cwd: proj }, env);

    await vi.waitFor(() => expect(observationsOf(omcRoot, 's-end')).toHaveLength(1), { timeout: 20_000, interval: 250 });
    await waitForObserverRelease(omcRoot);
    expect(observerPrompts(root)).toContain('npm run lint');
  });

  it('session end leaves an off-record session out of the observer', async () => {
    const omcRoot = await resolveOmcStateRoot(proj);
    const env = observerEnv(home, root, { OMC_OFF_RECORD: '1' });
    setOffRecord({ sessionId: 's-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home });
    runHook('observation-capture.mjs', bashPayload('s-off', 'off-cmd', proj), env);
    expect(openEvents(omcRoot, { create: false })).toBeNull();
    // The events of the off-record session are queued directly, so only the observer can keep them from the model.
    const queue = openEvents(omcRoot)!;
    try {
      appendEvent(queue, { session: 's-off', ts: Date.now(), tool: 'Bash', paths: null, command: 'off-cmd', exit_code: null, result_tail: '' });
    } finally {
      closeEvents(queue);
    }
    runHook('observation-capture.mjs', bashPayload('s-on', 'on-cmd', proj), env);

    runHook('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 's-on', cwd: proj }, env);

    await vi.waitFor(() => expect(observationsOf(omcRoot, 's-on')).toHaveLength(1), { timeout: 20_000, interval: 250 });
    await waitForObserverRelease(omcRoot);
    expect(observationsOf(omcRoot, 's-off')).toHaveLength(0);
    expect(observerPrompts(root)).not.toContain('off-cmd');
    const after = openEvents(omcRoot, { create: false })!;
    try {
      expect(eventSessions(after)).not.toContain('s-off');
    } finally {
      closeEvents(after);
    }
  });

  it('session start starts the observer: an idle session gets its partial batch, a live session keeps its events', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    const now = Date.now();
    const queue = openEvents(omcRoot)!;
    try {
      for (let i = 0; i < 3; i += 1) {
        appendEvent(queue, { session: 's-idle', ts: now - 2 * 60 * 60 * 1000 + i, tool: 'Bash', paths: null, command: `idle-cmd ${i}`, exit_code: null, result_tail: '' });
        appendEvent(queue, { session: 's-live', ts: now, tool: 'Bash', paths: null, command: `live-cmd ${i}`, exit_code: null, result_tail: '' });
      }
    } finally {
      closeEvents(queue);
    }

    runHook('session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup', session_id: 's-current', cwd: proj }, observerEnv(home, root));

    await vi.waitFor(() => expect(observationsOf(omcRoot, 's-idle')).toHaveLength(1), { timeout: 20_000, interval: 250 });
    await waitForObserverRelease(omcRoot);
    const after = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(after, 's-live', 50)).toHaveLength(3);
    } finally {
      closeEvents(after);
    }
    expect(observerPrompts(root)).toContain('idle-cmd 0');
    expect(observerPrompts(root)).not.toContain('live-cmd');
  });

  it('a damaged events database leaves the rest of the session start context', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    const omcRoot = await resolveOmcStateRoot(proj);
    mkdirSync(join(omcRoot, 'state', 'observations'), { recursive: true });
    writeFileSync(eventsDbPath(omcRoot), 'this file is not a sqlite database\n'.repeat(100));
    const payload = { hook_event_name: 'SessionStart', source: 'startup', cwd: proj };
    // Each run gets a home of its own. A run in a shared home would leave the HUD reminder marker, and the second run would not
    // repeat the reminder: the two outputs would differ for a reason that has nothing to do with the database.
    const homeWithout = join(root, 'home-without');
    const homeDamaged = join(root, 'home-damaged');
    mkdirSync(homeWithout);
    mkdirSync(homeDamaged);

    const without = runHook('session-start.mjs', payload, { OMC_HOOK_BACKGROUND_CHILD: '1', HOME: homeWithout });
    const damaged = runHook('session-start.mjs', payload, { OMC_HOOK_BACKGROUND_CHILD: '1', HOME: homeDamaged, OMC_OBSERVATIONS: '1' });

    const lastLine = (out: string) => JSON.parse(out.trim().split('\n').pop() ?? '');
    expect(lastLine(without)).toHaveProperty('hookSpecificOutput');
    expect(lastLine(without).hookSpecificOutput.additionalContext).toContain('HUD not configured');
    expect(lastLine(damaged)).toEqual(lastLine(without));
  });
});
