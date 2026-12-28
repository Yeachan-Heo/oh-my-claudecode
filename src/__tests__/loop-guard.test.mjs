/**
 * Loop guard (OMC_LOOP_GUARD=off|warn|stop, scripts/lib/loop-guard.mjs), run as Claude Code runs the hooks: node
 * subprocesses with HOME in a temp dir. PreToolUse counts identical calls per prompt: a note at the warn count, and in
 * stop mode a refusal that ends the turn at the stop count. A failure series that ends in stop mode refuses the same
 * call again. Read streaks and edit spirals add a note. The PostToolUse repeat warning of tool-loop-warning.mjs joins
 * the output of post-tool-verifier.mjs in warn mode.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PRE_TOOL = join(ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const POST_TOOL = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
const POST_FAILURE = join(ROOT, 'scripts', 'post-tool-use-failure.mjs');
const LONG = 180_000;

const CLEANUPS = [];
afterAll(() => {
  for (const dir of CLEANUPS.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A fresh home and project directory (siblings), so the state root resolves to <home>/.omc. */
function lane() {
  const root = mkdtempSync(join(tmpdir(), 'loop-guard-'));
  CLEANUPS.push(root);
  const home = join(root, 'home');
  const cwd = join(root, 'proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { home, cwd };
}

/** The environment of a hook run: the OMC_* switches of the test shell are dropped, then the overrides apply. */
function hookEnv(home, extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('OMC_') || name.startsWith('TYPESAFE_') || name === 'DISABLE_OMC' || name === 'CLAUDE_PLUGIN_ROOT') {
      delete env[name];
    }
  }
  return { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), OMC_JEV_QUIET: '1', ...extra };
}

function runHook(script, dirs, extraEnv, input) {
  const result = spawnSync(process.execPath, [script], {
    cwd: dirs.cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: hookEnv(dirs.home, extraEnv),
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${script} exited ${result.status} (${result.error?.message ?? 'no error'}): ${String(result.stderr ?? '')}`);
  }
  const stdout = String(result.stdout ?? '');
  return { stdout, out: stdout.trim() ? JSON.parse(stdout) : {} };
}

function runHookAsync(script, dirs, extraEnv, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: dirs.cwd, env: hookEnv(dirs.home, extraEnv) });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(stdout.trim() ? JSON.parse(stdout) : {}));
    child.stdin.end(JSON.stringify(input));
  });
}

/** One PreToolUse call of the hook; the prompt id, the subagent id and the agent type are optional. */
function pre(dirs, env, sid, { tool = 'Read', input = { file_path: '/a' }, prompt = 'p1', agent = '', agentType = '', camelType = '' } = {}) {
  const data = {
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input,
    session_id: sid,
    prompt_id: prompt,
    cwd: dirs.cwd,
  };
  if (agent) data.agent_id = agent;
  if (agentType) data.agent_type = agentType;
  if (camelType) data.agentType = camelType;
  return runHook(PRE_TOOL, dirs, env, data).out;
}

const contextOf = (out) => String(out.hookSpecificOutput?.additionalContext ?? '');
const refused = (out) => out.hookSpecificOutput?.permissionDecision === 'deny';

/** A PostToolUseFailure of one Bash command; each index is its own model response, so each failure counts in the series. */
function failureInput(dirs, sid, index, command = 'npm test') {
  const transcript = join(dirs.cwd, `transcript-${index}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: `msg-${index}` } })}\n`);
  return {
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: `tu-${index}`,
    error: 'Error: exit 1',
    session_id: sid,
    prompt_id: 'p1',
    transcript_path: transcript,
    cwd: dirs.cwd,
  };
}

describe('loop guard in PreToolUse (OMC_LOOP_GUARD)', () => {
  it('stop mode: a note at the third identical call, a refusal that ends the turn at the stop count', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5' };
    const outs = [1, 2, 3, 4, 5].map(() => pre(dirs, env, 's1'));
    for (const index of [0, 1, 3]) expect(contextOf(outs[index])).not.toContain('loop guard');
    expect(contextOf(outs[2])).toContain('loop guard');
    expect(refused(outs[2])).toBe(false);
    expect(refused(outs[4])).toBe(true);
    expect(outs[4].continue).toBe(false);
    expect(outs[4].stopReason).toContain('Read');
  }, LONG);

  it('a new prompt id resets the count, so the fifth call of the new prompt is not refused', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5' };
    for (let index = 0; index < 4; index++) pre(dirs, env, 's1');
    expect(refused(pre(dirs, env, 's1', { prompt: 'p2' }))).toBe(false);
  }, LONG);

  it('alternating calls never reach the stop count', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5' };
    for (let index = 0; index < 30; index++) {
      const out = pre(dirs, env, 's1', { input: { file_path: index % 2 ? '/b' : '/a' } });
      expect(refused(out)).toBe(false);
    }
  }, LONG);

  it('warn mode: a note at the third identical call and no refusal, however many calls', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn' };
    const outs = Array.from({ length: 25 }, () => pre(dirs, env, 's1'));
    const notes = outs.map((out, index) => (contextOf(out).includes('loop guard') ? index : -1)).filter((index) => index >= 0);
    expect(notes).toEqual([2]);
    expect(outs.some(refused)).toBe(false);
  }, LONG);

  it('with the switch unset the output matches the switch off call by call, and no state file is written', () => {
    const dirs = lane();
    // Two sessions in one lane: the same sequence of identical calls with the switch unset and with it off.
    const unset = Array.from({ length: 30 }, () => JSON.stringify(pre(dirs, {}, 's1')));
    const off = Array.from({ length: 30 }, () => JSON.stringify(pre(dirs, { OMC_LOOP_GUARD: 'off' }, 's2')));
    expect(unset).toEqual(off);
    expect(unset.some((text) => text.includes('loop guard') || text.includes('"deny"'))).toBe(false);
    expect(existsSync(join(dirs.home, '.omc', 'state', 'sessions', 's1', 'loop-guard-main.json'))).toBe(false);
    expect(existsSync(join(dirs.home, '.omc', 'state', 'sessions', 's2', 'loop-guard-main.json'))).toBe(false);
  }, LONG);

  it('two processes at once with the same input both count', async () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_WARN_AT: '3' };
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/a' }, session_id: 's1', prompt_id: 'p1', cwd: dirs.cwd };
    await Promise.all([runHookAsync(PRE_TOOL, dirs, env, input), runHookAsync(PRE_TOOL, dirs, env, input)]);
    // Two counted calls are on file, so the third sequential call is the warned one.
    expect(contextOf(pre(dirs, env, 's1'))).toContain('loop guard');
  }, LONG);

  it('a subagent counts apart from the main session', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_WARN_AT: '3' };
    pre(dirs, env, 's1');
    pre(dirs, env, 's1');
    expect(contextOf(pre(dirs, env, 's1', { agent: 'agent-x' }))).not.toContain('loop guard');
    expect(contextOf(pre(dirs, env, 's1'))).toContain('loop guard');
  }, LONG);

  it('stop mode after a failure series: the same call is refused and another call is not', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) runHook(POST_FAILURE, dirs, env, failureInput(dirs, 's1', index));
    const same = pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' } });
    expect(refused(same)).toBe(true);
    expect(same.continue).toBe(false);
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm run build' } }))).toBe(false);
  }, LONG);

  it('stop mode after a failure series: a write lifts the refusal of the same call', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) runHook(POST_FAILURE, dirs, env, failureInput(dirs, 's1', index));
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' } }))).toBe(true);
    pre(dirs, env, 's1', { tool: 'Edit', input: { file_path: '/a' } });
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' } }))).toBe(false);
  }, LONG);

  it('stop mode after a failure series: a new prompt id lifts the refusal', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) runHook(POST_FAILURE, dirs, env, failureInput(dirs, 's1', index));
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' } }))).toBe(true);
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' }, prompt: 'p2' }))).toBe(false);
  }, LONG);

  it('stop mode after a failure series: without prompt_id no refusal is stored', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) {
      const input = failureInput(dirs, 's1', index);
      delete input.prompt_id;
      runHook(POST_FAILURE, dirs, env, input);
    }
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' }, prompt: null }))).toBe(false);
  }, LONG);

  it('stop mode: one read-streak reminder per series of reads, and a write starts a new series', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_READ_STREAK: '4' };
    const grep = (index) => pre(dirs, env, 's1', { tool: 'Grep', input: { pattern: `pattern-${index}` } });
    const first = [1, 2, 3, 4, 5].map(grep).map((out) => contextOf(out).includes('read-only calls in a row'));
    expect(first).toEqual([false, false, false, true, false]);
    pre(dirs, env, 's1', { tool: 'Edit', input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' } });
    const second = [6, 7, 8, 9].map(grep).map((out) => contextOf(out).includes('read-only calls in a row'));
    expect(second).toEqual([false, false, false, true]);
  }, LONG);

  it('warn mode: an edit spiral note at the threshold, and a verification run starts the count again', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_SPIRAL_EDITS: '3' };
    const edit = (index) => pre(dirs, env, 's1', { tool: 'Edit', input: { file_path: 'a.ts', old_string: `a${index}`, new_string: `b${index}` } });
    const first = [1, 2, 3].map(edit);
    expect(first.map((out) => contextOf(out).includes('loop guard'))).toEqual([false, false, true]);
    expect(contextOf(first[2])).toContain('a.ts');
    pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npx vitest run' } });
    expect([4, 5, 6].map(edit).map((out) => contextOf(out).includes('loop guard'))).toEqual([false, false, true]);
  }, LONG);

  it('stop mode: a call that is not a read breaks the read streak', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_READ_STREAK: '4' };
    const notes = [];
    for (let index = 1; index <= 4; index += 1) {
      notes.push(contextOf(pre(dirs, env, 's1', { tool: 'Grep', input: { pattern: `pattern-${index}` } })).includes('read-only calls in a row'));
      pre(dirs, env, 's1', { tool: 'Bash', input: { command: `echo ${index}` } });
    }
    expect(notes).toEqual([false, false, false, false]);
  }, LONG);

  it('warn mode: an edit spiral note for each file that reaches the threshold, once per file', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_SPIRAL_EDITS: '2' };
    const edit = (file, index) => pre(dirs, env, 's1', { tool: 'Edit', input: { file_path: file, old_string: `a${index}`, new_string: `b${index}` } });
    const outs = [edit('a.ts', 1), edit('a.ts', 2), edit('a.ts', 3), edit('b.ts', 4), edit('b.ts', 5)];
    expect(outs.map((out) => contextOf(out).includes('loop guard'))).toEqual([false, true, false, false, true]);
    expect(contextOf(outs[1])).toContain('a.ts');
    expect(contextOf(outs[4])).toContain('b.ts');
  }, LONG);
});

describe('loop guard spiral note with the content-rule judge in active mode', () => {
  it('asks the judge once within its budget, and a stuck answer sets the note wording', async () => {
    const dirs = lane();
    const judged = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        judged.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'stuck', confidence: 0.9 } }, model: 'loop-guard-stub' }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const env = {
        OMC_LOOP_GUARD: 'warn',
        OMC_LOOP_GUARD_SPIRAL_EDITS: '3',
        OMC_JEV: 'content-rule-judge:active',
        OMC_JEV_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1/systemone`,
        OMC_JEV_LOG_DIR: join(dirs.home, 'jev-logs'),
      };
      const edit = (index) => runHookAsync(PRE_TOOL, dirs, env, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: 'a.ts', old_string: `a${index}`, new_string: `b${index}` },
        session_id: 's1',
        prompt_id: 'p1',
        cwd: dirs.cwd,
      });
      const outs = [];
      for (const index of [1, 2, 3]) outs.push(await edit(index));
      expect(contextOf(outs[1])).not.toContain('loop guard');
      // The judge is asked once, at the spiral note: its answer is the budgeted call that picks the wording.
      expect(judged).toHaveLength(1);
      expect(contextOf(outs[2])).toContain('the edits to a.ts look stuck');
      expect(contextOf(outs[2])).not.toContain('without a check run');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, LONG);
});

describe('loop guard in PostToolUse (OMC_LOOP_GUARD=warn)', () => {
  it('the repeat warning of tool-loop-warning reaches the post-tool-verifier output', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn' };
    const post = (index) => runHook(POST_TOOL, dirs, env, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_response: 'same-listing',
      tool_use_id: `tu-${index}`,
      session_id: 's1',
      cwd: dirs.cwd,
    }).out;
    const outs = [1, 2, 3].map(post);
    expect(contextOf(outs[1])).not.toContain('[loop warning]');
    expect(contextOf(outs[2])).toContain('[loop warning]');
  }, LONG);

  it('a PostToolUse command running tool-loop-warning.mjs next to the verifier adds no second count', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'warn' };
    const registered = join(ROOT, 'scripts', 'tool-loop-warning.mjs');
    const post = (index) => {
      const input = {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_response: 'same-listing',
        tool_use_id: `tu-${index}`,
        session_id: 's1',
        cwd: dirs.cwd,
      };
      // both run for one call, as Claude Code runs every matching PostToolUse hook
      expect(runHook(registered, dirs, env, input).stdout.trim()).toBe('');
      return runHook(POST_TOOL, dirs, env, input).out;
    };
    const outs = [1, 2, 3].map(post);
    expect(contextOf(outs[1])).not.toContain('[loop warning]');
    expect(contextOf(outs[2]).split('[loop warning]')).toHaveLength(2);
  }, LONG);
});

describe('loop guard per agent type (OMC_LOOP_GUARD_AGENTS=typ=mode[:warnAt[:stopAt]],...)', () => {
  it('an entry with mode off turns the guard off for that agent type only', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5', OMC_LOOP_GUARD_AGENTS: 'Explore=off' };
    const explore = [1, 2, 3, 4, 5].map(() => pre(dirs, env, 's1', { agentType: 'Explore' }));
    const unset = [1, 2, 3, 4, 5].map(() => pre(dirs, {}, 's2', { agentType: 'Explore' }));
    expect(explore).toEqual(unset);
    expect(explore.some(refused)).toBe(false);
    const main = [1, 2, 3, 4, 5].map(() => pre(dirs, env, 's3'));
    expect(contextOf(main[2])).toContain('loop guard');
    expect(refused(main[4])).toBe(true);
    expect(main[4].continue).toBe(false);
  }, LONG);

  it('an entry with a warn count notes that count for its agent type and never refuses in warn mode', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=warn:2' };
    const outs = Array.from({ length: 25 }, () => pre(dirs, env, 's1', { agentType: 'Explore' }));
    const noted = outs.map((out, index) => (contextOf(out).includes('loop guard') ? index : -1)).filter((index) => index >= 0);
    expect(noted).toEqual([1]);
    expect(outs.some(refused)).toBe(false);
  }, LONG);

  it('a malformed list is ignored as a whole: the global mode applies and the journal keeps one row', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5', OMC_LOOP_GUARD_AGENTS: 'Explore=xyz' };
    const outs = [1, 2, 3, 4, 5].map(() => pre(dirs, env, 's1', { agentType: 'Explore' }));
    expect(contextOf(outs[2])).toContain('loop guard');
    expect(refused(outs[4])).toBe(true);
    const journal = join(dirs.home, '.omc', 'state', 'loop-guard', 'loop-guard.jsonl');
    const rows = readFileSync(journal, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.event === 'invalid-agent-override')).toHaveLength(1);
  }, LONG);

  it('reads the agent type from agentType too', () => {
    const dirs = lane();
    const calls = [1, 2, 3, 4].map(() => pre(dirs, { OMC_LOOP_GUARD_AGENTS: 'Explore=stop:2:3' }, 's1', { camelType: 'Explore' }));
    expect(refused(calls[2])).toBe(true);
  }, LONG);

  it('journals a malformed value once without reading the journal back', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=xyz' };
    pre(dirs, env, 's1');
    const journal = join(dirs.home, '.omc', 'state', 'loop-guard', 'loop-guard.jsonl');
    writeFileSync(journal, '');
    pre(dirs, env, 's1');
    expect(readFileSync(journal, 'utf8')).toBe('');
  }, LONG);

  it('journals a malformed value on a later call when the first row could not be written', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=xyz' };
    const journal = join(dirs.home, '.omc', 'state', 'loop-guard', 'loop-guard.jsonl');
    // A directory at the journal path makes the append fail.
    mkdirSync(journal, { recursive: true });
    pre(dirs, env, 's1');
    rmSync(journal, { recursive: true });
    pre(dirs, env, 's1');
    expect(readFileSync(journal, 'utf8')).toContain('Explore=xyz');
  }, LONG);

  it('a malformed list without the global switch behaves as no list at all', () => {
    const dirs = lane();
    const unset = Array.from({ length: 4 }, () => JSON.stringify(pre(dirs, {}, 's1', { agentType: 'Explore' })));
    const malformed = Array.from({ length: 4 }, () => JSON.stringify(pre(dirs, { OMC_LOOP_GUARD_AGENTS: 'Explore=xyz' }, 's2', { agentType: 'Explore' })));
    expect(malformed).toEqual(unset);
  }, LONG);

  it('a stop entry alone (no global switch) refuses its agent type only, and the failure series of that type marks its call', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=stop:2:3' };
    const explore = [1, 2, 3, 4].map(() => pre(dirs, env, 's1', { agentType: 'Explore' }));
    expect(contextOf(explore[1])).toContain('loop guard');
    expect(refused(explore[2])).toBe(true);
    expect(explore[2].continue).toBe(false);
    const other = Array.from({ length: 4 }, () => pre(dirs, env, 's2', { agentType: 'Plan' }));
    const main = Array.from({ length: 4 }, () => pre(dirs, env, 's3'));
    expect([...other, ...main].some((out) => refused(out) || contextOf(out).includes('loop guard'))).toBe(false);
  }, LONG);

  it('a failure series of an agent type set to stop refuses the same call for that type', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) runHook(POST_FAILURE, dirs, env, { ...failureInput(dirs, 's1', index), agent_type: 'Explore' });
    const same = pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' }, agentType: 'Explore' });
    expect(refused(same)).toBe(true);
    expect(same.continue).toBe(false);
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm run build' }, agentType: 'Explore' }))).toBe(false);
  }, LONG);

  it('marks the failed call of a type that the failure payload names as agentType', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD_AGENTS: 'Explore=stop', OMC_JEV_FAILURE_SERIES: '1', OMC_JEV_FAILURE_SERIES_FINAL: '2' };
    for (const index of [1, 2]) runHook(POST_FAILURE, dirs, env, { ...failureInput(dirs, 's1', index), agentType: 'Explore' });
    expect(refused(pre(dirs, env, 's1', { tool: 'Bash', input: { command: 'npm test' }, camelType: 'Explore' }))).toBe(true);
  }, LONG);

  it('a stop entry whose warn count is not below its stop count is malformed: the list is ignored and the global mode applies', () => {
    const dirs = lane();
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '5', OMC_LOOP_GUARD_AGENTS: 'Explore=stop:6' };
    const outs = [1, 2, 3, 4, 5].map(() => pre(dirs, env, 's1', { agentType: 'Explore' }));
    expect(contextOf(outs[2])).toContain('loop guard');
    expect(refused(outs[4])).toBe(true);
    const journal = join(dirs.home, '.omc', 'state', 'loop-guard', 'loop-guard.jsonl');
    const rows = readFileSync(journal, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.event === 'invalid-agent-override')).toHaveLength(1);
  }, LONG);
});

describe('resolveGuardSettings (scripts/lib/loop-guard.mjs)', () => {
  it('an entry matches its agent type exactly and fills only the counts it sets', async () => {
    const { resolveGuardSettings } = await import('../../scripts/lib/loop-guard.mjs');
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '9', OMC_LOOP_GUARD_AGENTS: 'Explore=off, oh-my-claudecode:executor=warn:5' };
    expect(resolveGuardSettings('oh-my-claudecode:executor', env)).toMatchObject({ mode: 'warn', warnAt: 5, stopAt: 9 });
    expect(resolveGuardSettings('Explore', env).mode).toBe('off');
    expect(resolveGuardSettings('explore', env).mode).toBe('stop');
    expect(resolveGuardSettings('', env).mode).toBe('stop');
    expect(resolveGuardSettings(undefined, env).mode).toBe('stop');
  });

  it('an empty list is the same as no list', async () => {
    const { resolveGuardSettings, loopGuardConfig } = await import('../../scripts/lib/loop-guard.mjs');
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_AGENTS: '  ' };
    expect(resolveGuardSettings('Explore', env)).toEqual(loopGuardConfig(env));
  });

  it.each([
    ['Explore=xyz'],
    ['Explore='],
    ['=warn'],
    ['Explore'],
    ['Explore=warn:0'],
    ['Explore=warn:2:x'],
    ['Explore=warn:2:3:4'],
    ['Explore=off,'],
    ['Explore=off,Explore=warn'],
    ['Explore=stop:9'],
    ['Explore=stop:2:1'],
    ['Explore=stop:3:3'],
  ])('a malformed list (%s) is ignored as a whole', async (value) => {
    const { resolveGuardSettings, loopGuardConfig } = await import('../../scripts/lib/loop-guard.mjs');
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '7', OMC_LOOP_GUARD_AGENTS: value };
    expect(resolveGuardSettings('Explore', env)).toEqual(loopGuardConfig(env));
    expect(resolveGuardSettings('Explore', env).mode).toBe('stop');
  });

  it('a stop entry with a warn count below its stop count, and a warn entry of any count, are valid', async () => {
    const { resolveGuardSettings } = await import('../../scripts/lib/loop-guard.mjs');
    const env = { OMC_LOOP_GUARD_STOP_AT: '7', OMC_LOOP_GUARD_AGENTS: 'Explore=stop:2:3,Plan=warn:9' };
    expect(resolveGuardSettings('Explore', env)).toMatchObject({ mode: 'stop', warnAt: 2, stopAt: 3 });
    expect(resolveGuardSettings('Plan', env)).toMatchObject({ mode: 'warn', warnAt: 9, stopAt: 7 });
  });
});

describe('loop guard refusal names report_stuck only with OMC_REPORT_STUCK=1', () => {
  it('the stop reason carries the line with the switch, and not without it', () => {
    const env = { OMC_LOOP_GUARD: 'stop', OMC_LOOP_GUARD_STOP_AT: '2' };
    const on = lane();
    pre(on, { ...env, OMC_REPORT_STUCK: '1' }, 's1');
    const refusedOn = pre(on, { ...env, OMC_REPORT_STUCK: '1' }, 's1');
    expect(refused(refusedOn)).toBe(true);
    expect(JSON.stringify(refusedOn)).toContain('If you are stuck, call report_stuck with a category.');
    const off = lane();
    pre(off, env, 's1');
    const refusedOff = pre(off, env, 's1');
    expect(refused(refusedOff)).toBe(true);
    expect(JSON.stringify(refusedOff)).not.toContain('report_stuck');
  }, LONG);

  it('the warn note carries the line with the switch, and not without it', () => {
    const env = { OMC_LOOP_GUARD: 'warn', OMC_LOOP_GUARD_WARN_AT: '2' };
    const on = lane();
    pre(on, { ...env, OMC_REPORT_STUCK: '1' }, 's1');
    const noteOn = pre(on, { ...env, OMC_REPORT_STUCK: '1' }, 's1');
    expect(contextOf(noteOn)).toContain('loop guard');
    expect(contextOf(noteOn)).toContain('If you are stuck, call report_stuck with a category.');
    const off = lane();
    pre(off, env, 's1');
    const noteOff = pre(off, env, 's1');
    expect(contextOf(noteOff)).toContain('loop guard');
    expect(contextOf(noteOff)).not.toContain('report_stuck');
  }, LONG);
});
