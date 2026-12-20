/* global process */
/**
 * Declaration of an Agent call (OMC_AGENT_YIELD=1): the omc-yield, omc-steps and omc-workpool blocks of the prompt, the step that is due,
 * the pending record that the subagent start adopts, and the Agent PreToolUse hook (scripts/pre-tool-enforcer.mjs, run for real).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  adoptPendingDeclaration,
  DECLARATION_MAX_BYTES,
  declarePending,
  parseAgentDeclaration,
  readYieldRecord,
  renderPrompt,
  renderStep,
  STEPS_MAX,
  yieldRecordFile,
} from '../../scripts/lib/agent-yield.mjs';

describe('agent_yield declaration blocks', () => {
  it('returns undefined for a prompt with no block', () => {
    expect(parseAgentDeclaration('Read the repo and report.')).toBeUndefined();
  });

  it('takes the steps out of the prompt, and renders the first step with a "Do ONLY" note and the last with a "MUST cover" note', () => {
    const parsed = parseAgentDeclaration('Audit the repo.\n```omc-steps\n["read the code","write the report"]\n```\n');
    expect(parsed.prompt).toBe('Audit the repo.');
    expect(parsed.declaration).toEqual({ steps: ['read the code', 'write the report'], step: 1 });
    const first = renderStep(parsed.declaration, 1);
    expect(first).toContain('# Step 1 of 2');
    expect(first).toContain('Do ONLY this step');
    expect(first).not.toContain('write the report');
    const last = renderStep(parsed.declaration, 2);
    expect(last).toContain('# Step 2 of 2');
    expect(last).toContain('MUST cover every step');
  });

  it('refuses a steps list out of 2 to 8 steps, and says the limit', () => {
    const nine = JSON.stringify(Array.from({ length: STEPS_MAX + 1 }, (_, i) => `step ${i + 1}`));
    expect(parseAgentDeclaration(`x\n\`\`\`omc-steps\n${nine}\n\`\`\``).refusal).toContain(`the limit is ${STEPS_MAX}`);
    expect(parseAgentDeclaration('x\n```omc-steps\n["only one"]\n```').refusal).toContain('2 to 8');
  });

  it('refuses invalid JSON, an invalid JSON Schema, a repeated block, and a block longer than the limit', () => {
    expect(parseAgentDeclaration('x\n```omc-yield\n{not json\n```').refusal).toContain('not valid JSON');
    expect(parseAgentDeclaration('x\n```omc-yield\n{"type": 5}\n```').refusal).toContain('not a valid JSON Schema');
    expect(parseAgentDeclaration('x\n```omc-workpool\n["a"]\n```\n```omc-workpool\n["b"]\n```').refusal).toContain('Only one');
    const long = `"${'a'.repeat(DECLARATION_MAX_BYTES)}"`;
    expect(parseAgentDeclaration(`x\n\`\`\`omc-workpool\n[${long}]\n\`\`\``).refusal).toContain('longer than');
  });

  it('refuses a declared schema that uses a keyword the check does not support, and names it', () => {
    expect(parseAgentDeclaration('x\n```omc-yield\n{"type": "string", "format": "email"}\n```').refusal).toContain('format');
    expect(parseAgentDeclaration('x\n```omc-yield\n{"$ref": "#/definitions/a"}\n```').refusal).toContain('$ref');
  });

  it('loads and parses in a plain node process from a copy of scripts/lib with no node_modules, as a plugin cache install runs it', () => {
    // A child process, not an import in the test runner: the runner resolves bare packages from the project, which hides a missing dependency.
    const copy = mkdtempSync(join(tmpdir(), 'agent-yield-cache-'));
    try {
      cpSync(join(resolve(process.cwd()), 'scripts', 'lib'), join(copy, 'lib'), { recursive: true });
      const probe = join(copy, 'probe.mjs');
      writeFileSync(probe, "import { parseAgentDeclaration } from './lib/agent-yield.mjs';\nconsole.log(JSON.stringify(parseAgentDeclaration(process.argv[2]).declaration));\n");
      const prompt = 'Check.\n```omc-yield\n{"type": "object", "required": ["files"]}\n```';
      const out = execFileSync(process.execPath, [probe, prompt], { encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual({ schema: { type: 'object', required: ['files'] } });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('refuses a schema together with a workpool, since no terminal result would be checked', () => {
    const refused = parseAgentDeclaration([
      'Check the files.',
      '```omc-yield',
      '{"type": "object", "required": ["files"]}',
      '```',
      '```omc-workpool',
      '["first file", "second file"]',
      '```',
    ].join('\n'));
    expect(refused.declaration).toBeUndefined();
    expect(refused.refusal).toContain('not both');
  });

  it('the prompt of a workpool lists the items, and its last step names the items as the result', () => {
    const parsed = parseAgentDeclaration([
      'Check the files.',
      '```omc-workpool',
      '["first file", "second file"]',
      '```',
    ].join('\n'));
    expect(parsed.declaration).toEqual({ workpool: ['first file', 'second file'] });
    const prompt = renderPrompt(parsed.prompt, parsed.declaration);
    expect(prompt).toContain('Check the files.');
    expect(prompt).toContain('1. first file');
    expect(prompt).toContain('2. second file');
    expect(prompt).not.toContain('```omc-');
    expect(renderStep({ steps: ['a', 'b'], step: 2, workpool: ['x'] }, 2)).toContain('your workpool items');
  });
});

describe('agent_yield pending declaration', () => {
  let home;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-yield-pending-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('gives the declaration to the oldest subagent of the same type, once', () => {
    const root = join(home, '.omc');
    const first = { workpool: ['a'] };
    const second = { workpool: ['b'] };
    declarePending(root, 'sess-p', 'oh-my-claudecode:verifier', first);
    declarePending(root, 'sess-p', 'verifier', second);

    expect(adoptPendingDeclaration(root, 'sess-p', 'ag-1', 'verifier')).toBe(true);
    expect(readYieldRecord(yieldRecordFile(root, 'sess-p', 'ag-1')).declaration).toEqual(first);
    expect(adoptPendingDeclaration(root, 'sess-p', 'ag-2', 'oh-my-claudecode:verifier')).toBe(true);
    expect(readYieldRecord(yieldRecordFile(root, 'sess-p', 'ag-2')).declaration).toEqual(second);
    expect(adoptPendingDeclaration(root, 'sess-p', 'ag-3', 'verifier')).toBe(false);
    expect(readdirSync(join(root, 'state', 'sessions', 'sess-p', 'agent-declarations')).filter((n) => n.endsWith('.json'))).toEqual([]);
  });

  it('does not give a declaration to a subagent of another type, or to a session it was not made for', () => {
    const root = join(home, '.omc');
    declarePending(root, 'sess-q', 'explore', { workpool: ['x'] });
    expect(adoptPendingDeclaration(root, 'sess-q', 'ag-4', 'verifier')).toBe(false);
    expect(adoptPendingDeclaration(root, 'sess-other', 'ag-4', 'explore')).toBe(false);
    expect(existsSync(yieldRecordFile(root, 'sess-q', 'ag-4'))).toBe(false);
  });
});

describe('agent_yield declaration hook (Agent PreToolUse)', () => {
  const SCRIPT = join(resolve(process.cwd()), 'scripts', 'pre-tool-enforcer.mjs');
  const SESSION = 'sess-agent-declaration-hook';
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-declaration-hook-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function callAgent(prompt, env = {}) {
    const payload = {
      session_id: SESSION,
      cwd: home,
      transcript_path: join(home, 'transcript.jsonl'),
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { subagent_type: 'verifier', description: 'verify', prompt },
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

  const pendingDir = () => join(home, '.omc', 'state', 'sessions', SESSION, 'agent-declarations');

  it('gives the subagent only its first step, and keeps the declaration pending for its start', () => {
    const out = callAgent('Audit it.\n```omc-steps\n["read the code","write the report","check it"]\n```');
    const updated = out.hookSpecificOutput.updatedInput.prompt;
    expect(updated).toContain('# Step 1 of 3');
    expect(updated).toContain('read the code');
    expect(updated).not.toContain('write the report');
    expect(updated).not.toContain('```omc-steps');
    expect(readdirSync(pendingDir()).filter((n) => n.endsWith('.json'))).toHaveLength(1);
  });

  it('refuses an Agent call with nine steps, and records nothing for it', () => {
    const nine = JSON.stringify(Array.from({ length: 9 }, (_, i) => `step ${i + 1}`));
    const out = callAgent(`x\n\`\`\`omc-steps\n${nine}\n\`\`\``);
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(`the limit is ${STEPS_MAX}`);
    expect(existsSync(pendingDir())).toBe(false);
  });

  it('leaves the blocks in the prompt with the switch off', () => {
    const out = callAgent('Audit it.\n```omc-steps\n["a step","b step"]\n```', { OMC_AGENT_YIELD: '' });
    expect(out.hookSpecificOutput?.updatedInput?.prompt).toBeUndefined();
    expect(existsSync(pendingDir())).toBe(false);
  });
});
