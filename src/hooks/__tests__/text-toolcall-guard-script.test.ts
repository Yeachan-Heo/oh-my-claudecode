import { execFileSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCRIPT = join(ROOT, 'scripts', 'text-toolcall-guard.mjs');
const FLAG = 'OMC_TEXT_TOOLCALL_GUARD';

interface GuardResult {
  decision?: string;
  reason?: string;
  suppressOutput?: boolean;
}

function runGuard(input: string | Record<string, unknown>, env: Record<string, string | undefined> = {}): GuardResult {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, [FLAG]: '1' };
  delete cleanEnv.DISABLE_OMC;
  delete cleanEnv.OMC_SKIP_HOOKS;
  // An undefined value removes the variable from the child's environment.
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  const output = execFileSync(process.execPath, [SCRIPT], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv,
  });
  return JSON.parse(output) as GuardResult;
}

function stop(message: string, extra: Record<string, unknown> = {}) {
  return { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: message, ...extra };
}

const CALL = '<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>';

function expectBlock(result: GuardResult) {
  expect(result.decision).toBe('block');
  expect(result.reason).toContain('TEXT TOOL CALL GUARD');
  expect(result.reason).toContain('not executed');
}

describe('text tool-call guard (Stop hook, OMC_TEXT_TOOLCALL_GUARD=1)', () => {
  it('does nothing while the switch is off', () => {
    const result = runGuard(stop(CALL), { [FLAG]: '0' });
    expect(result).toEqual({ suppressOutput: true });
  });

  it('does nothing when the switch is absent', () => {
    expect(runGuard(stop(CALL), { [FLAG]: undefined })).toEqual({ suppressOutput: true });
  });

  it('does nothing under DISABLE_OMC=1 or OMC_SKIP_HOOKS=text-toolcall-guard', () => {
    expect(runGuard(stop(CALL), { DISABLE_OMC: '1' })).toEqual({ suppressOutput: true });
    expect(runGuard(stop(CALL), { OMC_SKIP_HOOKS: 'text-toolcall-guard' })).toEqual({ suppressOutput: true });
  });

  it('blocks a <tool_call> written in the answer text', () => {
    expectBlock(runGuard(stop(CALL)));
  });

  it('blocks the other text forms: <function_calls>, <invoke name=, [TOOL_CALLS] and a bare call object line', () => {
    expectBlock(runGuard(stop('<function_calls>\n<invoke name="Read">')));
    expectBlock(runGuard(stop('<invoke name="Read"><parameter name="file_path">/a</parameter></invoke>')));
    expectBlock(runGuard(stop('[TOOL_CALLS] [{"name":"Read"}]')));
    expectBlock(runGuard(stop('Next step:\n{"name":"Read","arguments":{"file_path":"/a"}}\nDone reading.')));
  });

  it('passes a call quoted in a fenced code block or in an inline code span', () => {
    const fenced = 'Format:\n```\n<tool_call>{"name":"Read"}</tool_call>\n```\nThat is the format.';
    expect(runGuard(stop(fenced))).toEqual({ suppressOutput: true });
    const tilde = 'Example:\n~~~json\n{"name":"Read","arguments":{}}\n~~~';
    expect(runGuard(stop(tilde))).toEqual({ suppressOutput: true });
    expect(runGuard(stop('Use the `<tool_call>` tag only through the tool interface.'))).toEqual({ suppressOutput: true });
  });

  it('passes an answer with no call text, and a JSON line that is not a call object', () => {
    expect(runGuard(stop('All tests pass. Summary below.'))).toEqual({ suppressOutput: true });
    expect(runGuard(stop('{"name":"Read"'))).toEqual({ suppressOutput: true });
    expect(runGuard(stop('{"title":"Read","count":2}'))).toEqual({ suppressOutput: true });
  });

  it('fails open when stop_hook_active is set, even with a call in the text', () => {
    expect(runGuard(stop(CALL, { stop_hook_active: true }))).toEqual({ suppressOutput: true });
  });

  it('fails open on input that is not a JSON object or has no message', () => {
    expect(runGuard('not json')).toEqual({ suppressOutput: true });
    expect(runGuard({ hook_event_name: 'Stop', stop_hook_active: false })).toEqual({ suppressOutput: true });
  });
});
