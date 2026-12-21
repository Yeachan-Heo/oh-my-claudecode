/**
 * report_metric hook branch: the PostToolUse verifier writes the chart of a report_metric call
 * under the session's state root, only while OMC_REPORT_METRIC=1 is set.
 * Runs the real script in a temporary HOME and state directory; no network.
 */
import { spawn } from 'node:child_process';
/* global process, URL */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TOOL = 'mcp__plugin_oh-my-claudecode_t__report_metric';
let TMP;
let counter = 0;

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-report-metric-'));
});
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

function envFor(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OMC_|DISABLE_OMC|TYPESAFE_|ANTHROPIC_|CLAUDE)/i.test(k)));
  Object.assign(env, { HOME: TMP, USERPROFILE: TMP, OMC_REPORT_METRIC: '1', OMC_STATE_DIR: join(TMP, 'central') });
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function run(input, env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(ROOT, 'scripts', 'post-tool-verifier.mjs')], { cwd: TMP, env, windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

function newProject() {
  counter += 1;
  const dir = join(TMP, `project-${counter}`);
  mkdirSync(dir, { recursive: true });
  return { dir, sid: `rm-session-${counter}` };
}

function postToolUse({ dir, sid }, toolName, toolInput, extra = {}) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    cwd: dir,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `tu-${counter}`,
    tool_response: { content: [{ type: 'text', text: 'Chart accepted.' }] },
    ...extra,
  };
}

const CHART = {
  title: 'Tokens by model',
  rows: [{ label: 'opus', value: 10 }, { label: 'haiku', value: 5 }],
};

// Every .json file under the state directory of the test, sorted: an unsafe call must leave this list as it was.
function jsonFiles() {
  try {
    return readdirSync(join(TMP, 'central'), { recursive: true }).map(String).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// The file of an agent under the session directory of the state root (the layout of the root depends on the workspace).
function metricFile(sid, key = 'main') {
  const found = readdirSync(join(TMP, 'central'), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(join(sid, 'metrics', `${key}.json`)));
  return found.length === 1 ? join(TMP, 'central', found[0]) : null;
}

describe('report_metric hook: the PostToolUse verifier saves the chart', () => {
  it('with OMC_REPORT_METRIC=1 a report_metric call writes the chart of the main thread', async () => {
    const p = newProject();
    const out = await run(postToolUse(p, TOOL, CHART), envFor());
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout).continue).toBe(true);
    const file = metricFile(p.sid);
    expect(file).not.toBeNull();
    const record = JSON.parse(readFileSync(file, 'utf8'));
    expect(record.charts).toEqual([CHART]);
    expect(typeof record.updated_at).toBe('number');
  });

  it('a call under another tool name writes nothing', async () => {
    const p = newProject();
    await run(postToolUse(p, 'mcp__plugin_oh-my-claudecode_t__task_list', CHART), envFor());
    expect(metricFile(p.sid)).toBeNull();
  });

  it('without OMC_REPORT_METRIC=1 the hook writes nothing', async () => {
    const p = newProject();
    await run(postToolUse(p, TOOL, CHART), envFor({ OMC_REPORT_METRIC: undefined }));
    expect(metricFile(p.sid)).toBeNull();
  });

  it('a call with a refused shape writes nothing', async () => {
    const p = newProject();
    await run(postToolUse(p, TOOL, { title: 'x', rows: [{ label: 'a', value: -1 }] }), envFor());
    expect(metricFile(p.sid)).toBeNull();
  });

  it('five different titles from one agent keep the four newest charts, in call order', async () => {
    const p = newProject();
    for (const title of ['one', 'two', 'three', 'four', 'five']) {
      await run(postToolUse(p, TOOL, { title, rows: [{ label: 'a', value: 1 }] }), envFor());
    }
    const record = JSON.parse(readFileSync(metricFile(p.sid), 'utf8'));
    expect(record.charts.map((c) => c.title)).toEqual(['two', 'three', 'four', 'five']);
  });

  it('the same title twice keeps one chart, with the new values, as the newest', async () => {
    const p = newProject();
    await run(postToolUse(p, TOOL, { title: 'same', rows: [{ label: 'a', value: 1 }] }), envFor());
    await run(postToolUse(p, TOOL, { title: 'other', rows: [{ label: 'b', value: 2 }] }), envFor());
    await run(postToolUse(p, TOOL, { title: 'same', rows: [{ label: 'a', value: 9 }] }), envFor());
    const record = JSON.parse(readFileSync(metricFile(p.sid), 'utf8'));
    expect(record.charts).toEqual([
      { title: 'other', rows: [{ label: 'b', value: 2 }] },
      { title: 'same', rows: [{ label: 'a', value: 9 }] },
    ]);
  });

  it('a call with an agent_id writes the file of that agent beside main.json and leaves main.json as it was', async () => {
    const p = newProject();
    await run(postToolUse(p, TOOL, CHART), envFor());
    const agentChart = { title: 'Subagent chart', rows: [{ label: 'x', value: 3 }] };
    await run(postToolUse(p, TOOL, agentChart, { agent_id: 'a1' }), envFor());
    expect(JSON.parse(readFileSync(metricFile(p.sid, 'a1'), 'utf8')).charts).toEqual([agentChart]);
    expect(JSON.parse(readFileSync(metricFile(p.sid), 'utf8')).charts).toEqual([CHART]);
  });

  it.each([
    ['agent_id', { agent_id: '../x' }],
    ['session_id', { session_id: '../x' }],
  ])('a call with an unsafe %s writes no file', async (_label, extra) => {
    const p = newProject();
    const before = jsonFiles();
    await run(postToolUse(p, TOOL, CHART, extra), envFor());
    expect(jsonFiles()).toEqual(before);
  });

  it('removes escape sequences and control characters from the title and labels', async () => {
    const p = newProject();
    const dirty = {
      title: `\u001b[31mRed\u001b[0m title\u0007`,
      rows: [{ label: 'a\u001b]0;x\u0007b\tc', value: 1 }],
    };
    await run(postToolUse(p, TOOL, dirty), envFor());
    const record = JSON.parse(readFileSync(metricFile(p.sid), 'utf8'));
    expect(record.charts[0].title).toBe('Red title');
    expect(record.charts[0].rows[0].label).toBe('abc');
  });
});
