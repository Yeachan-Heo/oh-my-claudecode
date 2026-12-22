import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NODE = process.execPath;
const CLEANUPS = [];

function makeContext() {
  const root = mkdtempSync(join(tmpdir(), 'jev-plugin-hook-wiring-'));
  CLEANUPS.push(root);
  const cwd = join(root, 'project');
  const home = join(root, 'home');
  const logDir = join(root, 'jev-log');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, cwd, home, logDir };
}

function hookEnv(context, point, overrides = {}) {
  return {
    ...process.env,
    HOME: context.home,
    USERPROFILE: context.home,
    CLAUDE_CONFIG_DIR: join(context.home, '.claude'),
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_STATE_DIR: '',
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV: point,
    OMC_JEV_LOG_DIR: context.logDir,
    OMC_JEV_ENDPOINT: 'http://127.0.0.1:1/v1/systemone',
    NODE_ENV: 'test',
    ...overrides,
  };
}

function runHook(context, script, input, point, overrides = {}) {
  const stdout = execFileSync(NODE, [join(ROOT, 'scripts', script)], {
    cwd: context.cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 15_000,
    env: hookEnv(context, point, overrides),
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

async function runHookWithProcessGroupTeardown(context, script, input, point) {
  const loaderPath = join(context.root, 'delay-jev-resolver.mjs');
  writeFileSync(loaderPath, `
    if (process.argv.some((argument) => argument.endsWith('/scripts/jev-resolve.mjs'))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  `);
  const nodeOptions = [
    process.env.NODE_OPTIONS,
    `--import=${pathToFileURL(loaderPath).href}`,
  ].filter(Boolean).join(' ');
  const child = spawn(NODE, [join(ROOT, 'scripts', script)], {
    cwd: context.cwd,
    detached: true,
    env: hookEnv(context, point, {
      NODE_OPTIONS: nodeOptions,
      TMPDIR: context.root,
      TMP: context.root,
      TEMP: context.root,
      OMC_JEV_TIMEOUT_MS: '100',
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stdout.resume();
  child.stdin.end(JSON.stringify(input));

  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  try {
    // Simulate a host that tears down the hook's process group as soon as the
    // hook exits. The resolver's startup delay keeps this deterministic.
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  return exit;
}

function readPoint(context, point) {
  const logPath = join(context.logDir, 'shadow.jsonl');
  for (let i = 0; i < 120; i++) {
    if (existsSync(logPath)) {
      const entries = readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const entry = entries.find((candidate) => candidate.point === point);
      if (entry) return entry;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error(`No ${point} shadow entry in ${logPath}`);
}

afterEach(() => {
  for (const path of CLEANUPS.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe('plugin hook script Jev wiring (#4120)', () => {
  it('records model-routing from the PreToolUse script', () => {
    const context = makeContext();
    runHook(context, 'pre-tool-enforcer.mjs', {
      cwd: context.cwd,
      tool_name: 'Task',
      tool_input: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix the regression',
        prompt: 'Fix the regression and add a test.',
        model: 'sonnet',
      },
    }, 'model-routing');

    expect(readPoint(context, 'model-routing')).toMatchObject({
      point: 'model-routing',
      state: {
        tool_name: 'Task',
        subagent_type: 'oh-my-claudecode:executor',
        task: 'Fix the regression and add a test.',
      },
      heuristic: 'sonnet',
    });
  });

  it('does not guess a model tier when the PreToolUse route is unresolved', () => {
    const context = makeContext();
    runHook(context, 'pre-tool-enforcer.mjs', {
      cwd: context.cwd,
      tool_name: 'Task',
      tool_input: {
        subagent_type: 'custom-unmapped-agent',
        description: 'Run a custom agent',
        prompt: 'Handle this task.',
      },
    }, 'model-routing');

    expect(existsSync(join(context.logDir, 'shadow.jsonl'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('lets the shadow resolver of the PreToolUse script survive process-group teardown', async () => {
    const context = makeContext();
    const exit = await runHookWithProcessGroupTeardown(context, 'pre-tool-enforcer.mjs', {
      cwd: context.cwd,
      tool_name: 'Task',
      tool_input: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix the regression',
        prompt: 'Fix the regression and add a test.',
        model: 'sonnet',
      },
    }, 'model-routing');

    expect(exit.code).toBe(0);
    expect(readPoint(context, 'model-routing')).toMatchObject({
      point: 'model-routing',
      heuristic: 'sonnet',
    });
    expect(readdirSync(context.root).filter((entry) => entry.startsWith('omc-jev-'))).toEqual([]);
  });
});
