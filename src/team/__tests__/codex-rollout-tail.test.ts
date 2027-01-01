import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCodexRolloutTail } from '../codex-rollout-tail.js';

const ROLLOUT = 'rollout-2026-12-31T09-00-00-0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b.jsonl';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'omc-codex-tail-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const at = (minute: number): string => `2026-12-31T09:${String(minute).padStart(2, '0')}:00.000Z`;
const event = (minute: number, payload: Record<string, unknown>): string =>
  JSON.stringify({ timestamp: at(minute), type: 'event_msg', payload });

async function rollout(lines: string[], name = ROLLOUT): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `${lines.join('\n')}\n`);
  return path;
}

describe('readCodexRolloutTail', () => {
  it('is null for a relative path, another file name, or a missing file', async () => {
    const line = event(0, { type: 'task_started', turn_id: 't1' });
    await writeFile(join(dir, 'notes.jsonl'), `${line}\n`);
    // The rollout sits under the working directory, so its relative path exists on any drive; the temp directory may not.
    const local = await mkdtemp(join(process.cwd(), 'omc-codex-tail-relative-'));
    try {
      const path = join(local, ROLLOUT);
      await writeFile(path, `${line}\n`);

      expect(readCodexRolloutTail(path)).not.toBeNull();
      expect(readCodexRolloutTail(relative(process.cwd(), path))).toBeNull();
    } finally {
      await rm(local, { recursive: true, force: true });
    }
    expect(readCodexRolloutTail(join(dir, 'notes.jsonl'))).toBeNull();
    expect(readCodexRolloutTail(join(dir, 'rollout-missing.jsonl'))).toBeNull();
  });

  it('reads a started turn as running, with its id and the newest timestamp', async () => {
    const path = await rollout([
      event(0, { type: 'task_started', turn_id: 't1' }),
      event(2, { type: 'agent_message', message: 'working' }),
    ]);

    expect(readCodexRolloutTail(path)).toMatchObject({
      state: 'running',
      turnId: 't1',
      at: at(0),
      lastAt: at(2),
      error: null,
      abortReason: null,
      errorEvent: null,
      truncated: false,
    });
  });

  it('reads a turn end as completed, or as failed with the name of its error', async () => {
    const completed = await rollout([
      event(0, { type: 'task_started', turn_id: 't1' }),
      event(1, { type: 'task_complete', turn_id: 't1' }),
    ]);
    const failed = await rollout(
      [
        event(0, { type: 'task_started', turn_id: 't1' }),
        event(1, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } }),
      ],
      'rollout-failed.jsonl',
    );
    const objectError = await rollout(
      [event(1, { type: 'turn_complete', error: { codex_error_info: { server_overloaded: {} } } })],
      'rollout-object.jsonl',
    );
    const unnamedError = await rollout(
      [event(1, { type: 'turn_complete', error: { message: 'boom' } })],
      'rollout-unnamed.jsonl',
    );

    expect(readCodexRolloutTail(completed)).toMatchObject({ state: 'completed', at: at(1), error: null });
    expect(readCodexRolloutTail(failed)).toMatchObject({ state: 'failed', error: 'usage_limit_exceeded', at: at(1) });
    expect(readCodexRolloutTail(objectError)).toMatchObject({ state: 'failed', error: 'server_overloaded' });
    expect(readCodexRolloutTail(unnamedError)).toMatchObject({ state: 'failed', error: null });
  });

  it('reads an aborted turn with its reason', async () => {
    const path = await rollout([
      event(0, { type: 'task_started', turn_id: 't1' }),
      event(1, { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' }),
    ]);

    expect(readCodexRolloutTail(path)).toMatchObject({ state: 'aborted', abortReason: 'interrupted', at: at(1) });
  });

  it('does not end the started turn with the end of another turn; an end without a start counts', async () => {
    const otherEnd = await rollout([
      event(0, { type: 'task_started', turn_id: 't1' }),
      event(1, { type: 'task_complete', turn_id: 't0', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);
    const noStart = await rollout([event(1, { type: 'task_complete', turn_id: 't0' })], 'rollout-nostart.jsonl');

    expect(readCodexRolloutTail(otherEnd)).toMatchObject({ state: 'running', turnId: 't1', error: null });
    expect(readCodexRolloutTail(noStart)).toMatchObject({ state: 'completed', turnId: 't0' });
  });

  it('keeps a separate error event after the turn ends, and a new start clears it', async () => {
    const kept = await rollout([
      event(0, { type: 'task_started', turn_id: 't1' }),
      event(1, { type: 'error', codex_error_info: 'usage_limit_exceeded', message: 'limit' }),
      event(2, { type: 'task_complete', turn_id: 't1' }),
    ]);
    const cleared = await rollout(
      [
        event(1, { type: 'error', codex_error_info: 'usage_limit_exceeded', message: 'limit' }),
        event(3, { type: 'task_started', turn_id: 't2' }),
      ],
      'rollout-cleared.jsonl',
    );

    expect(readCodexRolloutTail(kept)).toMatchObject({
      state: 'completed',
      errorEvent: { code: 'usage_limit_exceeded', at: at(1) },
    });
    expect(readCodexRolloutTail(cleared)).toMatchObject({ state: 'running', errorEvent: null });
  });

  it('takes the windows of the last codex token count, in epoch milliseconds', async () => {
    const resetsSec = Date.parse('2026-12-31T10:00:00.000Z') / 1000;
    const path = await rollout([
      event(1, {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 40, resets_at: resetsSec }, secondary: { used_percent: 95 } },
      }),
      event(2, {
        type: 'token_count',
        rate_limits: { limit_id: 'codex_other', primary: { used_percent: 10, resets_at: resetsSec } },
      }),
    ]);

    expect(readCodexRolloutTail(path)?.windows).toEqual([
      { usedPercent: 40, resetsAt: resetsSec * 1000 },
      { usedPercent: 95, resetsAt: null },
    ]);
  });

  it('reads the rest of a truncated file: the cut first line and a broken middle line are skipped', async () => {
    const path = await rollout([
      event(0, { type: 'agent_message', message: 'x'.repeat(1.2 * 1024 * 1024) }),
      event(1, { type: 'task_started', turn_id: 't1' }),
      '{"broken',
      event(2, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);

    expect(readCodexRolloutTail(path)).toMatchObject({
      truncated: true,
      state: 'failed',
      error: 'usage_limit_exceeded',
      at: at(2),
    });
  });

  it('has state null when the read part holds no turn event; lastAt is still the newest record', async () => {
    const path = await rollout([
      event(0, { type: 'agent_message', message: 'hi' }),
      event(3, { type: 'token_count', rate_limits: {} }),
    ]);

    expect(readCodexRolloutTail(path)).toMatchObject({ state: null, turnId: null, at: null, lastAt: at(3), truncated: false });
  });
});
