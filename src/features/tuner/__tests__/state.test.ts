import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTuneCommand } from '../../../cli/commands/tune.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { askTunerModel } from '../model.js';
import { readTunerState, tunerLockPath } from '../state.js';
import { HOUR, readCalls, sandbox, setAnswer, skillText, type Sandbox } from './helpers.js';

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
