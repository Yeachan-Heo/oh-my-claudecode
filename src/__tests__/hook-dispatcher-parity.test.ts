import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processHook } from '../hooks/bridge.js';

// Parity between the Stop/UserPromptSubmit scripts and the TS dispatcher (part 1: keyword-detector and
// code-simplifier). Each case runs the script in one fresh HOME and project and processHook in another,
// with the same environment, then compares the normalized outputs. Divergences go into expectedDivergences
// with a reason; a case in there must still differ, so an entry cannot hide a regression silently.

type HookName = 'keyword-detector' | 'code-simplifier';

interface ParityCase {
  name: string;
  hook: HookName;
  payload: Record<string, unknown>;
  env?: Record<string, string>;
  setup?: (project: string, home: string) => void;
}

const SCRUBBED_PREFIXES = ['OMC_', 'CLAUDE', 'TYPESAFE_', 'ANTHROPIC_', 'DISABLE_OMC'];
const isScrubbed = (key: string) => SCRUBBED_PREFIXES.some((prefix) => key.startsWith(prefix));

const expectedDivergences: Record<string, string> = {};

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), 'hook-dispatcher-parity-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(join(home, 'config'), { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project };
}

function caseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !isScrubbed(key)) base[key] = value;
  }
  return { ...base, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), ...extra };
}

function runScript(hook: HookName, c: ParityCase, dirs: { home: string; project: string }): unknown {
  const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', `${hook}.mjs`)], {
    cwd: dirs.project,
    input: JSON.stringify({ hook_event_name: hook === 'keyword-detector' ? 'UserPromptSubmit' : 'Stop', session_id: 'parity', cwd: dirs.project, ...c.payload }),
    encoding: 'utf8',
    env: caseEnv(dirs.home, c.env),
    timeout: 20000,
  });
  const line = result.stdout.trim().split('\n').pop() ?? '';
  return line ? JSON.parse(line) : null;
}

async function runDispatcher(hook: HookName, c: ParityCase, dirs: { home: string; project: string }): Promise<unknown> {
  const saved = { ...process.env };
  const next = caseEnv(dirs.home, c.env);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, next);
  try {
    const output = await processHook(hook, { session_id: 'parity', cwd: dirs.project, ...c.payload } as unknown as Parameters<typeof processHook>[1]);
    return toScriptProtocol(hook, output as unknown as Record<string, unknown>);
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

// R3: the dispatcher answers in HookOutput form. The scripts answer in protocol form.
//   code-simplifier: { continue: false, message } -> { decision: 'block', reason: message }
//   keyword-detector: a bare `message` -> hookSpecificOutput.additionalContext
function toScriptProtocol(hook: HookName, output: Record<string, unknown>): unknown {
  if (hook === 'code-simplifier' && output.continue === false && typeof output.message === 'string') {
    return { decision: 'block', reason: output.message };
  }
  if (hook === 'keyword-detector' && typeof output.message === 'string' && !output.hookSpecificOutput) {
    return { continue: true, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: output.message } };
  }
  return output;
}

// R4 (normalized): directories, timestamps and generated ids differ per run and are replaced by fixed tokens.
function normalize(value: unknown, dirs: { home: string; project: string }): string {
  return JSON.stringify(value)
    .split(dirs.project).join('<PROJECT>')
    .split(dirs.home).join('<HOME>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<TS>');
}

const UPS_CASES: ParityCase[] = [
  { name: 'plain prompt', hook: 'keyword-detector', payload: { prompt: 'fix the typo in README' } },
  { name: 'ralph keyword', hook: 'keyword-detector', payload: { prompt: 'ralph: fix the typo in README' } },
  { name: 'autopilot keyword', hook: 'keyword-detector', payload: { prompt: 'autopilot build the report generator' } },
  { name: 'ultrathink keyword', hook: 'keyword-detector', payload: { prompt: 'ultrathink about the migration plan' } },
  { name: 'cancel keyword', hook: 'keyword-detector', payload: { prompt: 'cancel the current run' } },
  { name: 'team worker env', hook: 'keyword-detector', payload: { prompt: 'ralph: fix the typo in README' }, env: { OMC_TEAM_WORKER: '1' } },
  { name: 'OMC_JEV=off', hook: 'keyword-detector', payload: { prompt: 'fix the typo in README' }, env: { OMC_JEV: 'off' } },
  { name: 'OMC_JEV=task-size:active', hook: 'keyword-detector', payload: { prompt: 'fix the typo in README' }, env: { OMC_JEV: 'task-size:active' } },
  { name: 'OMC_JEV=skill-trigger:active', hook: 'keyword-detector', payload: { prompt: 'fix the typo in README' }, env: { OMC_JEV: 'skill-trigger:active' } },
];

function setupCodeSimplifierConfig(enabled: boolean) {
  return (project: string, home: string) => {
    const omcHome = join(home, 'omc-home');
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled } }));
    if (enabled) {
      const git = ['-c', 'user.email=parity@example.invalid', '-c', 'user.name=parity'];
      execFileSync('git', ['init', '-q'], { cwd: project });
      writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
      execFileSync('git', [...git, 'add', 'a.ts'], { cwd: project });
      execFileSync('git', [...git, 'commit', '-q', '-m', 'init'], { cwd: project });
      writeFileSync(join(project, 'a.ts'), 'export const a = 2;\n');
    }
  };
}

const OMC_HOME_ENV = { OMC_HOME: '<home>/omc-home' };
const STOP_CASES: ParityCase[] = [
  { name: 'disabled', hook: 'code-simplifier', payload: {}, env: OMC_HOME_ENV, setup: setupCodeSimplifierConfig(false) },
  { name: 'enabled with a changed file', hook: 'code-simplifier', payload: {}, env: OMC_HOME_ENV, setup: setupCodeSimplifierConfig(true) },
  { name: 'OMC_JEV=simplifier-trigger:active', hook: 'code-simplifier', payload: {}, env: { ...OMC_HOME_ENV, OMC_JEV: 'simplifier-trigger:active' }, setup: setupCodeSimplifierConfig(true) },
];

describe('hook dispatcher parity: keyword-detector and code-simplifier', () => {
  for (const c of [...UPS_CASES, ...STOP_CASES]) {
    it(`${c.hook}: ${c.name}`, async () => {
      const scriptDirs = makeDirs();
      const dispatcherDirs = makeDirs();
      try {
        // OMC_HOME values use the <home> placeholder, resolved per side so each run reads its own config.
        const fixEnv = (dirs: { home: string }, env: Record<string, string> | undefined) =>
          Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, v.replace('<home>', dirs.home)]));
        const scriptCase = { ...c, env: fixEnv(scriptDirs, c.env) };
        const dispatcherCase = { ...c, env: fixEnv(dispatcherDirs, c.env) };
        c.setup?.(scriptDirs.project, scriptDirs.home);
        c.setup?.(dispatcherDirs.project, dispatcherDirs.home);

        const scriptOutput = runScript(c.hook, scriptCase, scriptDirs);
        const dispatcherOutput = await runDispatcher(c.hook, dispatcherCase, dispatcherDirs);

        const key = `${c.hook}: ${c.name}`;
        const same = normalize(dispatcherOutput, dispatcherDirs) === normalize(scriptOutput, scriptDirs);
        if (key in expectedDivergences) {
          expect(same, `expected divergence still present: ${expectedDivergences[key]}`).toBe(false);
        } else {
          expect(normalize(dispatcherOutput, dispatcherDirs)).toBe(normalize(scriptOutput, scriptDirs));
        }
      } finally {
        rmSync(scriptDirs.root, { recursive: true, force: true });
        rmSync(dispatcherDirs.root, { recursive: true, force: true });
      }
    }, 60000);
  }
});
