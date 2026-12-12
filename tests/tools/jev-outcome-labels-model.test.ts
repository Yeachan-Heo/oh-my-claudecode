import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The applied log of a run without OMC_JEV_ROW_TELEMETRY: every row a Jev answer decided names
// `jev_model` (the served model, null when the response named none), a row written without an
// answer carries no field. jev_outcome_labels then groups the rows by the model instead of by
// the "no field" group alone (the shadow.jsonl rows are not part of this contract: they are not
// applied rows).
const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tools', 'diagnostics', 'jev_outcome_labels.mjs');
const D = '2026-12-06';

/** One applied learner-extraction row. */
const row = (ts: string, session: string, extra: Record<string, unknown> = {}, applied: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: `${D}T${ts}:00.000Z`, point: 'learner-extraction', session_id: session, ...extra, applied });

let base: string;
let journal: string;
let transcripts: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'jev-outcome-labels-model-test-'));
  journal = join(base, 'jev');
  transcripts = join(base, 'transcripts');
  mkdirSync(journal, { recursive: true });
  mkdirSync(transcripts, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Runs the script; returns the exit code and the parsed JSON summary. */
function run() {
  const result = spawnSync(process.execPath, [SCRIPT, '--journal', journal, '--transcripts', transcripts, '--json'], { encoding: 'utf8' });
  return { code: result.status, stderr: result.stderr ?? '', json: JSON.parse(result.stdout ?? 'null') as { points: { point: string; groups: { spec_version: string; jev_model: string; n: number }[] }[] } | null };
}

describe('jev_outcome_labels groups the applied rows of a log without telemetry by the served model', () => {
  it('a row with jev_model lands in the group of its model, a row without the field in "no field"', () => {
    writeFileSync(
      join(journal, 'applied.jsonl'),
      [
        row('10:00', 'sesA', { jev_model: 'jev-2026.1' }, { noul: 0.9 }),
        row('10:01', 'sesB', { jev_model: 'jev-2026.1' }, { noul: 0.4 }),
        row('10:02', 'sesC', { jev_model: 'jev-2026.1' }, { noul: 0.75 }),
        row('10:03', 'sesD', {}, { noul: 0.6 }),
        row('10:04', 'sesE', { jev_model: null }, { noul: 0.5 }),
      ].join('\n') + '\n',
    );
    const w = run();
    expect(w.code, `exit 0, stderr: ${w.stderr}`).toBe(0);
    const point = w.json?.points.find((p) => p.point === 'learner-extraction');
    expect(point).toBeDefined();
    expect(point?.groups).toHaveLength(2);
    const byModel = Object.fromEntries((point?.groups ?? []).map((g) => [g.jev_model, g]));
    expect(byModel['jev-2026.1']).toMatchObject({ spec_version: 'no field', jev_model: 'jev-2026.1', n: 3 });
    expect(byModel['no field']).toMatchObject({ spec_version: 'no field', jev_model: 'no field', n: 2 });
  });
});
