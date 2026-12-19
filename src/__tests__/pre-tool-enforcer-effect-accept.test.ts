/**
 * Effect acceptance guard of scripts/pre-tool-enforcer.mjs (OMC_EFFECT_ACCEPT=1). A protected call is refused with a
 * pointer to effect_commit, and the model cannot edit the rules file. Every hook run gets its own temporary home.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEffectAcceptRules } from '../../scripts/lib/effect-accept.mjs';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

const RULES = [
  { tool: 'Bash', match: 'gh release create', effect_kind: 'release' },
  { tool: 'mcp__github__merge_pull_request', match: '*', effect_kind: 'merge' },
];

let tmp = '';
let homeDir = '';
let projectDir = '';
let rulesPath = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'effect-accept-hook-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  // Outside a git repository the state root is $HOME/.omc (see scripts/lib/state-root.mjs).
  rulesPath = join(homeDir, '.omc', 'effect-accept.json');
  for (const dir of [join(homeDir, '.claude'), join(homeDir, '.omc'), projectDir]) {
    mkdirSync(dir, { recursive: true });
  }
});

beforeEach(() => {
  writeFileSync(rulesPath, JSON.stringify(RULES));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(switchOn: boolean): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
  };
  if (switchOn) env.OMC_EFFECT_ACCEPT = '1';
  return env;
}

function runCall(toolName: string, toolInput: Record<string, unknown>, switchOn = true) {
  const input = JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: projectDir, session_id: 's1' });
  return spawnSync(process.execPath, [SCRIPT_PATH], { input, env: hookEnv(switchOn), encoding: 'utf8', timeout: 60000, windowsHide: true });
}

function reasonOf(result: ReturnType<typeof runCall>): string | undefined {
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout.trim());
  return output?.hookSpecificOutput?.permissionDecision === 'deny'
    ? output.hookSpecificOutput.permissionDecisionReason
    : undefined;
}

describe('effect acceptance guard', () => {
  it('denies a protected Bash call and points to effect_commit with the effect kind', () => {
    const reason = reasonOf(runCall('Bash', { command: 'gh release create v1' }));
    expect(reason).toBeDefined();
    expect(reason).toContain('effect_commit');
    expect(reason).toContain('"release"');
  });

  it('allows a Bash call that matches no rule', () => {
    expect(reasonOf(runCall('Bash', { command: 'ls -la' }))).toBeUndefined();
  });

  it('denies an MCP call whose rule matches any input', () => {
    const reason = reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }));
    expect(reason).toContain('effect_commit');
    expect(reason).toContain('"merge"');
  });

  it('leaves the protected calls alone while OMC_EFFECT_ACCEPT is off', () => {
    expect(reasonOf(runCall('Bash', { command: 'gh release create v1' }, false))).toBeUndefined();
  });

  it('denies writes to the rules file through Write, Edit and Bash, and allows other files', () => {
    expect(reasonOf(runCall('Write', { file_path: join(projectDir, '.omc', 'effect-accept.json'), content: '[]' }))).toContain(
      'rules file',
    );
    expect(reasonOf(runCall('Edit', { file_path: rulesPath, old_string: 'a', new_string: 'b' }))).toContain('rules file');
    expect(reasonOf(runCall('Bash', { command: `echo '[]' > ${rulesPath}` }))).toContain('rules file');
    expect(reasonOf(runCall('Write', { file_path: join(projectDir, 'notes.md'), content: 'x' }))).toBeUndefined();
  });

  it('refuses Bash and MCP calls while the rules file is invalid', () => {
    writeFileSync(rulesPath, '{not json');
    expect(reasonOf(runCall('Bash', { command: 'ls -la' }))).toContain('rules file is invalid');
    expect(reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }))).toContain('rules file is invalid');
    expect(reasonOf(runCall('Read', { file_path: join(projectDir, 'notes.md') }))).toBeUndefined();
  });

  it('refuses Bash and MCP calls while a rule is structurally invalid, naming the rule', () => {
    // A misspelt field must not load with its strictness silently ignored.
    writeFileSync(rulesPath, JSON.stringify([{ tool: 'Bash', match: 'x', effect_kind: 'release', requires: 'strict' }]));
    expect(reasonOf(runCall('Bash', { command: 'ls -la' }))).toContain('rule 0: unknown field requires');
    expect(reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }))).toContain('rule 0: unknown field requires');
  });
});

describe('effect acceptance rules file', () => {
  const valid = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

  it('loads a well-formed rule list unchanged', () => {
    expect(parseEffectAcceptRules(JSON.stringify([valid, { ...valid, require: 'strict' }]))).toEqual({
      rules: [valid, { ...valid, require: 'strict' }],
    });
  });

  it.each([
    ['not JSON', '{not json', 'not JSON'],
    ['a non-array', JSON.stringify({ ...valid }), 'not an array'],
    ['a null rule', JSON.stringify([null]), 'rule 0: not an object'],
    ['a string rule', JSON.stringify(['Bash']), 'rule 0: not an object'],
    ['an array rule', JSON.stringify([[]]), 'rule 0: not an object'],
    ['an unknown field', JSON.stringify([{ ...valid, requires: 'strict' }]), 'rule 0: unknown field requires'],
    ['an empty tool', JSON.stringify([{ ...valid, tool: '' }]), 'rule 0: tool must be a non-empty string'],
    ['a non-string match', JSON.stringify([{ ...valid, match: 1 }]), 'rule 0: match must be a non-empty string'],
    ['an empty match', JSON.stringify([{ ...valid, match: '' }]), 'rule 0: match must be a non-empty string'],
    ['a bad effect_kind', JSON.stringify([{ ...valid, effect_kind: 'Release Now' }]), 'rule 0: effect_kind is not valid'],
    ['an unknown require value', JSON.stringify([{ ...valid, require: 'loose' }]), 'rule 0: require must be strict or explicit_no_blind_retry'],
    [
      'explicit_no_blind_retry without an owner authorization',
      JSON.stringify([{ ...valid, require: 'explicit_no_blind_retry' }]),
      'rule 0: explicit_no_blind_retry needs owner_authorization_ref',
    ],
    [
      'an owner authorization without explicit_no_blind_retry',
      JSON.stringify([{ ...valid, owner_authorization_ref: 'ref-1' }]),
      'rule 0: owner_authorization_ref needs explicit_no_blind_retry',
    ],
    ['a bad rule after a good one', JSON.stringify([valid, { ...valid, match: '' }]), 'rule 1: match must be a non-empty string'],
  ])('refuses the whole file for %s', (_name, text, error) => {
    expect(parseEffectAcceptRules(text)).toEqual({ rules: [], error });
  });

  it('accepts an explicit_no_blind_retry rule that names its owner authorization', () => {
    const rule = { ...valid, require: 'explicit_no_blind_retry', owner_authorization_ref: 'ref-1' };
    expect(parseEffectAcceptRules(JSON.stringify([rule]))).toEqual({ rules: [rule] });
  });
});
