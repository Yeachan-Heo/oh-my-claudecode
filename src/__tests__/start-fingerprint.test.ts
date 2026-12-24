import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorCacheCommand } from '../cli/commands/doctor-cache.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import {
  orderStableFirst,
  readStartFingerprintRuns,
  recordStartFingerprint,
  sectionHash,
  sectionMarker,
  sectionReport,
  stableSectionPredicate,
  startFingerprintPath,
} from '../../scripts/lib/start-fingerprint.mjs';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SESSION_ID = 'fp-session-0001';
const NOTE_ONE = 'note-one-7f3a unique text';
const NOTE_TWO = 'note-two-9c1e unique text';

let root: string;
let project: string;
let omcRoot: string;
let claudeDir: string;
const savedEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, OMC_STATE_DIR: process.env.OMC_STATE_DIR };

function writeNotepad(text: string): void {
  writeFileSync(join(omcRoot, 'notepad.md'), `## Priority Context\n\n${text}\n\n## Manual\n\nmanual text\n`);
}

// The hook environment: no OMC_* switch and no plugin root from the developer's shell, the home and the config dir inside the fixture.
function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('OMC_') || key === 'CLAUDE_PLUGIN_ROOT' || key === 'CLAUDE_CONFIG_DIR') delete env[key];
  }
  return {
    ...env,
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'home', '.config'),
    CLAUDE_CONFIG_DIR: claudeDir,
    ...extra,
  };
}

// Runs the hook with exactly these OMC_* values, so a test can see the default (no fingerprint switch set).
function runHook(extra: Record<string, string>, dir: string = project): Record<string, unknown> {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'session-start.mjs')], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: SESSION_ID, cwd: dir, source: 'startup' }),
    encoding: 'utf8',
    env: hookEnv(extra),
    timeout: 30_000,
  });
  const line = result.stdout.trim().split('\n').pop() ?? '{}';
  return JSON.parse(line) as Record<string, unknown>;
}

// The fingerprint recording is opt-in; the runs of these tests turn it on unless a test passes its own value.
function runStart(extra: Record<string, string> = {}): Record<string, unknown> {
  return runHook({ OMC_START_FINGERPRINT: '1', ...extra });
}

function contextOf(out: Record<string, unknown>): string {
  const specific = out.hookSpecificOutput as { additionalContext?: string } | undefined;
  return String(specific?.additionalContext ?? '');
}

function threeRuns(): void {
  runStart();
  runStart();
  writeNotepad(NOTE_TWO);
  runStart();
}

interface DoctorOutput {
  sections: Array<{ marker: string; changed: number; windowRuns: number }>;
  firstTurns: Array<{ session: string; share: number | null }>;
}

async function doctorReport(): Promise<DoctorOutput> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await doctorCacheCommand({ json: true }, project)).toBe(0);
    return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as DoctorOutput;
  } finally {
    log.mockRestore();
  }
}

function assistantRow(id: string, read: number, creation: number) {
  return {
    type: 'assistant',
    timestamp: '2026-12-17T10:00:00.000Z',
    message: {
      role: 'assistant',
      id,
      model: 'claude-test',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: creation },
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'start-fingerprint-'));
  project = join(root, 'project');
  claudeDir = join(root, 'home', '.claude');
  mkdirSync(project, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: project });
  omcRoot = join(project, '.omc');
  mkdirSync(omcRoot, { recursive: true });
  writeNotepad(NOTE_ONE);
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  delete process.env.OMC_STATE_DIR;
  // The first run of a fixture shows a one-time HUD reminder; the warm-up run takes it, and the file is started empty.
  runStart();
  rmSync(startFingerprintPath(omcRoot), { force: true });
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('start-context fingerprint: recording', () => {
  it('writes one line per hook run, and the line changes only where the section text changed', () => {
    threeRuns();
    const runs = readStartFingerprintRuns(startFingerprintPath(omcRoot));
    expect(runs).toHaveLength(3);
    expect(runs[0].sections.length).toBeGreaterThan(0);
    const hashes = runs.map((run) => run.sections.map((section) => section.sha256));
    expect(hashes[1]).toEqual(hashes[0]);
    expect(hashes[2]).not.toEqual(hashes[1]);
  });

  it('keeps no section text in the file: a unique phrase of a section is not found by grep', () => {
    threeRuns();
    const text = readFileSync(startFingerprintPath(omcRoot), 'utf8');
    expect(text).not.toContain('7f3a');
    expect(text).not.toContain('9c1e');
  });

  it('keeps the last 50 runs', () => {
    const dir = join(root, 'state-root');
    for (let index = 0; index < 55; index += 1) {
      recordStartFingerprint(dir, { sessionId: `s-${index}`, source: 'startup', sections: ['[SECTION]\nbody'] });
    }
    const runs = readStartFingerprintRuns(startFingerprintPath(dir));
    expect(runs).toHaveLength(50);
    expect(runs[0].session).toBe('s-5');
    expect(runs[49].session).toBe('s-54');
  });

  it('takes the marker only from a bracketed heading or an opening tag, never from body text', () => {
    expect(sectionMarker('[PROJECT MEMORY]\nsecret body')).toBe('[PROJECT MEMORY]');
    expect(sectionMarker('<handoff-context>\nsecret body')).toBe('<handoff-context>');
    expect(sectionMarker('plain secret body')).toBe('(unlabelled)');
  });

  it('takes the marker of a tag with its attributes, as session-start.mjs writes the handoff, overlay and plan blocks', () => {
    expect(sectionMarker('<handoff-context path="/x/handoff.md">Handoff file: /x/handoff.md.</handoff-context>')).toBe('<handoff-context path="/x/handoff.md">');
    expect(sectionMarker('<model-overlay name="opus">\nmodel text\n</model-overlay>')).toBe('<model-overlay name="opus">');
    expect(sectionMarker('<session-restore kind="plan">\nPlan file: /p.md\n</session-restore>')).toBe('<session-restore kind="plan">');
  });

  it('names a bare <session-restore> block by the heading on its next line, so two such blocks get two markers', () => {
    const pending = '<session-restore>\n\n[PENDING TASKS DETECTED]\n\nYou have 2 incomplete tasks.\n\n</session-restore>\n\n---\n';
    const planFull = '<session-restore kind="plan">\n\n[PLAN FROM A PREVIOUS SESSION]\n\nbody\n</session-restore>';
    expect(sectionMarker(pending)).toBe('<session-restore> [PENDING TASKS DETECTED]');
    expect(sectionMarker(planFull)).toBe('<session-restore kind="plan"> [PLAN FROM A PREVIOUS SESSION]');
  });

  it('writes no file when OMC_START_FINGERPRINT is not set: the recording is off by default', () => {
    runHook({});
    expect(existsSync(startFingerprintPath(omcRoot))).toBe(false);
  });

  it('records a run outside a workspace under no-workspace:<source> in the non-git state root, and only with the switch on', () => {
    const outside = join(root, 'outside');
    const stateDir = join(root, 'omc-state');
    mkdirSync(outside, { recursive: true });
    // Outside a workspace the project references section is one that the start still carries.
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    writeFileSync(
      join(claudeDir, '.omc', 'references.json'),
      JSON.stringify({ references: { docs: { path: outside, description: 'shared docs' } } }),
    );
    const fingerprint = startFingerprintPath(join(stateDir, 'non-git'));
    runHook({ OMC_STATE_DIR: stateDir, OMC_REFERENCES: '1' }, outside);
    expect(existsSync(fingerprint)).toBe(false);
    runHook({ OMC_START_FINGERPRINT: '1', OMC_STATE_DIR: stateDir, OMC_REFERENCES: '1' }, outside);
    const runs = readStartFingerprintRuns(fingerprint);
    expect(runs).toHaveLength(1);
    expect(runs[0].source).toBe('no-workspace:startup');
    expect(runs[0].sections.length).toBeGreaterThan(0);
  });

  it('writes no line when OMC_START_FINGERPRINT=0 turns the recording off', () => {
    runStart({ OMC_START_FINGERPRINT: '0' });
    expect(existsSync(startFingerprintPath(omcRoot))).toBe(false);
  });

  it('leaves out a run whose section is not a fingerprint, so the stable-first predicate cannot throw on it', () => {
    const dir = join(root, 'bad-state');
    for (let index = 0; index < 5; index += 1) {
      recordStartFingerprint(dir, { sessionId: `b-${index}`, source: 'startup', sections: ['[SECTION]\nbody'] });
    }
    const file = startFingerprintPath(dir);
    writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify({ at: '', session: null, source: null, sections: [null] })}\n`);
    const runs = readStartFingerprintRuns(file);
    expect(runs).toHaveLength(5);
    expect(() => stableSectionPredicate(runs)('[SECTION]\nbody')).not.toThrow();
  });

  it('counts a section that vanished from the runs as changed, so it is not reported as stable', () => {
    const dir = join(root, 'vanish-state');
    recordStartFingerprint(dir, { sessionId: 'v-0', source: 'startup', sections: ['[KEPT]\na', '[ONCE]\nb'] });
    for (let index = 1; index < 5; index += 1) {
      recordStartFingerprint(dir, { sessionId: `v-${index}`, source: 'startup', sections: ['[KEPT]\na'] });
    }
    const { sections } = sectionReport(readStartFingerprintRuns(startFingerprintPath(dir)));
    const once = sections.find((section) => section.marker === '[ONCE]');
    expect(once?.variable).toBe(true);
    expect(once?.changed).toBe(1);
    expect(sections.find((section) => section.marker === '[KEPT]')?.variable).toBe(false);
  });

  it('compares a run with the earlier run of its own source, so a section that only one source carries is not a change', () => {
    const dir = join(root, 'mixed-source-state');
    recordStartFingerprint(dir, { sessionId: 'm-0', source: 'startup', sections: ['[TREE]\na', '[KEPT]\nb'] });
    recordStartFingerprint(dir, { sessionId: 'm-1', source: 'compact', sections: ['[KEPT]\nb'] });
    recordStartFingerprint(dir, { sessionId: 'm-2', source: 'startup', sections: ['[TREE]\na', '[KEPT]\nb'] });
    recordStartFingerprint(dir, { sessionId: 'm-3', source: 'compact', sections: ['[KEPT]\nb'] });
    recordStartFingerprint(dir, { sessionId: 'm-4', source: 'startup', sections: ['[TREE]\na', '[KEPT]\nb'] });
    const { sections } = sectionReport(readStartFingerprintRuns(startFingerprintPath(dir)));
    const tree = sections.find((section) => section.marker === '[TREE]');
    expect(tree?.present).toBe(3);
    expect(tree?.changed).toBe(0);
    expect(tree?.variable).toBe(false);
  });

  it('keeps the markers of two session-restore blocks when a block with another tag comes before them later', () => {
    const pending = '<session-restore>\n\n[PENDING TASKS DETECTED]\n\nbody p\n\n</session-restore>';
    const plan = '<session-restore kind="plan">\n\nPlan file: /p.md\n</session-restore>';
    const overlay = '<model-overlay name="opus">\nmodel\n</model-overlay>';
    const dir = join(root, 'order-state');
    recordStartFingerprint(dir, { sessionId: 'o-0', source: 'startup', sections: [pending, plan] });
    recordStartFingerprint(dir, { sessionId: 'o-1', source: 'startup', sections: [pending, plan] });
    recordStartFingerprint(dir, { sessionId: 'o-2', source: 'startup', sections: [overlay, pending, plan] });
    const { sections } = sectionReport(readStartFingerprintRuns(startFingerprintPath(dir)));
    expect(sections.filter((section) => section.variable).map((section) => section.marker)).toEqual(['<model-overlay name="opus">']);
    expect(sections.map((section) => section.marker)).not.toContain('(unlabelled)');
  });

  it('reports two sections that share a marker as two rows, so a changing one is not merged into a stable one', () => {
    const dir = join(root, 'report-state');
    for (let index = 0; index < 3; index += 1) {
      recordStartFingerprint(dir, {
        sessionId: `r-${index}`,
        source: 'startup',
        sections: ['plain stable body', `plain changing body ${index}`],
      });
    }
    const { sections } = sectionReport(readStartFingerprintRuns(startFingerprintPath(dir)));
    const variable = sections.filter((section) => section.changed > 0);
    expect(sections).toHaveLength(2);
    expect(variable).toHaveLength(1);
    expect(variable[0].changed).toBe(2);
  });
});

describe('omc doctor cache: report', () => {
  it('shows the section that changed as variable in 1 of 3 runs and the others as stable', async () => {
    threeRuns();
    const report = await doctorReport();
    const variable = report.sections.filter((section) => section.changed > 0);
    expect(variable).toHaveLength(1);
    expect(variable[0].changed).toBe(1);
    expect(variable[0].windowRuns).toBe(3);
  });

  it('reads the first assistant row of each session: 90% and 0% cache read share', async () => {
    const dir = join(claudeDir, 'projects', encodeProjectPath(project));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'aaaaaaaa-0000-4000-8000-000000000001.jsonl'), [
      { type: 'user', timestamp: '2026-12-17T09:59:00.000Z', message: { role: 'user', content: 'hi' } },
      assistantRow('m1', 9000, 1000),
      assistantRow('m2', 500, 0),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    writeFileSync(join(dir, 'aaaaaaaa-0000-4000-8000-000000000002.jsonl'), `${JSON.stringify(assistantRow('m3', 0, 10000))}\n`);

    const report = await doctorReport();
    const byId = new Map(report.firstTurns.map((turn) => [turn.session, turn]));
    expect(byId.get('aaaaaaaa-0000-4000-8000-000000000001')?.share).toBeCloseTo(0.9, 6);
    expect(byId.get('aaaaaaaa-0000-4000-8000-000000000002')?.share).toBe(0);
  });

  it('leaves subagent transcripts out of the sessions limit: the newer subagent file is not read as a session', async () => {
    const dir = join(claudeDir, 'projects', encodeProjectPath(project));
    const sessionId = 'bbbbbbbb-0000-4000-8000-000000000001';
    const session = join(dir, `${sessionId}.jsonl`);
    const subagent = join(dir, sessionId, 'subagents', 'agent-worker.jsonl');
    mkdirSync(join(dir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(session, `${JSON.stringify(assistantRow('m4', 9000, 1000))}\n`);
    writeFileSync(subagent, `${JSON.stringify(assistantRow('m5', 0, 10000))}\n`);
    utimesSync(session, new Date('2026-12-17T10:00:00Z'), new Date('2026-12-17T10:00:00Z'));
    utimesSync(subagent, new Date('2026-12-17T11:00:00Z'), new Date('2026-12-17T11:00:00Z'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await doctorCacheCommand({ json: true, sessions: 1 }, project)).toBe(0);
      const report = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as DoctorOutput;
      expect(report.firstTurns.map((turn) => turn.session)).toEqual([sessionId]);
      expect(report.firstTurns[0].share).toBeCloseTo(0.9, 6);
    } finally {
      log.mockRestore();
    }
  });
});

// Five runs with the notepad alternating, so that its section changes inside the window the stable-first predicate reads.
function seedAlternatingHistory(extra: Record<string, string> = {}, notes: [string, string] = [NOTE_ONE, NOTE_TWO]): void {
  for (let index = 0; index < 5; index += 1) {
    writeNotepad(notes[index % 2]);
    runStart(extra);
  }
}

describe('OMC_START_STABLE_FIRST: order only', () => {
  it('prints the same sections in the same set with the switch on', () => {
    seedAlternatingHistory();
    const off = contextOf(runStart());
    const on = contextOf(runStart({ OMC_START_STABLE_FIRST: '1' }));
    expect(on.split('\n').sort()).toEqual(off.split('\n').sort());
  }, 60_000);

  it('keeps the same sections under a budget that cuts the workspace tree block, which comes after the notepad, with and without the switch', () => {
    // The notepad (variable) comes before the tree (stable) in the context. The history is seeded without a budget, so the tree
    // is stable there. The budget is one character below the full context: the tree block is what it cuts, with or without the
    // switch. Stable-first must not move the tree ahead of the notepad before the budget selects, so the two sets stay equal.
    // The budgeted runs record no fingerprint, so the history the predicate reads stays as it was seeded.
    writeFileSync(join(project, 'visible-entry.ts'), 'export {};\n');
    const tree = { OMC_WORKSPACE_TREE: '1' };
    seedAlternatingHistory(tree, [`long-one ${'a'.repeat(600)}`, `long-two ${'b'.repeat(600)}`]);
    const full = contextOf(runHook({ ...tree, OMC_START_FINGERPRINT: '0', OMC_SESSION_START_CONTEXT_BUDGET: '100000' }));
    expect(full).toContain('<workspace-tree>');
    const budget = { ...tree, OMC_START_FINGERPRINT: '0', OMC_SESSION_START_CONTEXT_BUDGET: String(full.length - 1) };
    const off = contextOf(runHook(budget));
    const on = contextOf(runHook({ ...budget, OMC_START_STABLE_FIRST: '1' }));
    expect(off.length).toBeLessThan(full.length);
    expect(on.split('\n').sort()).toEqual(off.split('\n').sort());
  }, 60_000);

  it('moves a stable workspace tree block ahead of the variable notepad, in the output and in the fingerprint', () => {
    writeFileSync(join(project, 'visible-entry.ts'), 'export {};\n');
    const tree = { OMC_WORKSPACE_TREE: '1' };
    seedAlternatingHistory(tree);
    const off = contextOf(runStart(tree));
    const on = contextOf(runStart({ ...tree, OMC_START_STABLE_FIRST: '1' }));
    expect(off).toContain('<workspace-tree>');
    expect(on.split('\n').sort()).toEqual(off.split('\n').sort());
    expect(on.indexOf('<workspace-tree>')).toBeLessThan(off.indexOf('<workspace-tree>'));

    const runs = readStartFingerprintRuns(startFingerprintPath(omcRoot));
    // A run whose tree step ran out of its time budget has no tree block: say so, instead of failing on the order alone.
    const treeHashes = runs.map((run) => run.sections.find((section) => section.marker === '<workspace-tree>')?.sha256);
    expect(
      treeHashes.filter((hash) => hash === undefined),
      'a recorded run has no <workspace-tree> block: the tree step ran out of its time budget on this machine',
    ).toHaveLength(0);
    expect(new Set(treeHashes).size, 'the tree block changed inside the recorded runs').toBe(1);
    const treePosition = (run: (typeof runs)[number]) => run.sections.find((section) => section.marker === '<workspace-tree>')?.position;
    expect(treePosition(runs[runs.length - 1])).toBeLessThan(treePosition(runs[runs.length - 2]) ?? 0);
  }, 60_000);

  it('puts the sections that held their hash for the last five runs first and keeps the rest in order', () => {
    const stable = '[STABLE A]\nbody a';
    const alsoStable = '[STABLE B]\nbody b';
    const changing = '[CHANGING]\nbody c';
    const run = {
      at: '', session: null, source: null,
      sections: [stable, alsoStable].map((text, position) => ({
        marker: sectionMarker(text), bytes: text.length, sha256: sectionHash(text), position,
      })),
    };
    const isStable = stableSectionPredicate(Array.from({ length: 5 }, () => run));
    expect(orderStableFirst([changing, stable, alsoStable], isStable)).toEqual([stable, alsoStable, changing]);
  });

  it('treats every section as variable before five runs of history', () => {
    const text = '[STABLE A]\nbody a';
    const run = {
      at: '', session: null, source: null,
      sections: [{ marker: sectionMarker(text), bytes: text.length, sha256: sectionHash(text), position: 0 }],
    };
    const isStable = stableSectionPredicate([run]);
    expect(orderStableFirst(['[CHANGING]\nbody c', text], isStable)).toEqual(['[CHANGING]\nbody c', text]);
  });
});
