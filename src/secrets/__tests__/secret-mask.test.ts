import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { SECRET_MASK, maskSecretLiterals, secretLiteralParts, secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { maskStoredSecretsJson } from '../../../scripts/lib/secret-literals.mjs';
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
    expect(secretMaskLiterals([quoted])).toContain('pa\\"ss-value');
  });

  it('replaces in one pass, so a short literal inside an inserted mask does not corrupt it', () => {
    expect(maskSecretLiterals('REDA CTED', ['REDA', 'CTED'])).toBe('[REDACTED] [REDACTED]');
  });

  it('masks the union of a stored value and a credential pattern on the original text', async () => {
    const { maskStoredSecretsWith } = await import('../../../scripts/lib/secret-literals.mjs');
    const { maskHighConfidenceSecrets } = await import('../../../scripts/lib/jev-mask.mjs');
    expect(maskStoredSecretsWith('curl --password=private-alphabetic-value', ['pass'], maskHighConfidenceSecrets)).toBe('curl --[REDACTED]word=***');
  });

  it('labels a stored value that covers a whole credential span with its own replacement', async () => {
    const { maskStoredSecretsWith } = await import('../../../scripts/lib/secret-literals.mjs');
    const { maskHighConfidenceSecrets } = await import('../../../scripts/lib/jev-mask.mjs');
    const address = 'postgres://app:pa55word@db.example.test/main';
    expect(maskStoredSecretsWith(`connect ${address} ok`, [address], maskHighConfidenceSecrets)).toBe('connect [REDACTED] ok');
  });

  it('widens a stored part that overlaps the password to the marker and leaves no part of the password', async () => {
    const { maskStoredSecretsWith } = await import('../../../scripts/lib/secret-literals.mjs');
    const { maskHighConfidenceSecrets } = await import('../../../scripts/lib/jev-mask.mjs');
    const out = maskStoredSecretsWith('connect postgres://app:pa55word@db.example.test/main ok', ['app:pa55'], maskHighConfidenceSecrets);
    expect(out).toBe('connect postgres://***@db.example.test/main ok');
    expect(out).not.toContain('pa55');
    expect(out).not.toContain('word');
  });

  it('takes the longest literal at a position, whatever the order of the list', () => {
    expect(maskSecretLiterals('x SECRETLONG y', ['SECRET', 'SECRETLONG'])).toBe('x [REDACTED] y');
  });

  it('skips a value shorter than four characters, which would mask ordinary text', () => {
    const short = { name: 'S_KEY', kind: 'env', value: 'abc', allowedHosts: [], updatedAt: '' };
    expect(secretMaskLiterals([short])).toEqual([]);
  });

  it('coalesces overlapping and adjacent literal matches into one span per covered run', () => {
    expect(secretLiteralParts('aaaaaa', ['aa'])).toEqual([[0, 6, SECRET_MASK]]);
    expect(secretLiteralParts('x abcabc y', ['abc'])).toEqual([[2, 8, SECRET_MASK]]);
    expect(secretLiteralParts('abcd', ['abc', 'bcd'])).toEqual([[0, 4, SECRET_MASK]]);
  });

  it('returns one span for a long self-overlapping literal instead of one part per position', () => {
    const text = 'a'.repeat(50_000);
    expect(secretLiteralParts(text, ['a'.repeat(1000)])).toEqual([[0, text.length, SECRET_MASK]]);
  });

  it('keeps the longest-literal-at-a-position one-pass replacement of a self-overlapping literal', () => {
    expect(maskSecretLiterals('aaaa', ['aa'])).toBe('[REDACTED][REDACTED]');
    expect(maskSecretLiterals('abcabc', ['abc'])).toBe('[REDACTED][REDACTED]');
    expect(maskSecretLiterals('ababa', ['aba', 'ba'])).toBe('[REDACTED][REDACTED]');
  });

  it('builds the automaton once per function: a second call with the same array does not read the array again', () => {
    // Each function gets its own array; a read through the iterator is counted, and a cached automaton reads nothing.
    const counted = (values: string[]) => {
      const base = [...values];
      let reads = 0;
      const literals = Object.assign(base, {
        [Symbol.iterator]: () => {
          reads++;
          return Array.prototype.values.call(base);
        },
      });
      return { literals, reads: () => reads };
    };

    const masked = counted(['sk-count-value']);
    expect(maskSecretLiterals('a sk-count-value b', masked.literals)).toBe('a [REDACTED] b');
    const afterFirstMask = masked.reads();
    expect(afterFirstMask).toBeGreaterThan(0);
    expect(maskSecretLiterals('c sk-count-value d', masked.literals)).toBe('c [REDACTED] d');
    expect(masked.reads()).toBe(afterFirstMask);

    const parts = counted(['sk-count-value']);
    expect(secretLiteralParts('a sk-count-value b', parts.literals)).toEqual([[2, 16, SECRET_MASK]]);
    const afterFirstParts = parts.reads();
    expect(afterFirstParts).toBeGreaterThan(0);
    expect(secretLiteralParts('c sk-count-value d', parts.literals)).toEqual([[2, 16, SECRET_MASK]]);
    expect(parts.reads()).toBe(afterFirstParts);
  });

  it('gives the same spans for the same literal content in two different arrays', () => {
    const text = 'x abcabc y abcd';
    expect(secretLiteralParts(text, ['abc', 'bcd'])).toEqual([[2, 8, SECRET_MASK], [11, 15, SECRET_MASK]]);
    expect(secretLiteralParts(text, ['abc', 'bcd'])).toEqual(secretLiteralParts(text, ['abc', 'bcd']));
    expect(secretLiteralParts(text, ['zzzz'])).toEqual([]);
  });
});

// Writes the record of a structured agent result, where the PostToolUse hook reads it.
async function writeYieldRecord(sessionId: string, agentId: string, data: unknown): Promise<void> {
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
  const file = yieldRecordFile(omcRoot, sessionId, agentId);
  if (file === undefined) throw new Error('the yield record path is not safe');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ schema: YIELD_RECORD_SCHEMA, session_id: sessionId, agent_id: agentId, declaration: null, terminal: { data }, sections: {}, items: {}, schema_failures: 0, schema_overridden: false }));
}

// Every file under a directory, at any depth.
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]));
}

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
        OMC_REDACT_TOOL_OUTPUT: '0',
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

  it('replaces the stored value in stdout while OMC_REDACT_TOOL_OUTPUT is empty', () => {
    const out = postHook({ stdout: `secret=${VALUE}`, stderr: '', interrupted: false, isImage: false }, true, {}, { OMC_REDACT_TOOL_OUTPUT: '' });
    const replaced = (out.hookSpecificOutput as { updatedToolOutput: { stdout: string } }).updatedToolOutput;
    expect(replaced.stdout).toBe('secret=[REDACTED]');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a value before the summary of a TaskOutput is cut, so no part of it reaches the model', () => {
    const out = postHook(`${'a'.repeat(330)}${VALUE}${'b'.repeat(20)}`, true, { tool_name: 'TaskOutput', tool_input: { task_id: 't1' } });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('[REDACTED]');
    expect(context).not.toContain('sk-mask-va');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a value with a quote in an object response, where the hook reads the JSON form of the value', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'QUOTE_KEY', kind: 'env', value: 'pa"ss-value', allowedHosts: [] });
    const out = postHook({ stdout: 'pa"ss-value', stderr: '', interrupted: false }, true, { tool_name: 'TaskOutput', tool_input: { task_id: 't2' } });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('[REDACTED]');
    expect(JSON.stringify(out)).not.toContain('ss-value');
  });

  it('masks the union of a stored literal and a credential pattern in the structured result when redaction is on', async () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'PASS_KEY', kind: 'env', value: 'pass', allowedHosts: [] });
    await writeYieldRecord('sess-yield-union', 'agent-yield-union', { note: 'curl --password=private-alphabetic-value' });
    const out = postHook({ agentId: 'agent-yield-union' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-union' }, { OMC_AGENT_YIELD: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).not.toContain('private-alphabetic-value');
  });

  it('masks a stored value with a quote in a nested JSON string in the structured result when redaction is on', async () => {
    const nested = 'violet"harbor lantern';
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'NESTED_KEY', kind: 'env', value: nested, allowedHosts: [] });
    await writeYieldRecord('sess-yield-nested', 'agent-yield-nested', { a: JSON.stringify({ b: `see ${nested} end` }) });
    const out = postHook({ agentId: 'agent-yield-nested' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-nested' }, { OMC_AGENT_YIELD: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('Structured result of agent agent-yield-nested');
    for (const fragment of ['violet', 'harbor', 'lantern']) expect(context).not.toContain(fragment);
  });

  it('masks a stored value with a quote in a nested JSON object response in the TaskOutput summary when redaction is on', () => {
    const nested = 'violet"harbor lantern';
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'NESTED_RESPONSE_KEY', kind: 'env', value: nested, allowedHosts: [] });
    const out = postHook({ stdout: JSON.stringify({ b: `see ${nested} end` }), stderr: '', interrupted: false }, true, { tool_name: 'TaskOutput', tool_input: { task_id: 't-nested' } }, { OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    for (const fragment of ['violet', 'harbor', 'lantern']) expect(context).not.toContain(fragment);
  });

  it('masks a credential named by a JSON key/value field in the structured result when redaction is on', async () => {
    await writeYieldRecord('sess-yield-field', 'agent-yield-field', { authorization: 'Basic ZmFrZS1iYXNpYy12YWx1ZQ==' });
    const out = postHook({ agentId: 'agent-yield-field' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-field' }, { OMC_AGENT_YIELD: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).not.toContain('ZmFrZS1iYXNpYy12YWx1ZQ');
  });

  it('leaves no fragment when a stored literal shares a credential field with a credential pattern', async () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'AUTH_SCHEME_KEY', kind: 'env', value: 'Basic', allowedHosts: [] });
    await writeYieldRecord('sess-yield-auth-fragment', 'agent-yield-auth-fragment', { authorization: 'Basic ZmFrZS1iYXNpYy12YWx1ZQ==' });
    const out = postHook({ agentId: 'agent-yield-auth-fragment' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-auth-fragment' }, { OMC_AGENT_YIELD: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).not.toContain('ZmFrZS1iYXNpYy12YWx1ZQ');
  });

  it('masks a stored literal inside a credential field name in a TaskOutput summary when redaction is on', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'PASS_KEY', kind: 'env', value: 'pass', allowedHosts: [] });
    const out = postHook('curl --password=private-alphabetic-value', true, { tool_name: 'TaskOutput', tool_input: { task_id: 't-union' } }, { OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).not.toContain('private-alphabetic-value');
  });

  it('masks a stored value in the structured result of an agent, and keeps the rest of the result', async () => {
    await writeYieldRecord('sess-yield', 'agent-yield-1', { token: VALUE, note: 'kept' });
    const out = postHook({ agentId: 'agent-yield-1' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield' }, { OMC_AGENT_YIELD: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('Structured result of agent agent-yield-1');
    expect(context).toContain('[REDACTED]');
    expect(context).toContain('kept');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a value that the 4 KB cut of the structured result would split, before the cut', async () => {
    // The JSON text is {"token":"<4080 a>sk-mask-value/+=42"}: the value starts at byte 4090, so the 4096-byte cut would keep
    // its first six bytes unless the value is masked first.
    await writeYieldRecord('sess-yield-cut', 'agent-yield-cut', { token: `${'a'.repeat(4080)}${VALUE}` });
    const out = postHook({ agentId: 'agent-yield-cut' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-cut' }, { OMC_AGENT_YIELD: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('Structured result of agent agent-yield-cut');
    expect(context).not.toContain('sk-mas');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a stored value that is a bare number in the structured result when redaction is on, and keeps the header and the next field', async () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'PIN_KEY', kind: 'env', value: '83920174', allowedHosts: [] });
    await writeYieldRecord('sess-yield-pin', 'agent-yield-pin', { pin: 83920174, note: 'kept' });
    const out = postHook({ agentId: 'agent-yield-pin' }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' }, session_id: 'sess-yield-pin' }, { OMC_AGENT_YIELD: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('Structured result of agent agent-yield-pin');
    expect(context).toContain('kept');
    expect(context).not.toContain('83920174');
  });

  it('masks a stored value with a quote in the middle of it whole in a JSON string', () => {
    const out = maskStoredSecretsJson({ a: 'x pa"ss-value y' }, ['pa"ss-value']);
    expect(out).not.toContain('ss-value');
    expect(out).not.toContain('pa');
  });

  it('masks a stored value in the text of a task, and keeps the status of the task', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'IN_PROGRESS_KEY', kind: 'env', value: 'in_progress', allowedHosts: [] });
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items: [{ content: 'deploy in_progress', status: 'in_progress', taskId: 'T-7' }] } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: join(home, 'task-list') });
    expect(JSON.stringify(out)).toContain('In progress: 1. deploy [REDACTED]');
    expect(JSON.stringify(out)).not.toContain('deploy in_progress');
  });

  it('masks a stored value in the items sent as a JSON string, and the list and event files keep no value of it', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'LIST_JSON_KEY', kind: 'env', value: 'json-list-secret', allowedHosts: [] });
    const logDir = join(home, 'task-list');
    const items = JSON.stringify([{ content: 'deploy json-list-secret', status: 'pending' }]);
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir });
    expect(JSON.stringify(out)).toContain('deploy [REDACTED]');
    expect(JSON.stringify(out)).not.toContain('json-list-secret');
    const stored = filesUnder(logDir).map((file) => readFileSync(file, 'utf8')).join('\n');
    expect(stored).toContain('deploy [REDACTED]');
    expect(stored).not.toContain('json-list-secret');
  });

  it('masks a stored value in an items JSON string that is not a list, as text', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'OBJECT_LIST_KEY', kind: 'env', value: 'object-list-secret', allowedHosts: [] });
    const logDir = join(home, 'task-list');
    const items = JSON.stringify({ a: 'deploy object-list-secret' });
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir });
    expect(JSON.stringify(out)).not.toContain('object-list-secret');
    const stored = filesUnder(logDir).map((file) => readFileSync(file, 'utf8')).join('\n');
    expect(stored).toContain('deploy [REDACTED]');
    expect(stored).not.toContain('object-list-secret');
  });

  it('masks a stored value in the text elements of an items JSON array', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'ARRAY_LIST_KEY', kind: 'env', value: 'array-list-secret', allowedHosts: [] });
    const logDir = join(home, 'task-list');
    const items = JSON.stringify(['deploy array-list-secret']);
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir });
    expect(JSON.stringify(out)).not.toContain('array-list-secret');
    const stored = filesUnder(logDir).map((file) => readFileSync(file, 'utf8')).join('\n');
    expect(stored).toContain('deploy [REDACTED]');
    expect(stored).not.toContain('array-list-secret');
  });

  it('masks a stored value with a quote in an items JSON string that holds the list encoded twice', () => {
    store.setSecret(join(home, 'omc', 'secrets'), { name: 'DOUBLE_LIST_KEY', kind: 'env', value: 'pa"ss-value', allowedHosts: [] });
    const logDir = join(home, 'task-list');
    const items = JSON.stringify(JSON.stringify([{ content: 'deploy pa"ss-value', status: 'pending' }]));
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir });
    expect(JSON.stringify(out)).not.toContain('ss-value');
    const stored = filesUnder(logDir).map((file) => readFileSync(file, 'utf8')).join('\n');
    expect(stored).toContain('deploy [REDACTED]');
    expect(stored).not.toContain('ss-value');
  });

  it('masks a stored value in the reply of the task list tool, which the model reads in place of its output', () => {
    const out = postHook({ ok: true }, true, { tool_name: 'mcp__t__task_list', tool_input: { items: [{ content: `deploy with ${VALUE}`, status: 'pending' }] } }, { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: join(home, 'task-list') });
    expect(JSON.stringify(out)).toContain('[REDACTED]');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('masks a stored value in a NEED question before the question is cut to the reminder size', () => {
    // The reminder keeps 240 bytes of the question: the value starts at byte 230, so a cut before masking would keep its first bytes.
    const question = `${'x'.repeat(230)}${VALUE}`;
    const out = postHook({ agentId: 'agent-need-1', content: [{ type: 'text', text: `NEED: ${question} | yes | no` }] }, true, { tool_name: 'Agent', tool_input: { prompt: 'work' } }, { OMC_SUBAGENT_QUESTIONS: '1' });
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('needs a decision');
    expect(context).not.toContain('sk-mask');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('says in the output when the secret store cannot be read, and so that nothing is masked', () => {
    writeFileSync(join(home, 'omc', 'secrets', 'store.json'), 'not json');
    const out = postHook({ stdout: 'plain output' }, true);
    const context = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain('[SECRETS] the secret store cannot be read: stored values are not masked in this output');
  });

  it('leaves the result as it is while the secrets group is off and the redaction switch is off', () => {
    const out = postHook({ stdout: `secret=${VALUE}`, stderr: '', interrupted: false, isImage: false }, false);
    const specific = (out.hookSpecificOutput ?? {}) as { updatedToolOutput?: unknown };
    expect(specific.updatedToolOutput).toBeUndefined();
  });
});
