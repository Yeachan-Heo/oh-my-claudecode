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

async function runHookWithProcessGroupTeardown(context, input, point) {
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
  const child = spawn(NODE, [join(ROOT, 'scripts', 'persistent-mode.mjs')], {
    cwd: context.cwd,
    detached: true,
    env: hookEnv(context, point, {
      NODE_OPTIONS: nodeOptions,
      TMPDIR: context.root,
      TMP: context.root,
      TEMP: context.root,
      OMC_JEV_ENDPOINT: 'http://127.0.0.1:1/v1/systemone',
      OMC_JEV_TIMEOUT_MS: '100',
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stdin.end(JSON.stringify(input));

  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  try {
    // Simulate a host that tears down the Stop hook's process group as soon as
    // the hook exits. The resolver's startup delay keeps this deterministic.
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  return { ...exit, stdout };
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

function initGit(cwd) {
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
}

function createRalphState(context) {
  initGit(context.cwd);
  const sessionId = 'jev-session';
  const stateDir = join(context.cwd, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({
    active: true,
    session_id: sessionId,
    project_path: context.cwd,
    iteration: 1,
    max_iterations: 5,
    started_at: new Date().toISOString(),
    last_checked_at: new Date().toISOString(),
    prompt: 'Complete the bounded task and verify the result.',
  }));
  return sessionId;
}

afterEach(() => {
  for (const path of CLEANUPS.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe('plugin hook script Jev wiring (#4120)', () => {
  it('writes no intent row from the UserPromptSubmit script: the point is retired (#5039)', () => {
    const context = makeContext();
    runHook(context, 'keyword-detector.mjs', {
      cwd: context.cwd,
      prompt: '/oh-my-claudecode:intent Describe the problem and constraints.',
    }, 'intent');

    const logPath = join(context.logDir, 'shadow.jsonl');
    const rows = existsSync(logPath)
      ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : [];
    expect(rows.filter((row) => row.point === 'intent')).toEqual([]);
  });

  it('records skill-trigger from the UserPromptSubmit script', () => {
    const context = makeContext();
    runHook(context, 'keyword-detector.mjs', {
      cwd: context.cwd,
      prompt: '/oh-my-claudecode:ralph fix the regression',
    }, 'skill-trigger');

    expect(readPoint(context, 'skill-trigger')).toMatchObject({
      point: 'skill-trigger',
      state: { source: 'user-prompt-submit' },
      heuristic: 'ralph',
    });
  });

  it('records task-size with the existing classifier from the UserPromptSubmit script', () => {
    const context = makeContext();
    runHook(context, 'keyword-detector.mjs', {
      cwd: context.cwd,
      prompt: 'Refactor the architecture across the entire codebase.',
    }, 'task-size');

    expect(readPoint(context, 'task-size')).toMatchObject({
      point: 'task-size',
      state: { source: 'user-prompt-submit' },
      heuristic: 'large',
    });
  });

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

  it('records loop-continuation for an active Ralph Stop hook', () => {
    const context = makeContext();
    const sessionId = createRalphState(context);
    runHook(context, 'persistent-mode.mjs', {
      cwd: context.cwd,
      session_id: sessionId,
      last_assistant_message: 'The task is not complete yet.',
    }, 'loop-continuation');

    const entry = readPoint(context, 'loop-continuation');
    expect(entry).toMatchObject({
      point: 'loop-continuation',
      state: { mode_name: 'ralph', should_block: true },
      heuristic: false,
    });
    const logEntries = readFileSync(join(context.logDir, 'shadow.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(logEntries.filter((candidate) => candidate.point === 'loop-continuation')).toHaveLength(1);
  });

  // An empty value counts as unset, so a variable set in the parent shell cannot leak in.
  it.each([
    [{ OMC_JEV_EXCERPT_CHARS: '', OMC_JEV_EXCERPT_CHARS_LOOP_CONTINUATION: '' }, 2000],
    [{ OMC_JEV_EXCERPT_CHARS: '50', OMC_JEV_EXCERPT_CHARS_LOOP_CONTINUATION: '' }, 2000],
    [{ OMC_JEV_EXCERPT_CHARS_LOOP_CONTINUATION: '200' }, 200],
  ])('sends loop-continuation the assistant message as the Stop hook bounds it (%j)', (overrides, expected) => {
    const context = makeContext();
    const sessionId = createRalphState(context);
    runHook(context, 'persistent-mode.mjs', {
      cwd: context.cwd,
      session_id: sessionId,
      last_assistant_message: 'a'.repeat(2500),
    }, 'loop-continuation', overrides);

    const entry = readPoint(context, 'loop-continuation');
    expect(entry.state.last_assistant_message).toHaveLength(expected);
  });

  it.each([
    [{ OMC_JEV_EXCERPT_CHARS: '', OMC_JEV_EXCERPT_CHARS_LEARNER_EXTRACTION: '' }, 2000],
    [{ OMC_JEV_EXCERPT_CHARS: '50', OMC_JEV_EXCERPT_CHARS_LEARNER_EXTRACTION: '' }, 2000],
    [{ OMC_JEV_EXCERPT_CHARS_LEARNER_EXTRACTION: '200' }, 200],
  ])('bounds the learner-extraction assistant message by the point default or its variable (%j)', (overrides, expected) => {
    const context = makeContext();
    runHook(context, 'persistent-mode.mjs', {
      cwd: context.cwd,
      session_id: 'jev-session',
      last_assistant_message: 'a'.repeat(2500),
    }, 'learner-extraction', overrides);

    const entry = readPoint(context, 'learner-extraction');
    expect(entry.state.assistant_message).toHaveLength(expected);
  });

  it('does not fabricate a Ralph verdict when the plugin Stop hook has no verifier', () => {
    const context = makeContext();
    const sessionId = createRalphState(context);
    runHook(context, 'persistent-mode.mjs', {
      cwd: context.cwd,
      session_id: sessionId,
      last_assistant_message: 'The task is complete.',
    }, 'ralph-verdict');

    expect(existsSync(join(context.logDir, 'shadow.jsonl'))).toBe(false);
  });

  it('records learner-extraction from the Stop hook assistant message', () => {
    const context = makeContext();
    runHook(context, 'persistent-mode.mjs', {
      cwd: context.cwd,
      session_id: 'jev-session',
      last_assistant_message: 'The issue was caused by a race condition. I fixed it by adding proper locking.',
    }, 'learner-extraction');

    expect(readPoint(context, 'learner-extraction')).toMatchObject({
      point: 'learner-extraction',
      state: { assistant_message: expect.stringContaining('race condition') },
      heuristic: true,
    });
  });

  it.skipIf(process.platform === 'win32')('lets Stop-hook resolvers survive process-group teardown', async () => {
    for (const point of ['loop-continuation', 'learner-extraction']) {
      const context = makeContext();
      const sessionId = point === 'loop-continuation' ? createRalphState(context) : 'jev-session';
      const result = await runHookWithProcessGroupTeardown(context, {
        cwd: context.cwd,
        session_id: sessionId,
        last_assistant_message: 'The issue was caused by a race condition. I fixed it by adding proper locking.',
      }, point);

      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject(
        point === 'loop-continuation' ? { decision: 'block' } : { continue: true },
      );
      expect(readPoint(context, point)).toMatchObject({
        point,
        heuristic: point === 'loop-continuation'
          ? false
          : true,
      });
      expect(readdirSync(context.root).filter((entry) => entry.startsWith('omc-jev-'))).toEqual([]);
    }
  });

  it('records context-pruning from the PostToolUse context heuristic', () => {
    const context = makeContext();
    runHook(context, 'post-tool-verifier.mjs', {
      cwd: context.cwd,
      session_id: 'jev-session',
      tool_name: 'Read',
      tool_response: 'A retained tool result with useful context.\nMore content.',
      context_window: { used_percentage: 90 },
    }, 'context-pruning');

    // The twin's action is not a valid answer to the staleness score question.
    expect(readPoint(context, 'context-pruning')).toMatchObject({
      point: 'context-pruning',
      heuristic: null,
      state: {
        action: 'compact',
        context_percent: 90,
        candidateCount: 1,
      },
    });
  });

  it('records simplifier-trigger from the Stop code-simplifier script', () => {
    const context = makeContext();
    initGit(context.cwd);
    execFileSync('git', ['config', 'user.email', 'jev-test@example.invalid'], { cwd: context.cwd });
    execFileSync('git', ['config', 'user.name', 'Jev Test'], { cwd: context.cwd });
    mkdirSync(join(context.cwd, 'src'), { recursive: true });
    writeFileSync(join(context.cwd, 'src', 'sample.ts'), 'export const value = 1;\n');
    execFileSync('git', ['add', 'src/sample.ts'], { cwd: context.cwd });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: context.cwd, stdio: 'ignore' });
    writeFileSync(join(context.cwd, 'src', 'sample.ts'), 'export const value = 2;\n');
    mkdirSync(join(context.home, '.omc'), { recursive: true });
    writeFileSync(join(context.home, '.omc', 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));

    runHook(context, 'code-simplifier.mjs', { cwd: context.cwd }, 'simplifier-trigger');

    expect(readPoint(context, 'simplifier-trigger')).toMatchObject({
      point: 'simplifier-trigger',
      state: { source: 'code-simplifier-stop' },
      heuristic: true,
    });
  });
});
