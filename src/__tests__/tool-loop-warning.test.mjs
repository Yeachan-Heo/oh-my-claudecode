/**
 * Tests for the PostToolUse tool-loop warning hook (scripts/tool-loop-warning.mjs,
 * opt-in OMC_JEV_LOOP_WARNING=1). The hook runs as Claude Code runs it: a node
 * subprocess reading the hook input from stdin, state dir in a temp dir, one
 * lane per test. Cases follow the hook test the port is based on: 3 identical
 * Reads with the same result warn at the third, different results never;
 * R,E,R,E,R neither repeats nor cycles; a cycle A,B,A,B,A,B warns once and
 * again only after the cycle breaks; sleep, status tools, MCP suffixes, Agent
 * and Task never warn; main session and subagent (agent_id) count apart; bad
 * JSON: exit 0 without output; output, journal and state never carry
 * tool_input/tool_response content; with the switch off: no output, no files.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const HOOK = join(ROOT, 'scripts', 'tool-loop-warning.mjs');
// The loop warning runs only inside post-tool-verifier.mjs, the PostToolUse hook that calls it: the tests run that hook.
const VERIFIER = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
// Some tests run the verifier many times; each run loads its modules.
vi.setConfig({ testTimeout: 180_000 });
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
const MARKER_INPUT = 'MARKER-INPUT-LOOP';
const MARKER_RESULT = 'MARKER-RESULT-LOOP';

let lane;

const laneOf = (name) => {
  if (!lane) lane = mkdtempSync(join(tmpdir(), 'loop-warning-'));
  const dir = join(lane, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** The environment of a hook run: the OMC_* switches of the test shell are dropped, then the overrides apply; HOME is the lane's. */
const hookEnv = (home, extra) => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('OMC_') || name === 'CLAUDE_PLUGIN_ROOT') delete env[name];
  return { ...env, HOME: home, USERPROFILE: home, OMC_JEV_QUIET: '1', ...extra };
};

/** Run the PostToolUse hook the way Claude Code runs it: stdin JSON, the loop warning on, state dir in the lane. */
const run = (data, stateDir, extraEnv = {}) => {
  const laneDir = dirname(stateDir);
  const home = join(laneDir, 'home');
  mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [VERIFIER], {
    input: typeof data === 'string' ? data : JSON.stringify({
      session_id: 's-loop',
      transcript_path: '/never/opened/transcript.jsonl',
      cwd: laneDir,
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/x.md' },
      tool_response: 'shared-ok-result',
      tool_use_id: 'tool-1',
      ...data,
    }),
    encoding: 'utf8',
    env: hookEnv(home, { OMC_JEV_LOOP_WARNING: '1', OMC_JEV_LOOP_WARNING_STATE_DIR: stateDir, ...extraEnv }),
  });
};

/** The additionalContext of the hook output ('' when there is none). */
const context = (r) => JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? '';
/** Whether the output carries a loop warning. */
const warned = (r) => /\[loop warning\]/.test(context(r));

const journal = (laneDir) => {
  const path = join(laneDir, 'tool-loop-warnings.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((row) => JSON.parse(row));
};

const stateFileOf = (laneDir, session, agent = '') =>
  join(laneDir, 'state', `${createHash('sha256').update(`${session}\u0000${agent}`).digest('hex')}.json`);

describe('tool-loop warning hook', () => {
  it('warns at the 3rd and 6th identical call, journal rows, output structure', () => {
    const laneDir = laneOf('repeat');
    const state = join(laneDir, 'state');
    const call = (n) => run({ session_id: 's-pow', tool_use_id: `t${n}` }, state);
    for (const n of [1, 2]) {
      const r = call(n);
      expect(r.status).toBe(0);
      expect(warned(r)).toBe(false);
    }
    const text = context(call(3));
    expect(text).toMatch(/repeated 3 times in a row/);
    expect(text).toMatch(/Change approach/);
    for (const n of [4, 5]) expect(warned(call(n))).toBe(false);
    expect(JSON.parse(call(6).stdout).hookSpecificOutput.hookEventName).toBe('PostToolUse');
  });

  it('journal has one repeat row per warning (at 3 and 6), fields without content', () => {
    const laneDir = laneOf('repeat-journal');
    const state = join(laneDir, 'state');
    const call = (n) => run({ session_id: 's-pow', tool_use_id: `t${n}` }, state);
    for (let n = 1; n <= 6; n += 1) call(n);
    const rows = journal(laneDir);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.kind === 'repeat' && row.tool === 'Read')).toBe(true);
    expect(rows.map((row) => row.count)).toEqual([3, 6]);
    expect(rows.every((row) => row.period === null)).toBe(true);
    expect(rows.every((row) => typeof row.signature === 'string' && row.signature.length === 12)).toBe(true);
    expect(rows.every((row) => row.session_id === 's-pow' && row.agent_id === '')).toBe(true);
    expect(rows.every((row) => typeof row.ts === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(row.ts))).toBe(true);
    expect(rows.every((row) => row.count === 3 || row.count === 6)).toBe(true);
  });

  it('3 Reads with different results: no warning', () => {
    const laneDir = laneOf('different-results');
    const state = join(laneDir, 'state');
    for (let i = 1; i <= 3; i += 1) {
      const r = run({ session_id: 's-varied', tool_response: `version-${i}` }, state);
      expect(r.status).toBe(0);
      expect(warned(r)).toBe(false);
    }
    expect(journal(laneDir)).toHaveLength(0);
  });

  it('Read,Edit,Read,Edit,Read: no repeat and no cycle (period 2 needs 6 calls)', () => {
    const laneDir = laneOf('alternating');
    const state = join(laneDir, 'state');
    const seq = [
      { tool_name: 'Read', tool_input: { file_path: '/tmp/r.md' } },
      { tool_name: 'Edit', tool_input: { file_path: '/tmp/r.md', old_string: 'a', new_string: 'b' } },
      { tool_name: 'Read', tool_input: { file_path: '/tmp/r.md' } },
      { tool_name: 'Edit', tool_input: { file_path: '/tmp/r.md', old_string: 'a', new_string: 'b' } },
      { tool_name: 'Read', tool_input: { file_path: '/tmp/r.md' } },
    ];
    seq.forEach((extra) => {
      const r = run({ session_id: 's-sequence', ...extra }, state);
      expect(r.status).toBe(0);
      expect(warned(r)).toBe(false);
    });
    expect(journal(laneDir)).toHaveLength(0);
  });

  it('cycle A,B,A,B,A,B: shortest period, again only after the cycle breaks', () => {
    const laneDir = laneOf('cycle');
    const state = join(laneDir, 'state');
    const A = { tool_name: 'Read', tool_input: { file_path: '/tmp/c.md' }, tool_response: 'cycle-a' };
    const B = { tool_name: 'Grep', tool_input: { pattern: 'cycle-p', path: '/tmp/c' }, tool_response: 'cycle-b' };
    const C = { tool_name: 'Glob', tool_input: { pattern: 'break-*' }, tool_response: 'empty' };
    const step = (n, extra, expectWarn) => {
      const r = run({ session_id: 's-cycle', ...extra }, state);
      expect(r.status).toBe(0);
      const text = context(r);
      if (expectWarn) {
        expect(text).toMatch(/\[loop warning\] Calls repeat in a 2-step cycle \(Read, Grep\) 3 times\./);
        expect(text).toMatch(/Break the cycle and change approach\./);
      } else {
        expect(text).not.toMatch(/\[loop warning\]/);
      }
      return r;
    };
    for (const n of [1, 2, 3, 4, 5]) step(n, n % 2 === 1 ? A : B, false);
    const r6 = step(6, B, true);
    step(7, A, false);
    step(8, B, false);
    step(9, C, false);
    for (const n of [10, 11, 12, 13, 14]) step(n, n % 2 === 0 ? A : B, false);
    step(15, B, true);
    const rows = journal(laneDir);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.kind === 'cycle')).toBe(true);
    expect(rows.map((row) => row.period)).toEqual([2, 2]);
    expect(rows.map((row) => row.count)).toEqual([3, 3]);
    expect(rows.every((row) => row.tool === 'Read,Grep')).toBe(true);
    expect(r6.stdout.includes('cycle-a')).toBe(false);
  });

  it('mixed cycle A,B,C x3: period 3 warning at the 9th call', () => {
    const laneDir = laneOf('cycle-3');
    const state = join(laneDir, 'state');
    const tools = [
      { tool_name: 'Read', tool_input: { file_path: '/tmp/m.md' } },
      { tool_name: 'Grep', tool_input: { pattern: 'm-pattern' } },
      { tool_name: 'Bash', tool_input: { command: 'ls /tmp/m' } },
    ];
    for (let i = 0; i < 9; i += 1) {
      const r = run({ session_id: 's-cycle3', ...tools[i % 3] }, state);
      expect(r.status).toBe(0);
      if (i === 8) expect(context(r)).toMatch(/in a 3-step cycle \(Read, Grep, Bash\) 3 times\./);
      else expect(warned(r)).toBe(false);
    }
    expect(journal(laneDir)).toHaveLength(1);
  });

  it('polling and status exemptions never warn', () => {
    const laneDir = laneOf('exemptions');
    const state = join(laneDir, 'state');
    const cases = [
      { tool_name: 'Bash', tool_input: { command: 'sleep 30' } },
      { tool_name: 'Bash', tool_input: { command: 'gh run watch 42' } },
      { tool_name: 'Bash', tool_input: { command: '  tail -f /var/log/syslog' } },
      { tool_name: 'Bash', tool_input: { command: 'git status --porcelain' } },
      { tool_name: 'Bash', tool_input: { command: 'sleep' } },
      { tool_name: 'ReadNotifications' },
      { tool_name: 'TaskList' },
      { tool_name: 'Monitor' },
      { tool_name: 'mcp__plugin_x_t__state_read' },
      { tool_name: 'Task' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      for (let k = 0; k < 3; k += 1) {
        const r = run({ session_id: 's-exempt', tool_use_id: `w${i}-${k}`, ...cases[i] }, state);
        expect(r.status).toBe(0);
        expect(warned(r)).toBe(false);
      }
    }
    expect(journal(laneDir)).toHaveLength(0);
  });

  it('sleep as a whole word only: sleepy is not polling and warns at the 3rd call', () => {
    const laneDir = laneOf('sleep-word');
    const state = join(laneDir, 'state');
    for (let k = 1; k <= 3; k += 1) {
      const r = run({ session_id: 's-sleepy', tool_name: 'Bash', tool_input: { command: 'sleepy 5' } }, state);
      expect(r.status).toBe(0);
      if (k < 3) expect(warned(r)).toBe(false);
      else expect(context(r)).toMatch(/The same Bash call/);
    }
  });

  it('MCP suffixes: the default list exempts the state tools; a custom list exempts more', () => {
    const laneDir = laneOf('mcp-suffixes');
    const state = join(laneDir, 'state');
    const taskListTool = 'mcp__other__task_list';
    // default list: the task-list suffix is not exempt, so 3 identical calls warn
    for (let k = 1; k <= 3; k += 1) {
      const r = run({ session_id: 's-mcp-def', tool_name: taskListTool }, state);
      expect(r.status).toBe(0);
      if (k === 3) expect(context(r)).toMatch(/The same mcp__other__task_list call/);
    }
    // custom list: the same calls are exempt and the counter resets
    const custom = { OMC_JEV_LOOP_WARNING_MCP_SUFFIXES: '__task_list,__state_read' };
    const r2 = run({ session_id: 's-mcp-def', tool_name: taskListTool }, state, custom);
    expect(r2.status).toBe(0);
    expect(warned(r2)).toBe(false);
  });

  it('Agent resets the repeat counter (the warning moves after the exemption)', () => {
    const laneDir = laneOf('agent-resets');
    const state = join(laneDir, 'state');
    const d = { session_id: 's-agent', tool_use_id: 'a' };
    expect(warned(run(d, state))).toBe(false);
    expect(warned(run(d, state))).toBe(false);
    const rAgent = run({ ...d, tool_name: 'Agent', tool_input: { subagent_type: 'executor', prompt: MARKER_INPUT } }, state);
    expect(rAgent.status).toBe(0);
    expect(warned(rAgent)).toBe(false);
    expect(warned(run(d, state))).toBe(false);
    expect(warned(run(d, state))).toBe(false);
    expect(context(run(d, state))).toMatch(/repeated 3 times in a row/);
    expect(journal(laneDir)).toHaveLength(1);
  });

  it('main session and subagent (agent_id) count apart, separate state files', () => {
    const laneDir = laneOf('contexts');
    const state = join(laneDir, 'state');
    const d = { session_id: 's-ctx', tool_use_id: 'k' };
    expect(warned(run(d, state))).toBe(false);
    expect(warned(run(d, state))).toBe(false);
    const dAgent = { ...d, agent_id: 'a1', agent_type: 'executor' };
    expect(warned(run(dAgent, state))).toBe(false);
    expect(warned(run(dAgent, state))).toBe(false);
    const r3 = run(d, state);
    expect(context(r3)).toMatch(/repeated 3 times in a row/);
    const rows = journal(laneDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].count).toBe(3);
    expect(rows[0].agent_id).toBe('');
    expect(readdirSync(join(state)).filter((n) => n.endsWith('.json'))).toHaveLength(2);
  });

  it('bad JSON: the verifier never reaches the loop module, so no warning and no row; a missing session id gives a fields row', () => {
    const laneDir = laneOf('bad-json');
    const state = join(laneDir, 'state');
    const rBad = run('{bad-json-loop', state);
    expect(rBad.status).toBe(0);
    expect(warned(rBad)).toBe(false);
    expect(journal(laneDir)).toHaveLength(0);
    const rFields = run({ session_id: '', tool_name: 'Read' }, state);
    expect(rFields.status).toBe(0);
    expect(warned(rFields)).toBe(false);
    expect(journal(laneDir).map((row) => row.category)).toEqual(['fields']);
  });

  it('state write error on the verifier path: no warning, and an error row in the journal', () => {
    const laneDir = laneOf('state-error');
    const fileAsDir = join(laneDir, 'file-as-state');
    writeFileSync(fileAsDir, 'x');
    const r = run({ session_id: 's-error', tool_use_id: 'x' }, fileAsDir);
    expect(r.status).toBe(0);
    expect(warned(r)).toBe(false);
    const rows = journal(laneDir);
    expect(rows.some((row) => row.kind === 'error' && row.category === 'other')).toBe(true);
  });

  it('output, journal and state never carry tool_input or tool_response content', () => {
    const laneDir = laneOf('no-content');
    const state = join(laneDir, 'state');
    let last;
    for (let k = 1; k <= 3; k += 1) {
      last = run({
        session_id: 's-content',
        tool_input: { file_path: `/tmp/${MARKER_INPUT}/file.md` },
        tool_response: `result ${MARKER_RESULT}`,
      }, state);
      expect(last.status).toBe(0);
    }
    expect(context(last)).toBeTruthy();
    const whole = last.stdout
      + readFileSync(join(laneDir, 'tool-loop-warnings.jsonl'), 'utf8')
      + readFileSync(stateFileOf(laneDir, 's-content'), 'utf8');
    expect(whole.includes(MARKER_INPUT)).toBe(false);
    expect(whole.includes(MARKER_RESULT)).toBe(false);
    expect(whole).toMatch(/"tool":"Read"/);
  });

  it('sweep at the 100th call: an old foreign file is removed, the own state file stays', () => {
    const laneDir = laneOf('sweep');
    const state = join(laneDir, 'state');
    mkdirSync(state, { recursive: true });
    const own = stateFileOf(laneDir, 's-cleanup', '');
    writeFileSync(own, JSON.stringify({ calls: 99 }));
    const now = Date.now() / 1000;
    utimesSync(own, now - 5, now - 5);
    const foreign = join(state, 'stale-inactive.json');
    writeFileSync(foreign, JSON.stringify({}));
    utimesSync(foreign, now - 3 * 86_400, now - 3 * 86_400);
    const r = run({ session_id: 's-cleanup', tool_use_id: 'z' }, state);
    expect(r.status).toBe(0);
    expect(warned(r)).toBe(false);
    expect(existsSync(foreign)).toBe(false);
    expect(existsSync(own)).toBe(true);
    expect(JSON.parse(readFileSync(own, 'utf8')).calls).toBe(100);
  });

  it.each(['0', '-1'])('a non-positive state days (%s) turns the sweep off: a live sibling state file stays at the 100th call', (days) => {
    const laneDir = laneOf(`sweep-off-${days}`);
    const state = join(laneDir, 'state');
    mkdirSync(state, { recursive: true });
    const own = stateFileOf(laneDir, 's-cleanup', '');
    writeFileSync(own, JSON.stringify({ calls: 99 }));
    const sibling = join(state, 'live-sibling.json');
    writeFileSync(sibling, JSON.stringify({}));
    const r = run({ session_id: 's-cleanup', tool_use_id: 'z' }, state, { OMC_JEV_LOOP_WARNING_STATE_DAYS: days });
    expect(r.status).toBe(0);
    expect(existsSync(sibling)).toBe(true);
    expect(JSON.parse(readFileSync(own, 'utf8')).calls).toBe(100);
  });

  it.each(['0', '-5'])('a non-positive window (%s) turns cycle detection off and keeps no sequence', (window) => {
    const laneDir = laneOf(`window-off-${window}`);
    const state = join(laneDir, 'state');
    const A = { tool_name: 'Read', tool_input: { file_path: '/tmp/w.md' }, tool_response: 'window-a' };
    const B = { tool_name: 'Grep', tool_input: { pattern: 'window-p', path: '/tmp/w' }, tool_response: 'window-b' };
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const r = run({ session_id: 's-window', tool_use_id: `w${n}`, ...(n % 2 === 1 ? A : B) }, state, { OMC_JEV_LOOP_WARNING_WINDOW: window });
      expect(r.status).toBe(0);
      // The verifier always answers {continue: true}; a call that warns nothing adds no context.
      expect(context(r)).toBe('');
    }
    expect(journal(laneDir)).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFileOf(laneDir, 's-window', ''), 'utf8')).sequence).toEqual([]);
  });

  it('with the switch off the behavior is unchanged: no output, no state, no journal', () => {
    const laneDir = laneOf('default-off');
    const state = join(laneDir, 'state');
    for (let k = 1; k <= 3; k += 1) {
      const r = run({ session_id: 's-off', tool_use_id: `o${k}` }, state, { OMC_JEV_LOOP_WARNING: '' });
      expect(r.status).toBe(0);
      expect(warned(r)).toBe(false);
    }
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(laneDir, 'tool-loop-warnings.jsonl'))).toBe(false);
  });

  it('has no entry point: run as a PostToolUse command it counts nothing, so a registration adds no second count', () => {
    const laneDir = laneOf('no-entry');
    const state = join(laneDir, 'state');
    const input = JSON.stringify({
      session_id: 's-entry', transcript_path: '/never/opened/transcript.jsonl', cwd: '/tmp/project', hook_event_name: 'PostToolUse',
      tool_name: 'Read', tool_input: { file_path: '/tmp/x.md' }, tool_response: 'shared-ok-result', tool_use_id: 'e',
    });
    for (let n = 1; n <= 3; n += 1) {
      const r = spawnSync(process.execPath, [HOOK], {
        input,
        encoding: 'utf8',
        env: { ...process.env, OMC_JEV_LOOP_WARNING: '1', OMC_JEV_LOOP_WARNING_STATE_DIR: state },
      });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe('');
    }
    expect(existsSync(stateFileOf(laneDir, 's-entry'))).toBe(false);
    expect(journal(laneDir)).toHaveLength(0);
  });

  it('threshold from the environment: OMC_JEV_LOOP_WARNING_THRESHOLD=2 warns at the 2nd call', () => {
    const laneDir = laneOf('threshold-env');
    const state = join(laneDir, 'state');
    const env = { OMC_JEV_LOOP_WARNING_THRESHOLD: '2' };
    expect(warned(run({ session_id: 's-th', tool_use_id: 'x1' }, state, env))).toBe(false);
    expect(context(run({ session_id: 's-th', tool_use_id: 'x2' }, state, env))).toMatch(/repeated 2 times in a row/);
  });

  it('hooks.json does not register the hook for any event', () => {
    const entries = [];
    for (const groups of Object.values(MANIFEST.hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks ?? []) {
          const invocation = [hook.command, ...(hook.args ?? [])].join(' ');
          if (invocation.includes('tool-loop-warning.mjs')) entries.push(hook);
        }
      }
    }
    expect(entries).toHaveLength(0);
  });

  // A smoke check, not a cost measurement: the timed call is the whole post-tool-verifier.mjs run, which loads more modules than the loop
  // module. The bound is generous because the node start varies on a loaded machine; it catches a hang or a large regression of the hook.
  it('speed smoke: the median of 20 runs of the hook stays below 3000 ms', () => {
    const laneDir = laneOf('speed');
    const state = join(laneDir, 'state');
    const times = [];
    for (let i = 0; i < 20; i += 1) {
      const start = process.hrtime.bigint();
      const r = run({ session_id: `s-fast-${i}` }, state);
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
      expect(r.status).toBe(0);
      expect(warned(r)).toBe(false);
    }
    times.sort((a, b) => a - b);
    const median = (times[9] + times[10]) / 2;
    expect(median).toBeLessThan(3000);
  });
});

afterEach(() => {
  if (lane) {
    try {
      rmSync(lane, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a temp lane that cannot be removed now is left to the OS
    }
  }
  lane = null;
});

describe('session state path (OMC_JEV_LOOP_WARNING_STATE_DIR unset)', () => {
  /** A primary repository and a linked worktree of it, and an empty HOME. */
  const reposOf = (name) => {
    const dir = laneOf(name);
    const primary = join(dir, 'primary');
    const linked = join(dir, 'linked');
    const home = join(dir, 'home');
    for (const path of [primary, home]) mkdirSync(path, { recursive: true });
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' });
    git(primary, 'init', '-q');
    git(primary, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(primary, 'worktree', 'add', '-q', linked, '-b', 'linked');
    return { dir, primary, linked, home };
  };

  /** The hook with no state directory variable: the state file comes from the canonical session path helper. */
  const runDefault = (data, { home, extraEnv = {} }) => {
    const env = { ...process.env, OMC_JEV_LOOP_WARNING: '1', HOME: home, USERPROFILE: home, ...extraEnv };
    for (const key of ['OMC_JEV_LOOP_WARNING_STATE_DIR', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_DISABLE_MULTIREPO']) if (!(key in extraEnv)) delete env[key];
    return spawnSync(process.execPath, [VERIFIER], {
      input: JSON.stringify({
        session_id: 's-loop', transcript_path: '/never/opened/transcript.jsonl', cwd: home, hook_event_name: 'PostToolUse',
        tool_name: 'Read', tool_input: { file_path: '/tmp/x.md' }, tool_response: 'shared-ok-result', tool_use_id: 'tool-1', ...data,
      }),
      encoding: 'utf8',
      cwd: data.cwd ?? home,
      env,
    });
  };
  const three = (data, options) => [1, 2, 3].map((n) => runDefault({ ...data, tool_use_id: `t${n}` }, options));

  it.each([
    ['without CLAUDE_PLUGIN_ROOT (the inline path)', {}],
    ['with the built helper of the plugin root', { CLAUDE_PLUGIN_ROOT: ROOT }],
  ])('in a linked worktree the state file is <worktree>/.omc/state/sessions/<session>/tool-loop-main.json, %s', (_label, extraEnv) => {
    const { linked, home } = reposOf('linked-default');
    const results = three({ cwd: linked }, { home, extraEnv });
    expect(results.map((r) => r.status)).toEqual([0, 0, 0]);
    expect(warned(results[0])).toBe(false);
    expect(context(results[2])).toMatch(/repeated 3 times in a row/);
    const file = join(linked, '.omc', 'state', 'sessions', 's-loop', 'tool-loop-main.json');
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).loopCount).toBe(3);
    expect(existsSync(join(home, '.omc', 'state', 'tool-loop'))).toBe(false); // nothing in the old home directory
  });

  it.each([
    ['without CLAUDE_PLUGIN_ROOT (the inline path)', {}],
    ['with the built helper of the plugin root', { CLAUDE_PLUGIN_ROOT: ROOT }],
  ])('with OMC_STATE_DIR the primary repository and its linked worktree share one project directory under it, %s', (_label, base) => {
    const { primary, linked, home, dir } = reposOf('state-dir');
    const stateRoot = join(dir, 'state-root');
    const options = { home, extraEnv: { ...base, OMC_STATE_DIR: stateRoot } };
    runDefault({ cwd: primary, tool_use_id: 't1' }, options);
    runDefault({ cwd: linked, tool_use_id: 't2' }, options);
    const third = runDefault({ cwd: primary, tool_use_id: 't3' }, options);
    expect(context(third)).toMatch(/repeated 3 times in a row/); // one counter for both checkouts
    const projects = readdirSync(stateRoot);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatch(/^primary-[0-9a-f]{16}$/);
    expect(existsSync(join(stateRoot, projects[0], 'state', 'sessions', 's-loop', 'tool-loop-main.json'))).toBe(true);
    for (const checkout of [primary, linked]) expect(existsSync(join(checkout, '.omc'))).toBe(false);
  });

  it('a subagent is counted apart in its own file, its id reduced to [A-Za-z0-9_-]', () => {
    const { linked, home } = reposOf('agent');
    three({ cwd: linked, agent_id: 'agent/with:odd chars' }, { home });
    const sessionDir = join(linked, '.omc', 'state', 'sessions', 's-loop');
    const loopFiles = () => readdirSync(sessionDir).filter((name) => name.startsWith('tool-loop-')).sort();
    expect(loopFiles()).toEqual(['tool-loop-agent_with_odd_chars.json']);
    expect(warned(runDefault({ cwd: linked }, { home }))).toBe(false); // the main session starts its own counter
    expect(loopFiles()).toEqual(['tool-loop-agent_with_odd_chars.json', 'tool-loop-main.json']);
  });

  it('a session id the helper does not accept has no state: no output, no file, an error row in the journal', () => {
    const { linked, home } = reposOf('bad-id');
    for (const sid of ['../escape', '.hidden', 'a'.repeat(257)]) {
      const results = three({ cwd: linked, session_id: sid }, { home });
      expect(results.map((r) => r.status)).toEqual([0, 0, 0]);
      expect(results.map(warned)).toEqual([false, false, false]);
    }
    expect(existsSync(join(linked, '.omc'))).toBe(false);
    const rows = readFileSync(join(home, '.omc', 'state', 'tool-loop-warnings.jsonl'), 'utf8').trimEnd().split('\n').map((row) => JSON.parse(row));
    expect(rows).toHaveLength(9);
    expect(new Set(rows.map((row) => row.category))).toEqual(new Set(['state-path']));
  });
});

describe('default state paths', () => {
  it('keeps the state directory and the journal under the home directory when no directory is set', () => {
    const home = laneOf('home');
    const source = `import { loopWarningConfig } from ${JSON.stringify(pathToFileURL(HOOK).href)};`
      + ' const c = loopWarningConfig({}); process.stdout.write(JSON.stringify({ stateDir: c.stateDir, journalPath: c.journalPath }));';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      stateDir: join(home, '.omc', 'state', 'tool-loop'),
      journalPath: join(home, '.omc', 'state', 'tool-loop-warnings.jsonl'),
    });
  });
});
