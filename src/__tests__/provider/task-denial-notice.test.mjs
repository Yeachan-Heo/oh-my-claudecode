/* global process */
// Denial notice of provider tasks (OMC_PROVIDER_DENIAL_NOTICE=1, see docs/PROVIDER-WORKERS.md). The refusal is a field of the
// user row of the worker transcript (toolDenialKind, toolDenialByPerson); the refused tools are the is_error tool_results of
// that row. Covered: a hook refusal (permission-rule) and a dontAsk refusal (user-rejected) give the tool name; interrupted,
// cancelled and a refusal by a person give nothing; the names are unique and in order; a row with a success block counts only
// its error blocks; no refusal adds no field; an invented token in a refused command reaches neither the header, the result nor
// the log; with the switch off the row, the header and the result differ from the switch-on ones only by the refusal lines.
// All data is synthetic, in a temp directory.
import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const TASK_LOG = fileURLToPath(new URL('../../../scripts/provider/provider-task-log.cjs', import.meta.url));
const TASK_RESULT = fileURLToPath(new URL('../../../scripts/provider/lib/task-result.cjs', import.meta.url));
const { taskRow, writeRow, resultHeader } = require(TASK_LOG);
const { evaluateResult } = require(TASK_RESULT);

const TOKEN = 'TOKEN-INVENTED-9F3A';
const START = '2026-12-01T10:00:00.000Z';
const NOTICE = 'Task finished, but these tools may have been refused:';
const HEADER_LINE = 'denied tools (may have been refused):';
const FAILED = { status: 'failed', error: 'worker stopped' };

// Runs fn with OMC_PROVIDER_DENIAL_NOTICE set to value (undefined removes it) and restores the previous value after.
const withNotice = (value, fn) => {
  const previous = process.env.OMC_PROVIDER_DENIAL_NOTICE;
  if (value === undefined) delete process.env.OMC_PROVIDER_DENIAL_NOTICE;
  else process.env.OMC_PROVIDER_DENIAL_NOTICE = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.OMC_PROVIDER_DENIAL_NOTICE;
    else process.env.OMC_PROVIDER_DENIAL_NOTICE = previous;
  }
};

const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const tsAt = (i) => new Date(Date.parse(START) + (i + 1) * 1000).toISOString();

describe.skipIf(process.platform === 'win32')('provider denial notice', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('provider-denial-'); });
  afterAll(() => { tmp.cleanup(); });

  let counter = 0;
  // One case: a profile with its own state dir, the HOME with transcripts.
  const fixture = () => {
    const dir = join(tmp.dir, `case-${++counter}`);
    mkdirSync(dir, { recursive: true });
    const { env, profile } = writeProfile(dir, { contextWindow: 1000000 });
    const state = join(dir, 'state');
    mkdirSync(join(state, 'tasks'), { recursive: true });
    return { dir, state, env, profile };
  };

  // One synthetic task: the task file, the worker rows of workers.jsonl, the path of its transcript (written by the test).
  const writeTask = (f) => {
    const id = randomUUID().replace(/-/g, '').slice(0, 8);
    const team = `pdenial-${id}`;
    const sid = randomUUID();
    writeFileSync(join(f.state, 'tasks', `${id}.json`), JSON.stringify({ id, team, start: START, cwd: f.dir, verdict: { status: 'success' } }) + '\n');
    const rows = [
      { ts: START, point: 'team-worker', role: 'executor', name: `${team}/executor`, team, provider: 'acme', session_id: sid, started_with: { model: 'haiku' } },
      { ts: START, point: 'team-worker', name: `${team}/executor`, team, result: 'end', exit_code: 0 },
    ];
    appendFileSync(join(f.state, 'workers.jsonl'), rows.map((w) => JSON.stringify(w)).join('\n') + '\n');
    const projectDir = join(f.dir, 'home', '.claude', 'projects', 'project-x');
    mkdirSync(projectDir, { recursive: true });
    return { id, team, sid, transcript: join(projectDir, `${sid}.jsonl`) };
  };

  // Transcript rows of the calls: one assistant row (tool_use) and one user row (tool_result) per call. A refused call
  // ({ refusal: kind }) has is_error on its tool_result and toolDenialKind on the user row, as Claude Code 2.1.x writes it;
  // { byPerson: true } adds toolDenialByPerson on the same row.
  const transcriptOf = (calls) => {
    const rows = [];
    calls.forEach((c, i) => {
      const ts = tsAt(i);
      const toolId = `toolu-${i}`;
      rows.push(JSON.stringify({
        type: 'assistant',
        timestamp: ts,
        message: { id: `msg-${i}`, model: 'acme-small[1m]', usage, content: [{ type: 'tool_use', id: toolId, name: c.name, input: c.input ?? {} }] },
      }));
      const row = { type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: toolId, is_error: Boolean(c.refusal), content: c.refusal ? 'refused' : 'ok' }] } };
      if (c.refusal) row.toolDenialKind = c.refusal;
      if (c.byPerson) row.toolDenialByPerson = true;
      rows.push(JSON.stringify(row));
    });
    return rows.join('\n') + '\n';
  };

  const rowOf = (f, z, on) => taskRow(z.id, { env: on ? { ...f.env, OMC_PROVIDER_DENIAL_NOTICE: '1' } : f.env, git: false });
  const evaluate = (facts) => evaluateResult({ task: FAILED, taskFile: null, facts, heartbeat: null }, { now: Date.parse(START) });

  it('(1) a hook refusal (permission-rule) of Bash gives its name in the row, the header and the result warnings', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([{ name: 'Bash', input: { command: 'ls' }, refusal: 'permission-rule' }]));
    const row = rowOf(f, z, true);
    assert.deepEqual(row.denied_tools, ['Bash']);
    assert.ok(resultHeader(row).includes(`${HEADER_LINE} Bash`), resultHeader(row));
    const result = withNotice('1', () => evaluate(row));
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.warnings, [`${NOTICE} Bash`]);
  });

  it('(2) a dontAsk refusal (user-rejected) of Write gives its name in the row, the header and the result warnings', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([{ name: 'Write', input: { file_path: 'notes.txt' }, refusal: 'user-rejected' }]));
    const row = rowOf(f, z, true);
    assert.deepEqual(row.denied_tools, ['Write']);
    assert.ok(resultHeader(row).includes(`${HEADER_LINE} Write`), resultHeader(row));
    assert.deepEqual(withNotice('1', () => evaluate(row)).warnings, [`${NOTICE} Write`]);
  });

  it('(3) interrupted, cancelled and a refusal by a person give nothing: no field, no header line, no warning', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([
      { name: 'Bash', input: { command: 'sleep 9' }, refusal: 'interrupted' },
      { name: 'Edit', input: {}, refusal: 'cancelled' },
      { name: 'Write', input: {}, refusal: 'user-rejected', byPerson: true },
    ]));
    const row = rowOf(f, z, true);
    assert.ok(!('denied_tools' in row), JSON.stringify(row));
    assert.ok(!resultHeader(row).includes(HEADER_LINE));
    assert.ok(!('warnings' in withNotice('1', () => evaluate(row))));
  });

  it('(4) no refusals adds no field and no warning, with the switch on', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([{ name: 'Bash', input: { command: 'ls' } }, { name: 'Read', input: {} }]));
    const row = rowOf(f, z, true);
    assert.ok(!('denied_tools' in row));
    assert.ok(!resultHeader(row).includes(HEADER_LINE));
    assert.ok(!('warnings' in withNotice('1', () => evaluate(row))));
  });

  it('(5) the names are unique and in order of the first refusal', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([
      { name: 'Bash', input: {}, refusal: 'permission-rule' },
      { name: 'Write', input: {}, refusal: 'user-rejected' },
      { name: 'Bash', input: {}, refusal: 'permission-rule' },
      { name: 'Read', input: {}, refusal: 'interrupted' },
    ]));
    assert.deepEqual(rowOf(f, z, true).denied_tools, ['Bash', 'Write']);
  });

  it('(6) a row with several tool_results names only the is_error ones', () => {
    const f = fixture();
    const z = writeTask(f);
    const assistant = { type: 'assistant', timestamp: tsAt(0), message: { id: 'msg-0', model: 'acme-small[1m]', usage, content: [
      { type: 'tool_use', id: 'toolu-a', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 'toolu-b', name: 'Read', input: {} },
    ] } };
    const user = { type: 'user', timestamp: tsAt(1), toolDenialKind: 'permission-rule', message: { content: [
      { type: 'tool_result', tool_use_id: 'toolu-a', is_error: true, content: 'refused' },
      { type: 'tool_result', tool_use_id: 'toolu-b', is_error: false, content: 'ok' },
    ] } };
    writeFileSync(z.transcript, [JSON.stringify(assistant), JSON.stringify(user)].join('\n') + '\n');
    assert.deepEqual(rowOf(f, z, true).denied_tools, ['Bash']);
  });

  it('(7) an invented token in a refused command reaches neither the header, the result nor the log', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([{ name: 'Bash', input: { command: `deploy --token ${TOKEN}` }, refusal: 'permission-rule' }]));
    const on = { ...f.env, OMC_PROVIDER_DENIAL_NOTICE: '1' };
    const row = rowOf(f, z, true);
    const header = resultHeader(row);
    const result = withNotice('1', () => evaluate(row));
    assert.equal(writeRow(z.id, { env: on, git: false }), true);
    const log = readFileSync(join(f.state, 'tasks.jsonl'), 'utf8');
    assert.ok(header.includes(`${HEADER_LINE} Bash`), header);
    for (const text of [JSON.stringify(row), header, JSON.stringify(result), log]) assert.ok(!text.includes(TOKEN), 'the token reached an output');
  });

  it('(8) with the switch off the row, the header and the result differ from the switch-on ones only by the refusal lines', () => {
    const f = fixture();
    const z = writeTask(f);
    writeFileSync(z.transcript, transcriptOf([{ name: 'Bash', input: { command: 'ls' }, refusal: 'permission-rule' }]));
    const off = rowOf(f, z, false);
    const on = rowOf(f, z, true);
    assert.ok(!('denied_tools' in off), JSON.stringify(off));
    const withoutNames = { ...on };
    delete withoutNames.denied_tools;
    assert.equal(JSON.stringify(off), JSON.stringify(withoutNames));
    const headerOff = resultHeader(off);
    assert.equal(headerOff, resultHeader(on).split('\n').filter((l) => !l.startsWith(HEADER_LINE)).join('\n'));
    assert.ok(!headerOff.includes(HEADER_LINE));
    const resultOff = withNotice(undefined, () => evaluate(on));
    assert.ok(!('warnings' in resultOff), JSON.stringify(resultOff));
    const resultOn = withNotice('1', () => evaluate(on));
    const resultOnWithout = { ...resultOn };
    delete resultOnWithout.warnings;
    assert.equal(JSON.stringify(resultOff), JSON.stringify(resultOnWithout));
  });
});
