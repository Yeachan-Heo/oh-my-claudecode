import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POINTER_HEADER, pointerBlockWithin } from '../lib/code-index/pointers.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const SKILL_INJECTOR = join(REPO_ROOT, 'scripts', 'skill-injector.mjs');
const PRE_TOOL_ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const LIB = join(REPO_ROOT, 'scripts', 'lib', 'code-pointers.mjs');
const PROMPT = 'Fix the retry upload backoff in the uploader';
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

let repo: string;
let home: string;

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

// The host hooks (skill-injector, pre-tool-enforcer) carry the code-pointers block; the test drives them as run.cjs does.
function runHost(script: string, payload: Record<string, unknown>, env: Record<string, string>): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [script], {
    cwd: repo,
    input: JSON.stringify({ cwd: repo, ...payload }),
    encoding: 'utf-8',
    timeout: 20_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMC_CODE_POINTERS: '', OMC_CODE_POINTERS_AGENTS: '', ...env },
  });
  return { stdout: result.stdout, status: result.status };
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'omc-code-pointers-'));
  home = mkdtempSync(join(tmpdir(), 'omc-code-pointers-home-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  write('uploads/retry.ts', 'export async function retryUpload(key: string): Promise<void> {\n  void key;\n}\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'add retry'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('code-pointers in the host hooks', () => {
  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, 'dist', 'lib', 'code-index', 'pointers.js'))) {
      throw new Error('dist/lib/code-index/pointers.js is missing: run the build before this test');
    }
  });

  it('adds the pointer block to a task prompt in skill-injector when OMC_CODE_POINTERS=1', () => {
    const { stdout, status } = runHost(SKILL_INJECTOR, { hook_event_name: 'UserPromptSubmit', prompt: PROMPT }, { OMC_CODE_POINTERS: '1' });
    expect(status).toBe(0);
    const output = JSON.parse(stdout);
    expect(output.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(output.hookSpecificOutput.additionalContext).toContain(POINTER_HEADER);
    expect(output.hookSpecificOutput.additionalContext).toContain('- uploads/retry.ts:1-3 retryUpload');
  });

  it('adds nothing to a task prompt while OMC_CODE_POINTERS is off', () => {
    const { stdout, status } = runHost(SKILL_INJECTOR, { hook_event_name: 'UserPromptSubmit', prompt: PROMPT }, {});
    expect(status).toBe(0);
    expect(JSON.parse(stdout).hookSpecificOutput).toBeUndefined();
  });

  it('adds the block to the Agent prompt through updatedInput, keeping the other fields, only with OMC_CODE_POINTERS_AGENTS=1', () => {
    const toolInput = { prompt: PROMPT, subagent_type: 'executor', description: 'fix' };
    const on = runHost(PRE_TOOL_ENFORCER, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: toolInput }, { OMC_CODE_POINTERS_AGENTS: '1' });
    const hook = JSON.parse(on.stdout).hookSpecificOutput;
    expect(hook.permissionDecision).toBe('allow');
    expect(hook.updatedInput.subagent_type).toBe('executor');
    expect(hook.updatedInput.description).toBe('fix');
    expect(hook.updatedInput.prompt.startsWith(PROMPT)).toBe(true);
    expect(hook.updatedInput.prompt).toContain(POINTER_HEADER);

    const off = runHost(PRE_TOOL_ENFORCER, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: toolInput }, {});
    expect(JSON.parse(off.stdout).hookSpecificOutput?.updatedInput).toBeUndefined();
  });
});

describe('pointer deadline', () => {
  it('gives no block when the work does not finish within the deadline', async () => {
    expect(await pointerBlockWithin(repo, PROMPT, 1)).toBe('');
  });
});

describe('code-pointers module', () => {
  const source = existsSync(LIB) ? readFileSync(LIB, 'utf-8') : '';

  it('hardens the Windows executable search before the pointer module is loaded', () => {
    expect(source).toMatch(/^import \{ hardenWindowsExeSearch \} from '\.\/windows-search\.mjs';$/m);
    expect(source).toMatch(/^\s*hardenWindowsExeSearch\(\);$/m);
    expect(source.indexOf('hardenWindowsExeSearch();')).toBeLessThan(source.indexOf("import('../../dist/"));
  });
});
