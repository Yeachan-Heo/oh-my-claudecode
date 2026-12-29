import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFileBatch } from '../lib/code-index/parse.js';
import { POINTER_HEADER, pointerBlockWithin, promptQuery } from '../lib/code-index/pointers.js';
import { openCodeIndex, refreshCodeIndex } from '../lib/code-index/refresh.js';
import { fileStates } from '../lib/code-index/store.js';
import { runInChildProcess } from '../tools/run-in-worker.js';
import { buildToolWorker } from './helpers/tool-worker.js';

// The parse batches run in child processes of the tool worker. The tests replace the child with an in-process parse, or with a
// batch that never ends on its own, so that the deadline is reached whatever the speed of the machine.
vi.mock('../tools/run-in-worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/run-in-worker.js')>()),
  toolWorkerScriptPath: () => 'bridge/tool-worker.cjs',
  runInChildProcess: vi.fn(),
}));

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const SKILL_INJECTOR = join(REPO_ROOT, 'scripts', 'skill-injector.mjs');
const PRE_TOOL_ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const LIB = join(REPO_ROOT, 'scripts', 'lib', 'code-pointers.mjs');
const PROMPT = 'Fix the retry upload backoff in the uploader';
const AGENT_INPUT = { prompt: PROMPT, subagent_type: 'executor', description: 'fix' };
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const LONG_TEST_MS = 60_000;

let repo: string;
let home: string;
const created: string[] = [];

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

// A committed repository of `count` small files: more than two parse batches of 50 files for count above 100.
function bigRepo(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-code-pointers-big-'));
  created.push(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  for (let i = 0; i < count; i += 1) {
    writeFileSync(join(dir, `file-${i}.ts`), `export function fn${i}(): number {\n  return ${i};\n}\n`);
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'many files'], { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  return dir;
}

// The host hooks (skill-injector, pre-tool-enforcer) carry the code-pointers block. The tests run the hook scripts directly,
// not through scripts/run.cjs.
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

// A parse batch in process: the child process runs the same function.
async function parseInProcess(_task: string, payload: unknown): Promise<unknown> {
  const { root, paths } = payload as { root: string; paths: string[] };
  return parseFileBatch(root, paths);
}

// A parse batch that ends only when its signal aborts, as a worker does at the deadline.
function holdUntilAborted(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = (): void => reject(new Error('Tool task code-index-parse was aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

beforeEach(() => {
  vi.mocked(runInChildProcess).mockImplementation(parseInProcess);
});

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
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('code-pointers in the host hooks', () => {
  // The hook scripts start the tool worker, built here from the current sources.
  let worker: ReturnType<typeof buildToolWorker> | undefined;

  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, 'dist', 'lib', 'code-index', 'pointers.js'))) {
      throw new Error('dist/lib/code-index/pointers.js is missing: run the build before this test');
    }
    worker = buildToolWorker();
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', worker.script);
  }, 60_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    worker?.remove();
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

  it('adds nothing to a task prompt while OMC_SKIP_HOOKS names code-pointers', () => {
    const { stdout, status } = runHost(
      SKILL_INJECTOR,
      { hook_event_name: 'UserPromptSubmit', prompt: PROMPT },
      { OMC_CODE_POINTERS: '1', OMC_SKIP_HOOKS: 'session-start, code-pointers' },
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout).hookSpecificOutput).toBeUndefined();
  });

  it('adds the block to the Agent prompt through updatedInput, keeping the other fields, only with OMC_CODE_POINTERS_AGENTS=1', () => {
    const on = runHost(PRE_TOOL_ENFORCER, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: AGENT_INPUT }, { OMC_CODE_POINTERS_AGENTS: '1' });
    const hook = JSON.parse(on.stdout).hookSpecificOutput;
    // The block never allows a call: the permission decision is left to the other guards.
    expect(hook.permissionDecision).toBeUndefined();
    expect(hook.updatedInput.subagent_type).toBe('executor');
    expect(hook.updatedInput.description).toBe('fix');
    expect(hook.updatedInput.prompt.startsWith(PROMPT)).toBe(true);
    expect(hook.updatedInput.prompt).toContain(POINTER_HEADER);

    const off = runHost(PRE_TOOL_ENFORCER, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: AGENT_INPUT }, {});
    expect(JSON.parse(off.stdout).hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('adds the block to a Task prompt as well as to an Agent prompt', () => {
    const task = runHost(PRE_TOOL_ENFORCER, { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: AGENT_INPUT }, { OMC_CODE_POINTERS_AGENTS: '1' });
    expect(JSON.parse(task.stdout).hookSpecificOutput.updatedInput.prompt).toContain(POINTER_HEADER);
  });

  it('adds nothing to an Agent prompt in auto mode, where an input changed without a decision may be rejected', () => {
    const auto = runHost(
      PRE_TOOL_ENFORCER,
      { hook_event_name: 'PreToolUse', tool_name: 'Agent', permission_mode: 'auto', tool_input: AGENT_INPUT },
      { OMC_CODE_POINTERS_AGENTS: '1' },
    );
    expect(JSON.parse(auto.stdout).hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('adds nothing to an Agent prompt while OMC_SKIP_HOOKS names code-pointers', () => {
    const skipped = runHost(
      PRE_TOOL_ENFORCER,
      { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: AGENT_INPUT },
      { OMC_CODE_POINTERS_AGENTS: '1', OMC_SKIP_HOOKS: 'code-pointers' },
    );
    expect(JSON.parse(skipped.stdout).hookSpecificOutput?.updatedInput).toBeUndefined();
  });

  it('keeps the model the hook injects in the same updatedInput as the block', () => {
    // The configured model of the agent is injected by the guards before the block is appended. Replacing the base with
    // the call's own input would drop the model.
    const configDir = join(home, '.config', 'claude-omc');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.jsonc'), JSON.stringify({ agents: { executor: { model: 'haiku' } } }));
    const injected = runHost(
      PRE_TOOL_ENFORCER,
      { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: AGENT_INPUT },
      { OMC_CODE_POINTERS_AGENTS: '1', XDG_CONFIG_HOME: join(home, '.config') },
    );
    const updated = JSON.parse(injected.stdout).hookSpecificOutput?.updatedInput;
    expect(updated.model).toEqual(expect.any(String));
    expect(updated.prompt).toContain(POINTER_HEADER);
  });

  it('leaves a refusal of an Agent call as it is, with the pointers on', () => {
    const refused = runHost(
      PRE_TOOL_ENFORCER,
      { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { ...AGENT_INPUT, subagent_type: 'explore' } },
      { OMC_CODE_POINTERS_AGENTS: '1', OMC_AGENT_TYPE_DENY: 'explore', OMC_AGENT_TYPE_DENY_MODE: 'deny' },
    );
    const hook = JSON.parse(refused.stdout).hookSpecificOutput;
    expect(hook.permissionDecision).toBe('deny');
    expect(hook.updatedInput).toBeUndefined();
  });
});

describe('pointer deadline', () => {
  it('gives no block when the work does not finish within the deadline', async () => {
    expect(await pointerBlockWithin(repo, PROMPT, 1)).toBe('');
  });

  it('gives no block at the deadline and starts no further parse batch while one is still running', async () => {
    const root = bigRepo(401);
    let started = 0;
    let aborted = 0;
    vi.mocked(runInChildProcess).mockImplementation(async (_task, _payload, _timeoutMs, signal) => {
      started += 1;
      return holdUntilAborted(signal).catch((error: unknown) => {
        aborted += 1;
        throw error;
      });
    });
    expect(await pointerBlockWithin(root, PROMPT, 100)).toBe('');
    await new Promise((resolve) => setImmediate(resolve));
    // The first batch never ends by itself, so no later batch can start; the batch that runs is aborted at the deadline.
    expect(started).toBeLessThanOrEqual(1);
    expect(aborted).toBe(started);
  }, LONG_TEST_MS);

  it('stops the refresh at the abort, keeps the batches already stored, and the next call parses the rest', async () => {
    const root = bigRepo(401);
    const controller = new AbortController();
    let batches = 0;
    vi.mocked(runInChildProcess).mockImplementation(async (task, payload, _timeoutMs, signal) => {
      batches += 1;
      if (batches === 2) {
        controller.abort();
        return holdUntilAborted(signal);
      }
      return parseInProcess(task, payload);
    });
    await expect(refreshCodeIndex(root, undefined, controller.signal)).rejects.toThrow('aborted');
    expect(batches).toBe(2);
    const stored = openCodeIndex(root);
    try {
      expect(fileStates(stored).size).toBe(50);
    } finally {
      stored.close();
    }

    const next = await refreshCodeIndex(root);
    expect(next.parsed).toBe(351);
    const all = openCodeIndex(root);
    try {
      expect(fileStates(all).size).toBe(401);
    } finally {
      all.close();
    }
  }, LONG_TEST_MS);

  it('gives the block of a prompt from a subdirectory from the index of the worktree root', async () => {
    const block = await pointerBlockWithin(join(repo, 'uploads'), PROMPT, LONG_TEST_MS);
    expect(block).toContain('- uploads/retry.ts:1-3 retryUpload');
    expect(existsSync(join(repo, 'uploads', '.omc'))).toBe(false);
  }, LONG_TEST_MS);
});

describe('prompt query', () => {
  it('keeps identifiers that begin like a secret prefix', () => {
    expect(promptQuery('Fix the skill-injector timeout in skillState and skeletonLoader')).toBe(
      'Fix the skill-injector timeout in skillState and skeletonLoader',
    );
  });

  it('redacts a key with its separator', () => {
    expect(promptQuery('Fix the uploader that uses sk-abcdefghijk123 for auth')).toBe('Fix the uploader that uses [redacted] for auth');
  });
});

describe('code-pointers module', () => {
  const source = existsSync(LIB) ? readFileSync(LIB, 'utf-8') : '';

  it('hardens the Windows executable search before the pointer module is loaded', () => {
    expect(source).toMatch(/^import \{ hardenWindowsExeSearch \} from '\.\/windows-search\.mjs';$/m);
    expect(source).toMatch(/^\s*hardenWindowsExeSearch\(\);$/m);
    const hardenAt = source.indexOf('hardenWindowsExeSearch();');
    const loadAt = source.indexOf('import(pathToFileURL(POINTERS_MODULE)');
    expect(loadAt).not.toBe(-1);
    expect(hardenAt).toBeLessThan(loadAt);
  });
});
