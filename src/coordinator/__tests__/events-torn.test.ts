import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent, coordinatorEventsPath } from '../../../scripts/lib/coordinator-events.mjs';
import { readAllEvents, readEvents } from '../events.js';

// A row cut short by a crash keeps its line number, so the rows after it keep their sequence numbers.
const KEY = 'events-torn-key';
let root: string;
let savedOmcHome: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-events-torn-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterAll(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('the event log reader', () => {
  it('keeps the sequence numbers of the rows after a torn line', () => {
    const path = coordinatorEventsPath(KEY);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, [
      JSON.stringify({ event_id: 'a', type: 'status', note: 'one' }),
      '{"event_id":"b","type":"sta',
      JSON.stringify({ event_id: 'c', type: 'status', note: 'three' }),
      '',
    ].join('\n'));
    expect(readEvents(KEY, 0, 100).map((row) => row.seq)).toEqual([1, 3]);
    expect(readEvents(KEY, 1, 100).map((row) => row.note)).toEqual(['three']);
    expect(readAllEvents(KEY).map((row) => row.seq)).toEqual([1, 3]);
  });

  it('reads back a row of about 16 000 characters of multibyte text whole', () => {
    const key = 'events-large-row';
    const text = 'zażółć gęślą jaźń '.repeat(1000).slice(0, 16_000);
    appendCoordinatorEvent(key, { type: 'turn_completed', session_id: 's', last_assistant_message: text });
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'after' });
    const rows = readAllEvents(key);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows[0].last_assistant_message).toBe(text);
    expect(rows[1].note).toBe('after');
  });

  it('a read of a log with rows reads the rows appended by this test, not earlier ones', () => {
    const key = 'events-own-rows';
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'mine' });
    appendFileSync(coordinatorEventsPath(key), `${JSON.stringify({ event_id: 'x', type: 'status', note: 'raw' })}\n`);
    expect(readEvents(key, 0, 1).map((row) => row.note)).toEqual(['mine']);
    expect(readEvents(key, 1, 10).map((row) => row.note)).toEqual(['raw']);
  });
});
