import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveProjectMemory } from '../hooks/project-memory/storage.js';

const PACKAGE_ROOT = process.cwd();
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-utility-posttool.mjs');
const SILENT = JSON.stringify({ continue: true, suppressOutput: true });
const TEST_COMMAND = 'npm test';
const WIKI_QUERY = 'mcp__plugin_oh-my-claudecode_t__wiki_query';
const tempDirs: string[] = [];

// A git root keeps the OMC state under the root itself (a non-git root shares $HOME/.omc).
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  tempDirs.push(dir);
  return dir;
}

function runHook(payload: Record<string, unknown>, env: Record<string, string>) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: String(payload.cwd),
    encoding: 'utf-8',
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

function bash(cwd: string, sessionId: string, command: string, output: string) {
  return { hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command }, tool_response: output };
}

async function seedTestCommand(cwd: string): Promise<void> {
  await saveProjectMemory(cwd, {
    version: '1.0.0', lastScanned: Date.now(), projectRoot: cwd,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: TEST_COMMAND, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [], directoryMap: {}, hotPaths: [], userDirectives: [],
  } as never);
}

describe('scripts/memory-utility-posttool.mjs', () => {
  beforeAll(() => {
    // The hook loads dist/hooks/memory-utility-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(process.execPath, [join(PACKAGE_ROOT, 'scripts', 'build-memory-utility-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('answers silently and records nothing while OMC_MEMORY_UTILITY is off', () => {
    const cwd = tempDir('utility-script-off-');
    const result = runHook(bash(cwd, 's-utility-off', TEST_COMMAND, 'Error: Exit code 1'), {});

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(SILENT);
    expect(existsSync(join(cwd, '.omc', 'memory', 'utility', 'observations.jsonl'))).toBe(false);
  });

  it('records the set observation for a test that passes after a failure and a recall', async () => {
    const cwd = tempDir('utility-script-on-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-on';

    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'Error: Exit code 1'), env).stdout.trim()).toBe(SILENT);
    runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: WIKI_QUERY, tool_input: { query: 'deploy' },
      tool_response: '**File:** deploy.md | **Tags:** deploy | **Score:** 1',
    }, env);
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    const rows = readFileSync(join(cwd, '.omc', 'memory', 'utility', 'observations.jsonl'), 'utf-8').trim().split('\n');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0])).toMatchObject({ scope: 'set', memory_ids: ['wiki:deploy'], label: 'helpful', evidence: 'deterministic_effect' });
  });

  it('records the same set observation when the failing test arrives as PostToolUseFailure', async () => {
    const cwd = tempDir('utility-script-failure-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-failure';

    // Claude Code delivers a failed Bash call as PostToolUseFailure: the output is in the error field, not in tool_response.
    expect(runHook({
      hook_event_name: 'PostToolUseFailure', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command: TEST_COMMAND },
      tool_use_id: 'toolu_utility_failure', error: 'Command failed with exit code 1', is_interrupt: false,
    }, env).stdout.trim()).toBe(SILENT);
    runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: WIKI_QUERY, tool_input: { query: 'deploy' },
      tool_response: '**File:** deploy.md | **Tags:** deploy | **Score:** 1',
    }, env);
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    const rows = readFileSync(join(cwd, '.omc', 'memory', 'utility', 'observations.jsonl'), 'utf-8').trim().split('\n');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0])).toMatchObject({ scope: 'set', memory_ids: ['wiki:deploy'], label: 'helpful', evidence: 'deterministic_effect' });
  });

  it('does not count a Bash call the user interrupted as a failed run', async () => {
    const cwd = tempDir('utility-script-interrupt-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-interrupt';

    // Esc during the test command: Claude Code sends PostToolUseFailure with is_interrupt true, and nothing failed.
    expect(runHook({
      hook_event_name: 'PostToolUseFailure', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command: TEST_COMMAND },
      tool_use_id: 'toolu_utility_interrupt', error: 'Interrupted by user', is_interrupt: true,
    }, env).stdout.trim()).toBe(SILENT);
    runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: WIKI_QUERY, tool_input: { query: 'deploy' },
      tool_response: '**File:** deploy.md | **Tags:** deploy | **Score:** 1',
    }, env);
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    expect(existsSync(join(cwd, '.omc', 'memory', 'utility', 'observations.jsonl'))).toBe(false);
  });

  it('loads the verifier module only after the switch check', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    expect(source).not.toMatch(/^import .*post-tool-verifier/m);
    expect(source.indexOf('if (isDisabled) return')).toBeLessThan(source.indexOf("import('./post-tool-verifier.mjs')"));
  });

  it('is registered under PostToolUseFailure for Bash as an async hook', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ async?: boolean; args?: string[] }> }>>;
    };
    const hooks = (manifest.hooks.PostToolUseFailure ?? [])
      .filter(group => group.matcher === 'Bash')
      .flatMap(group => group.hooks);
    expect(hooks.some(hook => hook.async === true && hook.args?.at(-1)?.endsWith('/memory-utility-posttool.mjs') === true)).toBe(true);
  });
});
