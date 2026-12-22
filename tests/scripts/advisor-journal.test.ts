// Tests of the summary read of the advisor journal (scripts/provider/lib/advisor-journal.cjs, status()): the statuses and
// the events of the window are counted by their values, which are read from the journal, so a value that is a prototype
// name counts like any other value. Everything runs on a temporary file.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const requireCjs = createRequire(import.meta.url);
const journal = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-journal.cjs')) as {
  status: (options: { path: string; windowHours?: number; now?: number }) => Record<string, any>;
  redact: (text: string, secrets?: string[]) => string;
};
const { ADVISOR_STATUSES, ADVISOR_EVENTS } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'vocab.cjs')) as {
  ADVISOR_STATUSES: Record<string, string>;
  ADVISOR_EVENTS: Record<string, string>;
};

const dir = mkdtempSync(join(tmpdir(), 'advisor-journal-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const IN_WINDOW = '2026-12-07T11:00:00.000Z';

let counter = 0;
// One consultation as the advisor script writes it: a start row (type start) and an end row with the status and the event.
function consultation(status: string, event: string): Array<Record<string, unknown>> {
  counter += 1;
  const consultationId = `job#${counter}`;
  return [
    { type: 'start', ts: IN_WINDOW, consultation_id: consultationId, job_id: 'job', event },
    { ts: IN_WINDOW, consultation_id: consultationId, number: counter, event, status },
  ];
}

function journalFile(name: string, rows: Array<Record<string, unknown>>): string {
  const file = join(dir, name);
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

describe('advisor journal summary: statuses and events are plain keys', () => {
  it('counts a status or an event that is a prototype name like any other value', () => {
    const file = journalFile('proto.jsonl', [
      ...consultation('__proto__', 'constructor'),
      ...consultation('__proto__', 'constructor'),
      ...consultation('toString', 'toString'),
      ...consultation(ADVISOR_STATUSES.OK, ADVISOR_EVENTS.PLAN),
    ]);
    const stat = journal.status({ path: file, windowHours: 5, now: NOW });
    expect(stat.consultations_total).toBe(4);
    expect(stat.delivered).toBe(1);
    expect(stat.other).toBe(3);
    expect(Object.entries(stat.statuses)).toEqual([['__proto__', 2], ['toString', 1], [ADVISOR_STATUSES.OK, 1]]);
    expect(Object.entries(stat.events)).toEqual([['constructor', 2], ['toString', 1], [ADVISOR_EVENTS.PLAN, 1]]);
  });

  it('prints ordinary values as before: the same keys and counts in the JSON output', () => {
    const file = journalFile('ordinary.jsonl', [
      ...consultation(ADVISOR_STATUSES.OK, ADVISOR_EVENTS.PLAN),
      ...consultation(ADVISOR_STATUSES.OK, ADVISOR_EVENTS.FINAL),
      ...consultation(ADVISOR_STATUSES.REFUSED_LIMIT, ADVISOR_EVENTS.PLAN),
    ]);
    const stat = journal.status({ path: file, windowHours: 5, now: NOW });
    expect(stat.delivered).toBe(2);
    expect(stat.refusals).toBe(1);
    expect(JSON.stringify(stat.statuses)).toBe(`{"${ADVISOR_STATUSES.OK}":2,"${ADVISOR_STATUSES.REFUSED_LIMIT}":1}`);
    expect(JSON.stringify(stat.events)).toBe(`{"${ADVISOR_EVENTS.PLAN}":2,"${ADVISOR_EVENTS.FINAL}":1}`);
  });
});

describe('advisor journal redaction: the longest secret goes first, empty secrets are ignored', () => {
  it('replaces a longer secret whole when a shorter secret is its prefix', () => {
    const SHORT = 'sk-ant-api03-ABCDEFGH';
    const LONG = 'sk-ant-api03-ABCDEFGHWXYZ1234';
    expect(journal.redact(`token ${LONG} end`, [SHORT, LONG])).toBe('token [REDACTED] end');
    expect(journal.redact(`token ${LONG} end`, [LONG, SHORT])).toBe('token [REDACTED] end');
  });

  it('leaves the text unchanged for an empty secret', () => {
    expect(journal.redact('token abc end', [''])).toBe('token abc end');
  });
});
