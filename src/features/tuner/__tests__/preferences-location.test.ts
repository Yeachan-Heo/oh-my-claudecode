import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTuneCommand } from '../../../cli/commands/tune.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory, UserDirective } from '../../../hooks/project-memory/types.js';
import { confirmCorrection, reviewCorrections, tunePreferences } from '../preferences.js';
import { readTunerState, setTunerMode } from '../state.js';
import { HOUR, readCalls, sandbox, setAnswer, writeSessionIn, writeTranscript, type Sandbox } from './helpers.js';

// The identity of a checkout is unknown while `unknownCheckout.on` is set; otherwise the real identity is used.
const unknownCheckout = vi.hoisted(() => ({ on: false }));
vi.mock('../../../lib/memory-location.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/memory-location.js')>();
  return { ...actual, checkoutIdentity: (dir: string) => (unknownCheckout.on ? null : actual.checkoutIdentity(dir)) };
});

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const SWITCHES = ['OMC_MEMORY', 'HOME', 'USERPROFILE'] as const;

let box: Sandbox & { restore: () => void };
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  box = sandbox();
  for (const name of SWITCHES) saved.set(name, process.env[name]);
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  box.restore();
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=tuner', '-c', 'user.email=tuner@example.invalid', ...args], { cwd, stdio: 'ignore' });
}

// A git repository at box.project with one linked worktree beside it.
function repoWithWorktree(): { main: string; wt: string } {
  const main = box.project;
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  const wt = join(box.root, 'wt');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  return { main, wt: realpathSync(wt) };
}

async function memoryAt(root: string, userDirectives: UserDirective[]): Promise<void> {
  const memory: ProjectMemory = {
    version: SCHEMA_VERSION,
    lastScanned: NOW,
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives,
  } as ProjectMemory;
  await saveProjectMemory(root, memory);
}

const tabsDirective: UserDirective = {
  id: 'dir-tabs', timestamp: NOW - 2 * HOUR, directive: 'Use tabs', context: '', source: 'explicit', priority: 'normal',
};

const noCorrection = JSON.stringify({ correction: '', evidence: '' });

describe('tuner memory location', () => {
  it('run and review of a linked worktree address the memory of its main worktree', async () => {
    process.env.OMC_MEMORY = '1';
    const { main, wt } = repoWithWorktree();
    setTunerMode(main, 'on');
    await memoryAt(main, [tabsDirective]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    await tunePreferences({ directory: main, now: NOW });

    const fromMain = await reviewCorrections({ directory: main });
    const fromWorktree = await reviewCorrections({ directory: wt });
    expect(fromMain.lines.join('\n')).toContain('Use spaces');
    expect(fromWorktree.lines).toEqual(fromMain.lines);
  });

  it('a linked worktree checks its own messages, though the main worktree checked later', async () => {
    process.env.OMC_MEMORY = '1';
    const { main, wt } = repoWithWorktree();
    setTunerMode(main, 'on');
    setTunerMode(wt, 'on');
    await memoryAt(main, [tabsDirective]);
    // The worktree message is older than the main worktree's check: a shared check time would skip it.
    writeSessionIn(box, wt, 'sess-wt', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR).toISOString() }]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, noCorrection);

    await tunePreferences({ directory: main, now: NOW });
    await tunePreferences({ directory: wt, now: NOW });

    const calls = readCalls(box);
    expect(calls).toHaveLength(2);
    expect(calls[0].prompt).not.toContain('we use spaces now');
    expect(calls[1].prompt).toContain('we use spaces now');
  });

  it('a checkout does not send again a message it has checked, and the project memory keeps no check time', async () => {
    process.env.OMC_MEMORY = '1';
    const { main } = repoWithWorktree();
    setTunerMode(main, 'on');
    await memoryAt(main, [tabsDirective]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, noCorrection);

    await tunePreferences({ directory: main, now: NOW });
    await tunePreferences({ directory: main, now: NOW });

    expect(readCalls(box)).toHaveLength(1);
    const memory = await loadProjectMemory(main);
    expect(memory?.userDirectives[0].checkedAt).toBeUndefined();
  });

  it('a checkout without a check time of its own does not send the messages older than the confirmation of a directive', async () => {
    process.env.OMC_MEMORY = '1';
    const { main, wt } = repoWithWorktree();
    setTunerMode(main, 'on');
    setTunerMode(wt, 'on');
    await memoryAt(main, [tabsDirective]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));
    await tunePreferences({ directory: main, now: NOW });
    const id = (await loadProjectMemory(main))!.userDirectives[0].provisional!.id;
    await confirmCorrection({ directory: main, id });
    const confirmedAt = (await loadProjectMemory(main))!.userDirectives[0].confirmedAt!;

    // The older message would revert the confirmed text; only the newer one is new to the worktree.
    const wtTranscript = writeSessionIn(box, wt, 'sess-wt', [
      { role: 'user', text: 'we use tabs after all', ts: new Date(confirmedAt - HOUR).toISOString() },
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(confirmedAt + 1000).toISOString() },
    ]);
    // The tuner reads a transcript only when its mtime is after confirmedAt, and the file system stamps mtime from a coarser clock than Date.now(),
    // so a fresh file could read earlier than confirmedAt. Its mtime is set after the confirmation, independent of the clock resolution.
    utimesSync(wtTranscript, new Date(confirmedAt + 2000), new Date(confirmedAt + 2000));
    setAnswer(box, noCorrection);

    await tunePreferences({ directory: wt, now: NOW });

    const calls = readCalls(box);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('Please fix the lint errors.');
    expect(calls[1].prompt).not.toContain('we use tabs after all');
  });

  it('a linked worktree moved by mv is checked without OMC_MEMORY, as the `.` checkout', async () => {
    delete process.env.OMC_MEMORY;
    const { wt } = repoWithWorktree();
    const moved = join(box.root, 'moved');
    renameSync(wt, moved);
    const movedRoot = realpathSync(moved);
    setTunerMode(movedRoot, 'on');
    await memoryAt(movedRoot, [tabsDirective]);
    writeSessionIn(box, movedRoot, 'sess-moved', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    const report = await tunePreferences({ directory: movedRoot, now: NOW });

    expect(report.lines.join('\n')).not.toContain('nothing is checked or saved');
    expect(report.calls).toBe(1);
    const review = await reviewCorrections({ directory: movedRoot });
    expect(review.lines.join('\n')).toContain('Use spaces');
  });

  it('a linked worktree moved by mv is refused under OMC_MEMORY=1, as its memory location is', async () => {
    process.env.OMC_MEMORY = '1';
    const { wt } = repoWithWorktree();
    const moved = join(box.root, 'moved');
    renameSync(wt, moved);
    const movedRoot = realpathSync(moved);
    setTunerMode(movedRoot, 'on');
    await memoryAt(movedRoot, [tabsDirective]);
    writeSessionIn(box, movedRoot, 'sess-moved', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    const report = await tunePreferences({ directory: movedRoot, now: NOW });

    expect(report.lines.join('\n')).toContain('Memory location refused:');
    expect(report.calls).toBe(0);
    expect(readCalls(box)).toHaveLength(0);
  });

  it('unreadable answers are counted per checkout: a worktree does not take over the count of the main worktree', async () => {
    process.env.OMC_MEMORY = '1';
    const { main, wt } = repoWithWorktree();
    setTunerMode(main, 'on');
    setTunerMode(wt, 'on');
    await memoryAt(main, [tabsDirective]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    writeSessionIn(box, wt, 'sess-wt', [{ role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, 'I think the user means spaces.');

    await tunePreferences({ directory: main, now: NOW });
    await tunePreferences({ directory: main, now: NOW + HOUR });
    const worktree = await tunePreferences({ directory: wt, now: NOW + 2 * HOUR });

    expect(worktree.lines.join('\n')).toContain('checked again on the next run');
    expect(worktree.lines.join('\n')).not.toContain('passed over');
  });

  it('a checkout whose identity is unknown writes nothing and gives the reason', async () => {
    process.env.OMC_MEMORY = '1';
    const { main } = repoWithWorktree();
    setTunerMode(main, 'on');
    await memoryAt(main, [tabsDirective]);
    writeSessionIn(box, main, 'sess-main', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    unknownCheckout.on = true;
    const report = await tunePreferences({ directory: main, now: NOW }).finally(() => {
      unknownCheckout.on = false;
    });

    expect(report.lines.join('\n')).toContain('nothing is checked or saved');
    expect(report.calls).toBe(0);
    expect(readCalls(box)).toHaveLength(0);
    expect((await loadProjectMemory(main))!.userDirectives[0].provisional).toBeUndefined();
    expect(readTunerState(main).checkedAt?.['dir-tabs']).toBeUndefined();
  });

  it('an old numeric checkedAt in the project memory is read as the start of a checkout without a check of its own', async () => {
    setTunerMode(box.project, 'on');
    await memoryAt(box.project, [{ ...tabsDirective, checkedAt: NOW - HOUR / 2 }]);
    writeTranscript(box, 'sess-old', [
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 4).toISOString() },
    ]);
    setAnswer(box, noCorrection);

    await tunePreferences({ directory: box.project, now: NOW });

    const calls = readCalls(box);
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain('we use spaces now');
    expect(calls[0].prompt).not.toContain('Please fix the lint errors.');
  });

  it('a refused memory location is a report line with its reason and no stack trace', async () => {
    process.env.OMC_MEMORY = '1';
    const home = join(box.root, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    setTunerMode(home, 'on');

    const report = await tunePreferences({ directory: home, now: NOW });

    const text = report.lines.join('\n');
    expect(text).toContain('Memory location refused:');
    expect(text).not.toContain('    at ');
    expect(report.calls).toBe(0);
  });

  it('tune review reports a refused memory location with its reason, exit code 1, and no stack trace', async () => {
    process.env.OMC_MEMORY = '1';
    const home = join(box.root, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const errors: string[] = [];
    const code = await runTuneCommand(['review'], { cwd: home, log: () => {}, error: (line) => errors.push(line) });

    expect(code).toBe(1);
    const text = errors.join('\n');
    expect(text).toContain('Memory location refused:');
    expect(text).not.toContain('    at ');
  });
});
