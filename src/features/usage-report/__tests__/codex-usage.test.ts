import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCodexUsage, type UsageEvent } from '../codex-usage.js';

type Usage = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
};

const usage = (input: number, cached: number, output: number, cacheWrite = 0): Usage => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: cacheWrite,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});

const sessionMeta = (cwd: string) => ({ timestamp: '2026-12-30T09:59:00Z', type: 'session_meta', payload: { id: 'rollout-1', cwd } });
const turnContext = (timestamp: string, turnId: string) => ({
  timestamp,
  type: 'turn_context',
  payload: { turn_id: turnId, cwd: '/work/app', model: 'gpt-5-codex' },
});
const tokenCount = (timestamp: string, total: Usage, last: Usage | null) => ({
  timestamp,
  type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } },
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-codex-usage-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Writes a rollout file; a string is written as it is (a broken line), any other value as a JSON line.
function write(name: string, lines: Array<object | string>): string {
  const file = join(dir, name);
  writeFileSync(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  return file;
}

function sumOf(events: UsageEvent[], field: 'input' | 'output' | 'cacheCreation' | 'cacheCreation5m' | 'cacheRead'): number {
  return events.reduce((sum, event) => sum + event[field], 0);
}

describe('readCodexUsage', () => {
  it('counts the increment of each event and skips a repeated line', async () => {
    const file = write('rollout.jsonl', [
      sessionMeta('/work/app'),
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      tokenCount('2026-12-30T10:00:01Z', usage(1000, 400, 50), usage(1000, 400, 50)),
      tokenCount('2026-12-30T10:00:01Z', usage(1000, 400, 50), usage(1000, 400, 50)),
      tokenCount('2026-12-30T10:05:00Z', usage(2500, 1400, 120), usage(1500, 1000, 70)),
    ]);

    const events = await readCodexUsage(file);

    expect(events).toHaveLength(2);
    expect(sumOf(events, 'input')).toBe(1100);
    expect(sumOf(events, 'cacheRead')).toBe(1400);
    expect(sumOf(events, 'output')).toBe(120);
  });

  it('skips a replayed older total, and counts a total rewritten after compaction', async () => {
    const file = write('rollout.jsonl', [
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      tokenCount('2026-12-30T10:00:01Z', usage(1000, 400, 50), usage(1000, 400, 50)),
      tokenCount('2026-12-30T10:05:00Z', usage(2500, 1400, 120), usage(1500, 1000, 70)),
      tokenCount('2026-12-30T10:06:00Z', usage(2460, 1380, 120), usage(1500, 1000, 70)),
      tokenCount('2026-12-30T10:07:00Z', usage(300, 0, 20), usage(300, 0, 20)),
    ]);

    const events = await readCodexUsage(file);

    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ input: 300, cacheRead: 0, output: 20 });
  });

  it('judges each replay condition alone, and a replay keeps the base of the running total', async () => {
    const file = write('rollout.jsonl', [
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      tokenCount('2026-12-30T10:00:01Z', usage(1000, 400, 50), usage(1000, 400, 50)),
      tokenCount('2026-12-30T10:05:00Z', usage(2500, 1400, 120), usage(1500, 1000, 70)),
      // Only the 98% condition holds: the sum 2580 is at least 98% of the base 2620, and 2580 + 2 * 10 is below it.
      tokenCount('2026-12-30T10:06:00Z', usage(2460, 1380, 120), usage(10, 0, 0)),
      // Only the sum-plus-two-last condition holds: 1600 is far below 98% of 2620, and 1600 + 2 * 610 reaches it.
      tokenCount('2026-12-30T10:07:00Z', usage(1500, 0, 100), usage(600, 0, 10)),
      // Counted from the base 2620 that both replays kept: the difference is 100 input and 10 output.
      tokenCount('2026-12-30T10:08:00Z', usage(2600, 1400, 130), null),
    ]);

    const events = await readCodexUsage(file);

    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ input: 100, cacheRead: 0, output: 10 });
  });

  it('gives the same keys to a copy of a transcript with other times and the same turn', async () => {
    const lines = (ts: string) => [
      turnContext(ts, 'turn-1'),
      tokenCount(ts, usage(1000, 400, 50), usage(1000, 400, 50)),
      tokenCount(ts, usage(2500, 1400, 120), usage(1500, 1000, 70)),
    ];
    const original = await readCodexUsage(write('original.jsonl', lines('2026-12-30T10:00:00Z')));
    const copy = await readCodexUsage(write('copy.jsonl', lines('2026-12-31T08:00:00Z')));

    expect(copy.map((event) => event.key)).toEqual(original.map((event) => event.key));
    expect(sumOf(copy, 'input')).toBe(sumOf(original, 'input'));
    expect(sumOf(copy, 'output')).toBe(sumOf(original, 'output'));
  });

  it('splits cached and cache-write input out of the input count', async () => {
    const file = write('rollout.jsonl', [
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      tokenCount('2026-12-30T10:00:01Z', usage(1000, 400, 50, 100), usage(1000, 400, 50, 100)),
    ]);

    const [event] = await readCodexUsage(file);

    expect(event).toMatchObject({ input: 500, cacheRead: 400, cacheCreation: 100, cacheCreation5m: 0, output: 50 });
  });

  it('counts a positive difference of totals when an event has no last usage, and resets on a fall', async () => {
    const file = write('rollout.jsonl', [
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      tokenCount('2026-12-30T10:00:01Z', usage(100, 0, 10), null),
      tokenCount('2026-12-30T10:00:02Z', usage(50, 0, 5), null),
      tokenCount('2026-12-30T10:00:03Z', usage(80, 0, 8), null),
    ]);

    const events = await readCodexUsage(file);

    expect(events.map((event) => [event.input, event.output])).toEqual([[100, 10], [30, 3]]);
  });

  it('takes cwd, model and ts from the file, and leaves out info null, broken lines and unreadable times', async () => {
    const file = write('rollout.jsonl', [
      sessionMeta('/work/app'),
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      '{ not json',
      { timestamp: '2026-12-30T10:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: null } },
      tokenCount('not a time', usage(100, 0, 10), usage(100, 0, 10)),
      tokenCount('2026-12-30T10:00:02Z', usage(200, 0, 20), usage(100, 0, 10)),
    ]);

    const events = await readCodexUsage(file);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ ts: null, cwd: '/work/app', model: 'gpt-5-codex', agent: 'codex' });
    expect(events[1]).toMatchObject({ ts: '2026-12-30T10:00:02Z' });
  });

  it('keeps no conversation text in the events', async () => {
    const file = write('rollout.jsonl', [
      turnContext('2026-12-30T10:00:00Z', 'turn-1'),
      { timestamp: '2026-12-30T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE CONVERSATION TEXT' } },
      tokenCount('2026-12-30T10:00:01Z', usage(100, 0, 10), usage(100, 0, 10)),
    ]);

    const events = await readCodexUsage(file);

    expect(JSON.stringify(events)).not.toContain('PRIVATE CONVERSATION TEXT');
    expect(Object.keys(events[0] ?? {}).sort()).toEqual(
      ['agent', 'cacheCreation', 'cacheCreation5m', 'cacheRead', 'cwd', 'input', 'key', 'model', 'output', 'ts'],
    );
  });

  it('rejects a missing file', async () => {
    await expect(readCodexUsage(join(dir, 'missing.jsonl'))).rejects.toThrow();
  });
});
