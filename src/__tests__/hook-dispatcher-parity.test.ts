import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Parity between the code-simplifier Stop script and the TS dispatcher. Each case runs the script in one fresh
// HOME and project, and the dispatcher in another, with the same environment, then compares the normalized outputs.
// The dispatcher runs from dist/hooks/bridge.js in a child process, so it reads its environment the way the script
// does; the test job builds dist/ with `npx tsc` before it runs the tests.
//
// keyword-detector is not covered here. Every UserPromptSubmit case differs between the script and the dispatcher
// today, so pinning those differences would only assert that they exist. See the PR description.

type HookName = 'code-simplifier';

interface ParityCase {
  name: string;
  hook: HookName;
  payload: Record<string, unknown>;
  env?: Record<string, string>;
  setup?: (project: string, home: string) => void;
}

const SCRUBBED_PREFIXES = ['OMC_', 'CLAUDE', 'TYPESAFE_', 'ANTHROPIC_', 'DISABLE_OMC'];
const isScrubbed = (key: string) => SCRUBBED_PREFIXES.some((prefix) => key.startsWith(prefix));

const DISPATCHER_MODULE = pathToFileURL(join(process.cwd(), 'dist', 'hooks', 'bridge.js')).href;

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
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'parity', cwd: dirs.project, ...c.payload }),
    encoding: 'utf8',
    env: caseEnv(dirs.home, c.env),
    timeout: 20000,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  const line = result.stdout.trim().split('\n').pop() ?? '';
  return line ? JSON.parse(line) : null;
}

function runDispatcher(hook: HookName, c: ParityCase, dirs: { home: string; project: string }): unknown {
  const program = [
    `const { processHook } = await import(${JSON.stringify(DISPATCHER_MODULE)});`,
    `const output = await processHook(${JSON.stringify(hook)}, JSON.parse(process.env.PARITY_PAYLOAD));`,
    `process.stdout.write(JSON.stringify(output) + '\\n');`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: dirs.project,
    encoding: 'utf8',
    env: {
      ...caseEnv(dirs.home, c.env),
      PARITY_PAYLOAD: JSON.stringify({ session_id: 'parity', cwd: dirs.project, ...c.payload }),
    },
    timeout: 20000,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  const line = result.stdout.trim().split('\n').pop() ?? '';
  return toScriptProtocol(hook, JSON.parse(line) as Record<string, unknown>);
}

// R3: the dispatcher answers in HookOutput form. The script answers in protocol form.
//   code-simplifier: { continue: false, message } -> { decision: 'block', reason: message }
function toScriptProtocol(hook: HookName, output: Record<string, unknown>): unknown {
  if (hook === 'code-simplifier' && output.continue === false && typeof output.message === 'string') {
    return { decision: 'block', reason: output.message };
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

describe('hook dispatcher parity: code-simplifier', () => {
  for (const c of STOP_CASES) {
    it(`${c.hook}: ${c.name}`, () => {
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
        const dispatcherOutput = runDispatcher(c.hook, dispatcherCase, dispatcherDirs);

        expect(normalize(dispatcherOutput, dispatcherDirs)).toBe(normalize(scriptOutput, scriptDirs));
      } finally {
        rmSync(scriptDirs.root, { recursive: true, force: true });
        rmSync(dispatcherDirs.root, { recursive: true, force: true });
      }
    }, 60000);
  }
});
