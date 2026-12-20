/**
 * Review rounds: the round state, the early severity floor, the approach signal, and the docs-nav profile.
 * The review artifacts are written by the test itself, in the shape that report_findings saves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { reviewCommand } from '../../../cli/commands/review.js';
import type { StoredFinding, ReviewVerdict } from '../../../tools/review-findings-tools.js';
import { approachNote } from '../approach.js';
import { classifyNavDiff, navGlobsSetting } from '../docs-nav.js';
import { readRoundsState, recordRound, roundsStatePath, type RecordResult } from '../index.js';

const SAVED = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
};
const ENV_KEYS = ['OMC_REVIEW_ROUNDS', 'OMC_REVIEW_APPROACH_ROUNDS', 'OMC_REVIEW_NAV_GLOBS'] as const;

let base: string;
let artifact: string;
let artifactWrites = 0;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'review-rounds-'));
  // The state lives under the omc root of this directory; HOME points there so no real state is touched.
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-1';
  for (const key of ENV_KEYS) delete process.env[key];
  artifact = join(base, 'review.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  rmSync(base, { recursive: true, force: true });
  for (const key of ENV_KEYS) delete process.env[key];
  if (SAVED.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = SAVED.HOME;
  if (SAVED.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = SAVED.USERPROFILE;
  if (SAVED.CLAUDE_CODE_SESSION_ID === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = SAVED.CLAUDE_CODE_SESSION_ID;
});

type Severity = StoredFinding['severity'];

function finding(id: string, severity: Severity, extra: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id,
    severity,
    file: 'src/a.ts',
    summary: `Defect ${id}.`,
    shortSummary: `Defect ${id}.`,
    failureScenario: 'Wrong outcome.',
    ...extra,
  };
}

/** A round's findings: CRITICAL and HIGH at HIGH confidence, ids unique to the round. */
function batch(round: number, severities: Severity[]): StoredFinding[] {
  return severities.map((severity, index) =>
    finding(`R${round}-${index}`, severity, severity === 'CRITICAL' || severity === 'HIGH' ? { confidence: 'HIGH' } : {}),
  );
}

function writeArtifact(findings: StoredFinding[], verdict: ReviewVerdict = 'COMMENT'): void {
  writeFileSync(
    artifact,
    JSON.stringify({
      schemaVersion: 1,
      reviewId: 'sess-1',
      // Each write has its own time, so two saved reviews with the same findings are different artifacts.
      updatedAt: new Date(Date.parse('2026-12-18T00:00:00.000Z') + ++artifactWrites * 1000).toISOString(),
      verdict,
      openQuestions: [],
      findings,
    }),
  );
}

interface RecordCase {
  srcLines?: number;
  floor?: 'auto' | 'suggestion' | 'critical';
  verdict?: ReviewVerdict;
}

function record(pr: number, findings: StoredFinding[], options: RecordCase = {}): RecordResult {
  writeArtifact(findings, options.verdict);
  return recordRound({
    pr,
    artifactFile: artifact,
    srcLines: options.srcLines ?? 50,
    floor: options.floor ?? 'auto',
    cwd: base,
  });
}

/** Five rounds with no findings under an explicit floor, so the next auto round is round 6 with no signal. */
function seedRounds(pr: number, count: number): void {
  for (let round = 0; round < count; round++) record(pr, [], { floor: 'suggestion' });
}

const ids = (items: Array<{ id?: string }>): Array<string | undefined> => items.map((item) => item.id);

describe('review rounds: the round state and the severity floor', () => {
  it('critical floor defers fails-closed plus new-surface blocking findings and MEDIUM and LOW', () => {
    const f1 = finding('F1', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' });
    const f2 = finding('F2', 'CRITICAL', { confidence: 'HIGH', direction: 'certifies-falsely', baseline: 'new-surface' });
    const f3 = finding('F3', 'CRITICAL', { confidence: 'HIGH' });
    const f4 = finding('F4', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'regression' });
    const f5 = finding('F5', 'HIGH', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' });
    const f6 = finding('F6', 'MEDIUM');
    const f7 = finding('F7', 'LOW');

    seedRounds(77, 5);
    const result = record(77, [f1, f2, f3, f4, f5, f6, f7], { verdict: 'REQUEST CHANGES' });

    expect(result.round).toBe(6);
    expect(result.floor).toBe('critical');
    expect(result.floorKind).toBe('auto-round-6');
    expect(ids(result.publish)).toEqual(['F2', 'F3', 'F4']);
    expect(ids(result.deferred)).toEqual(['F1', 'F5', 'F6', 'F7']);
    expect(result.deferred[0].tags).toEqual(['fails-closed', 'new-surface']);
    expect(result.verdict).toBe('REQUEST CHANGES');
  });

  it('suggestion floor publishes everything and defers nothing', () => {
    const findings = [finding('F1', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' }), finding('F7', 'LOW')];
    seedRounds(78, 5);
    const result = record(78, findings, { floor: 'suggestion' });

    expect(result.floorKind).toBe('explicit');
    expect(ids(result.publish)).toEqual(['F1', 'F7']);
    expect(result.deferred).toEqual([]);
  });

  it('an invalid direction is an error listing the allowed values, and no state file is written', () => {
    const bad = { ...finding('F1', 'HIGH', { confidence: 'HIGH' }), direction: 'fail-closed' } as unknown as StoredFinding;
    writeArtifact([bad]);

    expect(() => recordRound({ pr: 99, artifactFile: artifact, srcLines: 10, floor: 'auto', cwd: base })).toThrow(/certifies-falsely/);
    expect(existsSync(roundsStatePath(99, base))).toBe(false);
  });

  it('auto floor engages critical after two flat rounds and latches, then stays critical', () => {
    const results = [
      record(77, batch(1, ['LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(2, ['LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(3, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(4, ['CRITICAL', 'HIGH', 'MEDIUM', 'MEDIUM', 'LOW', 'LOW'])),
      record(77, []),
    ];

    expect(results[0].floor).toBe('suggestion');
    expect(results[0].floorKind).toBe('auto');
    expect(results[1].flatRounds).toBe(0);
    expect(results[2].flatRounds).toBe(1);
    expect(results[2].floor).toBe('suggestion');
    expect(results[3].flatRounds).toBe(2);
    expect(results[3].floor).toBe('critical');
    expect(results[3].floorKind).toBe('auto-signaled');
    expect(ids(results[3].publish)).toEqual(['R4-0', 'R4-1']);
    expect(ids(results[3].deferred)).toEqual(['R4-2', 'R4-3', 'R4-4', 'R4-5']);
    expect(results[4].flatRounds).toBe(2);
    expect(results[4].floor).toBe('critical');
    expect(results[4].floorKind).toBe('auto-signaled');
  });

  it('a volume drop resets the streak, so the auto floor stays at suggestion', () => {
    record(78, batch(1, ['LOW', 'LOW', 'LOW', 'LOW']));
    record(78, batch(2, ['LOW', 'LOW', 'LOW', 'LOW']));
    const third = record(78, batch(3, ['LOW', 'LOW', 'LOW']));
    const fourth = record(78, batch(4, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW', 'LOW']));

    expect(third.flatRounds).toBe(0);
    expect(fourth.flatRounds).toBe(1);
    expect(fourth.floor).toBe('suggestion');
  });

  it('an explicit suggestion floor turns the early floor off', () => {
    record(79, batch(1, ['LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    record(79, batch(2, ['LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    record(79, batch(3, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    const fourth = record(79, batch(4, ['CRITICAL', 'MEDIUM', 'LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });

    expect(fourth.floor).toBe('suggestion');
    expect(fourth.flatRounds).toBe(0);
    expect(fourth.deferred).toEqual([]);
  });

  it('a state file that claims more flat rounds than rounds is clipped to the round number on read', () => {
    mkdirSync(dirname(roundsStatePath(80, base)), { recursive: true });
    writeFileSync(
      roundsStatePath(80, base),
      JSON.stringify({ schemaVersion: 1, pr: 80, round: 1, seenKeys: [], rounds: [{ round: 1, fresh: 4, floor: 'suggestion' }], flatRounds: 9999, latched: false }),
    );

    expect(readRoundsState(80, base).flatRounds).toBe(1);
  });

  it('round numbering and status stay in the state file: status reports the last recorded round', async () => {
    process.env.OMC_REVIEW_ROUNDS = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeArtifact(batch(1, ['LOW']));
    await reviewCommand(['rounds', 'record', '--pr', '81', '--artifact', artifact, '--src-lines', '10'], base);
    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', '81', '--json'], base);

    const status = JSON.parse(String(log.mock.calls[0][0])) as { round: number; flatRounds: number };
    expect(status.round).toBe(1);
    expect(status.flatRounds).toBe(0);
  });

  it('without OMC_REVIEW_ROUNDS the rounds commands print disabled, exit 0 and write no state', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeArtifact([finding('F1', 'LOW')]);
    await reviewCommand(['rounds', 'record', '--pr', '77', '--artifact', artifact, '--src-lines', '10'], base);

    expect(log).toHaveBeenCalledWith('disabled');
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(roundsStatePath(77, base))).toBe(false);
  });
});

describe('review rounds: the round state and the severity floor, regressions', () => {
  it('clean rounds in a row are not flat, so two of them do not engage the critical floor', () => {
    record(85, batch(1, ['LOW', 'LOW']));
    record(85, batch(2, ['LOW', 'LOW']));
    const results = [record(85, []), record(85, []), record(85, [])];

    expect(results.map((result) => result.flatRounds)).toEqual([0, 0, 0]);
    expect(results[2].floor).toBe('suggestion');
    expect(results[2].floorKind).toBe('auto');
  });

  it('a reused id is not the same finding: a different defect under it is fresh, the same defect again is not', () => {
    const first = record(86, [finding('F1', 'LOW', { summary: 'Defect one.' })]);
    const reused = record(86, [finding('F1', 'LOW', { summary: 'Defect two.' })]);
    const repeated = record(86, [finding('F1', 'LOW', { summary: 'Defect two.' })]);

    expect([first.fresh, reused.fresh, repeated.fresh]).toEqual([1, 1, 0]);
  });

  it('the same saved review is refused when it is recorded again, and the round count does not move', () => {
    writeArtifact(batch(1, ['LOW']));
    recordRound({ pr: 87, artifactFile: artifact, srcLines: 50, floor: 'auto', cwd: base });

    expect(() => recordRound({ pr: 87, artifactFile: artifact, srcLines: 50, floor: 'auto', cwd: base })).toThrow('already recorded as round 1');
    expect(readRoundsState(87, base).round).toBe(1);
  });

  it('without OMC_REVIEW_ROUNDS every rounds subcommand prints disabled, even with arguments that would fail', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await reviewCommand(['rounds', 'record', '--pr', '77', '--artifact', artifact, '--src-lines', '10', '--severity-floor', 'high'], base);
    await reviewCommand(['rounds', 'status'], base);
    await reviewCommand(['rounds', 'classify'], base);
    await reviewCommand(['rounds'], base);

    expect(log.mock.calls).toEqual([['disabled'], ['disabled'], ['disabled'], ['disabled']]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(roundsStatePath(77, base))).toBe(false);
  });
});

describe('review rounds: the approach signal', () => {
  /** Rounds 1 to lastRound on one PR: round 1 has src0 lines, the last round has lastSrc lines and lastVerdict. */
  function reachRound(pr: number, src0: number, lastRound: number, lastSrc: number, lastVerdict: ReviewVerdict): RecordResult {
    let result: RecordResult | undefined;
    for (let round = 1; round <= lastRound; round++) {
      const last = round === lastRound;
      result = record(pr, batch(round, ['LOW']), { srcLines: round === 1 ? src0 : last ? lastSrc : src0, verdict: last ? lastVerdict : 'REQUEST CHANGES' });
    }
    if (result === undefined) throw new Error('no rounds recorded');
    return result;
  }

  it('adds an advisory note at round 5 when the verdict is not APPROVE and the source diff reaches three times the base', () => {
    const result = reachRound(90, 120, 5, 360, 'REQUEST CHANGES');
    expect(result.round).toBe(5);
    expect(result.approachNote).toBeTypeOf('string');
    expect(result.verdict).toBe('REQUEST CHANGES');
    expect(result.publish).toEqual([]);
  });

  it('gives no note one line below the threshold, at APPROVE, or before round 5', () => {
    expect(reachRound(91, 120, 5, 359, 'REQUEST CHANGES').approachNote).toBeUndefined();
    expect(reachRound(92, 120, 5, 360, 'APPROVE').approachNote).toBeUndefined();
    expect(reachRound(93, 120, 4, 360, 'REQUEST CHANGES').approachNote).toBeUndefined();
  });

  it('gives no note when the diff is 100 lines or fewer, even at three times the base', () => {
    expect(reachRound(94, 20, 5, 90, 'REQUEST CHANGES').approachNote).toBeUndefined();
  });

  it('the round threshold is OMC_REVIEW_APPROACH_ROUNDS, default 5', () => {
    process.env.OMC_REVIEW_APPROACH_ROUNDS = '4';
    expect(reachRound(95, 120, 4, 360, 'REQUEST CHANGES').approachNote).toBeTypeOf('string');
  });

  it('gives no note for a round without findings, whatever the verdict', () => {
    const input = { verdict: 'COMMENT' as const, round: 5, approachRounds: 5, src0: 120, srcLines: 360 };
    expect(approachNote({ ...input, findings: 0 })).toBeUndefined();
    expect(approachNote({ ...input, findings: 1 })).toBeTypeOf('string');
  });

  it('a damaged state file counts as round 1 with no signal', () => {
    mkdirSync(dirname(roundsStatePath(96, base)), { recursive: true });
    writeFileSync(roundsStatePath(96, base), '{not json');

    const result = record(96, [], { srcLines: 360, verdict: 'REQUEST CHANGES' });
    expect(result.round).toBe(1);
    expect(result.approachNote).toBeUndefined();
  });
});

describe('review rounds: the docs-nav profile', () => {
  /** A git-style single-file diff of the lines between old and new, with up to three lines of context on each side. */
  function diffOf(path: string, oldText: string, newText: string): string {
    const a = oldText.split('\n');
    const b = newText.split('\n');
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const start = p - Math.min(p, 3);
    const tail = Math.min(s, 3);
    const body = [
      ...a.slice(start, p).map((line) => ` ${line}`),
      ...a.slice(p, a.length - s).map((line) => `-${line}`),
      ...b.slice(p, b.length - s).map((line) => `+${line}`),
      ...a.slice(a.length - s, a.length - s + tail).map((line) => ` ${line}`),
    ];
    const oldCount = a.length - s + tail - start;
    const newCount = b.length - s + tail - start;
    return [
      `diff --git a/${path} b/${path}`,
      'index 1111111..2222222 100644',
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${start + 1},${oldCount} +${start + 1},${newCount} @@`,
      ...body,
      '',
    ].join('\n');
  }

  function writeRepoFile(rel: string, text: string): void {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), text);
  }

  const OLD = `export default {
  intro: 'Intro',
  api: {
    title: 'API',
    display: 'normal',
  },
}
`;
  const LABELS_ONLY = OLD.replace("'Intro'", "'Getting started'").replace("'normal'", "'hidden'");
  const REL = 'docs/guide/_meta.ts';

  function classifyChange(oldText: string, newText: string, rel = REL): string {
    writeRepoFile(rel, newText);
    return classifyNavDiff(diffOf(rel, oldText, newText), { cwd: base, globs: ['docs/**/_meta.ts'] });
  }

  it('classifies a label and display change on a plain _meta.ts as docs-nav', () => {
    expect(classifyChange(OLD, LABELS_ONLY)).toBe('docs-nav');
  });

  it('classifies a nested title change as docs-nav', () => {
    expect(classifyChange(OLD, OLD.replace("'API'", "'Application'"))).toBe('docs-nav');
  });

  it('classifies an added import as full', () => {
    expect(classifyChange(OLD, `import x from './x';\n${LABELS_ONLY}`)).toBe('full');
  });

  it('classifies swapped keys as full', () => {
    const swapped = `export default {
  api: {
    title: 'API',
    display: 'normal',
  },
  intro: 'Intro',
}
`;
    expect(classifyChange(OLD, swapped)).toBe('full');
  });

  it('classifies a new key as full', () => {
    expect(classifyChange(OLD, OLD.replace("  intro: 'Intro',", "  intro: 'Intro',\n  guide: 'Guide',"))).toBe('full');
  });

  it('classifies a call in a title as full', () => {
    expect(classifyChange(OLD, OLD.replace("title: 'API'", "title: label('API')"))).toBe('full');
  });

  it('classifies a display value other than hidden or normal as full', () => {
    expect(classifyChange(OLD, OLD.replace("'normal'", "'draft'"))).toBe('full');
  });

  it('classifies 24 changed lines as docs-nav and 26 as full', () => {
    const labelled = (count: number, label: string) =>
      ['export default {', ...Array.from({ length: 13 }, (_, i) => (i < count ? `  e${i}: '${label} ${i}',` : `  e${i}: 'Same ${i}',`)), '}', ''].join('\n');
    expect(classifyChange(labelled(12, 'Old'), labelled(12, 'New'), 'docs/a/_meta.ts')).toBe('docs-nav');
    expect(classifyChange(labelled(13, 'Old'), labelled(13, 'New'), 'docs/b/_meta.ts')).toBe('full');
  });

  it('classifies two files as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    writeRepoFile('docs/other/_meta.ts', LABELS_ONLY);
    const diff = diffOf(REL, OLD, LABELS_ONLY) + diffOf('docs/other/_meta.ts', OLD, LABELS_ONLY);
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a file outside the navigation globs as full', () => {
    expect(classifyChange(OLD, LABELS_ONLY, 'src/guide/_meta.ts')).toBe('full');
  });

  it('classifies a file that matches no glob from OMC_REVIEW_NAV_GLOBS as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    process.env.OMC_REVIEW_NAV_GLOBS = 'other/**/*.ts';
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: navGlobsSetting() })).toBe('full');
  });

  it('reads OMC_REVIEW_NAV_GLOBS as trimmed comma-separated globs, and an unset or empty value means the default', () => {
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = '';
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = ' , ';
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = ' a/**/_meta.ts , b/*.ts ';
    expect(navGlobsSetting()).toEqual(['a/**/_meta.ts', 'b/*.ts']);
  });

  it('classifies 25 changed lines as full, one above the 24 that qualify', () => {
    const labelled = (label: string) =>
      ['export default {', ...Array.from({ length: 13 }, (_, i) => (i < 12 ? `  e${i}: '${label} ${i}',` : `  e${i}: 'Same ${i}',`)), '}', ''].join('\n');
    expect(classifyChange(labelled('Old'), labelled('New'), 'docs/c/_meta.ts')).toBe('docs-nav');
    expect(classifyChange(labelled('Old'), labelled('New').replace('export default {\n', 'export default {\n\n'), 'docs/d/_meta.ts')).toBe('full');
  });

  it('classifies a two-hunk edit with labels at the top and at the bottom as docs-nav', () => {
    const tall = ['export default {', ...Array.from({ length: 20 }, (_, i) => `  e${i}: 'Label ${i}',`), '}', ''].join('\n');
    writeRepoFile(REL, tall.replace("'Label 0'", "'Top'").replace("'Label 19'", "'Bottom'"));
    const top = diffOf(REL, tall, tall.replace("'Label 0'", "'Top'"));
    const bottom = diffOf(REL, tall, tall.replace("'Label 19'", "'Bottom'"));
    const diff = `${top.slice(0, top.indexOf('@@'))}${top.slice(top.indexOf('@@'), -1)}\n${bottom.slice(bottom.indexOf('@@'))}`;
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('docs-nav');
  });

  it('classifies an edit made after the diff was taken as full', () => {
    writeRepoFile(REL, LABELS_ONLY.replace("'API'", "'Edited later'"));
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a diff with the missing final newline marker as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('docs-nav');
    const marked = diffOf(REL, OLD, LABELS_ONLY).replace(/\n$/, '\n\\ No newline at end of file\n');
    expect(classifyNavDiff(marked, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a navigation file reached through a symlink as full', () => {
    expect(classifyChange(OLD, LABELS_ONLY, 'docs/real/_meta.ts')).toBe('docs-nav');
    mkdirSync(join(base, 'docs/link'), { recursive: true });
    symlinkSync(join(base, 'docs/real/_meta.ts'), join(base, 'docs/link/_meta.ts'));
    expect(classifyNavDiff(diffOf('docs/link/_meta.ts', OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('rounds classify prints the profile with the switch on, and disabled with it off', async () => {
    writeRepoFile(REL, LABELS_ONLY);
    writeFileSync(join(base, 'change.diff'), diffOf(REL, OLD, LABELS_ONLY));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    process.env.OMC_REVIEW_ROUNDS = '1';
    await reviewCommand(['rounds', 'classify', '--diff', 'change.diff'], base);
    expect(log).toHaveBeenLastCalledWith('docs-nav');

    delete process.env.OMC_REVIEW_ROUNDS;
    await reviewCommand(['rounds', 'classify', '--diff', 'change.diff'], base);
    expect(log).toHaveBeenLastCalledWith('disabled');
  });

  it('classifies a mode change as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    const diff = diffOf(REL, OLD, LABELS_ONLY).replace('index 1111111..2222222 100644', 'old mode 100644\nnew mode 100755');
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a diff whose file is not on disk as full', () => {
    expect(classifyNavDiff(diffOf('docs/missing/_meta.ts', OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });
});
