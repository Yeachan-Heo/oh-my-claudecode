/* global process */
/**
 * Steps and the structured result at the end of a subagent (OMC_AGENT_YIELD=1): a due step goes to the subagent at each SubagentStop, the
 * completion gate holds a declared result that agent_yield has not submitted, and the saved result carries what was yielded.
 * Runs the real hook scripts; subagent-tracker.mjs imports the built dist/, which CI builds before the tests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { advanceAgentStep, yieldPendingOf, yieldRecordFile } from '../../scripts/lib/agent-yield.mjs';

const REPO = resolve(process.cwd());
const SESSION = 'sess-yield-steps';
const AGENT = 'ag-yield-steps-1';
const REPORT = `## Verification Report\n${'The change was checked end to end. '.repeat(3)}`;

describe('advanceAgentStep and yieldPendingOf', () => {
  let root;
  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), 'agent-yield-steps-')), '.omc');
  });
  afterEach(() => {
    rmSync(dirname(root), { recursive: true, force: true });
  });

  function record(declaration, extra = {}) {
    const file = yieldRecordFile(root, SESSION, AGENT);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      schema: 'omc.agent_yield.v1',
      session_id: SESSION,
      agent_id: AGENT,
      declaration,
      terminal: null,
      sections: {},
      items: {},
      schema_failures: 0,
      schema_overridden: false,
      ...extra,
    }));
    return file;
  }

  it('moves through the steps and returns none after the last', () => {
    const file = record({ steps: ['one', 'two', 'three'], step: 1 });
    expect(advanceAgentStep(root, SESSION, AGENT)).toContain('# Step 2 of 3');
    expect(advanceAgentStep(root, SESSION, AGENT)).toContain('# Step 3 of 3');
    expect(advanceAgentStep(root, SESSION, AGENT)).toBeUndefined();
    expect(JSON.parse(readFileSync(file, 'utf8')).declaration.step).toBe(3);
  });

  it('is pending for a schema with no terminal result and for a workpool with items missing', () => {
    record({ schema: { type: 'object' } });
    expect(yieldPendingOf(root, SESSION, AGENT)).toBe(true);
    record({ schema: { type: 'object' } }, { terminal: { failed: false, data: {} } });
    expect(yieldPendingOf(root, SESSION, AGENT)).toBe(false);
    record({ workpool: ['a', 'b'] }, { items: { 1: { failed: false, data: 'x' } } });
    expect(yieldPendingOf(root, SESSION, AGENT)).toBe(true);
    record({ workpool: ['a'] }, { items: { 1: { failed: false, data: 'x' } } });
    expect(yieldPendingOf(root, SESSION, AGENT)).toBe(false);
  });

  it('is not pending for steps only, or for an agent with no record', () => {
    record({ steps: ['one', 'two'], step: 1 });
    expect(yieldPendingOf(root, SESSION, AGENT)).toBe(false);
    expect(yieldPendingOf(root, SESSION, 'ag-none')).toBe(false);
  });
});

describe('subagent hooks with a declared agent (OMC_AGENT_YIELD=1, OMC_SUBAGENT_STOP_GATE=1)', () => {
  let home;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-yield-steps-hook-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function run(script, payload, env = {}) {
    const stdout = execFileSync(process.execPath, [join(REPO, 'scripts', script), ...(payload.__args ?? [])], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_PLUGIN_ROOT: REPO,
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_JEV_POOL: '',
        OMC_AGENT_YIELD: '1',
        OMC_SUBAGENT_STOP_GATE: '1',
        OMC_AGENT_RESULT: '',
        ...env,
      },
      input: JSON.stringify(Object.fromEntries(Object.entries(payload).filter(([key]) => key !== '__args'))),
      encoding: 'utf8',
    });
    return JSON.parse(stdout.trim());
  }

  const base = () => ({ session_id: SESSION, cwd: home, transcript_path: join(home, 'transcript.jsonl'), permission_mode: 'default' });
  const stateDir = () => join(home, '.omc', 'state', 'sessions', SESSION);

  // The Agent call with its declaration, then the subagent start that takes it.
  function declareAndStart(prompt, env = {}) {
    run('pre-tool-enforcer.mjs', {
      ...base(),
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { subagent_type: 'verifier', description: 'verify', prompt },
    }, env);
    run('subagent-tracker.mjs', {
      ...base(),
      __args: ['start'],
      hook_event_name: 'SubagentStart',
      agent_id: AGENT,
      agent_type: 'oh-my-claudecode:verifier',
      prompt,
    }, env);
  }

  const stop = (env = {}, extra = {}) => run('subagent-tracker.mjs', {
    ...base(),
    __args: ['stop'],
    hook_event_name: 'SubagentStop',
    agent_id: AGENT,
    agent_type: 'oh-my-claudecode:verifier',
    last_assistant_message: REPORT,
    ...extra,
  }, env);

  it('sends each later step at SubagentStop, and the final stop goes through with no reminder', () => {
    declareAndStart('Verify the change.\n```omc-steps\n["read the diff","run the checks","write the report"]\n```');
    const second = stop();
    expect(second.decision).toBeUndefined();
    expect(second.hookSpecificOutput.additionalContext).toContain('# Step 2 of 3');
    const third = stop();
    expect(third.hookSpecificOutput.additionalContext).toContain('# Step 3 of 3');
    expect(third.hookSpecificOutput.additionalContext).toContain('MUST cover every step');
    const done = stop();
    expect(done.hookSpecificOutput).toBeUndefined();
    expect(done.decision).toBeUndefined();
  }, 120_000);

  it('holds a declared schema with no agent_yield for three reminders, the last naming the call, and lets the fourth stop through', () => {
    declareAndStart('Verify the change.\n```omc-yield\n{"type": "object", "required": ["files"]}\n```');
    const reminders = [stop(), stop(), stop()];
    for (const reminder of reminders) expect(reminder.decision).toBe('block');
    expect(reminders[2].reason).toContain('Call agent_yield now');
    const passed = stop();
    expect(passed.decision).toBeUndefined();
  }, 120_000);

  it('lets the stop through once the schema-valid result is yielded, and saves it as structured', () => {
    declareAndStart('Verify the change.\n```omc-yield\n{"type": "object", "required": ["files"]}\n```', { OMC_AGENT_RESULT: '1' });
    run('pre-tool-enforcer.mjs', {
      ...base(),
      agent_id: AGENT,
      agent_type: 'oh-my-claudecode:verifier',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__t__agent_yield',
      tool_input: { data: { files: ['a.ts'] } },
    }, { OMC_AGENT_RESULT: '1' });
    const out = stop({ OMC_AGENT_RESULT: '1' });
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain(join('agent-results', `${AGENT}.json`));
    const saved = JSON.parse(readFileSync(join(stateDir(), 'agent-results', `${AGENT}.json`), 'utf8'));
    expect(saved.structured).toMatchObject({ data: { files: ['a.ts'] }, schema_overridden: false });
    expect(existsSync(yieldRecordFile(join(home, '.omc'), SESSION, AGENT))).toBe(true);
  }, 120_000);
});
