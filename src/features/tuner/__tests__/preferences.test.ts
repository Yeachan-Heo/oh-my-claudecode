import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { formatContextSummary } from '../../../hooks/project-memory/formatter.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory, UserDirective } from '../../../hooks/project-memory/types.js';
import { confirmCorrection, parseCorrection, rejectCorrection, reviewCorrections, tunePreferences } from '../preferences.js';
import { readTunerState, setTunerMode, writeTunerState } from '../state.js';
import { HOUR, readCalls, sandbox, setAnswer, writeSubagentTranscript, writeTranscript, type Sandbox } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const noCorrection = JSON.stringify({ correction: '', evidence: '' });

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

async function memoryWithDirective(text: string, timestamp: number): Promise<void> {
  await memoryWithDirectives([{ id: 'dir-tabs', timestamp, directive: text, context: '', source: 'explicit', priority: 'normal' }]);
}

async function memoryWithDirectives(userDirectives: UserDirective[]): Promise<void> {
  const memory: ProjectMemory = {
    version: SCHEMA_VERSION,
    lastScanned: NOW,
    projectRoot: box.project,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives,
  } as ProjectMemory;
  await saveProjectMemory(box.project, memory);
}

async function directives(): Promise<UserDirective[]> {
  return (await loadProjectMemory(box.project))?.userDirectives ?? [];
}

// A directive "Use tabs" from earlier, and a later user statement that corrects it.
async function setUpCorrection(evidence: string): Promise<void> {
  setTunerMode(box.project, 'on');
  await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
  writeTranscript(box, 'sess-later', [
    { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
    { role: 'user', text: evidence, ts: new Date(NOW - HOUR / 2).toISOString() },
  ]);
  setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence }));
}

describe('preference tuner', () => {
  it('reads the user statements of the session only: a subagent transcript is not a user message', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Always run tests', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() }]);
    writeSubagentTranscript(box, 'sess-later', 'a1', [
      { role: 'user', text: 'Do not run tests in this task', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, JSON.stringify({ correction: 'Do not run tests', evidence: 'Do not run tests in this task' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect((await directives())[0].provisional).toBeUndefined();
    expect(readCalls(box)[0].prompt).not.toContain('Do not run tests in this task');
  });

  it.each<[string, Record<string, unknown>]>([
    ['isSidechain', { isSidechain: true }],
    ['isMeta', { isMeta: true }],
    ['isCompactSummary', { isCompactSummary: true }],
  ])('a user record flagged %s is not a user statement', async (_flag, extra) => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR).toISOString(), extra }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readCalls(box)).toHaveLength(0);
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a task-notification the host wrote is not a user statement, even when its result repeats the instruction', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Always run tests', NOW - 2 * HOUR);
    const notification = '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<result>Do not run tests in this task</result>\n</task-notification>';
    writeTranscript(box, 'sess-later', [{ role: 'user', text: notification, ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Do not run tests', evidence: 'Do not run tests in this task' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readCalls(box)).toHaveLength(0);
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it.each(['bash-stderr', 'local-command-stderr', 'local-command-caveat'])('a %s block the host wrote is not a user statement', async (tag) => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Always run tests', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: `<${tag}>Do not run tests in this task</${tag}>`, ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Do not run tests', evidence: 'Do not run tests in this task' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readCalls(box)).toHaveLength(0);
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('keeps what the user typed in a mixed record and cuts the host block out of the prompt', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [
      { role: 'user', text: 'we use spaces now\n<system-reminder>Always run tests</system-reminder>', ts: new Date(NOW - HOUR).toISOString() },
    ]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readCalls(box)[0].prompt).toContain('we use spaces now');
    expect(readCalls(box)[0].prompt).not.toContain('Always run tests');
    expect((await directives())[0].provisional?.text).toBe('Use spaces');
  });

  it('reads the JSON object of an answer that has words or a code fence around it', () => {
    expect(parseCorrection('Here is the answer:\n```json\n{"correction": "Use spaces", "evidence": "we use spaces now"}\n```\nHope it helps.'))
      .toEqual({ correction: 'Use spaces', evidence: 'we use spaces now' });
    expect(parseCorrection('no object here')).toBeNull();
  });

  it('a quote that no later message holds makes the answer unreadable: the check time stays and the next run asks again', async () => {
    await setUpCorrection('we use spaces now');
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'something the user did not write' }));

    const first = await tunePreferences({ directory: box.project, now: NOW });
    expect(first.lines.join('\n')).toContain('checked again on the next run');
    expect((await directives())[0].checkedAt).toBeUndefined();

    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));
    await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(readCalls(box)).toHaveLength(2);
    expect(readCalls(box)[1].prompt).toContain('we use spaces now');
    expect((await directives())[0].provisional?.text).toBe('Use spaces');
  });

  it('proposes a provisional correction with its quote; the start context shows it when the tuner is on', async () => {
    await setUpCorrection('we use spaces now');

    await tunePreferences({ directory: box.project, now: NOW });

    const [directive] = await directives();
    expect(directive.directive).toBe('Use tabs');
    expect(directive.provisional).toMatchObject({ text: 'Use spaces', evidence: 'we use spaces now', proposedAt: NOW });
    expect(directive.provisional?.id).toMatch(/^prv-[0-9a-f]{8}$/);
    expect(readCalls(box)[0].argv).toContain('--no-session-persistence');

    const memory = await loadProjectMemory(box.project);
    expect(formatContextSummary(memory!, { tunerOn: true, now: NOW })).toContain('- note (provisional): Use spaces');
  });

  it('the start context keeps the old text and reports the waiting correction when the tuner is off', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    setTunerMode(box.project, 'off');

    const memory = await loadProjectMemory(box.project);
    const summary = formatContextSummary(memory!, { tunerOn: false, now: NOW });
    expect(summary).toContain('Use tabs');
    expect(summary).not.toContain('(provisional)');
    expect(summary).toContain('1 corrections await review');
    expect((await directives())[0].provisional?.text).toBe('Use spaces');
  });

  it('review lists the id; confirm makes the new text the directive and drops the proposal', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    const id = (await directives())[0].provisional!.id;

    const listed = await reviewCorrections({ directory: box.project, cursor: 0 });
    expect(listed.lines.join('\n')).toContain(id);

    const before = Date.now();
    await confirmCorrection({ directory: box.project, id });
    const [directive] = await directives();
    expect(directive.directive).toBe('Use spaces');
    expect(directive.provisional).toBeUndefined();
    expect(directive.confirmedAt).toBeGreaterThanOrEqual(before);
  });

  it('reject keeps the old text and drops the proposal', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    const id = (await directives())[0].provisional!.id;

    await rejectCorrection({ directory: box.project, id });

    const [directive] = await directives();
    expect(directive.directive).toBe('Use tabs');
    expect(directive.provisional).toBeUndefined();
  });

  it('a quote that is not in any later statement is not a proposal', async () => {
    await setUpCorrection('we never said this');
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'something the user did not write' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a quote of fewer than 12 characters is not a proposal, even when a later message contains it', async () => {
    await setUpCorrection('we use spaces now');
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'use' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a message beyond the first 30 is sent in a second batch of the same run', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    const messages = Array.from({ length: 31 }, (_, index) => ({
      role: 'user' as const,
      text: index === 30 ? 'we use spaces now' : `Please fix lint error ${index}.`,
      ts: new Date(NOW - HOUR + index * 1000).toISOString(),
    }));
    writeTranscript(box, 'sess-later', messages);
    setAnswer(box, JSON.stringify({ correction: '', evidence: '' }));

    await tunePreferences({ directory: box.project, now: NOW });

    const calls = readCalls(box);
    expect(calls).toHaveLength(2);
    expect(calls[0].prompt).not.toContain('we use spaces now');
    expect(calls[1].prompt).toContain('we use spaces now');
  });

  it('a directive checked longest ago goes first, so the daily limit reaches the other directive the next day', async () => {
    setTunerMode(box.project, 'on');
    process.env.OMC_TUNER_DAILY_CALLS = '1';
    await memoryWithDirective('Use tabs', NOW - 3 * HOUR);
    const memory = (await loadProjectMemory(box.project))!;
    memory.userDirectives.push({ id: 'dir-semi', timestamp: NOW - 3 * HOUR, directive: 'Use semicolons', context: '', source: 'explicit', priority: 'normal' });
    await saveProjectMemory(box.project, memory);
    writeTranscript(box, 'sess-day-1', [{ role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: '', evidence: '' }));

    await tunePreferences({ directory: box.project, now: NOW });
    writeTranscript(box, 'sess-day-2', [{ role: 'user', text: 'Please fix the lint errors again.', ts: new Date(NOW + 24 * HOUR).toISOString() }]);
    await tunePreferences({ directory: box.project, now: NOW + 25 * HOUR });

    const calls = readCalls(box);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('Use semicolons');
  });

  it('a backlog over the daily limit is checked on the next day: the message that was not sent is in the next day\'s first batch', async () => {
    setTunerMode(box.project, 'on');
    process.env.OMC_TUNER_DAILY_CALLS = '1';
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    const messages = Array.from({ length: 31 }, (_, index) => ({
      role: 'user' as const,
      text: index === 30 ? 'we use spaces now' : `Please fix lint error ${index}.`,
      ts: new Date(NOW - HOUR + index * 1000).toISOString(),
    }));
    writeTranscript(box, 'sess-later', messages);
    setAnswer(box, JSON.stringify({ correction: '', evidence: '' }));

    await tunePreferences({ directory: box.project, now: NOW });
    expect(readCalls(box)).toHaveLength(1);

    await tunePreferences({ directory: box.project, now: NOW + 25 * HOUR });

    const calls = readCalls(box);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('we use spaces now');
  });

  it('an answer that is not the JSON object keeps the messages for the next run', async () => {
    await setUpCorrection('we use spaces now');
    setAnswer(box, 'I think the user means spaces.');

    const first = await tunePreferences({ directory: box.project, now: NOW });
    expect(first.lines.join('\n')).toContain('not the expected JSON object');

    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));
    await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(readCalls(box)).toHaveLength(2);
    expect((await directives())[0].provisional?.text).toBe('Use spaces');
  });

  it('a quote that only the assistant wrote is not a proposal', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'assistant', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a confirmed correction is not reverted on the basis of a message written before the confirmation', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    const id = (await directives())[0].provisional!.id;
    await confirmCorrection({ directory: box.project, id });
    // The first run checked up to the message at NOW - HOUR / 2. This message is newer than that check but older than the confirmation.
    writeTranscript(box, 'sess-later', [
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() },
      { role: 'user', text: 'we use tabs after all', ts: new Date(NOW - HOUR / 4).toISOString() },
    ]);
    setAnswer(box, JSON.stringify({ correction: 'Use tabs', evidence: 'we use tabs after all' }));

    const again = await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(again.calls).toBe(0);
    expect((await directives())[0].directive).toBe('Use spaces');
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a check time is written into the entry of this checkout; the entries of the other checkouts stay', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR / 2).toISOString() }]);
    setAnswer(box, noCorrection);
    writeTunerState(box.project, { ...readTunerState(box.project), checkedAt: { 'dir-tabs': { 'worktrees/other': NOW - HOUR } } });

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readTunerState(box.project).checkedAt?.['dir-tabs']).toEqual({ 'worktrees/other': NOW - HOUR, '.': NOW - HOUR / 2 });
  });

  it('a subscription limit error pauses the tuners: the next run makes no model call', async () => {
    await setUpCorrection('we use spaces now');
    process.env.FAKE_MODE = 'subscription';
    const first = await tunePreferences({ directory: box.project, now: NOW });
    expect(first.lines.join('\n')).toContain('provider limit error');

    process.env.FAKE_MODE = '';
    const second = await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(second.lines.join('\n')).toContain('paused');
    expect(readCalls(box)).toHaveLength(1);
  });

  it('keeps the end of a long later message in the prompt, and checks the evidence against the whole message', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    const long = `${'x'.repeat(6000)} we use spaces now`;
    writeTranscript(box, 'sess-later', [{ role: 'user', text: long, ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    await tunePreferences({ directory: box.project, now: NOW });

    expect(readCalls(box)[0].prompt.length).toBeLessThan(4000);
    expect(readCalls(box)[0].prompt).toContain('we use spaces now');
    expect((await directives())[0].provisional?.text).toBe('Use spaces');
  });

  it('does nothing while the tuner is off, with no model call', async () => {
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: 'we use spaces now' }));

    const report = await tunePreferences({ directory: box.project, now: NOW });

    expect(report.calls).toBe(0);
    expect(readCalls(box)).toHaveLength(0);
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('does not ask again about a directive that has no user message after its last check', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [{ role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: '', evidence: '' }));

    await tunePreferences({ directory: box.project, now: NOW });
    const again = await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(readCalls(box)).toHaveLength(1);
    expect(again.calls).toBe(0);
  });

  it('a rejected correction is not proposed again when a later message says it once more', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    const id = (await directives())[0].provisional!.id;
    await rejectCorrection({ directory: box.project, id });

    writeTranscript(box, 'sess-next', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW + HOUR / 2).toISOString() }]);
    const report = await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(report.lines.join('\n')).toContain('rejected before');
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a rejected correction worded with another case and a final period is not proposed again', async () => {
    await setUpCorrection('we use spaces now');
    await tunePreferences({ directory: box.project, now: NOW });
    const id = (await directives())[0].provisional!.id;
    await rejectCorrection({ directory: box.project, id });

    writeTranscript(box, 'sess-next', [{ role: 'user', text: 'we use spaces now', ts: new Date(NOW + HOUR / 2).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'use spaces.', evidence: 'we use spaces now' }));
    const report = await tunePreferences({ directory: box.project, now: NOW + HOUR });

    expect(report.lines.join('\n')).toContain('rejected before');
    expect((await directives())[0].provisional).toBeUndefined();
  });

  it('a batch the model cannot read three runs in a row is passed over and reported; the newer message is checked next', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithDirective('Use tabs', NOW - 2 * HOUR);
    writeTranscript(box, 'sess-later', [
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'we use semicolons now', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, 'I think the user means semicolons.');
    const lines: string[] = [];
    for (const hours of [0, 25, 50]) lines.push(...(await tunePreferences({ directory: box.project, now: NOW + hours * HOUR })).lines);

    expect(lines.join('\n')).toContain('3 unreadable answers in a row; the messages up to');
    expect(readTunerState(box.project).checkedAt?.['dir-tabs']).toEqual({ '.': NOW - HOUR / 2 });

    writeTranscript(box, 'sess-later', [
      { role: 'user', text: 'Please fix the lint errors.', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'we use semicolons now', ts: new Date(NOW - HOUR / 2).toISOString() },
      { role: 'user', text: 'we use semicolons from now on', ts: new Date(NOW - HOUR / 4).toISOString() },
    ]);
    setAnswer(box, JSON.stringify({ correction: 'Use semicolons', evidence: 'we use semicolons from now on' }));
    await tunePreferences({ directory: box.project, now: NOW + 75 * HOUR });

    const calls = readCalls(box);
    expect(calls).toHaveLength(4);
    expect(calls[3].prompt).toContain('we use semicolons from now on');
    expect(calls[3].prompt).not.toContain('Please fix the lint errors.');
    expect((await directives())[0].provisional?.text).toBe('Use semicolons');
  });
});
