import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTuneCommand } from '../../../cli/commands/tune.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory, UserDirective } from '../../../hooks/project-memory/types.js';
import { appendReplayEvent } from '../../../hooks/subagent-tracker/session-replay.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { askTunerModel } from '../model.js';
import { tunePreferences } from '../preferences.js';
import { scheduleTunerRun, type TunerSpawn } from '../schedule.js';
import { isTunerOn, readTunerState, setTunerMode, tunerLockPath, tunerStatePath, writeTunerState } from '../state.js';
import { HOUR, readCalls, sandbox, setAnswer, skillText, writeTranscript, type Sandbox } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
  setAnswer(box, 'ok');
});

afterEach(() => {
  box.restore();
});

function cli(words: string[], now = NOW) {
  const out: string[] = [];
  const err: string[] = [];
  return runTuneCommand(words, {
    cwd: box.project,
    now,
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
  }).then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }));
}

describe('tuner switch and model gate', () => {
  it('reports off without a state file and refuses run without a model call', async () => {
    const status = await cli(['status']);
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/tuner: off/);

    const run = await cli(['run']);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/off/);
    expect(existsSync(box.log)).toBe(false);
  });

  it('on stores the switch and prints the daily call limit of each tuner', async () => {
    const on = await cli(['on']);
    expect(on.code).toBe(0);
    expect(on.out).toMatch(/tuner: on/);
    expect(on.out).toMatch(/10 calls per tuner/);
    expect(readTunerState(box.project).mode).toBe('on');
  });

  it('OMC_TUNER_DAILY_CALLS changes the printed limit', async () => {
    process.env.OMC_TUNER_DAILY_CALLS = '3';
    const on = await cli(['on']);
    expect(on.out).toMatch(/3 calls per tuner/);
  });

  it('off refuses the next call before it starts', async () => {
    await cli(['on']);
    await cli(['off']);
    const result = await askTunerModel({ directory: box.project, tuner: 'skills', role: 'r', prompt: 'p', now: NOW });
    expect(result).toEqual({ ok: false, reason: 'off' });
    expect(existsSync(box.log)).toBe(false);
  });

  it('a provider limit error pauses the tuners for five hours and the status shows the end of the pause', async () => {
    await cli(['on']);
    process.env.FAKE_MODE = 'quota';
    const first = await askTunerModel({ directory: box.project, tuner: 'skills', role: 'r', prompt: 'p', now: NOW });
    expect(first).toEqual({ ok: false, reason: 'quota' });
    expect(readTunerState(box.project).pausedUntil).toBe(NOW + 5 * HOUR);

    process.env.FAKE_MODE = '';
    const second = await askTunerModel({ directory: box.project, tuner: 'preferences', role: 'r', prompt: 'p', now: NOW + HOUR });
    expect(second).toEqual({ ok: false, reason: 'paused' });
    expect(readCalls(box)).toHaveLength(1);

    const status = await cli(['status'], NOW + HOUR);
    expect(status.out).toContain(`paused until ${new Date(NOW + 5 * HOUR).toISOString()}`);
  });

  it.each([
    "You've hit your session limit · resets 12pm",
    "You've hit your weekly limit · resets Dec 4, 10am (Europe/Berlin)",
    'You have reached your Opus limit · resets 5pm',
  ])('the subscription limit text "%s" pauses the tuners for five hours', async (text) => {
    // A fake claude that fails with this text only; the shared fake in helpers.ts answers other texts.
    const bin = join(box.root, 'claude-limit.cjs');
    const payload = JSON.stringify({ type: 'result', is_error: true, result: text }) + '\n';
    writeFileSync(bin, `#!${process.execPath}\n'use strict';\ntry { require('node:fs').readFileSync(0); } catch { /* no prompt */ }\nprocess.stdout.write(${JSON.stringify(payload)});\nprocess.exit(1);\n`);
    chmodSync(bin, 0o755);
    process.env.OMC_CLAUDE_CHILD_BIN = bin;
    await cli(['on']);

    const first = await askTunerModel({ directory: box.project, tuner: 'skills', role: 'r', prompt: 'p', now: NOW });
    expect(first).toEqual({ ok: false, reason: 'quota' });
    expect(readTunerState(box.project).pausedUntil).toBe(NOW + 5 * HOUR);

    const second = await askTunerModel({ directory: box.project, tuner: 'preferences', role: 'r', prompt: 'p', now: NOW + HOUR });
    expect(second).toEqual({ ok: false, reason: 'paused' });
  });

  it('allows the daily number of calls per tuner, counting only the last 24 hours', async () => {
    process.env.OMC_TUNER_DAILY_CALLS = '1';
    await cli(['on']);
    const call = (now: number) => askTunerModel({ directory: box.project, tuner: 'skills', role: 'r', prompt: 'p', now });
    expect((await call(NOW)).ok).toBe(true);
    expect(await call(NOW + 60_000)).toEqual({ ok: false, reason: 'limit' });
    expect((await call(NOW + 25 * HOUR)).ok).toBe(true);
    expect(readCalls(box)).toHaveLength(2);
  });

  it('the tune commands exit with 2 on usage errors and with 1 on a failed action', async () => {
    await cli(['on']);
    expect((await cli(['run', 'bogus'])).code).toBe(2);
    expect((await cli(['review', 'abc'])).code).toBe(2);
    expect((await cli(['revert'])).code).toBe(2);

    const unknown = await cli(['confirm', 'prv-00000000']);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(/no correction with id prv-00000000/);
    expect((await cli(['reject', 'prv-00000000'])).code).toBe(1);
  });

  it('revert of a skill without a backup exits with 1 and says so', async () => {
    mkdirSync(join(box.project, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(box.project, '.omc', 'skills', 'flaky.md'), skillText('flaky', 'Body.'));

    const result = await cli(['revert', 'flaky']);

    expect(result.code).toBe(1);
    expect(result.err).toMatch(/no backup of skill flaky/);
  });

  it('one call at a time: a held lock refuses the call', async () => {
    await cli(['on']);
    const handle = acquireFileLockSync(tunerLockPath(box.project));
    expect(handle).not.toBeNull();
    try {
      const result = await askTunerModel({ directory: box.project, tuner: 'skills', role: 'r', prompt: 'p', now: NOW });
      expect(result).toEqual({ ok: false, reason: 'busy' });
      expect(existsSync(box.log)).toBe(false);
    } finally {
      releaseFileLockSync(handle!);
    }
  });
});

async function memoryWithDirective(): Promise<void> {
  const directive: UserDirective = { id: 'dir-tabs', timestamp: NOW - 2 * HOUR, directive: 'Use tabs', context: '', source: 'explicit', priority: 'normal' };
  const memory = {
    version: SCHEMA_VERSION,
    lastScanned: NOW,
    projectRoot: box.project,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [directive],
  } as ProjectMemory;
  await saveProjectMemory(box.project, memory);
}

// The tuner is on, and the directive "Use tabs" has the correction "Use spaces" waiting for review. Returns the id of the correction.
async function correctionAwaitingReview(): Promise<string> {
  await cli(['on']);
  await memoryWithDirective();
  writeTranscript(box, 'sess-later', [
    { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
    { role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() },
  ]);
  setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));
  await tunePreferences({ directory: box.project, now: NOW });
  return (await loadProjectMemory(box.project))!.userDirectives[0].provisional!.id;
}

async function directiveText(): Promise<UserDirective> {
  return (await loadProjectMemory(box.project))!.userDirectives[0];
}

describe('tune commands on corrections and skills', () => {
  it('confirm makes the correction the directive text and drops the proposal', async () => {
    const id = await correctionAwaitingReview();

    const result = await cli(['confirm', id]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`confirmed ${id}`);
    const directive = await directiveText();
    expect(directive.directive).toBe('Use spaces');
    expect(directive.provisional).toBeUndefined();
    expect(directive.rejected).toBeUndefined();
  });

  it('reject keeps the directive text and lists the correction as rejected', async () => {
    const id = await correctionAwaitingReview();

    const result = await cli(['reject', id]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`rejected ${id}`);
    const directive = await directiveText();
    expect(directive.directive).toBe('Use tabs');
    expect(directive.provisional).toBeUndefined();
    expect(directive.rejected).toEqual(['Use spaces']);
  });

  it('review lists the waiting correction with its id, and says so once it is resolved', async () => {
    const id = await correctionAwaitingReview();

    const listed = await cli(['review']);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`${id}  "Use tabs" -> "Use spaces"`);

    await cli(['reject', id]);
    const empty = await cli(['review']);
    expect(empty.code).toBe(0);
    expect(empty.out).toBe('no corrections await review');
  });

  it('run skills tunes a skill with a new activation and prints the model calls', async () => {
    await cli(['on']);
    mkdirSync(join(box.project, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(box.project, '.omc', 'skills', 'flaky.md'), skillText('flaky', 'Run the test with the real clock.'));
    appendReplayEvent(box.project, 'sess1', { agent: 'system', event: 'skill_activated', skill_name: 'flaky', skill_source: 'project' });
    writeTranscript(box, 'sess1', [
      { role: 'user', text: 'Use the flaky skill for the flaky test', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'Reset the fake timers instead of the real clock.', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, skillText('flaky', 'Reset the fake timers; never use the real clock.'));

    const result = await cli(['run', 'skills']);

    expect(result.code).toBe(0);
    expect(result.out).toContain('flaky: tuned');
    expect(result.out).toContain('model calls: 1');
    expect(readCalls(box)).toHaveLength(1);
  });

  it('revert restores the newest backup of the skill and names the restored file', async () => {
    mkdirSync(join(box.project, '.omc', 'skills'), { recursive: true });
    const file = join(box.project, '.omc', 'skills', 'flaky.md');
    writeFileSync(file, skillText('flaky', 'Edited by the tuner.'));
    const backups = join(getOmcRoot(box.project), 'tuner', 'skills', 'flaky');
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, '2026-12-17T10-00-00-000Z.md'), skillText('flaky', 'Older body.'));
    writeFileSync(join(backups, '2026-12-18T10-00-00-000Z.md'), skillText('flaky', 'Newest body.'));

    const result = await cli(['revert', 'flaky']);

    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^restored .*flaky\.md$/);
    expect(readFileSync(file, 'utf8')).toBe(skillText('flaky', 'Newest body.'));
  });
});

describe('tuner mode is per user, not per repository', () => {
  it('a tuner.json with mode on in the repository does not turn the tuners on', () => {
    const file = tunerStatePath(box.project);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mode: 'on', calls: { skills: [], preferences: [] }, skillTunedAt: {} }));

    expect(isTunerOn(box.project)).toBe(false);
    expect(readTunerState(box.project).mode).toBe('off');
  });

  it('setTunerMode on turns on this project only', () => {
    const other = join(box.root, 'other');
    mkdirSync(other);

    setTunerMode(box.project, 'on');

    expect(isTunerOn(box.project)).toBe(true);
    expect(isTunerOn(other)).toBe(false);
  });

  it('the repository state keeps no mode, and the mode survives a write of that state', () => {
    setTunerMode(box.project, 'on');
    writeTunerState(box.project, { ...readTunerState(box.project), lastRunAt: NOW });

    expect(isTunerOn(box.project)).toBe(true);
    expect(JSON.parse(readFileSync(tunerStatePath(box.project), 'utf8')).mode).toBeUndefined();
  });
});

describe('tuner state from a subdirectory of a git repository', () => {
  let repo: string;
  let sub: string;

  beforeEach(() => {
    // Without OMC_STATE_DIR the state lives in <root>/.omc, the layout a subdirectory used to get its own copy of.
    delete process.env.OMC_STATE_DIR;
    const made = join(box.root, 'repo');
    mkdirSync(made);
    execFileSync('git', ['init', '-q'], { cwd: made });
    repo = realpathSync(made);
    sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
  });

  it('tune on from a subdirectory sets the switch of the repository root and writes no mode into the repository', async () => {
    const code = await runTuneCommand(['on'], { cwd: sub, now: NOW, log: () => {}, error: () => {} });

    expect(code).toBe(0);
    expect(existsSync(tunerStatePath(repo))).toBe(false);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(readTunerState(repo).mode).toBe('on');
    expect(isTunerOn(sub)).toBe(true);
  });

  it('status from the subdirectory reads the switch set at the repository root', async () => {
    const out: string[] = [];
    await runTuneCommand(['on'], { cwd: repo, now: NOW, log: () => {}, error: () => {} });
    const code = await runTuneCommand(['status'], { cwd: sub, now: NOW, log: (line: string) => out.push(line), error: () => {} });

    expect(code).toBe(0);
    expect(out).toContain('tuner: on');
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('a scheduled run from a subdirectory honours the session activity of the root and records its start there', async () => {
    await runTuneCommand(['on'], { cwd: repo, now: NOW, log: () => {}, error: () => {} });
    const activity = join(repo, '.omc', 'state', 'sessions', 'other-session');
    mkdirSync(activity, { recursive: true });
    writeFileSync(join(activity, 'state.json'), '{}');
    const spawned: string[][] = [];
    const spawnFn: TunerSpawn = (_command, args) => {
      spawned.push(args);
      return { on: () => undefined, unref: () => undefined };
    };
    const now = Date.now();

    expect(scheduleTunerRun({ directory: sub, now, spawnFn })).toBe(false);
    expect(spawned).toHaveLength(0);

    const later = now + 31 * 60 * 1000;
    expect(scheduleTunerRun({ directory: sub, now: later, spawnFn })).toBe(true);
    expect(readTunerState(repo).lastRunAt).toBe(later);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(spawned).toHaveLength(1);
  });
});
