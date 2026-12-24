import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent, coordinatorEventsPath, recordTurnCompleted } from '../../../scripts/lib/coordinator-events.mjs';
import { readEvents, watchEvents } from '../events.js';
import { callCoordinatorTool } from '../tools.js';

const MODULE = join(process.cwd(), 'scripts', 'lib', 'coordinator-events.mjs');
let omcHome: string;
const saved: Record<string, string | undefined> = {};
const KEY = 'events-test-key';

beforeAll(() => {
  omcHome = mkdtempSync(join(tmpdir(), 'coordinator-events-'));
  saved.OMC_HOME = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
});

afterAll(() => {
  if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = saved.OMC_HOME;
  rmSync(omcHome, { recursive: true, force: true });
});

function childAppend(index: number): Promise<number> {
  const script = `import(${JSON.stringify(MODULE)}).then((m) => m.appendCoordinatorEvent(${JSON.stringify(KEY)}, { type: 'probe', n: ${index}, text: 'row ${index}' }));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: process.env, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? -1));
  });
}

describe('coordinator events', () => {
  it('appends one JSON row with the envelope fields and masks a token in its text', () => {
    appendCoordinatorEvent(KEY, { type: 'turn_completed', session_id: 'abc', last_assistant_message: 'token sk-abcdefghijklmnopqrstuvwxyz123456 used' });
    const rows = readFileSync(coordinatorEventsPath(KEY), 'utf8').trim().split('\n');
    const row = JSON.parse(rows[0]) as Record<string, unknown>;
    expect(row).toMatchObject({ type: 'turn_completed', session_id: 'abc' });
    expect(typeof row.event_id).toBe('string');
    expect(typeof row.created_at).toBe('string');
    expect(String(row.last_assistant_message)).toContain('***');
    expect(rows[0]).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
  });

  it('masks a secret in the last assistant message that crosses the cut to TURN_TEXT_MAX_CHARS', () => {
    const key = 'events-boundary-key';
    // The token starts at 15990: the cut at 16000 keeps its first ten characters, which the mask cannot match alone.
    const message = `${'ok '.repeat(10_000).slice(0, 15_990)}AKIAIOSFODNN7EXAMPLE and more`;
    expect(recordTurnCompleted({ session_id: 'boundary-session', last_assistant_message: message }, { OMC_COORDINATOR_SESSION_KEY: key })).toBe(true);
    expect(readFileSync(coordinatorEventsPath(key), 'utf8')).not.toContain('IOSFOD');
  });

  it('twenty parallel appends from twenty processes give twenty valid rows', async () => {
    const codes = await Promise.all(Array.from({ length: 20 }, (_, index) => childAppend(index)));
    expect(codes.every((code) => code === 0)).toBe(true);
    const parsed = readFileSync(coordinatorEventsPath(KEY), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string; n?: number });
    const probes = parsed.filter((row) => row.type === 'probe');
    expect(probes).toHaveLength(20);
    expect(new Set(probes.map((row) => row.n)).size).toBe(20);
  });

  it('read_events numbers the rows by their line and returns the rows after a sequence number', async () => {
    const all = readEvents(KEY, 0, 1000);
    expect(all.map((event) => event.seq)).toEqual(all.map((_, index) => index + 1));
    const after = readEvents(KEY, 1, 2);
    expect(after.map((event) => event.seq)).toEqual([2, 3]);
  });

  it('watch_events waits for the first row after its sequence number, and times out without one', async () => {
    const last = readEvents(KEY, 0, 1000).length;
    const pending = watchEvents(KEY, last, 3000);
    setTimeout(() => appendCoordinatorEvent(KEY, { type: 'late' }), 100);
    const got = await pending;
    expect(got.timed_out).toBe(false);
    expect(got.events.map((event) => event.type)).toEqual(['late']);
    const none = await watchEvents(KEY, readEvents(KEY, 0, 1000).length, 200);
    expect(none).toEqual({ events: [], timed_out: true });
  });

  it('a file that does not exist yet reads as no rows, and a bad session key is refused', async () => {
    expect(readEvents('never-written', 0, 10)).toEqual([]);
    expect(existsSync(coordinatorEventsPath('never-written'))).toBe(false);
    expect(() => appendCoordinatorEvent('bad/key', { type: 'x' })).toThrow(/invalid_key|letters/);
  });

  it('the read_events tool returns the rows of a key it does not know by name, through the envelope', async () => {
    const result = await callCoordinatorTool('read_events', { session: KEY, after_seq: 0, limit: 3 });
    expect(result).toMatchObject({ ok: true, operation: 'read_events' });
    expect((result as { data: { events: unknown[] } }).data.events).toHaveLength(3);
  });
});
