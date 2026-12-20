/* global process, Buffer */
/**
 * PostToolUse of an Agent call with OMC_AGENT_YIELD=1: the value the subagent yielded is added to the parent's context, at most 4 KB, and
 * nothing is added when the subagent yielded nothing or the switch is off. Runs scripts/post-tool-verifier.mjs for real.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { yieldRecordFile } from '../../scripts/lib/agent-yield.mjs';

const SCRIPT = join(resolve(process.cwd()), 'scripts', 'post-tool-verifier.mjs');
const SESSION = 'sess-yield-post-tool';
const AGENT = 'ag-yield-post-1';

describe('PostToolUse of an Agent call with a yielded result', () => {
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-yield-post-tool-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function seed(record) {
    const file = yieldRecordFile(join(home, '.omc'), SESSION, AGENT);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      schema: 'omc.agent_yield.v1',
      session_id: SESSION,
      agent_id: AGENT,
      declaration: { schema: { type: 'object' } },
      terminal: null,
      sections: {},
      items: {},
      schema_failures: 0,
      schema_overridden: false,
      ...record,
    }));
  }

  function post(env = {}) {
    const payload = {
      session_id: SESSION,
      cwd: home,
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: { subagent_type: 'verifier', description: 'verify', prompt: 'verify' },
      tool_response: { status: 'completed', agentId: AGENT, content: [{ type: 'text', text: 'done' }] },
    };
    const stdout = execFileSync(process.execPath, [SCRIPT], {
      cwd: resolve(process.cwd()),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_PLUGIN_ROOT: resolve(process.cwd()),
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_AGENT_YIELD: '1',
        OMC_AGENT_RESULT: '',
        ...env,
      },
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return JSON.parse(stdout.trim());
  }

  it('adds the yielded value of the agent to the parent context', () => {
    seed({ terminal: { failed: false, data: { files: ['a.ts'] } } });
    const out = post();
    const context = out.hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain(`Structured result of agent ${AGENT} (agent_yield)`);
    expect(context).toContain('{"schema_overridden":false,"data":{"files":["a.ts"]}}');
  });

  it('names agent_result with structured: true for the full value when OMC_AGENT_RESULT=1', () => {
    seed({ terminal: { failed: false, data: { ok: true } } });
    const context = post({ OMC_AGENT_RESULT: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain(`read it with agent_result (id ${AGENT}, structured: true)`);
  });

  it('cuts the value at 4 KB and says so, without pointing at a record no tool reads', () => {
    seed({ terminal: { failed: false, data: { text: 'x'.repeat(6000) } } });
    const context = post().hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain(' ...(cut)');
    expect(context).not.toContain('agent_result');
    expect(Buffer.byteLength(context, 'utf8')).toBeLessThan(4096 + 400);
  });

  it('cuts a multi-byte value by bytes: the context stays within 4 KB plus its wording', () => {
    seed({ terminal: { failed: false, data: { text: 'é'.repeat(5000) } } });
    const context = post().hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain(' ...(cut)');
    expect(Buffer.byteLength(context, 'utf8')).toBeLessThan(4096 + 400);
  });

  it('masks a credential-shaped value before it reaches the context with OMC_REDACT_TOOL_OUTPUT=1', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    seed({ terminal: { failed: false, data: { evidence: `TOKEN=${token}` } } });
    const context = post({ OMC_REDACT_TOOL_OUTPUT: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('Structured result of agent');
    expect(context).not.toContain(token);
  });

  it('adds nothing when the subagent yielded nothing, or with the switch off', () => {
    seed({ terminal: null });
    expect(post().hookSpecificOutput?.additionalContext ?? '').not.toContain('Structured result');
    seed({ terminal: { failed: false, data: { files: [] } } });
    expect(post({ OMC_AGENT_YIELD: '' }).hookSpecificOutput?.additionalContext ?? '').not.toContain('Structured result');
  });
});
