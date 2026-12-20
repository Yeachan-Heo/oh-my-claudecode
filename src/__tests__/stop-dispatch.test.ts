import { execFileSync, spawnSync } from 'child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = process.cwd();
const DISPATCH = join(REPO, 'scripts', 'stop-dispatch.mjs');
const PERSISTENT_MODE = join(REPO, 'scripts', 'persistent-mode.mjs');
const CONTEXT_GUARD = join(REPO, 'scripts', 'context-guard-stop.mjs');
const SOURCES = [
  'context-guard-stop',
  'budget-guard',
  'workflow-drift-guard',
  'persistent-mode',
  'code-simplifier',
];
const SESSION_ID = 'sess-stop-dispatch';

type Output = Record<string, unknown>;

let root: string;
let home: string;
let project: string;

function writeStub(name: string, body: string): void {
  writeFileSync(join(root, 'scripts', `${name}.mjs`), body, 'utf-8');
}

function emitStub(name: string, output: Output): void {
  writeStub(name, `process.stdout.write(${JSON.stringify(JSON.stringify(output))});\n`);
}

function dispatcherEnv(primary: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_PLUGIN_ROOT: root,
    NODE_ENV: 'test',
  };
  delete env.OMC_STOP_DISPATCH_CHILD;
  delete env.OMC_STATE_DIR;
  delete env.DISABLE_OMC;
  delete env.OMC_STOP_PRIMARY;
  if (primary) env.OMC_STOP_PRIMARY = '1';
  return env;
}

function stopInput(): Record<string, unknown> {
  return { session_id: SESSION_ID, cwd: project, hook_event_name: 'Stop', stop_hook_active: false };
}

function runDispatch(env: NodeJS.ProcessEnv): { output: Output; elapsedMs: number } {
  const started = Date.now();
  const result = spawnSync(process.execPath, [DISPATCH], {
    input: JSON.stringify(stopInput()),
    encoding: 'utf-8',
    timeout: 45_000,
    env,
  });
  const elapsedMs = Date.now() - started;
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return { output: JSON.parse(result.stdout.trim()) as Output, elapsedMs };
}

function decisionRows(): Array<Record<string, unknown>> {
  const log = join(realpathSync(project), '.omc', 'state', 'sessions', SESSION_ID, 'stop-primary.jsonl');
  expect(existsSync(log), log).toBe(true);
  return readFileSync(log, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('stop dispatcher (OMC_STOP_PRIMARY)', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stop-dispatch-root-'));
    home = mkdtempSync(join(tmpdir(), 'stop-dispatch-home-'));
    project = mkdtempSync(join(tmpdir(), 'stop-dispatch-project-'));
    mkdirSync(join(root, 'hooks'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(join(REPO, 'hooks', 'hooks.json'), join(root, 'hooks', 'hooks.json'));
    execFileSync('git', ['init', '-q'], { cwd: project });
    for (const name of SOURCES) emitStub(name, { continue: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it('answers the source with the highest priority and names the deferred one', () => {
    emitStub('workflow-drift-guard', { decision: 'block', reason: 'W' });
    emitStub('code-simplifier', { decision: 'block', reason: 'C' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'W\nDeferred: code-simplifier' });
    expect(decisionRows().at(-1)).toMatchObject({
      outcome: 'block',
      winner: 'workflow-drift-guard',
      deferred: ['code-simplifier'],
    });
  }, 30_000);

  it('passes a single block through unchanged', () => {
    emitStub('persistent-mode', { decision: 'block', reason: 'P' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'P' });
  }, 30_000);

  it('answers continue when no source blocks', () => {
    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ continue: true });
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'continue' });
  }, 30_000);

  it('passes a source that stops the agent through with its stop reason, ahead of a block', () => {
    emitStub('persistent-mode', { continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed.' });
    emitStub('workflow-drift-guard', { decision: 'block', reason: 'W' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed.' });
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'stop', sources: { 'persistent-mode': 'stop' } });
  }, 30_000);

  it('gives up on a source that outlives its hooks.json limit and logs the timeout', () => {
    writeStub('persistent-mode', 'setTimeout(() => {}, 25000);\n');

    const { output, elapsedMs } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ continue: true });
    expect(elapsedMs).toBeLessThan(25_000);
    expect(decisionRows().at(-1)).toMatchObject({
      outcome: 'continue',
      sources: { 'persistent-mode': 'timeout' },
    });
  }, 60_000);

  it('does nothing and runs no source when the switch is off', () => {
    const marker = join(home, 'ran.txt');
    writeStub(
      'persistent-mode',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.stdout.write('{"decision":"block","reason":"P"}');\n`,
    );

    const { output } = runDispatch(dispatcherEnv(false));

    expect(output).toEqual({ continue: true });
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it.each([CONTEXT_GUARD, PERSISTENT_MODE])(
    'a hook run by the host with the switch on answers continue: %s',
    (script) => {
      const result = spawnSync(process.execPath, [script], {
        input: JSON.stringify(stopInput()),
        encoding: 'utf-8',
        timeout: 30_000,
        env: dispatcherEnv(true),
      });

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('{"continue":true}');
    },
    60_000,
  );
});
