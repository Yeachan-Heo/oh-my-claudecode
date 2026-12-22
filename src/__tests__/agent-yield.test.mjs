/* global process, Buffer */
/**
 * Opt-in structured result (OMC_AGENT_YIELD=1): the rules of agent_yield in scripts/lib/agent-yield.mjs (pure), and the PreToolUse
 * hook that checks each call against the declaration of its agent and records it (scripts/pre-tool-enforcer.mjs, run for real).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  applyYield,
  recordYield,
  remainingKeys,
  SCHEMA_RETRY_LIMIT,
  SCHEMA_REASON_MAX_BYTES,
  structuredOf,
} from '../../scripts/lib/agent-yield.mjs';
import { classifyYield } from '../../scripts/lib/agent-yield-shape.mjs';

const EMPTY = {
  schema: 'omc.agent_yield.v1',
  session_id: 's',
  agent_id: 'a',
  declaration: null,
  terminal: null,
  sections: {},
  items: {},
  schema_failures: 0,
  schema_overridden: false,
};
const withDeclaration = (declaration) => ({ ...EMPTY, declaration });

describe('agent_yield shape', () => {
  it('classifies each call kind and refuses the shapes that mix them', () => {
    expect(classifyYield({ data: 1 })).toEqual({ ok: true, kind: 'terminal', failed: false });
    expect(classifyYield({ error: 'x' })).toEqual({ ok: true, kind: 'terminal', failed: true });
    expect(classifyYield({ type: ['summary'], data: 1 })).toMatchObject({ ok: true, kind: 'section', names: ['summary'] });
    expect(classifyYield({ type: 'result' })).toEqual({ ok: true, kind: 'result', failed: false });
    expect(classifyYield({ key: 2, error: 'x' })).toEqual({ ok: true, kind: 'item', failed: true, key: 2 });
    expect(classifyYield({ data: 1, error: 'x' }).ok).toBe(false);
    expect(classifyYield({}).ok).toBe(false);
    expect(classifyYield({ type: 'result', data: 1 }).ok).toBe(false);
    expect(classifyYield({ key: 0, data: 1 }).ok).toBe(false);
    expect(classifyYield({ key: 1, type: 'x', data: 1 }).ok).toBe(false);
    expect(classifyYield({ type: 'summary', error: 'x' }).ok).toBe(false);
  });
});

describe('agent_yield rules', () => {
  it('refuses data and error together, with the wording of the conflict refusal', () => {
    const outcome = applyYield(EMPTY, { data: { a: 1 }, error: 'x' });
    expect(outcome.refusal).toContain('cannot contain both data and error');
    expect(outcome.record).toEqual(EMPTY);
  });

  it('accumulates sections, finalizes them with the result type, and refuses a result with no section', () => {
    expect(applyYield(EMPTY, { type: 'result' }).refusal).toContain('no section was sent');
    const sectioned = applyYield(EMPTY, { type: ['summary'], data: 's' }).record;
    const finalized = applyYield(sectioned, { type: 'result' }).record;
    expect(structuredOf(finalized)).toEqual({ data: { summary: 's' }, schema_overridden: false });
  });

  it('a section after a terminal result replaces that result', () => {
    const terminal = applyYield(EMPTY, { data: { old: true } }).record;
    const next = applyYield(terminal, { type: 'summary', data: 'new' }).record;
    expect(next.terminal).toBeNull();
    expect(structuredOf(next)).toEqual({ sections: { summary: 'new' }, schema_overridden: false });
  });

  it('checks the terminal data against the declared schema and names the missing field', () => {
    const record = withDeclaration({ schema: { type: 'object', required: ['files'] } });
    const refused = applyYield(record, { data: {} });
    expect(refused.refusal).toContain('files');
    expect(refused.record.schema_failures).toBe(1);

    const accepted = applyYield(refused.record, { data: { files: ['a'] } });
    expect(accepted.refusal).toBeUndefined();
    expect(structuredOf(accepted.record).data).toEqual({ files: ['a'] });
  });

  it('enforces the supported schema keywords: types, enum, const, nested properties, items and bounds', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { enum: ['ok', 'failed'] },
        code: { const: 0 },
        count: { type: 'integer', minimum: 0, maximum: 10 },
        tags: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 2 },
        owner: { type: ['object', 'null'], required: ['name'], properties: { name: { type: 'string' } } },
      },
      required: ['status'],
    };
    const valid = { status: 'ok', code: 0, count: 3, tags: ['a'], owner: null };
    expect(applyYield(withDeclaration({ schema }), { data: valid }).refusal).toBeUndefined();

    const cases = [
      [{ ...valid, status: 'maybe' }, '/status must be equal to one of the allowed values'],
      [{ ...valid, code: 1 }, '/code must be equal to the constant'],
      [{ ...valid, count: 2.5 }, '/count must be integer'],
      [{ ...valid, count: 11 }, '/count must be <= 10'],
      [{ ...valid, tags: [] }, '/tags must NOT have fewer than 1 items'],
      [{ ...valid, tags: ['a', 'b', 'c'] }, '/tags must NOT have more than 2 items'],
      [{ ...valid, tags: [''] }, '/tags/0 must NOT have fewer than 1 characters'],
      [{ ...valid, owner: { name: 4 } }, '/owner/name must be string'],
      [{ ...valid, extra: true }, '/ must NOT have additional properties'],
      [{ code: 0 }, "/ must have required property 'status'"],
    ];
    for (const [data, message] of cases) {
      const refused = applyYield(withDeclaration({ schema }), { data }).refusal;
      expect(refused, JSON.stringify(data)).toContain(message);
    }
  });

  it('checks a result against a schema that uses JSON Pointer escapes in property names', () => {
    const schema = { type: 'object', properties: { 'a/b': { type: 'string' }, 'c~d': { type: 'number' } } };
    expect(applyYield(withDeclaration({ schema }), { data: { 'a/b': 'x', 'c~d': 1 } }).refusal).toBeUndefined();
    expect(applyYield(withDeclaration({ schema }), { data: { 'a/b': 1 } }).refusal).toContain('/a~1b must be string');
  });

  it('keeps the schema paths in a refusal to the byte limit and says how many retries remain', () => {
    const required = Array.from({ length: 200 }, (_, i) => `field_number_${i}`);
    const record = withDeclaration({ schema: { type: 'object', required } });
    const refused = applyYield(record, { data: {} }).refusal;
    const paths = refused.slice(refused.indexOf('schema: ') + 'schema: '.length, refused.indexOf('. Call agent_yield'));
    expect(Buffer.byteLength(paths, 'utf8')).toBeLessThanOrEqual(SCHEMA_REASON_MAX_BYTES);
    expect(refused).toContain('2 retry attempt(s) remain');
  });

  it('after the retry limit the next result is recorded with schema_overridden and the schema note', () => {
    let record = withDeclaration({ schema: { type: 'object', required: ['files'] } });
    const refusals = [];
    for (let attempt = 0; attempt < SCHEMA_RETRY_LIMIT; attempt += 1) {
      const outcome = applyYield(record, { data: {} });
      refusals.push(outcome.refusal);
      record = outcome.record;
    }
    expect(refusals[1]).toContain('1 retry attempt(s) remain');
    expect(refusals[2]).toContain('this is the final retry');
    expect(record.schema_failures).toBe(SCHEMA_RETRY_LIMIT);

    const overridden = applyYield(record, { data: {} });
    expect(overridden.refusal).toBeUndefined();
    expect(overridden.note).toContain('schema constraint is dropped');
    expect(structuredOf(overridden.record)).toMatchObject({ data: {}, schema_overridden: true });
  });

  it('accepts a schema-valid result without the override even after refusals', () => {
    let record = withDeclaration({ schema: { type: 'object', required: ['files'] } });
    record = applyYield(record, { data: {} }).record;
    const valid = applyYield(record, { data: { files: [] } });
    expect(valid.refusal).toBeUndefined();
    expect(structuredOf(valid.record).schema_overridden).toBe(false);
  });

  it('a workpool takes one item per call by its key, lists the keys that remain, and ends with the last one', () => {
    const record = withDeclaration({ workpool: ['first', 'second'] });
    const one = applyYield(record, { key: 1, data: 'x' });
    expect(one.note).toBe('Remaining workpool keys: 2.');
    expect(remainingKeys(one.record)).toEqual([2]);

    const two = applyYield(one.record, { key: 2, error: 'blocked' });
    expect(two.note).toBe('Workpool complete: every item is submitted.');
    expect(structuredOf(two.record).workpool).toEqual({
      1: { failed: false, data: 'x' },
      2: { failed: true, error: 'blocked' },
    });
  });

  it('refuses a workpool item out of range or submitted twice, a terminal result in a workpool, and items without one', () => {
    const record = withDeclaration({ workpool: ['first', 'second'] });
    expect(applyYield(record, { key: 3, data: 1 }).refusal).toContain('out of range');
    const one = applyYield(record, { key: 1, data: 'x' }).record;
    expect(applyYield(one, { key: 1, data: 'again' }).refusal).toContain('already submitted');
    expect(applyYield(record, { data: 1 }).refusal).toContain('submits a workpool');
    expect(applyYield(EMPTY, { key: 1, data: 1 }).refusal).toContain('no workpool is declared');
  });
});

describe('agent_yield hook (PreToolUse)', () => {
  const SCRIPT = join(resolve(process.cwd()), 'scripts', 'pre-tool-enforcer.mjs');
  const SESSION = 'sess-agent-yield-hook';
  const AGENT = 'ag-yield-1';
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-yield-hook-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const recordFile = () => join(home, '.omc', 'state', 'sessions', SESSION, 'agent-yields', `${AGENT}.json`);

  function seed(declaration) {
    mkdirSync(dirname(recordFile()), { recursive: true });
    writeFileSync(recordFile(), JSON.stringify({ ...EMPTY, session_id: SESSION, agent_id: AGENT, declaration }));
  }

  function call(toolInput, { agent = AGENT, env = {}, tool = 'mcp__t__agent_yield' } = {}) {
    const payload = {
      session_id: SESSION,
      cwd: home,
      transcript_path: join(home, 'transcript.jsonl'),
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_input: toolInput,
      ...(agent ? { agent_id: agent, agent_type: 'oh-my-claudecode:verifier' } : {}),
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
        OMC_JEV_POOL: '',
        OMC_AGENT_YIELD: '1',
        ...env,
      },
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return JSON.parse(stdout.trim());
  }

  it('refuses data and error together and records nothing for it', () => {
    const out = call({ data: { a: 1 }, error: 'x' });
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('cannot contain both data and error');
  });

  it('checks the terminal data against the declared schema and records the accepted value', () => {
    seed({ schema: { type: 'object', required: ['files'] } });
    const refused = call({ data: {} });
    expect(refused.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain('files');

    const accepted = call({ data: { files: ['a'] } });
    expect(accepted.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(JSON.parse(readFileSync(recordFile(), 'utf8')).terminal).toEqual({ failed: false, data: { files: ['a'] } });
  });

  it('answers a workpool item with the keys that remain', () => {
    seed({ workpool: ['first', 'second'] });
    const first = call({ key: 1, data: 'x' });
    expect(first.hookSpecificOutput.additionalContext).toBe('Remaining workpool keys: 2.');
    const second = call({ key: 2, data: 'y' });
    expect(second.hookSpecificOutput.additionalContext).toBe('Workpool complete: every item is submitted.');
  });

  it('does not record or allow an agent_yield tool of another MCP server', () => {
    seed({ schema: { type: 'object' } });
    const foreign = call({ data: { a: 1 } }, { tool: 'mcp__foo__agent_yield' });

    expect(foreign.hookSpecificOutput?.permissionDecisionReason).not.toBe('agent_yield recorded');
    expect(JSON.parse(readFileSync(recordFile(), 'utf8')).terminal).toBeNull();
  });

  it('checks and records the agent_yield tool under the plugin prefix, as Claude Code names it', () => {
    const plugin = 'mcp__plugin_oh-my-claudecode_t__agent_yield';
    seed({ schema: { type: 'object', required: ['files'] } });
    const refused = call({ data: {} }, { tool: plugin });
    expect(refused.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain('files');

    const accepted = call({ data: { files: ['a'] } }, { tool: plugin });
    expect(accepted.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(JSON.parse(readFileSync(recordFile(), 'utf8')).terminal).toEqual({ failed: false, data: { files: ['a'] } });
  });

  it('does not record or allow a plugin-prefixed agent_yield of another plugin or another server of this plugin', () => {
    seed({ schema: { type: 'object' } });
    for (const foreign of ['mcp__plugin_other-plugin_t__agent_yield', 'mcp__plugin_oh-my-claudecode_foo__agent_yield']) {
      const out = call({ data: { a: 1 } }, { tool: foreign });
      expect(out.hookSpecificOutput?.permissionDecisionReason).not.toBe('agent_yield recorded');
    }
    expect(JSON.parse(readFileSync(recordFile(), 'utf8')).terminal).toBeNull();
  });

  it('the PreToolUse matcher that runs the enforcer covers the plugin-prefixed name', () => {
    // The plugin names its tools mcp__plugin_<plugin>_<server>__<tool> (the tools lists of agents/*.md use mcp__plugin_oh-my-claudecode_t__*).
    const plugin = 'mcp__plugin_oh-my-claudecode_t__agent_yield';
    const preToolUse = JSON.parse(readFileSync(join(resolve(process.cwd()), 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse;
    const group = preToolUse.find((g) => g.hooks.some((h) => h.args?.some((a) => a.endsWith('pre-tool-enforcer.mjs'))));
    expect(group).toBeDefined();
    expect(group.matcher === '*' || group.matcher.split('|').includes(plugin)).toBe(true);
  });

  it('refuses a yielded value over the size limit and stores nothing for it', () => {
    const outcome = recordYield(join(home, '.omc'), SESSION, AGENT, { data: 'x'.repeat(300 * 1024) });

    expect(outcome?.refusal).toContain('larger than');
    expect(existsSync(recordFile())).toBe(false);
  });

  it('records nothing for a call with no agent id (the main session), and nothing with the switch off', () => {
    const main = call({ data: 1 }, { agent: '' });
    expect(main.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(existsSync(recordFile())).toBe(false);

    const off = call({ data: { a: 1 }, error: 'x' }, { env: { OMC_AGENT_YIELD: '' } });
    expect(off.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(existsSync(recordFile())).toBe(false);
  });
});
