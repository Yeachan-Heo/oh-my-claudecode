/* global process, URL */
// Task journal of provider tasks (provider-task-log.cjs), all on synthetic data in a temp directory: the task file
// <state>/tasks/<id>.json, rows of <state>/workers.jsonl (point team-worker), a transcript
// <HOME>/.claude/projects/<dir>/<sid>.jsonl and <state>/advisor.jsonl. Covered: 10 synthetic tasks = 10 rows with a
// non-empty model and tokens; turns match the transcript (every task); a mismatching model = model_mismatch; the row
// has no task text, paths or secrets (the secret fixture of the transcript disappears); a second writeRow of the same id
// appends nothing; rotation at a small threshold through OMC_PROVIDER_TASK_LOG_ROTATE_BYTES; the switch
// OMC_PROVIDER_TASK_LOG=off; require of the module without side effects. The git fake goes through OMC_PROVIDER_TASK_GIT_BIN.
// The fixture profile sets contextWindow 1000000, the window of the models of the fixture provider.
import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const TASK_LOG = fileURLToPath(new URL('../../../scripts/provider/provider-task-log.cjs', import.meta.url));
const SECRET = 'sk-ant-api03-SECRETFORTESTS-123456789012345678901234';

describe.skipIf(process.platform === 'win32')('provider task journal', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('provider-tasklog-'); });
  afterAll(() => { tmp.cleanup(); });

  let counter = 0;
  // One case: a profile with its own state dir (contextWindow 1000000), the HOME with transcripts, a journal env.
  const fixture = (extraEnv = {}) => {
    const dir = join(tmp.dir, `case-${++counter}`);
    mkdirSync(dir, { recursive: true });
    const { env, profile } = writeProfile(dir, { contextWindow: 1000000 });
    const state = join(dir, 'state');
    return { dir, state, env: { ...env, ...extraEnv }, profile };
  };
  const logModule = () => require(TASK_LOG);

  // Builds one synthetic task in the fixture: the task file, rows of workers.jsonl (appended: there may be more tasks), the transcript, advisor.jsonl.
  const buildTask = (f, {
    turns = 3, text = true, model = 'acme-small[1m]', ordered = 'haiku', status = 'success',
    startAgoS = 60, intervalTsMs = 1000, secret = false, consultations = 0, withVerdict = true,
  } = {}) => {
    const id = randomUUID().replace(/-/g, '').slice(0, 8);
    const team = `ptask-${id}`;
    const sid = randomUUID();
    mkdirSync(join(f.state, 'tasks'), { recursive: true });
    const projectDir = join(f.dir, 'home', '.claude', 'projects', 'project-x');
    mkdirSync(projectDir, { recursive: true });
    const start = new Date(Date.now() - startAgoS * 1000).toISOString();
    const endTs = new Date(Date.now() - (startAgoS - 10) * 1000).toISOString();
    writeFileSync(join(f.state, 'tasks', `${id}.json`), JSON.stringify({ id, team, start, cwd: f.dir, ...(withVerdict ? { verdict: { status } } : {}) }) + '\n');
    const rows = [
      { ts: start, point: 'team-worker', role: 'executor', name: `${team}/executor`, team, provider: 'acme', session_id: sid, started_with: { model: ordered, effort: 'high' } },
      { ts: endTs, point: 'team-worker', name: `${team}/executor`, team, result: 'end', exit_code: status === 'success' ? 0 : 1, ...(status === 'success' ? {} : { class: 'other' }) },
    ];
    appendFileSync(join(f.state, 'workers.jsonl'), rows.map((w) => JSON.stringify(w)).join('\n') + '\n');
    const lines = [];
    for (let i = 0; i < turns; i++) {
      const ts = new Date(Date.parse(start) + (i + 1) * intervalTsMs).toISOString();
      const toolId = `toolu-${id}-${i}`;
      const hasBash = i < turns - 1;
      const content = text ? [{ type: 'text', text: `work result ${i}` }] : [];
      lines.push(JSON.stringify({ type: 'assistant', message: { model, usage: { input_tokens: 1000 + i, output_tokens: 100 + i, cache_creation_input_tokens: 500, cache_read_input_tokens: 0 }, content: hasBash ? [...content, { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo x' } }] : content }, timestamp: ts }));
      if (hasBash) lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolId, is_error: i === 0, content: secret && i === 0 ? `output ${SECRET}` : 'output' }] }, toolUseResult: { returnCode: i === 0 ? 2 : 0 }, timestamp: new Date(Date.parse(ts) + 100).toISOString() }));
    }
    writeFileSync(join(projectDir, `${sid}.jsonl`), lines.join('\n') + '\n');
    if (consultations > 0) appendFileSync(join(f.state, 'advisor.jsonl'), Array.from({ length: consultations }, () => [JSON.stringify({ ts: start, type: 'start', job_id: `${team}/executor`, question_chars: 10 }), JSON.stringify({ ts: start, type: 'end', job_id: `${team}/executor`, question_chars: 10, answer_chars: 20, status: 'ok', duration_ms: 1000 })].join('\n')).concat(consultations > 0 ? [JSON.stringify({ ts: start, type: 'cache', job_id: `${team}/executor` })] : []).join('\n') + '\n');
    return { id, team, sid, projectDir };
  };

  // Fake git (OMC_PROVIDER_TASK_GIT_BIN): rev-parse per scenario, merge-base prints a sha, diff per GIT_SCENARIO (empty|changes|none).
  const fakeGit = (f) => {
    const p = join(f.dir, 'git-fake.cjs');
    writeFileSync(p, [`#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      "const s = process.env.GIT_SCENARIO || 'changes';",
      "if (args[0] === 'rev-parse') process.exit(s === 'none' ? 1 : 0);",
      "if (args[0] === 'merge-base') { console.log('0123456789abcdef0123456789abcdef01234567'); process.exit(0); }",
      "if (args[0] === 'diff') { if (s === 'empty') process.exit(0); console.log(' 3 files changed, 120 insertions(+), 45 deletions(-)'); process.exit(0); }",
      'process.exit(1);',
    ].join('\n') + '\n', { mode: 0o755 });
    return p;
  };

  const readRows = (file) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // Transcript lines in the shape of a real session (model without the [1m] suffix, a <synthetic> API error row, Bash results without toolUseResult.returnCode).
  const assistantLine = (ts, model, usage, content, id) => JSON.stringify({ type: 'assistant', message: { ...(id ? { id } : {}), model, usage, content }, timestamp: ts });
  const resultLine = (ts, content, extra = {}) => JSON.stringify({ type: 'user', message: { content }, timestamp: ts, ...extra });
  const skeleton = (f, opts = {}) => buildTask(f, { turns: 0, ...opts });

  it('(1) require of the module without side effects: the exports and an empty state after the require', () => {
    const f = fixture();
    const script = join(f.dir, 'tl-require.cjs');
    writeFileSync(script, 'const m = require(process.argv[2]); console.log(JSON.stringify(Object.keys(m).sort()));');
    const r = spawnSync(process.execPath, [script, TASK_LOG], { encoding: 'utf8', env: f.env });
    assert.equal(r.status, 0, `exit code ${r.status}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout.trim()), ['resultHeader', 'taskRow', 'writeRow']);
    assert.ok(!existsSync(f.state), 'the require created the state directory');
  });

  it('(2) 10 synthetic tasks = 10 rows with a non-empty model and tokens; turns, bash, code, consultations, window, duration', () => {
    const f = fixture();
    const { taskRow } = logModule();
    for (let i = 0; i < 10; i++) {
      const turns = 1 + (i % 5);
      const z = buildTask(f, { turns, consultations: i === 2 ? 2 : 0 });
      const w = taskRow(z.id, { env: f.env, git: false });
      assert.ok(w, `no row for ${z.id}`);
      assert.equal(w.id, z.id);
      assert.equal(w.team, z.team);
      assert.equal(w.session_id, z.sid);
      assert.ok(w.model_ordered, 'empty ordered model');
      assert.ok(w.model_used, `empty used model (${z.id})`);
      assert.ok(w.tokens_in > 0 && w.tokens_out > 0 && w.tokens_cache > 0, `empty tokens (${z.id})`);
      assert.equal(w.turns, turns, `turns (${z.id})`);
      assert.equal(w.status, 'success');
      assert.ok(w.window_percent > 0 && w.window_percent < 1, 'window_percent');
      assert.ok(w.duration_s >= 1, 'duration_s');
      if (i === 2) {
        assert.equal(w.bash_calls, 2, 'bash calls');
        assert.equal(w.bash_failures, 1, 'bash failures');
        assert.equal(w.bash_last_code, 0, 'code of the last bash');
        assert.equal(w.consultations, 2, 'consultations');
      }
    }
  });

  it('(3) a task with an empty result: a status other than done/success and the empty_response warning', () => {
    const f = fixture();
    const env = { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: fakeGit(f), GIT_SCENARIO: 'empty' };
    const { taskRow } = logModule();
    const z = buildTask(f, { text: false, status: 'empty_response' });
    const w = taskRow(z.id, { env });
    assert.equal(w.status, 'empty_response');
    assert.ok(!['done', 'success'].includes(w.status));
    assert.ok(w.warnings.includes('empty_response'), 'no empty_response');
    assert.ok(!w.warnings.includes('success_without_changes'), 'success_without_changes outside success');
  });

  it('(4) a mismatching model: model_mismatch in warnings; a matching one is not flagged', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const a = buildTask(f, { model: 'claude-sonnet-4-5' });
    const wa = taskRow(a.id, { env: f.env, git: false });
    assert.ok(wa.warnings.includes('model_mismatch'), 'no model_mismatch');
    const b = buildTask(f, {});
    const wb = taskRow(b.id, { env: f.env, git: false });
    assert.ok(!wb.warnings.includes('model_mismatch'), 'a matching model flagged as mismatching');
  });

  it('(5) a very short run: very_short_run below 45 s; a longer one has no warning', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const short = buildTask(f, { startAgoS: 20, intervalTsMs: 5000, turns: 3 }); // the last ts ~15 s from the start
    const ws = taskRow(short.id, { env: f.env, git: false });
    assert.ok(ws.duration_s < 45, 'the duration is not short');
    assert.ok(ws.warnings.includes('very_short_run'), 'no very_short_run');
    const long = buildTask(f, { startAgoS: 80, intervalTsMs: 25000, turns: 4 }); // the last ts ~75 s from the start
    const wl = taskRow(long.id, { env: f.env, git: false });
    assert.ok(wl.duration_s >= 45, 'the duration is not long');
    assert.ok(!wl.warnings.includes('very_short_run'), 'a warning for a long run');
  });

  it('(6) the row and the header without task text, paths and secrets; the fields in order', () => {
    const f = fixture();
    const { taskRow, writeRow, resultHeader } = logModule();
    const z = buildTask(f, { secret: true, consultations: 1 });
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(writeRow(z.id, { env: f.env, git: false }), true);
    const content = readFileSync(join(f.state, 'tasks.jsonl'), 'utf8');
    assert.ok(!content.includes('SECRETFORTESTS'), 'a secret in the written row');
    assert.ok(!content.includes(f.dir), 'a temp path in the written row');
    assert.ok(!content.includes('.claude'), 'a .claude path in the written row');
    assert.ok(!content.includes('work result'), 'answer text in the row');
    const written = JSON.parse(content.trim());
    assert.equal(written.consultations, 1);
    assert.deepEqual(Object.keys(written).slice(0, 19), ['id', 'team', 'session_id', 'start', 'duration_s', 'status', 'model_ordered', 'model_used', 'tokens_in', 'tokens_out', 'tokens_cache', 'window_percent', 'turns', 'bash_calls', 'bash_failures', 'bash_last_code', 'consultations', 'warnings', 'class'], 'order of the fields');
    const header = resultHeader(w);
    assert.ok(!header.includes('SECRETFORTESTS') && !header.includes(f.dir), 'a secret or a path in the header');
    assert.ok(!/est\.?\s*cost|opus|git clean/i.test(header), 'forbidden phrases in the header');
    assert.ok(header.includes('task ') && header.includes('model:') && header.includes('tokens:'), 'a header without fields');
  });

  it('(7) a second writeRow of the same id appends nothing', () => {
    const f = fixture();
    const { writeRow } = logModule();
    const z = buildTask(f, {});
    assert.equal(writeRow(z.id, { env: f.env, git: false }), true);
    const file = join(f.state, 'tasks.jsonl');
    assert.equal(readRows(file).length, 1);
    assert.equal(writeRow(z.id, { env: f.env, git: false }), false);
    assert.equal(readRows(file).length, 1);
  });

  it('(8) rotation at a small threshold (OMC_PROVIDER_TASK_LOG_ROTATE_BYTES=400) to tasks.jsonl.1', () => {
    const f = fixture();
    const { writeRow } = logModule();
    const a = buildTask(f, {});
    assert.equal(writeRow(a.id, { env: f.env, git: false }), true);
    const file = join(f.state, 'tasks.jsonl');
    const size = statSync(file).size;
    assert.ok(size >= 400, `a row too small for rotation: ${size} B`);
    const b = buildTask(f, {});
    assert.equal(writeRow(b.id, { env: { ...f.env, OMC_PROVIDER_TASK_LOG_ROTATE_BYTES: '400' }, git: false }), true);
    assert.ok(existsSync(`${file}.1`), 'no rotation file');
    assert.ok(readRows(`${file}.1`).some((w) => w.id === a.id), 'the old row is not in .1');
    const fresh = readRows(file);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].id, b.id);
  });

  it('(9) the switch OMC_PROVIDER_TASK_LOG=off: writeRow writes nothing, the file does not appear', () => {
    const f = fixture({ OMC_PROVIDER_TASK_LOG: 'off' });
    const { writeRow } = logModule();
    const z = buildTask(f, {});
    assert.equal(writeRow(z.id, { env: f.env, git: false }), false);
    assert.ok(!existsSync(join(f.state, 'tasks.jsonl')), 'the journal file appeared despite the switch');
  });

  it('(10) CLI: read without a write, write, a second write does nothing, usage and no data', () => {
    const f = fixture();
    const z = buildTask(f, {});
    const run = (args) => spawnSync(process.execPath, [TASK_LOG, ...args], { env: f.env, encoding: 'utf8' });
    const file = join(f.state, 'tasks.jsonl');
    const r1 = run([z.id]);
    assert.equal(r1.status, 0, `code ${r1.status}: ${r1.stderr}`);
    assert.equal(JSON.parse(r1.stdout.trim()).id, z.id);
    assert.ok(!existsSync(file), 'a CLI read writes');
    const r2 = run(['write', z.id]);
    assert.equal(r2.status, 0, `code ${r2.status}: ${r2.stderr}`);
    assert.equal(readRows(file).length, 1, 'CLI write');
    const r3 = run(['write', z.id]);
    assert.equal(r3.status, 1);
    assert.equal(readRows(file).length, 1, 'a second write appended');
    assert.equal(run([]).status, 2);
    assert.equal(run(['write']).status, 2);
    assert.equal(run(['no-such-id']).status, 1);
  });

  it('(11) git in named mode on a fake git: an empty diff counts 0 files, success_without_changes only with a success verdict, change counts, header; no branch = null fields', () => {
    const f = fixture();
    const gitFake = fakeGit(f);
    const { taskRow, resultHeader } = logModule();
    const z = buildTask(f, { withVerdict: false });
    const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: gitFake, GIT_SCENARIO: 'empty' } });
    assert.equal(w.branch, `omc-team/${z.team}/executor`);
    assert.equal(w.base_sha, '0123456789ab');
    assert.equal(w.files_changed, 0);
    assert.equal(w.added, 0);
    assert.equal(w.removed, 0);
    assert.ok(!w.warnings.includes('success_without_changes'), 'the warning needs the verdict status success');
    const zs = buildTask(f, {});
    const ws = taskRow(zs.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: gitFake, GIT_SCENARIO: 'empty' } });
    assert.equal(ws.files_changed, 0);
    assert.ok(ws.warnings.includes('success_without_changes'), 'no success_without_changes with a success verdict');
    const w2 = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: gitFake, GIT_SCENARIO: 'changes' } });
    assert.equal(w2.files_changed, 3);
    assert.equal(w2.added, 120);
    assert.equal(w2.removed, 45);
    assert.ok(!w2.warnings.includes('success_without_changes'), 'a warning with changes');
    const header = resultHeader(w2);
    assert.ok(header.includes(`branch: omc-team/${z.team}/executor`), 'a header without the branch');
    assert.ok(header.includes('base 0123456789ab'), 'a header without the base');
    assert.ok(header.includes('3 file(s), +120/-45'), 'a header without the changes');
    const w3 = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: gitFake, GIT_SCENARIO: 'none' } });
    assert.equal(w3.branch, null);
    assert.equal(w3.base_sha, null);
    assert.ok(!w3.warnings.includes('success_without_changes'), 'a warning without a branch');
  });

  it('(12) the shape of a real session transcript: a model without [1m], a synthetic row at the end, the code from Exit code, window_percent from one turn', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = skeleton(f, { model: 'acme-small', ordered: 'haiku' });
    const ts = (s) => new Date(Date.parse('2026-11-14T22:00:00.000Z') + s * 1000).toISOString();
    const lines = [
      // turn 1: fill 100 000 (in 90 000 + cache 5 000 + out 5 000), tool_use A
      assistantLine(ts(1), 'acme-small', { input_tokens: 90000, output_tokens: 5000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 },
        [{ type: 'text', text: 'start of work' }, { type: 'tool_use', id: 'toolu-A', name: 'Bash', input: { command: 'echo x' } }]),
      resultLine(ts(2), [{ type: 'tool_result', tool_use_id: 'toolu-A', content: 'output' }]),
      // turn 2: fill 250 000 (in 200 000 + cache 30 000 + out 20 000), tool_use B
      assistantLine(ts(3), 'acme-small', { input_tokens: 200000, output_tokens: 20000, cache_creation_input_tokens: 10000, cache_read_input_tokens: 20000 },
        [{ type: 'tool_use', id: 'toolu-B', name: 'Bash', input: { command: 'exit 2' } }]),
      resultLine(ts(4), [{ type: 'tool_result', tool_use_id: 'toolu-B', is_error: true, content: 'Exit code 2\nmore text' }]),
      // turn 3: fill 180 000 (in 150 000 + cache 25 000 + out 5 000), tool_use C and D
      assistantLine(ts(5), 'acme-small', { input_tokens: 150000, output_tokens: 5000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 20000 },
        [{ type: 'tool_use', id: 'toolu-C', name: 'Bash', input: { command: 'exit 127' } }, { type: 'tool_use', id: 'toolu-D', name: 'Bash', input: { command: 'echo x' } }]),
      resultLine(ts(6), [{ type: 'tool_result', tool_use_id: 'toolu-C', is_error: true, content: [{ type: 'text', text: 'Exit code 127\nsome text' }] }]),
      resultLine(ts(7), [{ type: 'tool_result', tool_use_id: 'toolu-D', is_error: true, content: 'PreToolUse:Bash hook error: denied' }]),
      // an API error row: skipped everywhere (not a turn, not the used model, not has_text, not tokens)
      assistantLine(ts(8), '<synthetic>', undefined, [{ type: 'text', text: 'API Error: Request rejected (429)' }]),
    ];
    writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), lines.join('\n') + '\n');
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(w.model_used, 'acme-small', 'model_used (the synthetic row does not win)');
    assert.equal(w.turns, 3, 'turns without the synthetic row');
    assert.equal(w.window_percent, 25, 'window_percent = 250 000 from one turn at the 1M window (model of the profile)');
    assert.ok(!w.warnings.includes('model_mismatch'), 'model_mismatch with haiku -> the profile haiku model');
    assert.equal(w.bash_calls, 4, 'bash calls');
    assert.equal(w.bash_failures, 3, 'bash failures');
    assert.equal(w.bash_last_code, 1, 'code of the last bash (a hook denial without Exit code = 1)');
    assert.equal(w.tokens_in, 440000, 'sum of in tokens over turns');
    assert.equal(w.tokens_out, 30000, 'sum of out tokens over turns');
    assert.equal(w.tokens_cache, 60000, 'sum of cache tokens over turns');
    // A variant without the last result (a hook denial): the last code = 127 from the content in the block array.
    const z2 = skeleton(f, { model: 'acme-small', ordered: 'haiku' });
    const lines2 = [...lines.slice(0, 6), lines[7]]; // without the result of D (index 6), with the synthetic row
    writeFileSync(join(z2.projectDir, `${z2.sid}.jsonl`), lines2.join('\n') + '\n');
    const w2 = taskRow(z2.id, { env: f.env, git: false });
    assert.equal(w2.bash_last_code, 127, 'code of the last bash from the block array (Exit code 127)');
  });

  it('(13) window: a model outside the profile without [1m] gives 200 000; an ordered model with [1m] gives the window of the profile', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const fill = { input_tokens: 180000, output_tokens: 5000, cache_creation_input_tokens: 10000, cache_read_input_tokens: 5000 };
    const ts = '2026-11-14T22:00:00.000Z';
    // a) used and ordered without [1m], the used one is not a model of the profile: the window 200 000
    const a = skeleton(f, { model: 'claude-sonnet-x', ordered: 'sonnet' });
    writeFileSync(join(a.projectDir, `${a.sid}.jsonl`), assistantLine(ts, 'claude-sonnet-x', fill, [{ type: 'text', text: 'answer' }]) + '\n');
    const wa = taskRow(a.id, { env: f.env, git: false });
    assert.equal(wa.window_percent, 100, 'window 200 000 for a model outside the profile without [1m]');
    // b) ordered with [1m]: the window 1 000 000 despite the used one without the suffix
    const b = skeleton(f, { model: 'claude-sonnet-x', ordered: 'acme-small[1m]' });
    writeFileSync(join(b.projectDir, `${b.sid}.jsonl`), assistantLine(ts, 'claude-sonnet-x', fill, [{ type: 'text', text: 'answer' }]) + '\n');
    const wb = taskRow(b.id, { env: f.env, git: false });
    assert.equal(wb.window_percent, 20, 'window 1 000 000 after [1m] in model_ordered');
  });

  it('(14) only a <synthetic> row: turns 0 (zero from the transcript), model null, empty_response present', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = skeleton(f, { model: 'acme-small', ordered: 'haiku' });
    const lines = [assistantLine('2026-11-14T22:00:10.000Z', '<synthetic>', undefined, [{ type: 'text', text: 'API Error: Request rejected (429)' }])];
    writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), lines.join('\n') + '\n');
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(w.turns, 0, 'zero counted from an existing transcript stays zero');
    assert.equal(w.model_used, null, 'model_used with only a synthetic row');
    assert.equal(w.window_percent, null, 'window_percent with only a synthetic row');
    assert.ok(w.warnings.includes('empty_response'), 'no empty_response with only a synthetic row');
  });

  it('(15) zero from the transcript stays zero (bash_failures 0, header "failures 0"); without a transcript null and `?`', () => {
    const f = fixture();
    const { taskRow, resultHeader } = logModule();
    // (a) a transcript with one Bash without failures: calls 1, failures 0 (not null), header "failures 0".
    const a = skeleton(f);
    writeFileSync(join(a.projectDir, `${a.sid}.jsonl`), [
      assistantLine('2026-11-14T22:00:01.000Z', 'acme-small', { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, [{ type: 'text', text: 'start' }, { type: 'tool_use', id: 'toolu-S', name: 'Bash', input: { command: 'echo x' } }]),
      resultLine('2026-11-14T22:00:02.000Z', [{ type: 'tool_result', tool_use_id: 'toolu-S', content: 'output' }]),
    ].join('\n') + '\n');
    const wa = taskRow(a.id, { env: f.env, git: false });
    assert.equal(wa.bash_calls, 1);
    assert.equal(wa.bash_failures, 0, 'zero counted from the transcript stays zero, not null');
    const ha = resultHeader(wa);
    assert.ok(ha.includes('failures 0'), ha);
    assert.ok(ha.includes('calls 1'), ha);
    // (b) no transcript: tokens/turns/Bash null (could not be determined), header `?`.
    const idB = randomUUID().replace(/-/g, '').slice(0, 8);
    const teamB = `ptask-${idB}`;
    mkdirSync(join(f.state, 'tasks'), { recursive: true });
    writeFileSync(join(f.state, 'tasks', `${idB}.json`), JSON.stringify({ id: idB, team: teamB, start: new Date().toISOString(), cwd: f.dir, verdict: { status: 'success' } }) + '\n');
    appendFileSync(join(f.state, 'workers.jsonl'), JSON.stringify({ ts: new Date().toISOString(), point: 'team-worker', role: 'executor', name: `${teamB}/executor`, team: teamB, session_id: randomUUID(), started_with: { model: 'haiku' } }) + '\n');
    const wb = taskRow(idB, { env: f.env, git: false });
    assert.equal(wb.tokens_in, null, 'no transcript: tokens null');
    assert.equal(wb.turns, null, 'no transcript: turns null');
    assert.equal(wb.bash_failures, null, 'no transcript: failures null');
    const hb = resultHeader(wb);
    assert.ok(hb.includes('failures ?'), hb);
    assert.ok(hb.includes('turns ?'), hb);
  });

  it('(16) deduplication by message.id: the same id once, a second id a second turn, Bash from the next row of an id counted', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = skeleton(f);
    const usageA = { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 100 };
    const usageB = { input_tokens: 5, output_tokens: 9, cache_creation_input_tokens: 2 };
    const lines = [
      assistantLine('2026-11-14T22:00:01.000Z', 'acme-small', usageA, [{ type: 'text', text: 'hello' }], 'msg-A'),
      assistantLine('2026-11-14T22:00:02.000Z', 'acme-small', usageA, [{ type: 'tool_use', id: 'toolu-A1', name: 'Bash', input: { command: 'echo x' } }], 'msg-A'),
      assistantLine('2026-11-14T22:00:03.000Z', 'acme-small', usageB, [{ type: 'text', text: 'done' }], 'msg-B'),
    ];
    writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), lines.join('\n') + '\n');
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(w.turns, 2, 'turns = unique message.id (not rows)');
    assert.equal(w.tokens_in, 15, 'in = 10 + 5, without doubling id A');
    assert.equal(w.tokens_out, 16, 'out = 7 + 9, without doubling id A');
    assert.equal(w.tokens_cache, 102, 'cache = 100 + 2');
    assert.equal(w.window_percent, 0.01, 'window_percent from one turn (117 / 1M), usage of id A counted once');
    assert.equal(w.bash_calls, 1, 'Bash from the second row of the same id counted');
  });

  it('(17) an excerpt of a real session transcript: 10 rows = 3 turns, tokens from the first row of an id, without doubling', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = skeleton(f);
    const usage = (inTokens, cacheRead, outTokens) => ({ input_tokens: inTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: outTokens, output_tokens_details: { thinking_tokens: 0 }, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, service_tier: 'standard', cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, inference_geo: '', iterations: [], speed: 'standard', fallback_credit: null });
    const row = (id, content, u) => ({ type: 'assistant', message: { id, model: 'acme-small', usage: u, content } });
    const excerpt = [
      row('msg_aaa', [{ type: 'thinking' }], usage(22554, 0, 46)),
      row('msg_aaa', [{ type: 'tool_use' }], usage(22554, 0, 46)),
      row('msg_bbb', [{ type: 'thinking' }], usage(18893, 22528, 2222)),
      row('msg_bbb', [{ type: 'text' }], usage(18893, 22528, 2222)),
      row('msg_bbb', [{ type: 'tool_use' }], usage(18893, 22528, 2222)),
      row('msg_bbb', [{ type: 'tool_use' }], usage(18893, 22528, 2222)),
      row('msg_ccc', [{ type: 'thinking' }], usage(24660, 41408, 595)),
      row('msg_ccc', [{ type: 'text' }], usage(24660, 41408, 595)),
      row('msg_ccc', [{ type: 'tool_use' }], usage(24660, 41408, 595)),
      row('msg_ccc', [{ type: 'tool_use' }], usage(24660, 41408, 595)),
    ];
    writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), excerpt.map((x) => JSON.stringify(x)).join('\n') + '\n');
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(w.turns, 3, 'turns = 3 unique message.id (10 rows)');
    assert.equal(w.tokens_in, 66107, 'in = 22554 + 18893 + 24660');
    assert.equal(w.tokens_out, 2863, 'out = 46 + 2222 + 595');
    assert.equal(w.tokens_cache, 63936, 'cache = 22528 + 41408');
    assert.equal(w.model_used, 'acme-small', 'model_used unchanged');
  });

  it('(18) rows without message.id: counted per row as before', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = buildTask(f, { turns: 2 });
    const w = taskRow(z.id, { env: f.env, git: false });
    assert.equal(w.turns, 2, 'turns per row');
    assert.equal(w.tokens_in, 2001, 'in 1000 + 1001 per row');
    assert.equal(w.tokens_out, 201, 'out 100 + 101 per row');
    assert.equal(w.tokens_cache, 1000, 'cache 500 + 500 per row');
    assert.equal(w.bash_calls, 1, 'Bash as before (the last turn without tool_use)');
  });

  it('(19) an integrity row of the worker gives the task class integrity: after a clean exit (no end row), after a failure class, and also when a later row of the same team carries another class', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const rowsOf = (z, extra) => appendFileSync(join(f.state, 'workers.jsonl'), extra.map((w) => JSON.stringify({ ts: new Date().toISOString(), point: 'team-worker', name: `${z.team}/executor`, team: z.team, ...w })).join('\n') + '\n');
    const clean = buildTask(f, {});
    rowsOf(clean, [{ result: 'integrity', git_change: 'hooks/pre-commit', launcher_exit: 0, class: 'integrity' }]);
    assert.equal(taskRow(clean.id, { env: f.env, git: false }).class, 'integrity', 'integrity after exit 0');
    const failed = buildTask(f, { status: 'failed' });
    rowsOf(failed, [{ result: 'integrity', git_change: 'config', launcher_exit: 1, class: 'integrity' }]);
    assert.equal(taskRow(failed.id, { env: f.env, git: false }).class, 'integrity', 'integrity after a failure class');
    const later = buildTask(f, {});
    rowsOf(later, [{ result: 'integrity', git_change: 'config', launcher_exit: 0, class: 'integrity' }, { result: 'end', exit_code: 1, class: 'throttle' }]);
    assert.equal(taskRow(later.id, { env: f.env, git: false }).class, 'integrity', 'a later class overwrote the integrity failure');
    const plain = buildTask(f, { status: 'failed' });
    assert.equal(taskRow(plain.id, { env: f.env, git: false }).class, 'other', 'without an integrity row the last class stays');
  });

  it('(20) a live change of .git against the baseline of a worker that its wrapper has not checked yet gives the class integrity (the result is read before claude exits); a checked baseline, an unchanged .git and a vanished directory give none', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const { baselineFile, gitDigest, markBaselineChecked, writeBaseline } = require('../../../scripts/provider/lib/git-integrity.cjs');
    const repo = join(f.dir, 'repo');
    spawnSync('git', ['init', repo], { encoding: 'utf8' });
    spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'p'], { encoding: 'utf8' });
    const z = buildTask(f, {});
    const file = baselineFile(f.state, z.team, 'executor');
    assert.ok(writeBaseline(file, repo, gitDigest(repo)), 'baseline written');
    assert.equal(taskRow(z.id, { env: f.env, git: false }).class, null, 'unchanged .git');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
    assert.equal(taskRow(z.id, { env: f.env, git: false }).class, 'integrity', 'a hook added after the baseline');
    markBaselineChecked(file);
    assert.equal(taskRow(z.id, { env: f.env, git: false }).class, null, 'a checked baseline is not compared again');
    const gone = buildTask(f, {});
    assert.ok(writeBaseline(baselineFile(f.state, gone.team, 'executor'), join(f.dir, 'no-such-dir'), gitDigest(repo)), 'baseline of a vanished directory');
    assert.equal(taskRow(gone.id, { env: f.env, git: false }).class, null, 'no data is not a violation');
  });

  it('(21) a worker branch already merged into HEAD: the task-start SHA is the diff base, so committed work is not read as zero changes', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const startSha = git('rev-parse', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: startSha }));
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker work\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    const workerTip = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status, 0, 'merge');
    assert.equal(git('merge-base', branch, 'HEAD').stdout.trim(), workerTip, 'merge-base is the branch tip after the merge');
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch);
    assert.equal(w.base_sha, startSha.slice(0, 12), 'base is the task-start SHA, not the merged branch tip');
    assert.equal(w.files_changed, 1, 'committed worker work is not read as zero changes');
    assert.equal(w.added, 1);
    assert.equal(w.removed, 1);
    assert.ok(!w.warnings.includes('success_without_changes'), 'success_without_changes on a merged branch with work');
  });

  it('(22) task-start SHA fallbacks: a valid SHA with an unmerged branch uses merge-base, and an unresolvable SHA is ignored; both keep committed work', () => {
    const { taskRow } = logModule();
    const runCase = (label, recorded) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add base`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      let forkSha = baseSha;
      if (recorded !== 'invalid') {
        // A lead commit after the task start: the merge-base of the unmerged branch is this commit, not the recorded start.
        writeFileSync(join(repo, 'b.txt'), 'lead\n');
        assert.equal(git('add', 'b.txt').status, 0, `${label}: git add lead`);
        assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${label}: git commit lead`);
        forkSha = git('rev-parse', 'HEAD').stdout.trim();
      }
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker work\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: recorded === 'invalid' ? 'e'.repeat(40) : baseSha }));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, forkSha.slice(0, 12), `${label}: base is the merge-base`);
      assert.equal(w.files_changed, 1, `${label}: only the worker change is counted`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: warning`);
    };
    runCase('valid start_sha, unmerged branch', 'valid');
    runCase('unresolvable start_sha, unmerged branch', 'invalid');
  });

  it('(23) diff.relative=true with a task cwd in a subdirectory: a worker change outside that subdirectory still counts, so a valid success is not downgraded', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, 'sub', 'in.txt'), 'in\n');
    writeFileSync(join(repo, 'sibling.txt'), 'base\n');
    assert.equal(git('add', '.').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    assert.equal(git('config', 'diff.relative', 'true').status, 0, 'git config diff.relative');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'sibling.txt'), 'worker work\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: join(repo, 'sub') }));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch);
    assert.equal(w.files_changed, 1, 'a change outside the task cwd is counted, not filtered by diff.relative');
    assert.equal(w.added, 1);
    assert.equal(w.removed, 1);
    assert.ok(!w.warnings.includes('success_without_changes'), 'a valid success with work outside the cwd is not downgraded');
  });

  it('(24) a lead commit between task start and worktree creation: the worktree baseCommit is the diff base, so an empty worker branch is zero changes and worker work counts only itself', () => {
    const { taskRow } = logModule();
    const runCase = (label, workerCommit, merge) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add base`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const startSha = git('rev-parse', 'HEAD').stdout.trim();
      // Lead commit after the task-start snapshot, before ensureWorkerWorktree creates the branch from the newer HEAD.
      writeFileSync(join(repo, 'b.txt'), 'lead\n');
      assert.equal(git('add', 'b.txt').status, 0, `${label}: git add lead`);
      assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${label}: git commit lead`);
      const worktreeBase = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      if (workerCommit) {
        writeFileSync(join(repo, 'a.txt'), 'worker work\n');
        assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      }
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      if (merge) assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status, 0, `${label}: merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: startSha }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: worktreeBase }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, worktreeBase.slice(0, 12), `${label}: worktree baseCommit is the base, not the earlier start_sha`);
      if (workerCommit) {
        assert.equal(w.files_changed, 1, `${label}: only the worker change counts`);
        assert.equal(w.added, 1, `${label}: added`);
        assert.equal(w.removed, 1, `${label}: removed`);
        assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
      } else {
        assert.equal(w.files_changed, 0, `${label}: no worker commit reads as zero changes`);
        assert.equal(w.added, 0, `${label}: added zero`);
        assert.equal(w.removed, 0, `${label}: removed zero`);
        assert.ok(w.warnings.includes('success_without_changes'), `${label}: empty success is downgraded`);
      }
    };
    runCase('no worker commit, branch is an ancestor of HEAD', false, false);
    runCase('worker commit, branch merged into HEAD', true, true);
  });

  it('(25) rejected worktree baseCommit metadata: an unresolvable commit or a commit outside the branch ancestry falls back to the task-start SHA', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add base`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker work\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      let metadataBase = 'e'.repeat(40);
      if (kind === 'non-ancestor') {
        writeFileSync(join(repo, 'b.txt'), 'lead\n');
        assert.equal(git('add', 'b.txt').status, 0, `${label}: git add lead`);
        assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${label}: git commit lead`);
        metadataBase = git('rev-parse', 'HEAD').stdout.trim(); // a valid commit, but not an ancestor of the worker branch
      }
      assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status, 0, `${label}: merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: baseSha }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: metadataBase }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: rejected metadata falls back to the task-start SHA`);
      assert.equal(w.files_changed, 1, `${label}: worker change counted`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
    };
    runCase('unresolvable baseCommit', 'unresolvable');
    runCase('baseCommit outside branch ancestry', 'non-ancestor');
  });

  it('(26) a partially integrated worker branch: the recorded worktree baseCommit is the diff base even when the branch tip is not an ancestor of HEAD', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
    assert.equal(git('commit', '-q', '-am', 'impl').status, 0, 'impl commit');
    const implSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'merge impl');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back to branch');
    writeFileSync(join(repo, 'b.txt'), 'debug\n');
    assert.equal(git('add', 'b.txt').status, 0, 'add debug');
    assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, 'commit debug');
    assert.equal(git('rm', '-q', 'b.txt').status, 0, 'remove debug');
    assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, 'commit remove debug');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge-base', branch, 'HEAD').stdout.trim(), implSha, 'merge-base is the already merged intermediate tip');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: baseSha }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch);
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'base is the recorded worktree baseCommit, not the merge-base');
    assert.equal(w.files_changed, 1, 'the integrated implementation is not read as zero changes');
    assert.equal(w.added, 1);
    assert.equal(w.removed, 1);
    assert.ok(!w.warnings.includes('success_without_changes'), 'partially integrated work is not downgraded');
  });

  it('(27) diff.ignoreSubmodules=all cannot hide a gitlink change: the shortstat runs with --ignore-submodules=none', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    assert.equal(git('config', 'diff.ignoreSubmodules', 'all').status, 0, 'git config diff.ignoreSubmodules');
    const commitObject = (message) => {
      const tree = git('write-tree').stdout.trim();
      const r = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'hash-object', '-t', 'commit', '-w', '--stdin'], { encoding: 'utf8', input: `tree ${tree}\nauthor a <a@b> 0 +0000\ncommitter a <a@b> 0 +0000\n\n${message}\n` });
      assert.equal(r.status, 0, 'hash-object commit');
      return r.stdout.trim();
    };
    const gitlink1 = commitObject('one');
    assert.equal(git('update-index', '--add', '--cacheinfo', `160000,${gitlink1},sub`).status, 0, 'add gitlink 1');
    assert.equal(git('commit', '-q', '-m', 'gitlink1').status, 0, 'commit gitlink1');
    const branchBase = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    const gitlink2 = commitObject('two');
    assert.equal(git('update-index', '--add', '--cacheinfo', `160000,${gitlink2},sub`).status, 0, 'update gitlink 2');
    assert.equal(git('commit', '-q', '-m', 'gitlink2').status, 0, 'commit gitlink2');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: branchBase }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: branchBase }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch);
    assert.equal(w.base_sha, branchBase.slice(0, 12));
    assert.equal(w.files_changed, 1, 'a submodule gitlink bump is counted despite diff.ignoreSubmodules=all');
    assert.equal(w.added, 1);
    assert.equal(w.removed, 1);
    assert.ok(!w.warnings.includes('success_without_changes'), 'a gitlink change is not downgraded');
  });

  it('(28) a worker branch that incorporated a newer leader tip: the newest shared leader commit is the base, so inherited leader changes are excluded', () => {
    const { taskRow } = logModule();
    const runCase = (label, mergeWorker) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'original\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add base`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      writeFileSync(join(repo, 'a.txt'), 'lead change\n');
      assert.equal(git('commit', '-q', '-am', 'lead').status, 0, `${label}: lead commit`);
      const leaderTip = git('rev-parse', 'HEAD').stdout.trim();
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: back to branch`);
      assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: branch updates to the leader tip`);
      writeFileSync(join(repo, 'a.txt'), 'original\n');
      assert.equal(git('commit', '-q', '-am', 'worker fix').status, 0, `${label}: worker fix commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      if (mergeWorker) assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status, 0, `${label}: merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: baseSha }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, leaderTip.slice(0, 12), `${label}: base is the newer leader tip, not the original worktree base`);
      assert.equal(w.files_changed, 1, `${label}: the worker fix relative to the leader tip counts`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: the worker fix is not read as zero changes`);
    };
    runCase('branch updated to leader tip, unmerged', false);
    runCase('branch updated to leader tip, merged', true);
  });

  it('(29) nested submodules: worktree metadata is read from the outermost superproject (the getOmcRoot anchor)', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const gitAt = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    const inner = join(f.dir, 'inner');
    mkdirSync(inner, { recursive: true });
    assert.equal(gitAt(inner, 'init', '-q').status, 0, 'inner init');
    writeFileSync(join(inner, 'f.txt'), 'base\n');
    assert.equal(gitAt(inner, 'add', '.').status, 0, 'inner add');
    assert.equal(gitAt(inner, 'commit', '-q', '-m', 'inner').status, 0, 'inner commit');
    const middle = join(f.dir, 'middle');
    mkdirSync(middle, { recursive: true });
    assert.equal(gitAt(middle, 'init', '-q').status, 0, 'middle init');
    writeFileSync(join(middle, 'm.txt'), 'middle\n');
    assert.equal(gitAt(middle, 'add', '.').status, 0, 'middle add');
    assert.equal(gitAt(middle, 'commit', '-q', '-m', 'middle').status, 0, 'middle commit');
    assert.equal(gitAt(middle, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub').status, 0, 'middle submodule add');
    assert.equal(gitAt(middle, 'commit', '-q', '-m', 'add sub').status, 0, 'middle commit sub');
    const outer = join(f.dir, 'outer');
    mkdirSync(outer, { recursive: true });
    assert.equal(gitAt(outer, 'init', '-q').status, 0, 'outer init');
    writeFileSync(join(outer, 'o.txt'), 'outer\n');
    assert.equal(gitAt(outer, 'add', '.').status, 0, 'outer add');
    assert.equal(gitAt(outer, 'commit', '-q', '-m', 'outer').status, 0, 'outer commit');
    assert.equal(gitAt(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', middle, 'nested').status, 0, 'outer submodule add');
    assert.equal(gitAt(outer, 'commit', '-q', '-m', 'add middle').status, 0, 'outer commit middle');
    assert.equal(gitAt(outer, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive', '-q').status, 0, 'nested submodule update');
    const innerWt = join(outer, 'nested', 'sub');
    assert.equal(existsSync(join(innerWt, 'f.txt')), true, 'inner submodule checked out');
    const baseSha = gitAt(innerWt, 'rev-parse', 'HEAD').stdout.trim();
    const main = gitAt(innerWt, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(gitAt(innerWt, 'checkout', '-q', '-b', branch).status, 0, 'inner checkout branch');
    writeFileSync(join(innerWt, 'f.txt'), 'worker\n');
    assert.equal(gitAt(innerWt, 'commit', '-q', '-am', 'worker').status, 0, 'inner worker commit');
    assert.equal(gitAt(innerWt, 'checkout', '-q', main).status, 0, 'inner back to main');
    assert.equal(gitAt(innerWt, 'merge', '-q', '--ff-only', branch).status, 0, 'inner fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: innerWt }));
    const metaDir = join(outer, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'metadata from the outermost superproject is used');
    assert.equal(w.files_changed, 1, 'the fast-forward merged worker change counts');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'the worker change is not downgraded');
  });

  it('(30) base selection when the leader boundary is an ancestor of the worktree base, and when the bases are incomparable', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'root.txt'), 'root\n');
      assert.equal(git('add', 'root.txt').status, 0, `${label}: git add root`);
      assert.equal(git('commit', '-q', '-m', 'root').status, 0, `${label}: git commit root`);
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let wtBase;
      let expectedBase;
      let expectedFiles;
      if (kind === 'boundary-ancestor') {
        writeFileSync(join(repo, 'd.txt'), 'boundary\n');
        assert.equal(git('add', 'd.txt').status, 0, `${label}: git add boundary`);
        assert.equal(git('commit', '-q', '-m', 'boundary').status, 0, `${label}: git commit boundary`);
        assert.equal(git('checkout', '-q', '-b', 'side').status, 0, `${label}: checkout side`);
        writeFileSync(join(repo, 'b.txt'), 'base side\n');
        assert.equal(git('add', 'b.txt').status, 0, `${label}: git add side`);
        assert.equal(git('commit', '-q', '-m', 'side base').status, 0, `${label}: git commit side`);
        wtBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, wtBase).status, 0, `${label}: checkout worker branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${label}: git add worker`);
        assert.equal(git('commit', '-q', '-m', 'worker').status, 0, `${label}: git commit worker`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedBase = wtBase;
        expectedFiles = 1;
      } else {
        assert.equal(git('checkout', '-q', '-b', 'side').status, 0, `${label}: checkout side`);
        writeFileSync(join(repo, 'b1.txt'), 'base1\n');
        writeFileSync(join(repo, 'b2.txt'), 'base2\n');
        assert.equal(git('add', 'b1.txt', 'b2.txt').status, 0, `${label}: git add side files`);
        assert.equal(git('commit', '-q', '-m', 'side base').status, 0, `${label}: git commit side`);
        wtBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        writeFileSync(join(repo, 'd.txt'), 'boundary\n');
        assert.equal(git('add', 'd.txt').status, 0, `${label}: git add boundary`);
        assert.equal(git('commit', '-q', '-m', 'boundary').status, 0, `${label}: git commit boundary`);
        const boundary = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, wtBase).status, 0, `${label}: checkout worker branch`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge leader', boundary).status, 0, `${label}: merge leader`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${label}: git add worker`);
        assert.equal(git('commit', '-q', '-m', 'worker').status, 0, `${label}: git commit worker`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedBase = boundary;
        expectedFiles = 3;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: wtBase }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${label}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${label}: change count`);
      assert.equal(w.added, expectedFiles, `${label}: added`);
      assert.equal(w.removed, 0, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
    };
    runCase('leader boundary is an ancestor of the worktree base', 'boundary-ancestor');
    runCase('worktree base and leader boundary are incomparable', 'incomparable');
  });

  it('(31) workspace-anchored worktree metadata: .omc-workspace above the repo is searched and its baseCommit is used', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const ws = join(f.dir, 'ws');
    const repo = join(ws, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(ws, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = join(f.dir, 'not-tmp');
    let w;
    try { w = taskRow(z.id, { env: f.env }); } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    }
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'workspace-anchored metadata is used');
    assert.equal(w.files_changed, 1, 'the worker change counts');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  it('(32) canonical worktree metadata root: centralized OMC_STATE_DIR wins over a stale local .omc, and legacy team-bridge metadata is read', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add base`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      const workerTip = git('rev-parse', 'HEAD').stdout.trim();
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: fast-forward merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      let env = f.env;
      if (kind === 'legacy') {
        const legacyDir = join(repo, '.omc', 'state', 'team-bridge', z.team);
        mkdirSync(legacyDir, { recursive: true });
        writeFileSync(join(legacyDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      } else {
        const central = join(f.dir, 'central');
        const commonDir = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
        const primaryRoot = basename(commonDir) === '.git' ? dirname(commonDir) : repo;
        const projectId = `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(primaryRoot).digest('hex').slice(0, 16)}`;
        const metaDir = join(central, projectId, 'state', 'team', z.team);
        mkdirSync(metaDir, { recursive: true });
        writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
        if (kind === 'conflict') {
          const staleDir = join(repo, '.omc', 'state', 'team', z.team);
          mkdirSync(staleDir, { recursive: true });
          writeFileSync(join(staleDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: workerTip }]));
        }
        env = { ...f.env, OMC_STATE_DIR: central };
      }
      const w = taskRow(z.id, { env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: canonical metadata base`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
    };
    runCase('centralized metadata', 'centralized');
    runCase('centralized metadata wins over stale local metadata', 'conflict');
    runCase('legacy team-bridge metadata', 'legacy');
  });

  it('(33) without worktree metadata, a task-start commit outside the leader first-parent chain keeps the merge-base/start fallback', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add root');
    assert.equal(git('commit', '-q', '-m', 'root').status, 0, 'git commit root');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    assert.equal(git('checkout', '-q', '-b', 'taskbase').status, 0, 'checkout taskbase');
    writeFileSync(join(repo, 'a.txt'), 'start\n');
    assert.equal(git('commit', '-q', '-am', 'task start').status, 0, 'commit task start');
    const startSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    writeFileSync(join(repo, 'm.txt'), 'lead\n');
    assert.equal(git('add', 'm.txt').status, 0, 'git add lead');
    assert.equal(git('commit', '-q', '-m', 'lead').status, 0, 'commit lead');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge side', 'taskbase').status, 0, 'side-branch merge');
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, startSha).status, 0, 'checkout worker branch');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('commit', '-q', '-am', 'worker fix').status, 0, 'worker fix commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo, start_sha: startSha }));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, startSha.slice(0, 12), 'base is the real fork point (merge-base / task-start SHA)');
    assert.equal(w.files_changed, 1, 'the worker fix counts despite the first-parent boundary being older');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'the worker fix is not read as zero changes');
  });

  it('(34) workspace marker acceptance and physical cwd: a sensitive marker falls back to repository-local metadata, while a symlinked cwd resolves to its physical marked workspace', () => {
    const { taskRow } = logModule();
    const makeIntegrated = (f, repo) => {
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, 'git add');
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
      assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      return { z, branch, baseSha };
    };
    // Rejected marker (under the temp root): repository-local .omc metadata is used.
    {
      const f = fixture();
      const ws = join(f.dir, 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(ws, '.omc-workspace'), '{}\n');
      const { z, branch, baseSha } = makeIntegrated(f, repo);
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const previousTmp = process.env.TMPDIR;
      process.env.TMPDIR = f.dir;
      let w;
      try { w = taskRow(z.id, { env: f.env }); } finally {
        if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
      }
      assert.equal(w.branch, branch, 'rejected marker: branch');
      assert.equal(w.base_sha, baseSha.slice(0, 12), 'rejected marker: repository-local metadata is used');
      assert.equal(w.files_changed, 1, 'rejected marker: worker change counts');
      assert.ok(!w.warnings.includes('success_without_changes'), 'rejected marker: not downgraded');
    }
    // Accepted marker reached through a symlinked task cwd: physical cwd finds the workspace metadata.
    {
      const f = fixture();
      const ws = join(f.dir, 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(ws, '.omc-workspace'), '{}\n');
      const { z, branch, baseSha } = makeIntegrated(f, repo);
      const metaDir = join(ws, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const alias = join(f.dir, 'alias');
      symlinkSync(repo, alias, 'dir');
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: alias }));
      const previousTmp = process.env.TMPDIR;
      process.env.TMPDIR = join(f.dir, 'not-tmp');
      let w;
      try { w = taskRow(z.id, { env: f.env }); } finally {
        if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
      }
      assert.equal(w.branch, branch, 'symlink cwd: branch');
      assert.equal(w.base_sha, baseSha.slice(0, 12), 'symlink cwd: physical workspace metadata is used');
      assert.equal(w.files_changed, 1, 'symlink cwd: worker change counts');
      assert.ok(!w.warnings.includes('success_without_changes'), 'symlink cwd: not downgraded');
    }
  });

  it('(35) centralized identity paths: workspace marker with and without an explicit id, and a repository origin URL', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const ws = join(f.dir, 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(repo, { recursive: true });
      if (kind !== 'origin') writeFileSync(join(ws, '.omc-workspace'), kind === 'workspace-id' ? JSON.stringify({ id: 'my workspace' }) + '\n' : '{}\n');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: fast-forward merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      let projectId;
      if (kind === 'workspace-id') {
        const safeId = 'my_workspace';
        projectId = `${safeId}-${createHash('sha256').update(safeId).digest('hex').slice(0, 16)}`;
      } else if (kind === 'workspace-noid') {
        const wsReal = realpathSync(ws);
        projectId = `${basename(wsReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(wsReal).digest('hex').slice(0, 16)}`;
      } else {
        const remoteUrl = 'https://example.com/acme/project.git';
        assert.equal(git('remote', 'add', 'origin', remoteUrl).status, 0, `${label}: add origin`);
        projectId = `${basename(repo).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(remoteUrl).digest('hex').slice(0, 16)}`;
      }
      const central = join(f.dir, 'central');
      const metaDir = join(central, projectId, 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: central } });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: centralized identity metadata base`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
    };
    runCase('centralized workspace with explicit id', 'workspace-id');
    runCase('centralized workspace without id', 'workspace-noid');
    runCase('centralized repository with origin URL', 'origin');
  });

  it('(36) centralized identity from a linked worktree uses the primary repository root', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const primary = join(f.dir, 'primary');
    const linked = join(f.dir, 'linked');
    const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', primary], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(primary, 'a.txt'), 'base\n');
    assert.equal(git(primary, 'add', 'a.txt').status, 0, 'git add');
    assert.equal(git(primary, 'commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git(primary, 'rev-parse', 'HEAD').stdout.trim();
    assert.equal(git(primary, 'worktree', 'add', '-q', '-b', 'anchor', linked).status, 0, 'worktree add');
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git(linked, 'checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(linked, 'a.txt'), 'worker\n');
    assert.equal(git(linked, 'commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: linked }));
    const primaryReal = realpathSync(primary);
    const projectId = `${basename(primaryReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(primaryReal).digest('hex').slice(0, 16)}`;
    const central = join(f.dir, 'central');
    const metaDir = join(central, projectId, 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: central } });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'primary-root centralized identity metadata base');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  it('(37) OMC_DISABLE_MULTIREPO=1 ignores an accepted marker, and markers under hidden names are rejected', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const ws = join(f.dir, kind === 'hidden' ? '.hidden-ws' : 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(ws, '.omc-workspace'), '{}\n');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: fast-forward merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const previousTmp = process.env.TMPDIR;
      process.env.TMPDIR = join(f.dir, 'not-tmp');
      let w;
      try {
        w = taskRow(z.id, { env: { ...f.env, ...(kind === 'disable' ? { OMC_DISABLE_MULTIREPO: '1' } : {}) } });
      } finally {
        if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
      }
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: repository-local metadata is used`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('OMC_DISABLE_MULTIREPO=1', 'disable');
    runCase('hidden workspace marker directory', 'hidden');
  });

  it('(38) relative OMC_STATE_DIR is anchored to the task cwd, and a non-regular workspace marker is rejected without blocking', () => {
    const { taskRow } = logModule();
    const setup = (label, f, repo, ws, marker) => {
      if (ws) { mkdirSync(ws, { recursive: true }); }
      mkdirSync(repo, { recursive: true });
      if (marker) writeFileSync(marker, '{}\n');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: fast-forward merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      return { z, branch, baseSha };
    };
    {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const { z, branch, baseSha } = setup('relative state', f, repo, null, null);
      const repoReal = realpathSync(repo);
      const projectId = `${basename(repoReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(repoReal).digest('hex').slice(0, 16)}`;
      const metaDir = join(repo, 'rel-state', projectId, 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: 'rel-state' } });
      assert.equal(w.branch, branch, 'relative state: branch');
      assert.equal(w.base_sha, baseSha.slice(0, 12), 'relative state: anchored to task cwd');
      assert.equal(w.files_changed, 1, 'relative state: change count');
      assert.ok(!w.warnings.includes('success_without_changes'), 'relative state: not downgraded');
    }
    {
      const f = fixture();
      const ws = join(f.dir, 'ws');
      const repo = join(ws, 'repo');
      mkdirSync(ws, { recursive: true });
      const marker = join(ws, '.omc-workspace');
      const made = spawnSync('mkfifo', [marker]);
      if (made.status !== 0) return;
      const { z, branch, baseSha } = setup('fifo', f, repo, null, null);
      const wsReal = realpathSync(ws);
      const projectId = `${basename(wsReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(wsReal).digest('hex').slice(0, 16)}`;
      const central = join(f.dir, 'central');
      const metaDir = join(central, projectId, 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: central } });
      assert.equal(w.branch, branch, 'fifo: branch');
      assert.equal(w.base_sha, baseSha.slice(0, 12), 'fifo: workspace path identity used');
      assert.equal(w.files_changed, 1, 'fifo: change count');
      assert.ok(!w.warnings.includes('success_without_changes'), 'fifo: not downgraded');
    }
  });

  it('(39) centralized identity inside a submodule keeps the submodule own identity', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const inner = join(f.dir, 'inner');
    const outer = join(f.dir, 'outer');
    const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', inner], { encoding: 'utf8' }).status, 0, 'inner init');
    writeFileSync(join(inner, 'f.txt'), 'base\n');
    assert.equal(git(inner, 'add', '.').status, 0, 'inner add');
    assert.equal(git(inner, 'commit', '-q', '-m', 'inner').status, 0, 'inner commit');
    assert.equal(spawnSync('git', ['init', '-q', outer], { encoding: 'utf8' }).status, 0, 'outer init');
    writeFileSync(join(outer, 'o.txt'), 'outer\n');
    assert.equal(git(outer, 'add', '.').status, 0, 'outer add');
    assert.equal(git(outer, 'commit', '-q', '-m', 'outer').status, 0, 'outer commit');
    assert.equal(git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub').status, 0, 'submodule add');
    assert.equal(git(outer, 'commit', '-q', '-m', 'add sub').status, 0, 'outer commit sub');
    const sub = join(outer, 'sub');
    const baseSha = git(sub, 'rev-parse', 'HEAD').stdout.trim();
    const main = git(sub, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git(sub, 'checkout', '-q', '-b', branch).status, 0, 'sub checkout branch');
    writeFileSync(join(sub, 'f.txt'), 'worker\n');
    assert.equal(git(sub, 'commit', '-q', '-am', 'worker').status, 0, 'sub worker commit');
    assert.equal(git(sub, 'checkout', '-q', main).status, 0, 'sub back to main');
    assert.equal(git(sub, 'merge', '-q', '--ff-only', branch).status, 0, 'sub fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: sub }));
    const subReal = realpathSync(sub);
    const remote = git(sub, 'remote', 'get-url', 'origin');
    const source = remote.status === 0 && remote.stdout.trim() ? remote.stdout.trim() : subReal;
    const projectId = `${basename(subReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
    const central = join(f.dir, 'central');
    const metaDir = join(central, projectId, 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: central } });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'submodule own centralized identity metadata base');
    assert.equal(w.files_changed, 1, 'change count');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  it('(40) workspace-marker discovery walks arbitrarily deep subdirectories', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const ws = join(f.dir, 'ws');
    let deep = ws;
    for (let i = 0; i < 66; i++) deep = join(deep, `d${i}`);
    const repo = join(deep, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(ws, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = join(f.dir, 'not-tmp');
    let w;
    try { w = taskRow(z.id, { env: f.env }); } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    }
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'deep cwd finds workspace metadata');
    assert.equal(w.files_changed, 1, 'change count');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  it('(41) failed first-parent history and parent probes fall back to the worktree baseCommit', () => {
    const { taskRow } = logModule();
    const runCase = (label, mode) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      writeFileSync(join(repo, 'm.txt'), 'lead\n');
      assert.equal(git('add', 'm.txt').status, 0, `${label}: git add lead`);
      assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${label}: git commit lead`);
      assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${label}: checkout branch`);
      writeFileSync(join(repo, 'w.txt'), 'worker\n');
      assert.equal(git('add', 'w.txt').status, 0, `${label}: git add worker`);
      assert.equal(git('commit', '-q', '-m', 'worker').status, 0, `${label}: git commit worker`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (process.env.WRAP_MODE === 'revlist' && args[0] === 'rev-list') process.exit(1);\nif (process.env.WRAP_MODE === 'parent' && args[0] === 'rev-parse' && args.some((a) => a.endsWith('^1'))) process.exit(1);\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper, WRAP_MODE: mode } });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: falls back to the worktree baseCommit`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 0, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('rev-list failure', 'revlist');
    runCase('parent lookup failure', 'parent');
  });

  it('(42) malformed, non-array and non-matching worktree metadata entries are skipped before a valid entry', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const stateDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'worktrees.json'), JSON.stringify({ workerName: 'executor', baseCommit: baseSha }));
    const legacyDir = join(repo, '.omc', 'state', 'team-bridge', z.team);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'worktrees.json'), JSON.stringify([null, {}, { workerName: 'other', baseCommit: baseSha }, { workerName: 'executor' }, { workerName: 'executor', baseCommit: 'not-a-sha' }, { workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'valid entry after malformed/non-array entries is selected');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  // Runs fn as if process.platform were platform; the real value comes back afterwards.
  const withPlatform = (platform, fn) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', real); }
  };

  // A workspace marker in the home directory does not change the centralized identity of a repo below it: the walk stops at
  // the home the environment names (HOME, or USERPROFILE on win32). homeVars gets the home, another directory and a link to
  // the home, and returns the home variables of the run; win32 runs it with process.platform set to win32.
  const homeMarkerCase = (homeVars, { win32 = false } = {}) => {
    const f = fixture();
    const { taskRow } = logModule();
    mkdirSync(join(f.dir, 'home', 'repo'), { recursive: true });
    const home = realpathSync.native(join(f.dir, 'home'));
    const repo = join(home, 'repo');
    const other = join(f.dir, 'other-home');
    const link = join(f.dir, 'home-link');
    mkdirSync(other, { recursive: true });
    symlinkSync(home, link, 'dir');
    writeFileSync(join(home, '.omc-workspace'), JSON.stringify({ id: 'home-workspace' }) + '\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const repoReal = realpathSync(repo);
    const projectId = `${basename(repoReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(repoReal).digest('hex').slice(0, 16)}`;
    const central = join(f.dir, 'central');
    const metaDir = join(central, projectId, 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const run = () => taskRow(z.id, { env: { ...f.env, OMC_STATE_DIR: central, ...homeVars({ home, other, link }) } });
    const w = win32 ? withPlatform('win32', run) : run();
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'home marker is ignored, repo identity metadata is used');
    assert.equal(w.files_changed, 1, 'change count');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  };

  it('(43) workspace-marker walk stops at HOME so a stray home marker does not change centralized identity', () => {
    homeMarkerCase(({ home }) => ({ HOME: home, USERPROFILE: home }));
  });

  it('(43a) HOME given as a link to the home: the walk still stops at the home marker', () => {
    homeMarkerCase(({ home, link }) => ({ HOME: link, USERPROFILE: home }));
  });

  it('(43b) win32: the walk stops at USERPROFILE, so a stray marker there is ignored even when HOME is elsewhere', () => {
    homeMarkerCase(({ home, other }) => ({ HOME: other, USERPROFILE: home }), { win32: true });
  });

  it('(43c) win32: USERPROFILE given as a link to the home is compared by real path', () => {
    homeMarkerCase(({ link, other }) => ({ HOME: other, USERPROFILE: link }), { win32: true });
  });

  it('(43d) win32: the transcript is read from USERPROFILE, not HOME', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const z = buildTask(f, { turns: 2 });
    const home = realpathSync.native(join(f.dir, 'home'));
    const elsewhere = join(f.dir, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    const env = { ...f.env, HOME: realpathSync.native(elsewhere), USERPROFILE: home };
    const w = withPlatform('win32', () => taskRow(z.id, { env, git: false }));
    assert.equal(w.turns, 2, 'turns from the transcript under USERPROFILE');
  });

  it('(44) empty-history first-parent HEAD probe failure falls back to the worktree baseCommit', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'checkout branch');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    assert.equal(git('commit', '-q', '-am', 'worker').status, 0, 'worker commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back to main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'fast-forward merge');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const wrapper = join(f.dir, 'git-wrap.cjs');
    writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (args[0] === 'rev-parse' && args.includes('HEAD')) process.exit(1);\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
    const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
    assert.equal(w.branch, branch, 'branch');
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'falls back to the worktree baseCommit');
    assert.equal(w.files_changed, 1, 'change count');
    assert.ok(!w.warnings.includes('success_without_changes'), 'worker work is not downgraded');
  });

  it('(45) equal-tip and worker-inclusive boundaries: untouched advance vs integrated worker vs leader-merged implementation', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase;
      let expectedFiles;
      if (kind === 'untouched-advance') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${label}: git add lead`);
        assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${label}: git commit lead`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('branch', branch, baseSha).status, 0, `${label}: create branch at base`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${label}: checkout branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: advance worker to leader tip`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedFiles = 0;
      } else if (kind === 'integrated-ff') {
        assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker\n');
        assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${label}: worker commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: leader fast-forwards worker`);
        expectedBase = baseSha;
        expectedFiles = 1;
      } else {
        assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
        assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${label}: impl commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${label}: merge impl`);
        const leaderMerge = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${label}: back to branch`);
        assert.equal(git('merge', '-q', '--ff-only', leaderMerge).status, 0, `${label}: worker incorporates leader merge`);
        writeFileSync(join(repo, 'debug.txt'), 'debug\n');
        assert.equal(git('add', 'debug.txt').status, 0, `${label}: add debug`);
        assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, `${label}: commit add debug`);
        assert.equal(git('rm', '-q', 'debug.txt').status, 0, `${label}: remove debug`);
        assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, `${label}: commit remove debug`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedBase = baseSha;
        expectedFiles = 1;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.branch, branch, `${label}: branch`);
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${label}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${label}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${label}: untouched worker is zero changes`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${label}: worker work is not downgraded`);
    };
    runCase('untouched worker advanced to leader tip', 'untouched-advance');
    runCase('worker tip fast-forward integrated by leader', 'integrated-ff');
    runCase('worker incorporates leader merge of its implementation', 'leader-merged-impl');
  });

  it('(46) provenance reflog failure/empty/mismatch and history-probe failure fallbacks', () => {
    const { taskRow } = logModule();
    const makeRepo = (f) => {
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, 'git add');
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
      return { repo, git, baseSha: git('rev-parse', 'HEAD').stdout.trim(), main: git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() };
    };
    const writeWrap = (f, body) => {
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${body}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      return wrapper;
    };
    const writeMeta = (f, repo, team, baseSha) => {
      const metaDir = join(repo, '.omc', 'state', 'team', team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    };
    for (const mode of ['fail', 'empty', 'mismatch']) {
      const f = fixture();
      const { repo, git, baseSha, main } = makeRepo(f);
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${mode}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker\n');
      assert.equal(git('commit', '-q', '-am', 'worker').status, 0, `${mode}: worker commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${mode}: back to main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${mode}: fast-forward merge`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      writeMeta(f, repo, z.team, baseSha);
      const body = mode === 'fail' ? "if (args[0] === 'reflog') process.exit(1);" : mode === 'empty' ? "if (args[0] === 'reflog') process.exit(0);" : "if (args[0] === 'reflog') { console.log('0000000000000000000000000000000000000000\\u0000commit: wrong'); process.exit(0); }";
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: writeWrap(f, body) } });
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${mode}: falls back to wtBase`);
      assert.equal(w.files_changed, 1, `${mode}: change count`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${mode}: not downgraded`);
    }
    {
      const f = fixture();
      const { repo, git, baseSha, main } = makeRepo(f);
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, 'history-fail: checkout branch');
      writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
      assert.equal(git('commit', '-q', '-am', 'impl').status, 0, 'history-fail: impl commit');
      assert.equal(git('checkout', '-q', main).status, 0, 'history-fail: back to main');
      assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'history-fail: merge impl');
      const leaderMerge = git('rev-parse', 'HEAD').stdout.trim();
      assert.equal(git('checkout', '-q', branch).status, 0, 'history-fail: back to branch');
      assert.equal(git('merge', '-q', '--ff-only', leaderMerge).status, 0, 'history-fail: incorporate merge');
      writeFileSync(join(repo, 'debug.txt'), 'debug\n');
      assert.equal(git('add', 'debug.txt').status, 0, 'history-fail: add debug');
      assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, 'history-fail: commit add debug');
      assert.equal(git('rm', '-q', 'debug.txt').status, 0, 'history-fail: rm debug');
      assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, 'history-fail: commit remove debug');
      assert.equal(git('checkout', '-q', main).status, 0, 'history-fail: back to main');
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      writeMeta(f, repo, z.team, baseSha);
      const wrapper = writeWrap(f, "if (args[0] === 'reflog') process.exit(1);\nif (args[0] === 'rev-list' && args.includes('--parents')) process.exit(1);");
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
      assert.equal(w.base_sha, leaderMerge.slice(0, 12), 'history-fail: boundary selected');
      assert.equal(w.files_changed, 0, 'history-fail: cleanup suffix reads zero');
      assert.ok(w.warnings.includes('success_without_changes'), 'history-fail: downgraded');
    }
  });

  it('(47) worker fast-forwards to a leader merge of its impl, and unrelated leader merge is not worker provenance', () => {
    const { taskRow } = logModule();
    const runCase = (label, kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase;
      if (kind === 'q2') {
        assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${label}: checkout branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
        assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${label}: impl commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${label}: merge impl`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${label}: back to branch`);
        assert.equal(git('merge', '-q', '--ff-only', merged).status, 0, `${label}: fast-forward to merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedBase = baseSha;
      } else {
        assert.equal(git('checkout', '-q', '-b', 'feature').status, 0, `${label}: feature branch`);
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'feature').status, 0, `${label}: feature commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature').status, 0, `${label}: merge feature`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('branch', branch, baseSha).status, 0, `${label}: branch at base`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${label}: checkout branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: incorporate leader feature`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'restore').status, 0, `${label}: worker restore commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${label}: back to main`);
        expectedBase = merged;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${label}: selected base`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('worker fast-forwards to leader merge of its impl', 'q2');
    runCase('unrelated leader feature merge is not worker provenance', 'q3');
  });

  it('(48) failed or empty reflog merge-parent fallback decisions and inherited multi-tip reflog', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      let worktreeBase = baseSha;
      let wrapperBody = "if (args[0] === 'reflog') process.exit(1);";
      if (kind === 'accept-fallback' || kind === 'empty-fallback') {
        if (kind === 'empty-fallback') wrapperBody = "if (args[0] === 'reflog') process.exit(0);";
        assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${kind}: checkout branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
        assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${kind}: impl commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back to main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: merge impl`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back to branch`);
        assert.equal(git('merge', '-q', '--ff-only', merged).status, 0, `${kind}: incorporate merge`);
        writeFileSync(join(repo, 'debug.txt'), 'debug\n');
        assert.equal(git('add', 'debug.txt').status, 0, `${kind}: add debug`);
        assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, `${kind}: commit add debug`);
        assert.equal(git('rm', '-q', 'debug.txt').status, 0, `${kind}: rm debug`);
        assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, `${kind}: commit remove debug`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back to main`);
        expectedBase = baseSha;
        expectedFiles = 1;
      } else if (kind === 'two-leader-tips') {
        assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch at base`);
        writeFileSync(join(repo, 'a.txt'), 'leader1\n');
        assert.equal(git('commit', '-q', '-am', 'leader1').status, 0, `${kind}: commit leader1`);
        const l1 = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(repo, 'a.txt'), 'leader2\n');
        assert.equal(git('commit', '-q', '-am', 'leader2').status, 0, `${kind}: commit leader2`);
        const l2 = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
        assert.equal(git('merge', '-q', '--ff-only', l1).status, 0, `${kind}: merge l1`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: merge l2`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'restore').status, 0, `${kind}: restore commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back to main`);
        expectedBase = l2;
        expectedFiles = 1;
      } else {
        const rootSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', 'pbase', rootSha).status, 0, `${kind}: pbase`);
        writeFileSync(join(repo, 'p.txt'), 'p\n');
        assert.equal(git('add', 'p.txt').status, 0, `${kind}: add p`);
        assert.equal(git('commit', '-q', '-m', 'p').status, 0, `${kind}: commit p`);
        const pSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', 'bchain', pSha).status, 0, `${kind}: bchain`);
        writeFileSync(join(repo, 'b1.txt'), 'b1\n');
        writeFileSync(join(repo, 'b2.txt'), 'b2\n');
        assert.equal(git('add', 'b1.txt', 'b2.txt').status, 0, `${kind}: add b`);
        assert.equal(git('commit', '-q', '-m', 'b').status, 0, `${kind}: commit b`);
        const bSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add l`);
        assert.equal(git('commit', '-q', '-m', 'lead').status, 0, `${kind}: commit lead`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge p', 'pbase').status, 0, `${kind}: merge p`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, bSha).status, 0, `${kind}: task branch`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'incorporate', merged).status, 0, `${kind}: incorporate`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        worktreeBase = bSha;
        expectedBase = merged;
        expectedFiles = 2;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: worktreeBase }]));
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapperBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    for (const kind of ['accept-fallback', 'empty-fallback', 'two-leader-tips', 'reject-fallback']) runCase(kind);
  });

  it('(49) rebased implementation tips and worker commit equal to the leader boundary', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'base\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${kind}: checkout branch`);
      writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
      assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${kind}: impl commit`);
      const implSha = git('rev-parse', 'HEAD').stdout.trim();
      if (kind === 'rebased') {
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', baseSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: force rebase`);
        assert.notEqual(git('rev-parse', 'HEAD').stdout.trim(), implSha, `${kind}: rebase rewrote the commit SHA`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: merge impl`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', merged).status, 0, `${kind}: ff to merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else {
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff impl`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        writeFileSync(join(repo, 'debug.txt'), 'debug\n');
        assert.equal(git('add', 'debug.txt').status, 0, `${kind}: add debug`);
        assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, `${kind}: commit add debug`);
        assert.equal(git('rm', '-q', 'debug.txt').status, 0, `${kind}: rm debug`);
        assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, `${kind}: commit remove debug`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${kind}: base is wtBase`);
      assert.equal(w.files_changed, 1, `${kind}: change count`);
      assert.equal(w.added, 1, `${kind}: added`);
      assert.equal(w.removed, 1, `${kind}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('rebased');
    runCase('boundary-cleanup');
  });

  it('(50) inherited rebase finish is not worker provenance and worker-created merge tip is retained', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      if (kind === 'inherited-rebase') {
        assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
        assert.equal(git('rebase', '--force-rebase', main).status, 0, `${kind}: rebase onto leader`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'fix').status, 0, `${kind}: fix commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
      } else {
        assert.equal(git('checkout', '-q', '-b', 'feature').status, 0, `${kind}: feature`);
        writeFileSync(join(repo, 'f.txt'), 'feature\n');
        assert.equal(git('add', 'f.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature').status, 0, `${kind}: commit feature`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature').status, 0, `${kind}: worker merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff worker merge`);
        expectedBase = baseSha;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, 1, `${kind}: change count`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('inherited-rebase');
    runCase('worker-merge');
  });

  it('(51) upstream-only equal-tip rebase is inherited and rebased implementation fast-forwarded by leader then cleaned is worker work', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'upstream-only-rebase') {
        assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: rebase`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        expectedFiles = 0;
      } else {
        assert.equal(git('checkout', '-q', '-b', branch).status, 0, `${kind}: checkout branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
        assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${kind}: impl commit`);
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', baseSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: rebase`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        writeFileSync(join(repo, 'debug.txt'), 'debug\n');
        assert.equal(git('add', 'debug.txt').status, 0, `${kind}: add debug`);
        assert.equal(git('commit', '-q', '-m', 'add debug').status, 0, `${kind}: commit add debug`);
        assert.equal(git('rm', '-q', 'debug.txt').status, 0, `${kind}: rm debug`);
        assert.equal(git('commit', '-q', '-m', 'remove debug').status, 0, `${kind}: commit remove debug`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedBase = baseSha;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: untouched worker downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('upstream-only-rebase');
    runCase('rebased-ff-cleanup');
  });

  it('(52) cherry-pick and revert are worker provenance; reset, pull and leader-sync merge are inherited', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let metadataBase = baseSha;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'cherry-pick') {
        assert.equal(git('checkout', '-q', '-b', 'feature').status, 0, `${kind}: feature`);
        writeFileSync(join(repo, 'f.txt'), 'feature\n');
        assert.equal(git('add', 'f.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('cherry-pick', 'feature').status, 0, `${kind}: cherry-pick`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff`);
      } else {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        if (kind === 'revert') {
          metadataBase = leaderSha;
          expectedBase = leaderSha;
          assert.equal(git('checkout', '-q', '-b', branch, leaderSha).status, 0, `${kind}: branch`);
          assert.equal(git('revert', '--no-edit', 'HEAD').status, 0, `${kind}: revert`);
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff`);
        } else if (kind === 'reset') {
          assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
          assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
          assert.equal(git('reset', '-q', '--hard', main).status, 0, `${kind}: reset`);
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          expectedBase = leaderSha;
          expectedFiles = 0;
        } else if (kind === 'pull') {
          assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
          assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
          assert.equal(git('pull', '-q', '--ff-only', '.', main).status, 0, `${kind}: pull`);
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          expectedBase = leaderSha;
          expectedFiles = 0;
        } else {
          assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
          assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
          assert.equal(git('merge', '-q', '--no-ff', '-m', 'sync', main).status, 0, `${kind}: leader-sync merge`);
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff merge`);
          expectedFiles = 0;
        }
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: metadataBase }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: untouched worker downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    for (const kind of ['cherry-pick', 'revert', 'reset', 'pull', 'leader-sync']) runCase(kind);
  });

  it('(53) amended commits are contributions; discarded commits before rebase and leader-sync merge by SHA are inherited', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'amend') {
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl\n');
        assert.equal(git('commit', '-q', '-am', 'impl').status, 0, `${kind}: impl commit`);
        writeFileSync(join(repo, 'a.txt'), 'worker impl 2\n');
        assert.equal(git('commit', '-q', '--amend', '-am', 'impl 2').status, 0, `${kind}: amend commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader merge`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff leader merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        if (kind === 'reset-before-rebase') {
          assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
          assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
          writeFileSync(join(repo, 'temp.txt'), 'temp\n');
          assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
          assert.equal(git('commit', '-q', '-m', 'attempt').status, 0, `${kind}: temp commit`);
          assert.equal(git('reset', '-q', '--hard', baseSha).status, 0, `${kind}: reset hard base`);
          const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
          assert.equal(rb.status, 0, `${kind}: rebase`);
          writeFileSync(join(repo, 'a.txt'), 'old\n');
          assert.equal(git('commit', '-q', '-am', 'fix').status, 0, `${kind}: fix commit`);
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          expectedBase = leaderSha;
        } else {
          assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
          assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
          assert.equal(git('merge', '-q', '--no-ff', '-m', 'sync', leaderSha).status, 0, `${kind}: leader-sync merge by sha`);
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
          assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff merge`);
          expectedFiles = 0;
        }
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: untouched worker downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    for (const kind of ['amend', 'reset-before-rebase', 'leader-sync-sha']) runCase(kind);
  });

  it('(54) deferred-commit merges: a worker merge is a contribution, a deferred leader import stays inherited', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'deferred-merge') {
        assert.equal(git('checkout', '-q', '-b', 'feature').status, 0, `${kind}: feature`);
        writeFileSync(join(repo, 'f.txt'), 'feature\n');
        assert.equal(git('add', 'f.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('merge', '-q', '--no-ff', '--no-commit', 'feature').status, 0, `${kind}: deferred merge`);
        assert.equal(git('commit', '-q', '-m', 'merge feature').status, 0, `${kind}: commit merge`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout, /^commit \(merge\):/, `${kind}: merge reflog subject`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader merge`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
        assert.equal(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status, 0, `${kind}: deferred import`);
        assert.equal(git('commit', '-q', '-m', 'sync').status, 0, `${kind}: commit import`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        expectedFiles = 0;
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff`);
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      assert.equal(w.status, 'success', `${kind}: status`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: untouched worker downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('deferred-merge');
    runCase('deferred-import');
  });

  it('(55) consecutive rebases keep the worker provenance and are measured from the last rebase target', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    writeFileSync(join(repo, 'l.txt'), 'lead\n');
    assert.equal(git('add', 'l.txt').status, 0, 'git add lead');
    assert.equal(git('commit', '-q', '-m', 'leader').status, 0, 'git commit lead');
    const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'git add worker');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    const implSha = git('rev-parse', 'HEAD').stdout.trim();
    const rebase = (date) => {
      const r = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
      assert.equal(r.status, 0, `rebase ${date}: ${r.stderr}`);
      return git('rev-parse', 'HEAD').stdout.trim();
    };
    const first = rebase('2030-01-01T00:00:00Z');
    assert.notEqual(first, implSha, 'the first rebase rewrote the commit SHA');
    const second = rebase('2031-01-01T00:00:00Z');
    assert.notEqual(second, first, 'the second rebase rewrote the commit SHA');
    assert.notEqual(spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', first, second], { encoding: 'utf8' }).status, 0, 'the first rewrite is no longer an ancestor');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'leader merge');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, leaderSha.slice(0, 12), 'base is the last rebase target');
    assert.equal(w.files_changed, 1, 'only the worker file is counted');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(56) unreadable leader reflog and merge-parent probe fall back to crediting the worker merge', () => {
    const { taskRow } = logModule();
    const runCase = (label, wrapBody) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(repo, 'a.txt'), 'upstream\n');
      assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${label}: leader commit`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('branch', branch, baseSha).status, 0, `${label}: branch`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: checkout branch`);
      assert.equal(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status, 0, `${label}: deferred import`);
      assert.equal(git('commit', '-q', '-m', 'sync').status, 0, `${label}: commit import`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: leader ff`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody(main)}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: an undecidable leader import keeps the worker base`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.equal(w.status, 'success', `${label}: status`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('leader reflog failure', (leader) => `if (args[0] === 'reflog' && args.includes('refs/heads/${leader}')) process.exit(1);`);
    runCase('merge-parent probe failure', () => "if (args[0] === 'rev-list' && args.includes('--parents')) process.exit(1);");
  });

  it('(57) a reset before a rebase keeps the surviving commit and a leader import survives an intervening leader commit', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'reset-survivor') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add impl1`);
        assert.equal(git('commit', '-q', '-m', 'impl1').status, 0, `${kind}: commit impl1`);
        const impl1 = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(repo, 'x.txt'), 'dropped\n');
        assert.equal(git('add', 'x.txt').status, 0, `${kind}: add impl2`);
        assert.equal(git('commit', '-q', '-m', 'impl2').status, 0, `${kind}: commit impl2`);
        assert.equal(git('reset', '-q', '--hard', impl1).status, 0, `${kind}: reset to impl1`);
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: rebase`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader merge`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedBase = leaderSha;
      } else {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader1').status, 0, `${kind}: leader1`);
        const leader1 = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'import', leader1).status, 0, `${kind}: worker imports leader1`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        writeFileSync(join(repo, 'b.txt'), 'later\n');
        assert.equal(git('add', 'b.txt').status, 0, `${kind}: add later`);
        assert.equal(git('commit', '-q', '-m', 'leader2').status, 0, `${kind}: leader2`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge import', branch).status, 0, `${kind}: leader merges the import`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        expectedFiles = 0;
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      if (expectedFiles === 0) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: untouched worker downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('reset-survivor');
    runCase('import-intervening');
  });

  it('(58) an edited deferred leader import is a contribution and the rebase target applies past the boundary', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(repo, 'a.txt'), 'upstream\n');
      assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('branch', branch, baseSha).status, 0, `${kind}: branch`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: checkout branch`);
      let expectedBase;
      let expectedFiles;
      let expectedAdded;
      let expectedRemoved;
      if (kind === 'import-edits') {
        assert.equal(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status, 0, `${kind}: deferred import`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add worker`);
        assert.equal(git('commit', '-q', '-m', 'sync with edits').status, 0, `${kind}: commit merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader ff`);
        expectedBase = baseSha;
        expectedFiles = 2;
        expectedAdded = 2;
        expectedRemoved = 1;
      } else {
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: rebase onto the leader`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'fix').status, 0, `${kind}: fix commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader merge`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff`);
        writeFileSync(join(repo, 'temp.txt'), 'temp\n');
        assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
        assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, `${kind}: commit temp`);
        assert.equal(git('rm', '-q', 'temp.txt').status, 0, `${kind}: rm temp`);
        assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, `${kind}: commit rm temp`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedBase = leaderSha;
        expectedFiles = 1;
        expectedAdded = 1;
        expectedRemoved = 1;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      assert.equal(w.added, expectedAdded, `${kind}: added`);
      assert.equal(w.removed, expectedRemoved, `${kind}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('import-edits');
    runCase('rebase-target-arm');
  });

  it('(59) rebase-target ancestry probe failures fall back to the inherited baseline or the worktree base', () => {
    const { taskRow } = logModule();
    const runCase = (label, wrapBody, expected) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(repo, 'l.txt'), 'lead\n');
      assert.equal(git('add', 'l.txt').status, 0, `${label}: add lead`);
      assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${label}: leader commit`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${label}: branch`);
      writeFileSync(join(repo, 'w.txt'), 'worker\n');
      assert.equal(git('add', 'w.txt').status, 0, `${label}: add worker`);
      assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${label}: impl commit`);
      const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
      assert.equal(rb.status, 0, `${label}: rebase`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main`);
      assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${label}: leader merge`);
      const merged = git('rev-parse', 'HEAD').stdout.trim();
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: back branch`);
      assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: worker ff`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main 2`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody(baseSha, leaderSha, merged)}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
      assert.equal(w.base_sha, (expected.base === 'leader' ? leaderSha : baseSha).slice(0, 12), `${label}: selected base`);
      assert.equal(w.files_changed, expected.files, `${label}: change count`);
      assert.equal(w.added, expected.added, `${label}: added`);
      assert.equal(w.removed, expected.removed, `${label}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('worktree-base ancestry probe failure', (base, into) => `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${base}' && args[3] === '${into}') process.exit(1);`, { base: 'leader', files: 1, added: 1, removed: 0 });
    runCase('target ancestry probe failure', (base, into, tip) => `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${into}' && args[3] === '${tip}') process.exit(1);`, { base: 'leader', files: 1, added: 1, removed: 0 });
  });

  it('(60) a commit(merge) message and a worker-owned rebase target are not inherited', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      if (kind === 'ff-message') {
        assert.equal(git('checkout', '-q', '-b', 'feature').status, 0, `${kind}: feature`);
        writeFileSync(join(repo, 'f.txt'), 'feature\n');
        assert.equal(git('add', 'f.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('merge', '-q', '--no-ff', '--no-commit', 'feature').status, 0, `${kind}: deferred merge`);
        assert.equal(git('commit', '-q', '-m', 'Fix Fast-forward handling').status, 0, `${kind}: commit merge`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout, /^commit \(merge\): Fix Fast-forward handling/, `${kind}: merge reflog subject`);
      } else {
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add impl`);
        assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${kind}: impl commit`);
        const impl = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(repo, 'temp.txt'), 'temp\n');
        assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
        assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, `${kind}: commit temp`);
        assert.equal(git('rm', '-q', 'temp.txt').status, 0, `${kind}: rm temp`);
        assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, `${kind}: commit rm temp`);
        const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', '--onto', impl, impl], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        assert.equal(rb.status, 0, `${kind}: suffix rebase`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), new RegExp(`^rebase \\(finish\\): .* onto ${impl}$`), `${kind}: rebase target is the worker commit`);
      }
      assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
      assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader merge`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
      assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff`);
      assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${kind}: the worktree base stays the base`);
      assert.equal(w.files_changed, 1, `${kind}: change count`);
      assert.equal(w.added, 1, `${kind}: added`);
      assert.equal(w.removed, 0, `${kind}: removed`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('ff-message');
    runCase('suffix-rebase');
  });

  it('(61) a leader-sync merge before the rebase keeps the rewritten implementation', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add impl');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    writeFileSync(join(repo, 'l.txt'), 'lead\n');
    assert.equal(git('add', 'l.txt').status, 0, 'add lead');
    assert.equal(git('commit', '-q', '-m', 'leader').status, 0, 'leader commit');
    const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'sync', main).status, 0, 'leader-sync merge');
    const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    assert.equal(rb.status, 0, 'rebase onto the leader');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'leader merge');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch 2');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 3');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, leaderSha.slice(0, 12), 'base is the rebase target');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(62) leader-import comparison failures fall back to crediting the worker merge', () => {
    const { taskRow } = logModule();
    const runCase = (label, wrapBody) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(repo, 'a.txt'), 'upstream\n');
      assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${label}: leader commit`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('branch', branch, baseSha).status, 0, `${label}: branch`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: checkout branch`);
      assert.equal(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status, 0, `${label}: deferred import`);
      assert.equal(git('commit', '-q', '-m', 'sync').status, 0, `${label}: commit import`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main`);
      assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${label}: leader ff`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const wrapper = join(f.dir, 'git-wrap.cjs');
      writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody(leaderSha)}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
      assert.equal(w.base_sha, baseSha.slice(0, 12), `${label}: falls back to the worktree base`);
      assert.equal(w.files_changed, 1, `${label}: change count`);
      assert.equal(w.added, 1, `${label}: added`);
      assert.equal(w.removed, 1, `${label}: removed`);
      assert.equal(w.status, 'success', `${label}: status`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('import ancestry comparison failure', (leader) => `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${leader}' && args[3] === '${leader}') process.exit(1);`);
    runCase('import tree comparison failure', () => "if (args[0] === 'diff' && args.includes('--quiet')) process.exit(1);");
  });

  it('(63) a pull --rebase rewrite is worker provenance', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add impl');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    writeFileSync(join(repo, 'l.txt'), 'lead\n');
    assert.equal(git('add', 'l.txt').status, 0, 'add lead');
    assert.equal(git('commit', '-q', '-m', 'leader').status, 0, 'leader commit');
    const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    const pull = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'pull', '--rebase', '.', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    assert.equal(pull.status, 0, `pull --rebase: ${pull.stderr}`);
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^pull --rebase \. .+ \(finish\):/, 'pull --rebase reflog subject');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'leader merge');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch 2');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 3');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, leaderSha.slice(0, 12), 'base is the pull --rebase target');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(64) a rewritten worker commit is no inherited rebase target', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'git add');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'git commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add impl');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    writeFileSync(join(repo, 'l.txt'), 'lead\n');
    assert.equal(git('add', 'l.txt').status, 0, 'add lead');
    assert.equal(git('commit', '-q', '-m', 'leader').status, 0, 'leader commit');
    const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    const rebase = (args, date) => {
      const r = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
      assert.equal(r.status, 0, `rebase ${args.join(' ')}: ${r.stderr}`);
      return git('rev-parse', 'HEAD').stdout.trim();
    };
    const rewritten = rebase([leaderSha], '2030-01-01T00:00:00Z');
    writeFileSync(join(repo, 'temp.txt'), 'temp\n');
    assert.equal(git('add', 'temp.txt').status, 0, 'add temp');
    assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, 'commit temp');
    assert.equal(git('rm', '-q', 'temp.txt').status, 0, 'rm temp');
    assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, 'commit rm temp');
    const tip = rebase(['--onto', rewritten, rewritten], '2031-01-01T00:00:00Z');
    assert.notEqual(tip, rewritten, 'the suffix rebase rewrote the temp commits');
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), new RegExp(`^rebase \\(finish\\): .* onto ${rewritten}$`), 'the target is an earlier rebase finish');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'leader merge');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch 2');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 3');
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, leaderSha.slice(0, 12), 'the inherited leader baseline is the base');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  
  });
  it('(65) an integrated rollback is measured from the inherited leader baseline; a failed baseline probe falls back to the worktree base', () => {
    const { taskRow } = logModule();
    const runCase = (label, wrapBody, expected) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${label}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${label}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${label}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(repo, 'a.txt'), 'upstream\n');
      assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${label}: leader commit`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      assert.equal(git('branch', branch, baseSha).status, 0, `${label}: branch`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: checkout branch`);
      assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: advance to the leader tip`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, `${label}: rollback commit`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main`);
      assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status, 0, `${label}: leader merge`);
      assert.equal(git('checkout', '-q', branch).status, 0, `${label}: back branch`);
      assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${label}: worker ff`);
      assert.equal(git('checkout', '-q', main).status, 0, `${label}: back main 2`);
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      let env = f.env;
      let marker = null;
      if (wrapBody) {
        const body = typeof wrapBody === 'function' ? wrapBody(f) : wrapBody;
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${body}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        env = { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper };
        marker = join(f.dir, 'probe-hit');
      }
      const w = taskRow(z.id, { env });
      if (marker) assert.ok(existsSync(marker), `${label}: injected probe was reached`);
      assert.equal(w.base_sha, (expected.base === 'leader' ? leaderSha : baseSha).slice(0, 12), `${label}: selected base`);
      assert.equal(w.files_changed, expected.files, `${label}: change count`);
      assert.equal(w.added, expected.added, `${label}: added`);
      assert.equal(w.removed, expected.removed, `${label}: removed`);
      if (expected.files === 0) assert.ok(w.warnings.includes('success_without_changes'), `${label}: downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${label}: not downgraded`);
    };
    runCase('integrated rollback', null, { base: 'leader', files: 1, added: 1, removed: 1 });
    runCase('baseline probe failure', (f) => `if (args[0] === 'rev-list' && args.length === 3 && args[1] === '--first-parent' && args[2] === 'HEAD') { require('node:fs').writeFileSync(${JSON.stringify(join(f.dir, 'probe-hit'))}, '1'); process.exit(1); }`, { base: 'worktree', files: 0, added: 0, removed: 0 });
  });

  it('(66) the newer inherited state wins, an interior rewritten commit is worker content, and a later leader commit does not move the baseline', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      const rebase = (args, date) => {
        const r = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
        assert.equal(r.status, 0, `${kind}: rebase ${args.join(' ')}: ${r.stderr}`);
        return git('rev-parse', 'HEAD').stdout.trim();
      };
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      if (kind === 'stale-rebase-target') {
        writeFileSync(join(repo, 'l1.txt'), 'lead1\n');
        assert.equal(git('add', 'l1.txt').status, 0, `${kind}: add l1`);
        assert.equal(git('commit', '-q', '-m', 'leader1').status, 0, `${kind}: leader1`);
        const l1 = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        rebase([l1], '2030-01-01T00:00:00Z');
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader2').status, 0, `${kind}: leader2`);
        const l2 = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to leader2`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, `${kind}: rollback`);
        expectedBase = l2;
      } else if (kind === 'interior-rewrite') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add impl`);
        assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${kind}: impl`);
        writeFileSync(join(repo, 'temp.txt'), 'temp\n');
        assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
        assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, `${kind}: commit temp`);
        assert.equal(git('rm', '-q', 'temp.txt').status, 0, `${kind}: rm temp`);
        assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, `${kind}: commit rm temp`);
        rebase([leaderSha], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', rewritten).status, 0, `${kind}: leader integrates only the implementation`);
        expectedBase = leaderSha;
      } else {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to the leader`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, `${kind}: rollback`);
        assert.equal(git('checkout', '-q', main).status === 0, true, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status, 0, `${kind}: leader merge`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to the integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        writeFileSync(join(repo, 'later.txt'), 'later\n');
        assert.equal(git('add', 'later.txt').status, 0, `${kind}: add later`);
        assert.equal(git('commit', '-q', '-m', 'later leader commit').status, 0, `${kind}: later leader commit`);
        expectedBase = leaderSha;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      const w = taskRow(z.id, { env: f.env });
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('stale-rebase-target');
    runCase('interior-rewrite');
    runCase('later-leader-commit');
  });
  it('(67) feature fast-forwards and pulls, leader merge baselines, skipped rebases, interior rewritten targets and failed rewrite-range probes', () => {
    const { taskRow } = logModule();
    const runCase = (kind) => {
      const f = fixture();
      const repo = join(f.dir, 'repo');
      const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      const rebase = (args, date) => {
        const r = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
        assert.equal(r.status, 0, `${kind}: rebase ${args.join(' ')}: ${r.stderr}`);
        return git('rev-parse', 'HEAD').stdout.trim();
      };
      assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, `${kind}: git init`);
      writeFileSync(join(repo, 'a.txt'), 'old\n');
      assert.equal(git('add', 'a.txt').status, 0, `${kind}: git add`);
      assert.equal(git('commit', '-q', '-m', 'base').status, 0, `${kind}: git commit base`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      const z = buildTask(f, {});
      const branch = `omc-team/${z.team}/executor`;
      let expectedBase = baseSha;
      let expectedFiles = 1;
      let expectedAdded = 1;
      let expectedRemoved = 0;
      let expectDowngraded = false;
      let wrapBody = null;
      if (kind === 'feature-fast-forward') {
        assert.equal(git('checkout', '-q', '-b', 'feature', baseSha).status, 0, `${kind}: feature branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature impl').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('merge', '-q', '--ff-only', 'feature').status, 0, `${kind}: feature fast-forward`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else if (kind === 'leader-merge-baseline') {
        assert.equal(git('checkout', '-q', '-b', 'side', baseSha).status, 0, `${kind}: side branch`);
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('add', 'a.txt').status, 0, `${kind}: add side`);
        assert.equal(git('commit', '-q', '-m', 'side change').status, 0, `${kind}: side commit`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'leader merge side', 'side').status, 0, `${kind}: leader merge side`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to leader merge`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, `${kind}: rollback`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 3`);
        expectedRemoved = 1;
      } else if (kind === 'interior-rewrite-target') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add impl`);
        assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${kind}: impl commit`);
        writeFileSync(join(repo, 'temp.txt'), 'temp\n');
        assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
        assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, `${kind}: commit temp`);
        assert.equal(git('rm', '-q', 'temp.txt').status, 0, `${kind}: rm temp`);
        assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, `${kind}: commit rm temp`);
        rebase([expectedBase], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        rebase(['--onto', rewritten, rewritten], '2031-01-01T00:00:00Z');
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else if (kind === 'pull-fast-forward') {
        assert.equal(git('checkout', '-q', '-b', 'feature', baseSha).status, 0, `${kind}: feature branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'feature impl').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('pull', '-q', '--no-rebase', '--ff-only', '.', 'feature').status, 0, `${kind}: pull feature`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^pull .*: Fast-forward/, `${kind}: pull reflog subject`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else if (kind === 'rebase-skip') {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        writeFileSync(join(repo, 'a.txt'), 'worker\n');
        assert.equal(git('commit', '-q', '-am', 'worker conflicting').status, 0, `${kind}: conflict commit`);
        assert.notEqual(git('rebase', '--force-rebase', expectedBase).status, 0, `${kind}: rebase conflicts`);
        assert.equal(git('rebase', '--skip').status, 0, `${kind}: rebase skip`);
        assert.equal(git('rev-parse', 'HEAD').stdout.trim(), expectedBase, `${kind}: skipped rewrite tip is the inherited target`);
        writeFileSync(join(repo, 'a.txt'), 'old\n');
        assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, `${kind}: rollback`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedAdded = 1;
        expectedRemoved = 1;
      } else if (kind === 'pull-merge-leader' || kind === 'pull-merge-probe-fail') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('pull', '-q', '--no-rebase', '--no-ff', '.', main).status, 0, `${kind}: pull leader`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^pull .*Merge made by/, `${kind}: pull merge reflog subject`);
        if (kind === 'pull-merge-probe-fail') {
          wrapBody = `if (args[0] === 'rev-list' && args.includes('--parents') && args.includes('-n') && args[args.length - 1] === '${expectedBase}') { require('node:fs').writeFileSync(${JSON.stringify(join(f.dir, 'probe-hit'))}, '1'); process.exit(1); }`;
        }
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader fast-forward to the pull merge`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedFiles = 0;
        expectedAdded = 0;
        expectedRemoved = 0;
        expectDowngraded = true;
      } else if (kind === 'feature-ff-leader-ff') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', 'feature', main).status, 0, `${kind}: feature branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add feature`);
        assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${kind}: feature commit`);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('merge', '-q', '--ff-only', 'feature').status, 0, `${kind}: feature fast-forward`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, `${kind}: leader fast-forward to worker branch`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else if (kind === 'git-am') {
        assert.equal(git('checkout', '-q', '-b', 'src', baseSha).status, 0, `${kind}: source branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add patch`);
        assert.equal(git('commit', '-q', '-m', 'am impl').status, 0, `${kind}: patch commit`);
        const patchFile = join(f.dir, 'p.patch');
        writeFileSync(patchFile, git('format-patch', '-1', '--stdout').stdout);
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('am', '-q', patchFile).status, 0, `${kind}: git am`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^am:/, `${kind}: am reflog subject`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
      } else if (kind === 'merge-sha-ff') {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        assert.equal(git('merge', '--ff-only', expectedBase).status, 0, `${kind}: merge leader sha`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), new RegExp(`^merge ${expectedBase}: Fast-forward`), `${kind}: sha merge reflog subject`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        expectedFiles = 0;
        expectedAdded = 0;
        expectedRemoved = 0;
        expectDowngraded = true;
      } else if (kind === 'cherry-pick-continue') {
        writeFileSync(join(repo, 'a.txt'), 'upstream\n');
        assert.equal(git('commit', '-q', '-am', 'leader').status, 0, `${kind}: leader commit`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', 'src', baseSha).status, 0, `${kind}: source branch`);
        writeFileSync(join(repo, 'a.txt'), 'other\n');
        assert.equal(git('commit', '-q', '-am', 'pickme').status, 0, `${kind}: pick commit`);
        const pick = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, expectedBase).status, 0, `${kind}: worker branch`);
        assert.notEqual(git('cherry-pick', pick).status, 0, `${kind}: cherry-pick conflicts`);
        writeFileSync(join(repo, 'a.txt'), 'resolved\n');
        assert.equal(git('add', 'a.txt').status, 0, `${kind}: resolve conflict`);
        const cont = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'cherry-pick', '--continue'], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } });
        assert.equal(cont.status, 0, `${kind}: cherry-pick continue: ${cont.stderr}`);
        assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^commit \(cherry-pick\):/, `${kind}: continue reflog subject`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, `${kind}: leader integration`);
        assert.equal(git('checkout', '-q', branch).status, 0, `${kind}: back branch`);
        assert.equal(git('merge', '-q', '--ff-only', main).status, 0, `${kind}: worker ff to integration`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        expectedAdded = 1;
        expectedRemoved = 1;
      } else {
        writeFileSync(join(repo, 'l.txt'), 'lead\n');
        assert.equal(git('add', 'l.txt').status, 0, `${kind}: add lead`);
        assert.equal(git('commit', '-q', '-m', 'leader').status, 0, `${kind}: leader commit`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, `${kind}: worker branch`);
        writeFileSync(join(repo, 'w.txt'), 'worker\n');
        assert.equal(git('add', 'w.txt').status, 0, `${kind}: add impl`);
        assert.equal(git('commit', '-q', '-m', 'impl').status, 0, `${kind}: impl commit`);
        writeFileSync(join(repo, 'temp.txt'), 'temp\n');
        assert.equal(git('add', 'temp.txt').status, 0, `${kind}: add temp`);
        assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, `${kind}: commit temp`);
        assert.equal(git('rm', '-q', 'temp.txt').status, 0, `${kind}: rm temp`);
        assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, `${kind}: commit rm temp`);
        rebase([leaderSha], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        const suffixTip = git('rev-parse', 'HEAD').stdout.trim();
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main`);
        assert.equal(git('merge', '-q', '--ff-only', rewritten).status, 0, `${kind}: leader integrates only the implementation`);
        assert.equal(git('checkout', '-q', main).status, 0, `${kind}: back main 2`);
        wrapBody = kind === 'interior-probe-onto-fail'
          ? `if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === '${leaderSha}' && args[3] === '${rewritten}') process.exit(1);`
          : `if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === '${rewritten}' && args[3] === '${suffixTip}') process.exit(1);`;
        expectedBase = rewritten;
        expectedFiles = 0;
        expectedAdded = 0;
        expectedRemoved = 0;
        expectDowngraded = true;
      }
      const taskPath = join(f.state, 'tasks', `${z.id}.json`);
      writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
      const metaDir = join(repo, '.omc', 'state', 'team', z.team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
      let env = f.env;
      if (wrapBody) {
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        env = { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const w = taskRow(z.id, { env });
      if (kind === 'pull-merge-probe-fail') assert.ok(existsSync(join(f.dir, 'probe-hit')), `${kind}: parent probe was reached`);
      assert.equal(w.base_sha, expectedBase.slice(0, 12), `${kind}: selected base`);
      assert.equal(w.files_changed, expectedFiles, `${kind}: change count`);
      assert.equal(w.added, expectedAdded, `${kind}: added`);
      assert.equal(w.removed, expectedRemoved, `${kind}: removed`);
      if (expectDowngraded) assert.ok(w.warnings.includes('success_without_changes'), `${kind}: downgraded`);
      else assert.ok(!w.warnings.includes('success_without_changes'), `${kind}: not downgraded`);
    };
    runCase('feature-fast-forward');
    runCase('leader-merge-baseline');
    runCase('interior-rewrite-target');
    runCase('pull-fast-forward');
    runCase('pull-merge-leader');
    runCase('pull-merge-probe-fail');
    runCase('rebase-skip');
    runCase('feature-ff-leader-ff');
    runCase('merge-sha-ff');
    runCase('cherry-pick-continue');
    runCase('git-am');
    runCase('interior-probe-onto-fail');
    runCase('interior-probe-range-fail');
  });

  // Attach the git repo to one synthetic task: cwd plus the worktree baseCommit metadata.
  const attachRepo = (f, z, repo, baseSha) => {
    const taskPath = join(f.state, 'tasks', `${z.id}.json`);
    writeFileSync(taskPath, JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), cwd: repo }));
    const metaDir = join(repo, '.omc', 'state', 'team', z.team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), JSON.stringify([{ workerName: 'executor', baseCommit: baseSha }]));
  };
  const repoGit = (repo) => (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });

  it('(68) a feature fast-forward contributes its full imported range when the leader integrates an interior commit', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = repoGit(repo);
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', 'feature', baseSha).status, 0, 'feature branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add impl');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    const impl = git('rev-parse', 'HEAD').stdout.trim();
    writeFileSync(join(repo, 'temp.txt'), 'temp\n');
    assert.equal(git('add', 'temp.txt').status, 0, 'add temp');
    assert.equal(git('commit', '-q', '-m', 'add temp').status, 0, 'commit temp');
    assert.equal(git('rm', '-q', 'temp.txt').status, 0, 'rm temp');
    assert.equal(git('commit', '-q', '-m', 'rm temp').status, 0, 'commit rm temp');
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'worker branch');
    assert.equal(git('merge', '-q', '--ff-only', 'feature').status, 0, 'feature fast-forward');
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^merge feature: Fast-forward/, 'feature fast-forward reflog subject');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    assert.equal(git('merge', '-q', '--ff-only', impl).status, 0, 'leader integrates only the interior implementation');
    attachRepo(f, z, repo, baseSha);
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'the whole imported feature range is worker work');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(69) a failed inherited-base ordering probe falls back to the newer inherited baseline', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = repoGit(repo);
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    writeFileSync(join(repo, 'l1.txt'), 'lead1\n');
    assert.equal(git('add', 'l1.txt').status, 0, 'add l1');
    assert.equal(git('commit', '-q', '-m', 'leader1').status, 0, 'leader1');
    const l1 = git('rev-parse', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'worker branch');
    const rb = spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', l1], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    assert.equal(rb.status, 0, `rebase onto leader1: ${rb.stderr}`);
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    writeFileSync(join(repo, 'a.txt'), 'upstream\n');
    assert.equal(git('commit', '-q', '-am', 'leader2').status, 0, 'leader2');
    const l2 = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff to leader2');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, 'rollback');
    attachRepo(f, z, repo, baseSha);
    const marker = join(f.dir, 'probe-hit');
    const wrapper = join(f.dir, 'git-wrap.cjs');
    writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === ${JSON.stringify(l1)} && args[3] === ${JSON.stringify(l2)}) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); process.exit(128); }\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
    const w = taskRow(z.id, { env: { ...f.env, OMC_PROVIDER_TASK_GIT_BIN: wrapper } });
    assert.ok(existsSync(marker), 'the ordering probe was reached');
    assert.equal(w.base_sha, l2.slice(0, 12), 'fallback is the newer inherited baseline');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.equal(w.status, 'success', 'status');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(70) an inherited sync tip over earlier worker commits is a leader baseline', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = repoGit(repo);
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'worker branch');
    writeFileSync(join(repo, 'a.txt'), 'impl\n');
    assert.equal(git('commit', '-q', '-am', 'impl').status, 0, 'impl commit');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status, 0, 'leader integration');
    writeFileSync(join(repo, 'a.txt'), 'leader\n');
    assert.equal(git('commit', '-q', '-am', 'leader edit').status, 0, 'leader follow-up');
    const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff to the leader tip');
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^merge .*: Fast-forward/, 'inherited sync reflog subject');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('commit', '-q', '-am', 'rollback').status, 0, 'rollback');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    attachRepo(f, z, repo, baseSha);
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, leaderSha.slice(0, 12), 'the inherited sync tip is the leader baseline');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 1, 'removed');
    assert.equal(w.status, 'success', 'status');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(71) a SHA-based feature import keeps worker provenance after the leader fast-forwards to the worker branch', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = repoGit(repo);
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', 'feature', baseSha).status, 0, 'feature branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add impl');
    assert.equal(git('commit', '-q', '-m', 'impl').status, 0, 'impl commit');
    const featureSha = git('rev-parse', 'HEAD').stdout.trim();
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'worker branch');
    assert.equal(git('merge', '--ff-only', featureSha).status, 0, 'import the feature by literal SHA');
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), new RegExp(`^merge ${featureSha}: Fast-forward`), 'SHA import reflog subject');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    assert.equal(git('merge', '-q', '--ff-only', branch).status, 0, 'leader fast-forward to the worker branch');
    attachRepo(f, z, repo, baseSha);
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'the SHA import remains worker provenance');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.equal(w.status, 'success', 'status');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(72) a pull of feature/main is not a leader sync just because the ref ends in the leader name', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const repo = join(f.dir, 'repo');
    const git = repoGit(repo);
    assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, 'git init');
    writeFileSync(join(repo, 'a.txt'), 'old\n');
    assert.equal(git('add', 'a.txt').status, 0, 'add base');
    assert.equal(git('commit', '-q', '-m', 'base').status, 0, 'commit base');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const z = buildTask(f, {});
    const branch = `omc-team/${z.team}/executor`;
    assert.equal(git('checkout', '-q', '-b', 'feature/main', baseSha).status, 0, 'feature/main branch');
    writeFileSync(join(repo, 'w.txt'), 'worker\n');
    assert.equal(git('add', 'w.txt').status, 0, 'add feature');
    assert.equal(git('commit', '-q', '-m', 'feature impl').status, 0, 'feature commit');
    assert.equal(git('checkout', '-q', '-b', branch, baseSha).status, 0, 'worker branch');
    assert.equal(git('pull', '-q', '--no-rebase', '--ff-only', '.', 'feature/main').status, 0, 'pull feature/main');
    assert.match(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim(), /^pull .* feature\/main: Fast-forward/, 'pull reflog subject');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main');
    assert.equal(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status, 0, 'leader integration');
    assert.equal(git('checkout', '-q', branch).status, 0, 'back branch');
    assert.equal(git('merge', '-q', '--ff-only', main).status, 0, 'worker ff to integration');
    assert.equal(git('checkout', '-q', main).status, 0, 'back main 2');
    attachRepo(f, z, repo, baseSha);
    const w = taskRow(z.id, { env: f.env });
    assert.equal(w.base_sha, baseSha.slice(0, 12), 'the feature/main pull is worker provenance');
    assert.equal(w.files_changed, 1, 'change count');
    assert.equal(w.added, 1, 'added');
    assert.equal(w.removed, 0, 'removed');
    assert.equal(w.status, 'success', 'status');
    assert.ok(!w.warnings.includes('success_without_changes'), 'not downgraded');
  });

  it('(21) a model alias with the [1m] suffix (sonnet[1m]) resolves to the profile model: no model_mismatch', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const a = buildTask(f, { model: 'acme-large[1m]', ordered: 'sonnet[1m]' });
    const w = taskRow(a.id, { env: f.env, git: false });
    assert.ok(!w.warnings.includes('model_mismatch'), 'an alias with [1m] flagged as mismatching');
    const foreign = buildTask(f, { model: 'acme-other[1m]', ordered: 'sonnet[1m]' });
    assert.ok(taskRow(foreign.id, { env: f.env, git: false }).warnings.includes('model_mismatch'), 'a really different model with [1m] still warns');
  });

  it('(22) a Bash result with an empty, boolean or blank returnCode takes the code from the Exit code text; a numeric returnCode is the code', () => {
    const f = fixture();
    const { taskRow } = logModule();
    const ts = (s) => new Date(Date.parse('2026-11-14T22:00:00.000Z') + s * 1000).toISOString();
    for (const rc of ['', false, true, '   ']) {
      const z = skeleton(f, { model: 'acme-small', ordered: 'haiku' });
      const lines = [
        assistantLine(ts(1), 'acme-small', { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          [{ type: 'tool_use', id: 'toolu-E', name: 'Bash', input: { command: 'exit 2' } }]),
        resultLine(ts(2), [{ type: 'tool_result', tool_use_id: 'toolu-E', is_error: true, content: 'Exit code 2\nboom' }], { toolUseResult: { returnCode: rc } }),
      ];
      writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), lines.join('\n') + '\n');
      const w = taskRow(z.id, { env: f.env, git: false });
      assert.equal(w.bash_last_code, 2, `code with returnCode ${JSON.stringify(rc)}`);
    }
    for (const [rc, want] of [[2, 2], ['3', 3], [0, 0]]) { // a numeric returnCode wins over the text, which says Exit code 5
      const z = skeleton(f, { model: 'acme-small', ordered: 'haiku' });
      const lines = [
        assistantLine(ts(1), 'acme-small', { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          [{ type: 'tool_use', id: 'toolu-N', name: 'Bash', input: { command: 'exit 2' } }]),
        resultLine(ts(2), [{ type: 'tool_result', tool_use_id: 'toolu-N', is_error: true, content: 'Exit code 5\nboom' }], { toolUseResult: { returnCode: rc } }),
      ];
      writeFileSync(join(z.projectDir, `${z.sid}.jsonl`), lines.join('\n') + '\n');
      const w = taskRow(z.id, { env: f.env, git: false });
      assert.equal(w.bash_last_code, want, `numeric returnCode ${JSON.stringify(rc)} is the code`);
    }
  });
});
