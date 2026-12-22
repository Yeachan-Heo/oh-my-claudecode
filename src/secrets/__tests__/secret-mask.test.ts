import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { maskSecretLiterals, secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { YIELD_RECORD_SCHEMA, yieldRecordFile } from '../../../scripts/lib/agent-yield.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

// A stored value never reaches the model: the PostToolUse hook replaces it, and its base64, hex and URL-encoded forms, in the
// output of a tool. The hook process is the real script; the store is in a temporary OMC_HOME.
const VALUE = 'sk-mask-value/+=42';
const POST = join(import.meta.dirname, '../../../scripts/post-tool-verifier.mjs');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-mask-'));
  store.setSecret(join(home, 'omc', 'secrets'), { name: 'MASK_KEY', kind: 'env', value: VALUE, allowedHosts: [] });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('the masking literals', () => {
  it('holds the value and its base64, hex and URL-encoded forms', () => {
    const literals = secretMaskLiterals(store.loadEntries(join(home, 'omc', 'secrets')));
    expect(literals).toContain(VALUE);
    expect(literals).toContain(Buffer.from(VALUE).toString('base64'));
    expect(literals).toContain(Buffer.from(VALUE).toString('hex'));
    expect(literals).toContain(encodeURIComponent(VALUE));
  });

  it('masks every form in a text, and leaves the rest of the text alone', () => {
    const entry = { name: 'A_KEY', kind: 'env', value: VALUE, allowedHosts: [], updatedAt: '' };
    const literals = secretMaskLiterals([entry]);
    const text = `raw ${VALUE} b64 ${Buffer.from(VALUE).toString('base64')} hex ${Buffer.from(VALUE).toString('hex')} keep this`;
    expect(maskSecretLiterals(text, literals)).toBe('raw [REDACTED] b64 [REDACTED] hex [REDACTED] keep this');
  });

  it('holds the JSON-escaped form of a value with a quote, as a tool response carries it', () => {
    const quoted = { name: 'Q_KEY', kind: 'env', value: 'pa"ss-value', allowedHosts: [], updatedAt: '' };
    expect(secretMaskLiterals([quoted])).toContain('pa\"ss-value');
  });

  it('replaces in one pass, so a short literal inside an inserted mask does not corrupt it', () => {
    expect(maskSecretLiterals('REDA CTED', ['REDA', 'CTED'])).toBe('[REDACTED] [REDACTED]');
  });

  it('takes the longest literal at a position, whatever the order of the list', () => {
    expect(maskSecretLiterals('x SECRETLONG y', ['SECRET', 'SECRETLONG'])).toBe('x [REDACTED] y');
  });

  it('skips a value shorter than four characters, which would mask ordinary text', () => {
    const short = { name: 'S_KEY', kind: 'env', value: 'abc', allowedHosts: [], updatedAt: '' };
    expect(secretMaskLiterals([short])).toEqual([]);
  });
});

describe('PostToolUse with secrets stored', () => {
  function postHook(toolResponse: unknown, enable: boolean, payload: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}): Record<string, unknown> {
    const raw = execFileSync('node', [POST], {
      cwd: home,
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'env' }, tool_response: toolResponse, session_id: 'sess-mask', cwd: home, ...payload }),
      encoding: 'utf8',
      env: {
        ...(process.env as Record<string, string>),
        HOME: home,
        USERPROFILE: home,
        OMC_HOME: join(home, 'omc'),
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_REDACT_TOOL_OUTPUT: '',
        OMC_ENABLE_TOOLS: enable ? 'secrets' : '',
        ...extraEnv,
      },
      timeout: 20_000,
    });
    return JSON.parse(raw);
  }

  it('replaces the value and its base64 form in stdout, and keeps the other fields', () => {
    const b64 = Buffer.from(VALUE).toString('base64');
    const out = postHook({ stdout: `secret=${VALUE} enc=${b64}`, stderr: 'warning kept', interrupted: false, isImage: false }, true);
    const replaced = (out.hookSpecificOutput as { updatedToolOutput: { stdout: string; stderr: string; interrupted: boolean; isImage: boolean } }).updatedToolOutput;
    expect(replaced.stdout).toBe('secret=[REDACTED] enc=[REDACTED]');
    expect(replaced.stderr).toBe('warning kept');
    expect(replaced.interrupted).toBe(false);
    expect(replaced.isImage).toBe(false);
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a value before the summary of a TaskOutput is cut, so no part of it reaches the model', () => {
    const out = postHook(`${'a'.repeat(330)}${VALUE}${'b'.repeat(20)}`, true, { tool_name: 'TaskOutput', tool_input: { task_id: 't1' } });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('[REDACTED]');
    expect(context).not.toContain('sk-mask-va');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a stored value in the structured result of an agent, and keeps the rest of the result', async () => {
    // The hook runs with HOME set to home, and the root of a directory outside a repository is under the HOME of the process.
    // This process has its own HOME, so the root is resolved with HOME and USERPROFILE set to home, as the hook sees them.
    const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    let omcRoot: string;
    try {
      omcRoot = await resolveOmcStateRoot(home);
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const file = yieldRecordFile(omcRoot, 'sess-yield', 'agent-yield-1');
    if (file === undefined) throw new Error('the yield record path is not safe');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema: YIELD_RECORD_SCHEMA, session_id: 'sess-yield', agent_id: 'agent-yield-1', declaration: null, terminal: { data: { token: VALUE, note: 'kept' } }, sections: {}, items: {}, schema_failures: 0, schema_overridden: false }));
    const out = postHook({ agentId: 'agent-yield-1' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield' }, { OMC_AGENT_YIELD: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('Structured result of agent agent-yield-1');
    expect(context).toContain('[REDACTED]');
    expect(context).toContain('kept');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('leaves the result as it is while the secrets group is off and the redaction switch is off', () => {
    const out = postHook({ stdout: `secret=${VALUE}`, stderr: '', interrupted: false, isImage: false }, false);
    const specific = (out.hookSpecificOutput ?? {}) as { updatedToolOutput?: unknown };
    expect(specific.updatedToolOutput).toBeUndefined();
  });
});
