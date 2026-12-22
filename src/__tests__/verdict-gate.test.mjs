import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { decideVerdictGate, findVerdictFields, judgeVerdict } from '../../scripts/lib/verdict-gate.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ON = { OMC_VERDICT_GATE: '1', OMC_VERDICT_GATE_AGENTS: 'critic,verifier' };
const BLOCK = { decision: 'block', reason: expect.stringContaining('VERDICT') };
const CLEANUPS = [];

afterAll(() => {
  for (const dir of CLEANUPS) rmSync(dir, { recursive: true, force: true });
});

function stop(overrides = {}) {
  return {
    session_id: 'session-verdict',
    agent_id: 'agent-1',
    agent_type: 'oh-my-claudecode:critic',
    last_assistant_message: 'Looked at the diff.',
    stop_hook_active: false,
    ...overrides,
  };
}

describe('verdict field recognition', () => {
  it.each([
    ['plain line', 'VERDICT: APPROVE', 'APPROVE'],
    ['bold label', '**VERDICT:** REJECT — missing evidence', 'REJECT — missing evidence'],
    ['bold name', '**VERDICT**: ITERATE', 'ITERATE'],
    ['bullet', '- **VERDICT:** PASS', 'PASS'],
    ['heading with next line', '## VERDICT\n\nFAIL', 'FAIL'],
  ])('reads a %s', (_, message, value) => {
    expect(findVerdictFields(message)).toEqual([value]);
  });

  it('ignores lines inside code fences', () => {
    expect(findVerdictFields('```\nVERDICT: APPROVE\n```')).toEqual([]);
  });

  it('is case sensitive for the field name', () => {
    expect(findVerdictFields('verdict: approve')).toEqual([]);
  });
});

describe('judgeVerdict', () => {
  it.each([
    'VERDICT: APPROVE',
    'VERDICT: REQUEST CHANGES',
    'VERDICT: REQUEST_CHANGES',
    'VERDICT: NEEDS_MORE_EVIDENCE',
    'VERDICT: INCOMPLETE',
    'VERDICT: COMMENT',
    'VERDICT: [REJECT]',
    'VERDICT: PASS — all criteria verified',
  ])('accepts an unambiguous verdict: %s', (message) => {
    expect(judgeVerdict(message).ok).toBe(true);
  });

  it('accepts the same verdict repeated', () => {
    expect(judgeVerdict('VERDICT: APPROVE\n\nVERDICT: APPROVE').ok).toBe(true);
  });

  it.each([
    ['no field', 'Looked at the diff.', 'missing'],
    ['empty field', 'VERDICT:', 'empty'],
    ['conflicting fields', 'VERDICT: APPROVE\nVERDICT: REJECT', 'conflict'],
    ['one empty among fields', 'VERDICT: APPROVE\nVERDICT:', 'empty'],
    ['word outside the vocabulary', 'VERDICT: looks good to me', 'unknown'],
    ['several verdicts in one field', 'VERDICT: APPROVE or REJECT', 'unknown'],
    ['template echo', 'VERDICT: [REJECT / ITERATE / APPROVE]', 'unknown'],
  ])('blocks %s', (_, message, reason) => {
    expect(judgeVerdict(message)).toMatchObject({ ok: false, reason });
  });
});

describe('decideVerdictGate with OMC_VERDICT_GATE unset', () => {
  it('never blocks, even for a listed type without a verdict', () => {
    expect(decideVerdictGate(stop(), { OMC_VERDICT_GATE_AGENTS: 'critic' })).toBeNull();
  });

  it('never blocks when the switch is any value other than 1', () => {
    expect(decideVerdictGate(stop(), { ...ON, OMC_VERDICT_GATE: 'yes' })).toBeNull();
  });
});

describe('decideVerdictGate with OMC_VERDICT_GATE=1', () => {
  it('is inert while the agent-type list is unset', () => {
    expect(decideVerdictGate(stop(), { OMC_VERDICT_GATE: '1' })).toBeNull();
  });

  it('blocks a listed type with no verdict, matching the namespace-free type', () => {
    expect(decideVerdictGate(stop(), ON)).toEqual(BLOCK);
  });

  it('passes a listed type with a verdict', () => {
    expect(decideVerdictGate(stop({ last_assistant_message: '## Report\n\nVERDICT: APPROVE' }), ON)).toBeNull();
  });

  it('ignores agent types that are not listed', () => {
    expect(decideVerdictGate(stop({ agent_type: 'oh-my-claudecode:executor' }), ON)).toBeNull();
  });

  it('releases the second stop of the same turn', () => {
    expect(decideVerdictGate(stop({ stop_hook_active: true }), ON)).toBeNull();
  });

  it('fails open without a last assistant message', () => {
    expect(decideVerdictGate(stop({ last_assistant_message: undefined }), ON)).toBeNull();
  });

  it('fails open on input that is not an object', () => {
    expect(decideVerdictGate(null, ON)).toBeNull();
  });
});

function runTracker(action, payload, extraEnv) {
  const cwd = mkdtempSync(join(tmpdir(), 'verdict-gate-'));
  CLEANUPS.push(cwd);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|DISABLE_OMC)/.test(key)));
  Object.assign(env, { HOME: cwd, USERPROFILE: cwd, ...extraEnv });
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'subagent-tracker.mjs'), action], {
    cwd,
    input: JSON.stringify({ ...payload, cwd, hook_event_name: action === 'stop' ? 'SubagentStop' : 'SubagentStart', permission_mode: 'default', transcript_path: '' }),
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe('subagent-tracker stop with the verdict gate', () => {
  it('prints the same output with the switch off as with the agent list alone', () => {
    const plain = runTracker('stop', stop());
    expect(runTracker('stop', stop(), { OMC_VERDICT_GATE_AGENTS: 'critic' })).toBe(plain);
    expect(JSON.parse(plain)).not.toHaveProperty('decision');
  });

  it('prints a block for a listed type with no verdict', () => {
    expect(JSON.parse(runTracker('stop', stop(), { OMC_VERDICT_GATE: '1', OMC_VERDICT_GATE_AGENTS: 'critic' }))).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('VERDICT'),
    });
  });

  it('prints the tracker output once a verdict is present', () => {
    const out = JSON.parse(runTracker('stop', stop({ last_assistant_message: 'VERDICT: PASS' }), { ...ON }));
    expect(out).not.toHaveProperty('decision');
  });

  it('releases the second stop of the same turn', () => {
    const out = JSON.parse(runTracker('stop', stop({ stop_hook_active: true }), { ...ON }));
    expect(out).not.toHaveProperty('decision');
  });

  it('does not gate an unlisted type', () => {
    const out = JSON.parse(runTracker('stop', stop({ agent_type: 'oh-my-claudecode:executor' }), { ...ON }));
    expect(out).not.toHaveProperty('decision');
  });

  it('is skipped together with the tracker when the subagent-stop skip token is set', () => {
    expect(JSON.parse(runTracker('stop', stop(), { ...ON, OMC_SKIP_HOOKS: 'subagent-stop' }))).toEqual({
      continue: true,
      suppressOutput: true,
    });
  });

  it('does not gate the start action', () => {
    const out = JSON.parse(runTracker('start', stop(), { ...ON }));
    expect(out).not.toHaveProperty('decision');
  });
});
