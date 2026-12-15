import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import {
  appendDecisionTrail, DECISION_TRAIL_HEADER, defaultDecisionTrailPath, readDecisionTrail,
  type DecisionTrailEntry,
} from '../../index.js';

let root: string;
let state: string;
let path: string;
const entry: DecisionTrailEntry = {
  taskSlug: 'check-build', runId: 'one', event: 'decision', decision: 'Run tests',
  rejected: 'None considered', evidence: 'npm test',
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-trail-'));
  const env = { OMC_STATE_DIR: root };
  state = join(getOmcRoot(root, env), 'state');
  path = defaultDecisionTrailPath(entry.taskSlug, root, env);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('continues the show-me-your-work log where recall enumerates it', async () => {
  mkdirSync(state, { recursive: true });
  const file = join(state, 'decision-trail-check-build.tsv');
  writeFileSync(file, 'ts\ttask\tdecision\trejected\tevidence\nthen\tbuild\tskip\tnone\tlog\n');
  expect(path).toBe(file);
  const correction = await appendDecisionTrail(path, { ...entry, event: 'correction', supersedes: 2 });
  expect(await readDecisionTrail(path)).toEqual([expect.objectContaining({ line: 2, decision: 'skip' }), correction]);
  expect(correction.line).toBe(3);
  expect(() => defaultDecisionTrailPath('../bad', root)).toThrow(TypeError);
});

it('serializes first writes and rejects missing and cross-task corrections', async () => {
  const writes = await Promise.all(['a', 'b', 'c'].map(runId => appendDecisionTrail(path, { ...entry, runId })));
  const rows = await readDecisionTrail(path);
  expect(rows).toEqual(writes.sort((a, b) => a.line - b.line));
  expect(rows.map(row => row.line)).toEqual([2, 3, 4]);
  for (const [taskSlug, supersedes] of [['other', 2], [entry.taskSlug, 5]] as const) {
    await expect(appendDecisionTrail(path, { ...entry, taskSlug, event: 'correction', supersedes })).rejects.toThrow(/same task/);
  }
  expect(await readDecisionTrail(path)).toEqual(rows);
});

it.each(['partial', 'bad\trow\n', `${DECISION_TRAIL_HEADER}\n`])('preserves malformed history: %j', async tail => {
  mkdirSync(state, { recursive: true });
  const history = `${DECISION_TRAIL_HEADER}\n${tail}`;
  writeFileSync(path, history);
  await expect(readDecisionTrail(path)).rejects.toThrow(/malformed|unterminated/);
  await expect(appendDecisionTrail(path, entry)).rejects.toThrow(/malformed|unterminated/);
  expect(readFileSync(path, 'utf8')).toBe(history);
});
