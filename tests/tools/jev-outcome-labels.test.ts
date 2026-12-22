import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests for tools/diagnostics/jev_outcome_labels.mjs on a synthetic fixture (temp directory only, no network).
// The script runs as a CLI (it exits at load), so every case spawns it with node.
const TOOLS = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tools', 'diagnostics');
const SCRIPT = join(TOOLS, 'jev_outcome_labels.mjs');
const WILSON = join(TOOLS, 'wilson_threshold.mjs');
const D = '2026-11-14';
const TSV_HEADER = 'result\tconfidence\tmode\tpoint\tspec_version\tjev_model\tsession\tts';

/** One agent-type.jsonl row. */
const agentType = (ts: string, decision: string, session: string | null = 'sesA', agentId: string | null = null, mode = 'shadow', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: `${D}T${ts}:00.000Z`, point: 'agent-type', session_id: session, ...(agentId ? { agent_id: agentId } : {}), tool_name: 'Agent', subagent_type: 'general-purpose', mode, decision, ...extra });
/** One applied.jsonl row of another point: no label, timeline only. */
const loopRow = (ts: string, session: string) =>
  JSON.stringify({ ts: `${D}T${ts}:00.000Z`, point: 'loop-continuation', session_id: session, applied: { mode: 'loop', noul: 0.4 } });

let base: string;
let journal: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'jev-outcome-labels-test-'));
  journal = join(base, 'jev');
  mkdirSync(journal, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/**
 * Fixture (session sesA): deny 12:00 followed by allow 12:01 (executed); deny 12:02 followed by deny 12:03 (ignored);
 * deny 12:03 followed by would-deny 12:05 (ignored; the would-deny row is unlabelled); deny 13:00 without a next row (undetermined).
 */
function build(): void {
  writeFileSync(join(journal, 'applied.jsonl'), loopRow('14:00', 'sesA') + '\n');
  writeFileSync(join(journal, 'agent-type.jsonl'), [
    agentType('12:00', 'deny'), agentType('12:01', 'allow'),
    agentType('12:02', 'deny'), agentType('12:03', 'deny'),
    agentType('12:05', 'would-deny'),
    agentType('13:00', 'deny'),
  ].join('\n') + '\n');
}

/** Runs the script with the journal directory; returns exit code and output. */
function run(args: string[] = []) {
  const result = spawnSync(process.execPath, [SCRIPT, '--journal', journal, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** TSV rows as objects keyed by the header. */
function tsvRows(text: string): Record<string, string>[] {
  const lines = text.trimEnd().split('\n');
  const columns = lines[0].split('\t');
  return lines.slice(1).map((l) => Object.fromEntries(columns.map((k, i) => [k, l.split('\t')[i] ?? ''])));
}

describe('jev_outcome_labels', () => {
  it('agent-type denials take the label from the next row of the same session; would-deny rows stay out of the TSV', () => {
    build();
    const tsvPath = join(base, 'result.tsv');
    const w = run(['--tsv', tsvPath]);
    expect(w.code, `exit 0, stderr: ${w.stderr}`).toBe(0);
    const text = readFileSync(tsvPath, 'utf8');
    expect(text.trimEnd().split('\n')[0]).toBe(TSV_HEADER);
    const rows = tsvRows(text);
    expect(rows.length).toBe(4);
    const byTime = Object.fromEntries(rows.map((x) => [x.ts, x]));
    expect(byTime[`${D}T12:00:00.000Z`].result).toBe('executed');
    expect(byTime[`${D}T12:02:00.000Z`].result).toBe('ignored');
    expect(byTime[`${D}T12:03:00.000Z`].result).toBe('ignored');
    expect(byTime[`${D}T13:00:00.000Z`].result).toBe('undetermined');
    expect(byTime[`${D}T12:05:00.000Z`]).toBeUndefined();
    expect(rows.every((x) => x.point === 'agent-type' && x.mode === 'active' && x.session === 'sesA' && x.confidence === '')).toBe(true);
  });

  it('JSON summary: counts, undetermined outside the denominator, groups and thresholds', () => {
    build();
    const w = run(['--json']);
    expect(w.code).toBe(0);
    const j = JSON.parse(w.stdout);
    expect(j.journal_rows.applied).toBe(1);
    expect(j.journal_rows.agent_type).toBe(6);
    expect(j.tsv_rows).toBe(5);
    expect(j.points.map((p: { point: string }) => p.point)).toEqual(['agent-type']);
    const point = j.points[0];
    expect(point.total.n).toBe(5);
    expect(point.total.labelled).toBe(3);
    expect(point.total.executed).toBe(1);
    expect(point.total.ignored).toBe(2);
    expect(point.total.undetermined).toBe(1);
    expect(point.total.would_deny).toBe(1);
    expect(point.total.coverage).toEqual({ k: 3, n: 5, share: 0.6 });
    expect(point.total.executed_share).toEqual({ k: 1, n: 3, share: 0.3333 });
    expect(point.total.assessment).toBe('too little data');
    expect(point.total).not.toHaveProperty('window_incomplete');
    expect(point.groups).toHaveLength(1);
    expect(point.groups[0]).toMatchObject({ spec_version: 'no field', jev_model: 'no field', n: 5, labelled: 3, executed: 1, ignored: 2, undetermined: 1 });
    expect(point.groups[0].thresholds.last10).toEqual({ ignored: 2, labelled: 3, of_last: 5, c_percent: 70, note: 'threshold (c) 70 %: unapproved proposal, a number only' });
  });

  it('--session timeline: ts order, labels, a dash for rows without a label', () => {
    build();
    const w = run(['--json', '--session', 'sesA']);
    expect(w.code).toBe(0);
    const j = JSON.parse(w.stdout);
    expect(j.session).toBe('sesA');
    const timeline = j.session_timeline;
    // 6 agent-type rows and 1 loop-continuation row of sesA
    expect(timeline.length).toBe(7);
    const times = timeline.map((z: { ts: string }) => z.ts);
    expect(times).toEqual([...times].sort());
    expect(timeline[0]).toMatchObject({ ts: `${D}T12:00:00.000Z`, point: 'agent-type', mode: 'active', label: 'executed' });
    expect(timeline[1]).toMatchObject({ ts: `${D}T12:01:00.000Z`, point: 'agent-type', mode: 'shadow', label: '-' });
    expect(timeline.find((z: { ts: string }) => z.ts === `${D}T12:05:00.000Z`)).toMatchObject({ mode: 'shadow', label: '-' });
    expect(timeline.find((z: { ts: string }) => z.ts === `${D}T13:00:00.000Z`).label).toBe('undetermined');
    expect(timeline.find((z: { point: string }) => z.point === 'loop-continuation')).toMatchObject({ label: '-' });
  });

  it('--from and --to filter the rows; a next row outside the period leaves the denial undetermined', () => {
    build();
    const from = run(['--json', '--from', `${D}T11:00:00.000Z`]);
    expect(from.code).toBe(0);
    expect(JSON.parse(from.stdout).points[0].total.n).toBe(5);
    const to = run(['--json', '--to', `${D}T12:03:00.000Z`]);
    expect(to.code).toBe(0);
    const t = JSON.parse(to.stdout).points[0].total;
    expect(t.n).toBe(3);
    expect(t.executed).toBe(1);
    expect(t.ignored).toBe(1);
    expect(t.undetermined).toBe(1);
  });

  it('exit code 2 for no arguments, unknown or removed options, a bad time, a missing journal, and no applied.jsonl', () => {
    build();
    const none = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain('usage');
    expect(run(['--unknown-option']).code).toBe(2);
    expect(run(['--from', 'yesterday']).code).toBe(2);
    // the removed --transcripts option is an unknown argument
    const removed = run(['--transcripts', base]);
    expect(removed.code).toBe(2);
    expect(removed.stderr).toContain('--transcripts');
    const missing = spawnSync(process.execPath, [SCRIPT, '--journal', join(base, 'missing')], { encoding: 'utf8' });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain(join(base, 'missing'));
    rmSync(join(journal, 'applied.jsonl'));
    const noApplied = run(['--json']);
    expect(noApplied.code).toBe(2);
    expect(noApplied.stderr).toContain('no readable applied.jsonl');
  });

  it('a broken JSON row is skipped and counted separately', () => {
    build();
    writeFileSync(join(journal, 'applied.jsonl'), '{broken\n' + loopRow('14:00', 'sesA') + '\n');
    const w = run(['--json']);
    expect(w.code).toBe(0);
    const j = JSON.parse(w.stdout);
    expect(j.unreadable_rows).toBe(1);
    expect(j.journal_rows.applied).toBe(1);
    expect(j.points[0].total.n).toBe(5);
  });

  it('a rotated journal file with a process-id suffix (-<pid>) is read like the other rotated files', () => {
    build();
    writeFileSync(join(journal, 'agent-type-20261114-093500-4242.jsonl'), [agentType('09:35', 'deny', 'sesPid'), agentType('09:36', 'allow', 'sesPid')].join('\n') + '\n');
    const tsvPath = join(base, 'pid.tsv');
    const w = run(['--json', '--tsv', tsvPath]);
    expect(w.code, `exit 0, stderr: ${w.stderr}`).toBe(0);
    const j = JSON.parse(w.stdout);
    expect(j.journal_rows.agent_type).toBe(8);
    expect(j.journal_rows.agent_type_files).toBe(2);
    const pidRows = tsvRows(readFileSync(tsvPath, 'utf8')).filter((x) => x.session === 'sesPid');
    expect(pidRows.length).toBe(1);
    expect(pidRows[0].result).toBe('executed');
  });

  it('a deny without session_id joins nothing: undetermined', () => {
    writeFileSync(join(journal, 'applied.jsonl'), loopRow('14:00', 'sesA') + '\n');
    writeFileSync(join(journal, 'agent-type.jsonl'), [agentType('12:00', 'deny', null), agentType('12:01', 'allow', null)].join('\n') + '\n');
    const tsvPath = join(base, 'nosession.tsv');
    const w = run(['--tsv', tsvPath]);
    expect(w.code).toBe(0);
    const rows = tsvRows(readFileSync(tsvPath, 'utf8'));
    expect(rows.length).toBe(1);
    expect(rows[0].result).toBe('undetermined');
    expect(rows[0].session).toBe('');
  });

  it('a row in mode degraded is outside the verdict: no label, outside the denominator', () => {
    writeFileSync(join(journal, 'applied.jsonl'), loopRow('14:00', 'sesW') + '\n');
    writeFileSync(join(journal, 'agent-type.jsonl'), [
      agentType('12:00', 'deny', 'sesW'), agentType('12:01', 'allow', 'sesW'), agentType('12:10', 'deny', 'sesW', null, 'degraded'),
    ].join('\n') + '\n');
    const w = run(['--json']);
    expect(w.code).toBe(0);
    const point = JSON.parse(w.stdout).points[0].total;
    expect(point.n).toBe(2);
    expect(point.executed).toBe(1);
    expect(point.undetermined).toBe(0);
    expect(point.outside_verdict).toBe(1);
  });

  it('confidence is read from both journal shapes: applied.noul and applied.action.noul', () => {
    writeFileSync(join(journal, 'applied.jsonl'), loopRow('14:00', 'sesA') + '\n');
    writeFileSync(join(journal, 'agent-type.jsonl'), [
      agentType('10:00', 'deny', 'sesFlat', null, 'shadow', { applied: { noul: 0.3 } }),
      agentType('10:00', 'deny', 'sesAction', null, 'shadow', { applied: { action: { from: 'none', to: 'hint', noul: 0.6 } } }),
      agentType('10:00', 'deny', 'sesNone', null, 'shadow', { applied: { action: { from: 'none', to: 'hint' } } }),
    ].join('\n') + '\n');
    const tsvPath = join(base, 'shapes.tsv');
    const w = run(['--tsv', tsvPath]);
    expect(w.code, `exit 0, stderr: ${w.stderr}`).toBe(0);
    const bySession = Object.fromEntries(tsvRows(readFileSync(tsvPath, 'utf8')).map((x) => [x.session, x.confidence]));
    expect(bySession.sesFlat).toBe('0.3');
    expect(bySession.sesAction).toBe('0.6');
    expect(bySession.sesNone).toBe('');
  });

  it('chain with wilson_threshold: the TSV of the labels tool is the input of the threshold tool', () => {
    build();
    const tsvPath = join(base, 'chain.tsv');
    const first = run(['--tsv', tsvPath]);
    expect(first.code, `exit 0, stderr: ${first.stderr}`).toBe(0);
    const rowCount = readFileSync(tsvPath, 'utf8').trimEnd().split('\n').length - 1;
    expect(rowCount).toBe(4);
    const second = spawnSync(process.execPath, [WILSON, '--input', tsvPath, '--target', '0.5', '--json'], { encoding: 'utf8' });
    expect(second.status, `threshold tool exit 0, stderr: ${second.stderr}`).toBe(0);
    const j = JSON.parse(second.stdout);
    expect(j.rowsTotal).toBe(rowCount);
    const groupN = j.groups.reduce((s: number, g: { n: number }) => s + g.n, 0);
    const excluded = Object.values(j.excludedModes).reduce((a: number, b) => a + (b as number), 0) as number;
    expect(groupN + j.undetermined + excluded + j.invalid + j.invalidConfidence + j.badFormat).toBe(j.rowsTotal);
    expect(j.undetermined).toBe(1);
    const denials = j.groups.find((g: { label: string[] }) => g.label[0] === 'agent-type');
    expect(denials).toBeDefined();
    expect(denials.n).toBe(3);
    expect(denials.undetermined).toBe(1);
  });

  it('200000 journal rows are summarised: the periods are not taken with a spread into Math.min or Math.max', () => {
    const count = 200_000;
    const start = Date.UTC(2026, 10, 14, 10, 0, 0);
    writeFileSync(join(journal, 'applied.jsonl'), loopRow('10:00', 'sesA') + '\n');
    // The rows come in a scrambled order, so the first and the last row are neither the earliest nor the latest.
    const rows = Array.from({ length: count }, (_, i) =>
      JSON.stringify({ ts: new Date(start + ((i * 7919) % count) * 5).toISOString(), point: 'agent-type', session_id: 'sesBulk', decision: 'deny' }));
    writeFileSync(join(journal, 'agent-type.jsonl'), `${rows.join('\n')}\n`);
    const started = Date.now();
    const w = run(['--json']);
    expect(w.code, w.stderr).toBe(0);
    const j = JSON.parse(w.stdout);
    const period = { from: new Date(start).toISOString(), to: new Date(start + (count - 1) * 5).toISOString() };
    expect(j.period, 'the period of the whole journal').toEqual(period);
    expect(j.points[0].period, 'the period of the point').toEqual(period);
    expect(j.points[0].groups[0].period, 'the period of the group').toEqual(period);
    expect(j.points[0].groups[0].n).toBe(count);
    expect(Date.now() - started, 'read in a reasonable time').toBeLessThan(30_000);
  }, 120_000);
});
