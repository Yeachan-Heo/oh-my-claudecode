/**
 * Stall warning (OMC_STALL_WARNING=log|warn, scripts/lib/stall-warning.mjs). Different calls that keep returning results already
 * seen: after six responses in a row that bring nothing new, one note for the model and one system message for the user, once per
 * streak. Sleep and gh run watch count for nothing, short responses count for nothing, a successful edit and a compact or clear
 * start the count again, subagents count apart, log mode is silent, off makes no file, a corrupted state file is tolerated.
 *
 * The module tests run in process with HOME in a temp dir; the PostToolUse tests run post-tool-verifier.mjs as Claude Code runs it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { clearStallWarningSession, evaluateStallWarning, stallLogPathOf, stallStatePath } from '../../scripts/lib/stall-warning.mjs';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const VERIFIER = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
vi.setConfig({ testTimeout: 180_000 });

// Known results, each over 32 bytes.
const R = [
  'Result A: the first file holds the line alpha and nothing else useful here.',
  'Result B: the second file holds the line beta and nothing else useful here.',
  'Result C: the third file holds the line gamma and nothing else useful here.',
  'Result D: the fourth file holds the line delta and nothing else useful here.',
  'Result E: the fifth file holds the line epsilon and nothing else useful here.',
];

const CLEANUPS = [];
afterAll(() => {
  for (const dir of CLEANUPS.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A fresh home and project directory (siblings): for a directory outside git the state root is <home>/.omc. */
function lane() {
  const root = mkdtempSync(join(tmpdir(), 'stall-warning-'));
  CLEANUPS.push(root);
  const home = join(root, 'home');
  const proj = join(root, 'proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(proj, { recursive: true });
  return { home, proj };
}

const STATE_ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_PLUGIN_ROOT', 'OMC_STATE_DIR'];

/** Runs fn with HOME in the lane (the state root of the module follows it), then restores the variables. */
async function inHome(home, fn) {
  const saved = Object.fromEntries(STATE_ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.OMC_STATE_DIR;
  try {
    return await fn();
  } finally {
    for (const key of STATE_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/** A Read of an invented file with the given result. */
const read = (session, index, response, agent = '') => ({
  session_id: session,
  ...(agent ? { agent_id: agent } : {}),
  tool_name: 'Read',
  tool_input: { file_path: `/invented/file-${index}.md` },
  tool_response: response,
});

/** Feeds the inputs to the module in order; returns the result of each call. */
async function feed(home, proj, env, inputs) {
  return inHome(home, async () => {
    const outs = [];
    for (const data of inputs) outs.push(await evaluateStallWarning(data, proj, env));
    return outs;
  });
}

const indexesOf = (outs) => outs.map((out, index) => (out ? index : -1)).filter((index) => index >= 0);

describe('stall warning (module)', () => {
  it('different reads with known results: exactly one note, at the sixth response that brings nothing new', async () => {
    const { home, proj } = lane();
    const inputs = Array.from({ length: 12 }, (_, i) => read('s-loop', i, R[i % 3]));
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, inputs);
    expect(indexesOf(outs)).toEqual([8]);
    expect(outs[8]).toEqual({
      note: expect.stringContaining('[stall warning]'),
      systemMessage: expect.stringContaining('stalled'),
    });
  });

  it('a new result starts a new streak: one note per streak', async () => {
    const { home, proj } = lane();
    // The first run of six repeats ends at index 8; the new result D at index 9 starts the next streak, which ends at index 15.
    const order = [0, 1, 2, 0, 1, 2, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2];
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, order.map((k, i) => read('s-streaks', i, R[k])));
    expect(indexesOf(outs)).toEqual([8, 15]);
  });

  it('log mode: nothing is returned, the streak is written to the log without the text of the results', async () => {
    const { home, proj } = lane();
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'log' }, Array.from({ length: 9 }, (_, i) => read('s-log', i, R[i % 3])));
    expect(outs.every((out) => out === null)).toBe(true);
    const logPath = await inHome(home, async () => stallLogPathOf(await stallStatePath(proj, read('s-log', 0, ''))));
    const text = readFileSync(logPath, 'utf8');
    const rows = text.trimEnd().split('\n').map((row) => JSON.parse(row));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: 's-log', kind: 'stall', tool: 'Read', streak: 6 });
    expect(text).not.toContain('Result');
  });

  it('sleep and gh run watch count for nothing and create no state file', async () => {
    const { home, proj } = lane();
    const response = 'Waited for the run to finish; the status did not change in the last poll.';
    const sleeps = Array.from({ length: 10 }, () => ({ session_id: 's-poll', tool_name: 'Bash', tool_input: { command: 'sleep 30' }, tool_response: response }));
    const watches = Array.from({ length: 10 }, () => ({ session_id: 's-poll', tool_name: 'Bash', tool_input: { command: 'gh run watch 123' }, tool_response: response }));
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, [...sleeps, ...watches]);
    expect(outs.every((out) => out === null)).toBe(true);
    const statePath = await inHome(home, async () => stallStatePath(proj, sleeps[0]));
    expect(existsSync(statePath)).toBe(false);
  });

  it('a series of git add without output gives nothing', async () => {
    const { home, proj } = lane();
    const adds = Array.from({ length: 10 }, () => ({ session_id: 's-add', tool_name: 'Bash', tool_input: { command: 'git add src/invented.ts' }, tool_response: '' }));
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, adds);
    expect(outs.every((out) => out === null)).toBe(true);
  });

  it('responses under 32 bytes count neither as new nor as repeated', async () => {
    const { home, proj } = lane();
    const short = (index) => read('s-short', 100 + index, 'ok');
    // R0, R1 and R2 are new; R0 and R1 repeat (streak 2); ten short responses change nothing; then R2, R0, R1, R2 make the streak six.
    const inputs = [
      read('s-short', 0, R[0]), read('s-short', 1, R[1]), read('s-short', 2, R[2]),
      read('s-short', 3, R[0]), read('s-short', 4, R[1]),
      ...Array.from({ length: 10 }, (_, i) => short(i)),
      read('s-short', 20, R[2]), read('s-short', 21, R[0]), read('s-short', 22, R[1]), read('s-short', 23, R[2]),
    ];
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, inputs);
    expect(indexesOf(outs)).toEqual([inputs.length - 1]);
  });

  it('a successful edit starts the count again', async () => {
    const { home, proj } = lane();
    const edit = { session_id: 's-edit', tool_name: 'Edit', tool_input: { file_path: '/invented/file-7.md', old_string: 'a', new_string: 'b' }, tool_response: 'The file /invented/file-7.md has been updated successfully.' };
    // Without the edit, index 8 would be the sixth repeat in a row and give the note; the successful edit at index 7 resets the count.
    const inputs = [
      read('s-edit', 0, R[0]), read('s-edit', 1, R[1]), read('s-edit', 2, R[2]),
      read('s-edit', 3, R[0]), read('s-edit', 4, R[1]), read('s-edit', 5, R[2]), read('s-edit', 6, R[0]),
      edit,
      read('s-edit', 8, R[0]), read('s-edit', 9, R[1]), read('s-edit', 10, R[2]), read('s-edit', 11, R[0]),
    ];
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, inputs);
    expect(outs.every((out) => out === null)).toBe(true);
  });

  it('a successful notebook edit starts the count again', async () => {
    const { home, proj } = lane();
    // The notebook edit answers with R[0], a text already seen, so without the reset it would be the sixth repeat in a row at index 8.
    const notebookEdit = { session_id: 's-notebook', tool_name: 'NotebookEdit', tool_input: { notebook_path: '/invented/notebook-7.ipynb', new_source: 'b' }, tool_response: R[0] };
    const inputs = [
      read('s-notebook', 0, R[0]), read('s-notebook', 1, R[1]), read('s-notebook', 2, R[2]),
      read('s-notebook', 3, R[0]), read('s-notebook', 4, R[1]), read('s-notebook', 5, R[2]), read('s-notebook', 6, R[0]),
      notebookEdit,
      read('s-notebook', 8, R[1]), read('s-notebook', 9, R[2]), read('s-notebook', 10, R[0]), read('s-notebook', 11, R[1]),
    ];
    const outs = await feed(home, proj, { OMC_STALL_WARNING: 'warn' }, inputs);
    expect(outs.every((out) => out === null)).toBe(true);
  });

  it('a compact or clear forgets the counts: re-reading gives nothing, while without it the same re-reads give a note', async () => {
    const { home, proj } = lane();
    const env = { OMC_STALL_WARNING: 'warn' };
    const before = Array.from({ length: 5 }, (_, i) => read('s-compact', i, R[i]));
    const after = [...Array.from({ length: 5 }, (_, i) => read('s-compact', i, R[i])), read('s-compact', 5, R[0])];
    const controlBefore = Array.from({ length: 5 }, (_, i) => read('s-kept', i, R[i]));
    const controlAfter = [...Array.from({ length: 5 }, (_, i) => read('s-kept', i, R[i])), read('s-kept', 5, R[0])];
    await feed(home, proj, env, before);
    await feed(home, proj, env, controlBefore);
    await inHome(home, () => clearStallWarningSession(proj, 's-compact'));
    const outs = await feed(home, proj, env, after);
    expect(outs.every((out) => out === null)).toBe(true);
    const control = await feed(home, proj, env, controlAfter);
    expect(indexesOf(control)).toEqual([5]);
  });

  it('subagents have separate counters', async () => {
    const { home, proj } = lane();
    const env = { OMC_STALL_WARNING: 'warn' };
    const first = [];
    const second = [];
    for (let i = 0; i < 9; i += 1) {
      first.push(read('s-agents', i, R[i % 3], 'agent-one'));
      second.push(read('s-agents', 100 + i, `Unique result ${i} of the second agent, long enough to be counted.`, 'agent-two'));
    }
    // Interleaved: the new results of agent-two do not reset the streak of agent-one.
    const outs = [];
    for (let i = 0; i < 9; i += 1) outs.push(...(await feed(home, proj, env, [first[i], second[i]])));
    const firstOuts = outs.filter((_, index) => index % 2 === 0);
    const secondOuts = outs.filter((_, index) => index % 2 === 1);
    expect(indexesOf(firstOuts)).toEqual([8]);
    expect(indexesOf(secondOuts)).toEqual([]);
  });

  it('a corrupted state file is tolerated and the count starts from nothing', async () => {
    const { home, proj } = lane();
    const env = { OMC_STALL_WARNING: 'warn' };
    await feed(home, proj, env, [read('s-corrupt', 0, R[0]), read('s-corrupt', 1, R[1]), read('s-corrupt', 2, R[2])]);
    const statePath = await inHome(home, async () => stallStatePath(proj, read('s-corrupt', 0, '')));
    writeFileSync(statePath, '{not json');
    const afterText = await feed(home, proj, env, Array.from({ length: 9 }, (_, i) => read('s-corrupt', i, R[i % 3])));
    expect(indexesOf(afterText)).toEqual([8]);
    writeFileSync(statePath, JSON.stringify({ hashes: 'x', streak: 'many', notified: 1 }));
    const afterShape = await feed(home, proj, env, [read('s-corrupt', 50, R[0])]);
    expect(afterShape).toEqual([null]);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).hashes).toHaveLength(1);
  });

  it('switch off (unset, or any value but log and warn) creates no state file and no log', async () => {
    const { home, proj } = lane();
    const inputs = Array.from({ length: 12 }, (_, i) => read('s-off', i, R[i % 3]));
    const unset = await feed(home, proj, {}, inputs);
    const other = await feed(home, proj, { OMC_STALL_WARNING: 'on' }, inputs);
    expect([...unset, ...other].every((out) => out === null)).toBe(true);
    const statePath = await inHome(home, async () => stallStatePath(proj, inputs[0]));
    expect(existsSync(statePath)).toBe(false);
    expect(existsSync(stallLogPathOf(statePath))).toBe(false);
  });
});

/** The PostToolUse hook as Claude Code runs it: stdin JSON, the hook output parsed. */
function postTool(home, cwd, extraEnv, data) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('OMC_') || name === 'CLAUDE_PLUGIN_ROOT') delete env[name];
  }
  const result = spawnSync(process.execPath, [VERIFIER], {
    cwd,
    input: JSON.stringify({ hook_event_name: 'PostToolUse', cwd, transcript_path: '/invented/transcript.jsonl', tool_use_id: 'tu-stall', ...data }),
    encoding: 'utf8',
    env: { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), OMC_JEV_QUIET: '1', ...extraEnv },
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`post-tool-verifier exited ${result.status} (${result.error?.message ?? 'no error'}): ${String(result.stderr ?? '')}`);
  }
  const stdout = String(result.stdout ?? '');
  return stdout.trim() ? JSON.parse(stdout) : {};
}

const contextOf = (out) => String(out.hookSpecificOutput?.additionalContext ?? '');

/** The stall files under a directory, by name. */
function stallFilesUnder(dir) {
  try {
    return readdirSync(dir, { recursive: true }).map(String).filter((name) => name.includes('stall'));
  } catch {
    return [];
  }
}

describe('stall warning in PostToolUse (post-tool-verifier.mjs)', () => {
  it('warn: the note reaches the model and the system message the user, once, at the sixth response', () => {
    const { home, proj } = lane();
    const outs = Array.from({ length: 12 }, (_, i) => postTool(home, proj, { OMC_STALL_WARNING: 'warn' }, read('s-hook', i, R[i % 3])));
    const noted = outs.map((out, i) => (contextOf(out).includes('[stall warning]') ? i : -1)).filter((i) => i >= 0);
    const messaged = outs.map((out, i) => (out.systemMessage ? i : -1)).filter((i) => i >= 0);
    expect(noted).toEqual([8]);
    expect(messaged).toEqual([8]);
    expect(outs[8].systemMessage).toContain('stalled');
  });

  it('log: nothing is shown, the streak is in the log', async () => {
    const { home, proj } = lane();
    const outs = Array.from({ length: 9 }, (_, i) => postTool(home, proj, { OMC_STALL_WARNING: 'log' }, read('s-hook-log', i, R[i % 3])));
    expect(outs.some((out) => out.systemMessage !== undefined || contextOf(out).includes('[stall warning]'))).toBe(false);
    const logPath = await inHome(home, async () => stallLogPathOf(await stallStatePath(proj, read('s-hook-log', 0, ''))));
    expect(readFileSync(logPath, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  });

  it('off: no state file and no log, and the output is the same as without the module', () => {
    const { home, proj } = lane();
    const outs = Array.from({ length: 9 }, (_, i) => postTool(home, proj, {}, read('s-hook-off', i, R[i % 3])));
    expect(outs.some((out) => out.systemMessage !== undefined || contextOf(out).includes('[stall warning]'))).toBe(false);
    expect(stallFilesUnder(join(home, '.omc'))).toEqual([]);
  });
});
