/**
 * Effect acceptance guard of scripts/pre-tool-enforcer.mjs (OMC_EFFECT_ACCEPT=1). A protected call is refused with a
 * pointer to effect_commit, and the model cannot edit the rules file. Every hook run gets its own temporary home.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

function hookEnv(effectSwitch: string | undefined): NodeJS.ProcessEnv {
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
  if (effectSwitch !== undefined) env.OMC_EFFECT_ACCEPT = effectSwitch;
  return env;
}

/** Run the hook with OMC_EFFECT_ACCEPT set to effectSwitch; undefined leaves it unset. */
function runCall(toolName: string, toolInput: Record<string, unknown>, effectSwitch: string | undefined = '1') {
  const input = JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: projectDir, session_id: 's1' });
  return spawnSync(process.execPath, [SCRIPT_PATH], { input, env: hookEnv(effectSwitch), encoding: 'utf8', timeout: 60000, windowsHide: true });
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

  it('leaves the protected calls alone while OMC_EFFECT_ACCEPT is unset', () => {
    expect(reasonOf(runCall('Bash', { command: 'gh release create v1' }, undefined))).toBeUndefined();
  });

  it.each(['true', '0'])('leaves the guard off when OMC_EFFECT_ACCEPT is %s, not only when it is unset', (value) => {
    expect(reasonOf(runCall('Bash', { command: 'gh release create v1' }, value))).toBeUndefined();
    expect(reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }, value))).toBeUndefined();
  });

  it('allows writes to the rules file, and Bash and MCP calls past an invalid rules file, while OMC_EFFECT_ACCEPT is unset', () => {
    writeFileSync(rulesPath, '{not json');
    expect(reasonOf(runCall('Write', { file_path: join(projectDir, 'effect-accept.json'), content: '[]' }, undefined))).toBeUndefined();
    expect(reasonOf(runCall('Bash', { command: 'ls -la' }, undefined))).toBeUndefined();
    expect(reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }, undefined))).toBeUndefined();
  });

  it('allows Bash and MCP calls while OMC_EFFECT_ACCEPT=1 and the rules file is absent', () => {
    rmSync(rulesPath);
    expect(reasonOf(runCall('Bash', { command: 'gh release create v1' }))).toBeUndefined();
    expect(reasonOf(runCall('mcp__github__merge_pull_request', { pull_number: 3 }))).toBeUndefined();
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
