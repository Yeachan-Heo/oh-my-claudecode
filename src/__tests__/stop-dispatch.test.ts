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
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { combineStopOutputs } from '../../scripts/lib/stop-primary.mjs';

const REPO = process.cwd();
const DISPATCH = join(REPO, 'scripts', 'stop-dispatch.mjs');
const PERSISTENT_MODE = join(REPO, 'scripts', 'persistent-mode.mjs');
const CONTEXT_GUARD = join(REPO, 'scripts', 'context-guard-stop.mjs');
const BUDGET_GUARD = join(REPO, 'scripts', 'budget-guard.mjs');
const WORKFLOW_DRIFT_GUARD = join(REPO, 'scripts', 'workflow-drift-guard.mjs');
const CODE_SIMPLIFIER = join(REPO, 'scripts', 'code-simplifier.mjs');
const SOURCES = [
  'context-guard-stop',
  'budget-guard',
  'workflow-drift-guard',
  'persistent-mode',
  'code-simplifier',
];
const SESSION_ID = 'sess-stop-dispatch';
const TEAM = 'alpha';
const TEAM_QUESTION = '[TEAM QUESTION] Which schema should the migration use?';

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

function runDispatch(env: NodeJS.ProcessEnv, extra: Record<string, unknown> = {}): { output: Output; elapsedMs: number } {
  const started = Date.now();
  const result = spawnSync(process.execPath, [DISPATCH], {
    input: JSON.stringify({ ...stopInput(), ...extra }),
    encoding: 'utf-8',
    timeout: 45_000,
    cwd: project,
    env,
  });
  const elapsedMs = Date.now() - started;
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return { output: JSON.parse(result.stdout.trim()) as Output, elapsedMs };
}

// The simplifier answers continue through its own switch only when the global config enables it and the project has a
// modified tracked file; without the yield it would print a block for that file.
function enableCodeSimplifier(): void {
  mkdirSync(join(home, '.config', 'omc'), { recursive: true });
  writeFileSync(join(home, '.config', 'omc', 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }), 'utf-8');
  writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n', 'utf-8');
  execFileSync('git', ['add', 'a.ts'], { cwd: project });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: project });
  writeFileSync(join(project, 'a.ts'), 'export const a = 2;\n', 'utf-8');
}

function gatePath(): string {
  return join(project, '.omc', 'state', 'sessions', SESSION_ID, 'team-question-gate.json');
}

// Team alpha, led by this session, with one open question q1 from worker-2 asked four minutes ago.
function writeOpenQuestion(): void {
  const dir = join(project, '.omc', 'state', 'team', TEAM);
  mkdirSync(join(dir, 'mailbox'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: TEAM, leader: { session_id: SESSION_ID, worker_id: 'leader-fixed', role: 'leader' } }), 'utf-8');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ name: TEAM, workers: [{ name: 'worker-2' }] }), 'utf-8');
  const askedAt = new Date(Date.now() - 4 * 60_000).toISOString();
  writeFileSync(
    join(dir, 'mailbox', 'leader-fixed.json'),
    JSON.stringify({
      worker: 'leader-fixed',
      messages: [{ message_id: 'q1', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Which schema should the migration use?', created_at: askedAt }],
    }),
    'utf-8',
  );
}

function writeActiveRalph(): void {
  const dir = join(project, '.omc', 'state', 'sessions', SESSION_ID);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, 'ralph-state.json'),
    JSON.stringify({ active: true, session_id: SESSION_ID, iteration: 1, max_iterations: 100, prompt: 'ship it', started_at: now, updated_at: now, last_checked_at: now }),
    'utf-8',
  );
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-dispatch-root-')));
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-dispatch-home-')));
    project = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-dispatch-project-')));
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
    enableCodeSimplifier();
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

  it('carries the reason of a block that loses to a higher source, since that source already wrote its state', () => {
    emitStub('context-guard-stop', { decision: 'block', reason: 'A' });
    emitStub('workflow-drift-guard', { decision: 'block', reason: 'W' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'A\nW\nDeferred: workflow-drift-guard' });
    expect(decisionRows().at(-1)).toMatchObject({
      outcome: 'block',
      winner: 'context-guard-stop',
      deferred: ['workflow-drift-guard'],
    });
  }, 30_000);

  it('carries the instruction of a deferred block that has no reason, in hookSpecificOutput.additionalContext', () => {
    emitStub('context-guard-stop', { decision: 'block', reason: 'A' });
    emitStub('persistent-mode', { decision: 'block', hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'U' } });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'A\nU\nDeferred: persistent-mode' });
    expect(decisionRows().at(-1)).toMatchObject({
      outcome: 'block',
      winner: 'context-guard-stop',
      deferred: ['persistent-mode'],
    });
  }, 30_000);

  it('passes a single block through and names the held one-time source as deferred', () => {
    enableCodeSimplifier();
    emitStub('persistent-mode', { decision: 'block', reason: 'P' });

    const { output } = runDispatch(dispatcherEnv(true));

    // code-simplifier is held behind the block, so the reason names it as deferred.
    expect(output).toEqual({ decision: 'block', reason: 'P\nDeferred: code-simplifier' });
  }, 30_000);

  it('passes a single block with the system messages of the other sources', () => {
    enableCodeSimplifier();
    emitStub('budget-guard', { continue: true, systemMessage: 'B' });
    emitStub('persistent-mode', { decision: 'block', reason: 'P' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'P\nDeferred: code-simplifier', systemMessage: 'B' });
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'block', winner: 'persistent-mode' });
  }, 30_000);

  it('keeps the hookSpecificOutput of the winning block when another block is deferred', () => {
    enableCodeSimplifier();
    emitStub('persistent-mode', {
      decision: 'block',
      reason: 'P',
      hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'INSTRUCTION' },
    });
    emitStub('code-simplifier', { decision: 'block', reason: 'C' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({
      decision: 'block',
      reason: 'P\nDeferred: code-simplifier',
      hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'INSTRUCTION' },
    });
  }, 30_000);

  it('starts each source with OMC_STOP_DISPATCH_CHILD=1 and passes the hook input on its stdin', () => {
    enableCodeSimplifier();
    writeStub(
      'persistent-mode',
      "let input = '';\nprocess.stdin.on('data', (chunk) => { input += chunk; });\nprocess.stdin.on('end', () => {\n  process.stdout.write(JSON.stringify({ decision: 'block', reason: JSON.stringify({ child: process.env.OMC_STOP_DISPATCH_CHILD, input: JSON.parse(input) }) }));\n});\n",
    );

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({
      decision: 'block',
      reason: `${JSON.stringify({ child: '1', input: stopInput() })}\nDeferred: code-simplifier`,
    });
  }, 30_000);

  it('blocks on the real budget-guard exit code 2, with its reason from stderr', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', message: { id: 'msg-1', usage: { input_tokens: 500, output_tokens: 500 } } })}\n`,
      'utf-8',
    );
    const sessionDir = join(project, '.omc', 'state', 'sessions', SESSION_ID);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: true }), 'utf-8');
    // The real script, imported by a stub: it runs its own main on import and exits with its own code.
    writeStub('budget-guard', `await import(${JSON.stringify(pathToFileURL(BUDGET_GUARD).href)});\n`);

    const { output } = runDispatch(
      { ...dispatcherEnv(true), OMC_BUDGET_ENFORCE: 'active', OMC_RUN_BUDGET_TOKENS: '100' },
      { transcript_path: transcript },
    );

    expect(output).toEqual({ decision: 'block', reason: expect.stringContaining('Run budget exhausted') });
    expect(decisionRows().at(-1)).toMatchObject({
      outcome: 'block',
      winner: 'budget-guard',
      sources: { 'budget-guard': 'block' },
    });
  }, 30_000);

  it('shows the budget reason and the team question once, and records the question', () => {
    writeOpenQuestion();
    writeActiveRalph();
    const transcript = join(project, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'msg-1', usage: { input_tokens: 500, output_tokens: 500 } } })}\n`,
      'utf-8',
    );
    // The real hooks, imported by stubs as in the test above.
    writeStub('budget-guard', `await import(${JSON.stringify(pathToFileURL(BUDGET_GUARD).href)});\n`);
    writeStub('persistent-mode', `await import(${JSON.stringify(pathToFileURL(PERSISTENT_MODE).href)});\n`);
    const env: NodeJS.ProcessEnv = { ...dispatcherEnv(true), OMC_BUDGET_ENFORCE: 'active', OMC_RUN_BUDGET_TOKENS: '100' };
    delete env.OMC_TEAM_WORKER;
    delete env.OMC_TEAM_MAIL_REMINDERS;

    const { output } = runDispatch(env, { transcript_path: transcript });

    expect(output).toEqual({ decision: 'block', reason: expect.stringContaining('Run budget exhausted') });
    const reason = String(output.reason);
    expect(reason.split('[TEAM QUESTION]')).toHaveLength(2);
    expect(reason).toContain('Deferred: persistent-mode');
    expect(output).not.toHaveProperty('teamQuestion');
    expect(JSON.parse(readFileSync(gatePath(), 'utf-8'))).toEqual({ message_ids: ['q1'] });
  }, 60_000);

  it('lets a stop of another source pass without the team question, and records nothing', () => {
    writeOpenQuestion();
    writeActiveRalph();
    writeStub('persistent-mode', `await import(${JSON.stringify(pathToFileURL(PERSISTENT_MODE).href)});\n`);
    emitStub('workflow-drift-guard', { continue: false, stopReason: 'X' });
    const env = dispatcherEnv(true);
    delete env.OMC_TEAM_WORKER;
    delete env.OMC_TEAM_MAIL_REMINDERS;

    const { output } = runDispatch(env);

    expect(output).toEqual({ continue: false, stopReason: 'X' });
    // persistent-mode really blocked: its block lost to the stop, so only the log shows it.
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'stop', sources: { 'persistent-mode': 'block' } });
    expect(existsSync(gatePath())).toBe(false);
  }, 60_000);

  it('shows a lone persistent-mode question once, records it, and keeps the field out of the answer', () => {
    emitStub('persistent-mode', {
      decision: 'block',
      reason: `P\n${TEAM_QUESTION}`,
      teamQuestion: { text: TEAM_QUESTION, path: gatePath(), messageIds: ['q1'] },
    });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: `P\n${TEAM_QUESTION}` });
    expect(JSON.parse(readFileSync(gatePath(), 'utf-8'))).toEqual({ message_ids: ['q1'] });
  }, 30_000);

  it('keeps the team question on the host when its record cannot be written, and passes no field', () => {
    // A record path under a regular file cannot be created, so the write fails.
    const blocker = join(project, 'blocker');
    writeFileSync(blocker, '', 'utf-8');
    emitStub('persistent-mode', {
      decision: 'block',
      reason: `P\n${TEAM_QUESTION}`,
      teamQuestion: { text: TEAM_QUESTION, path: join(blocker, 'team-question-gate.json'), messageIds: ['q1'] },
    });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: `P\n${TEAM_QUESTION}` });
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

  it('logs a stop that also carries a block as a stop, with no winner', () => {
    emitStub('persistent-mode', { continue: false, decision: 'block', reason: 'R' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ continue: false, decision: 'block', reason: 'R' });
    const row = decisionRows().at(-1);
    expect(row).toMatchObject({ outcome: 'stop', sources: { 'persistent-mode': 'stop' } });
    expect(row).not.toHaveProperty('winner');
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

  it('does not start code-simplifier when another source blocks, so no marker is written', () => {
    enableCodeSimplifier();
    const marker = join(home, 'simplifier-ran.txt');
    writeStub(
      'code-simplifier',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.stdout.write('{"decision":"block","reason":"S"}');\n`,
    );
    emitStub('persistent-mode', { decision: 'block', reason: 'P' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'P\nDeferred: code-simplifier' });
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('lets a block of code-simplifier alone reach the host when its switch is on', () => {
    enableCodeSimplifier();
    emitStub('code-simplifier', { decision: 'block', reason: 'C' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'C' });
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'block', winner: 'code-simplifier', deferred: [] });
  }, 30_000);

  it('neither starts code-simplifier nor names it as deferred while its switch is off', () => {
    const marker = join(home, 'simplifier-ran.txt');
    writeStub(
      'code-simplifier',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.stdout.write('{"decision":"block","reason":"S"}');\n`,
    );
    emitStub('persistent-mode', { decision: 'block', reason: 'P' });

    const { output } = runDispatch(dispatcherEnv(true));

    expect(output).toEqual({ decision: 'block', reason: 'P' });
    expect(existsSync(marker)).toBe(false);
    expect(decisionRows().at(-1)).toMatchObject({ outcome: 'block', winner: 'persistent-mode', deferred: [] });
  }, 30_000);

  it.each([CONTEXT_GUARD, PERSISTENT_MODE, BUDGET_GUARD, WORKFLOW_DRIFT_GUARD, CODE_SIMPLIFIER])(
    'a hook run by the host with the switch on answers continue: %s',
    (script) => {
      if (script === CODE_SIMPLIFIER) enableCodeSimplifier();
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

  // A full context, a user abort and an authentication error are released by each hook before its checks run. The payload claims
  // completion over a TODO in the modified file, and code-simplifier has that file to block on, so without the release both hooks block.
  it.each<[string, Record<string, unknown>]>([
    ['a full context', { stop_reason: 'context_limit' }],
    ['a user abort', { user_requested: true }],
    ['an authentication error', { stop_reason: 'authentication_error' }],
  ])('releases workflow-drift-guard and code-simplifier on %s', (_label, extra) => {
    enableCodeSimplifier();
    writeFileSync(join(project, 'a.ts'), 'export const a = 2; // TODO: implement follow-up\n', 'utf-8');
    const env = dispatcherEnv(false);
    const input = JSON.stringify({ ...stopInput(), last_assistant_message: 'Implemented and complete.', ...extra });

    const drift = spawnSync(process.execPath, [WORKFLOW_DRIFT_GUARD], { input, encoding: 'utf-8', timeout: 30_000, cwd: project, env });
    expect(drift.status).toBe(0);
    expect(drift.stdout.trim()).toBe('{"suppressOutput":true}');

    const simplifier = spawnSync(process.execPath, [CODE_SIMPLIFIER], { input, encoding: 'utf-8', timeout: 30_000, cwd: project, env });
    expect(simplifier.status).toBe(0);
    expect(simplifier.stdout.trim()).toBe('{"continue":true}');
  }, 60_000);
});

describe('combineStopOutputs', () => {
  const result = (source: string, status: string, output: Output | null) => ({ source, status, output });

  it('passes a stop through as it is when it has no stopReason, ahead of a block', () => {
    const output = combineStopOutputs([
      result('persistent-mode', 'stop', { continue: false }),
      result('workflow-drift-guard', 'block', { decision: 'block', reason: 'W' }),
    ]);

    expect(output).toEqual({ continue: false });
  });

  it('gives the first stop in priority order, with its own system message first and the others after it', () => {
    const output = combineStopOutputs([
      result('budget-guard', 'continue', { continue: true, systemMessage: 'B' }),
      result('persistent-mode', 'stop', { continue: false, stopReason: 'P', systemMessage: 'S' }),
      result('code-simplifier', 'stop', { continue: false, stopReason: 'C', systemMessage: 'C' }),
    ]);

    expect(output).toEqual({ continue: false, stopReason: 'P', systemMessage: 'S\nB\nC' });
  });

  it('passes a stop with no other system message through with its own only', () => {
    const output = combineStopOutputs([
      result('budget-guard', 'continue', { continue: true }),
      result('persistent-mode', 'stop', { continue: false, stopReason: 'P', systemMessage: 'S' }),
    ]);

    expect(output).toEqual({ continue: false, stopReason: 'P', systemMessage: 'S' });
  });

  it('names persistent-mode as deferred, without its reason, only when a budget stop wins', () => {
    expect(
      combineStopOutputs([
        result('budget-guard', 'block', { decision: 'block', reason: 'B' }),
        result('persistent-mode', 'block', { decision: 'block', reason: 'P' }),
      ]),
    ).toEqual({ decision: 'block', reason: 'B\nDeferred: persistent-mode' });
    // Other winners, a context stop included, still pass the persistent-mode reason on in full.
    expect(
      combineStopOutputs([
        result('context-guard-stop', 'block', { decision: 'block', reason: 'X' }),
        result('persistent-mode', 'block', { decision: 'block', reason: 'P' }),
      ]),
    ).toEqual({ decision: 'block', reason: 'X\nP\nDeferred: persistent-mode' });
    expect(
      combineStopOutputs([
        result('workflow-drift-guard', 'block', { decision: 'block', reason: 'W' }),
        result('persistent-mode', 'block', { decision: 'block', reason: 'P' }),
      ]),
    ).toEqual({ decision: 'block', reason: 'W\nP\nDeferred: persistent-mode' });
  });

  it('carries the instruction of a deferred block without a reason, and prefers the reason when both are set', () => {
    const instruction = { hookEventName: 'Stop', additionalContext: 'U' };
    expect(
      combineStopOutputs([
        result('context-guard-stop', 'block', { decision: 'block', reason: 'X' }),
        result('persistent-mode', 'block', { decision: 'block', hookSpecificOutput: instruction }),
      ]),
    ).toEqual({ decision: 'block', reason: 'X\nU\nDeferred: persistent-mode' });
    expect(
      combineStopOutputs([
        result('context-guard-stop', 'block', { decision: 'block', reason: 'X' }),
        result('persistent-mode', 'block', { decision: 'block', reason: 'P', hookSpecificOutput: instruction }),
      ]),
    ).toEqual({ decision: 'block', reason: 'X\nP\nDeferred: persistent-mode' });
    // A budget stop still leaves persistent-mode out, instruction included.
    expect(
      combineStopOutputs([
        result('budget-guard', 'block', { decision: 'block', reason: 'B' }),
        result('persistent-mode', 'block', { decision: 'block', hookSpecificOutput: instruction }),
      ]),
    ).toEqual({ decision: 'block', reason: 'B\nDeferred: persistent-mode' });
  });

  it('gives a single block with the joined system messages of all sources', () => {
    const output = combineStopOutputs([
      result('budget-guard', 'continue', { continue: true, systemMessage: 'B' }),
      result('persistent-mode', 'block', { decision: 'block', reason: 'P' }),
      result('code-simplifier', 'continue', { continue: true, systemMessage: 'C' }),
    ]);

    expect(output).toEqual({ decision: 'block', reason: 'P', systemMessage: 'B\nC' });
  });

  it('strips the team question field and passes the question text once', () => {
    const field = { teamQuestion: { text: TEAM_QUESTION, path: '/unused', messageIds: ['q1'] } };
    expect(
      combineStopOutputs([result('persistent-mode', 'block', { decision: 'block', reason: `P\n${TEAM_QUESTION}`, ...field })]),
    ).toEqual({ decision: 'block', reason: `P\n${TEAM_QUESTION}` });
    expect(
      combineStopOutputs([
        result('context-guard-stop', 'block', { decision: 'block', reason: 'X' }),
        result('persistent-mode', 'block', { decision: 'block', reason: `P\n${TEAM_QUESTION}`, ...field }),
      ]),
    ).toEqual({ decision: 'block', reason: `X\nP\n${TEAM_QUESTION}\nDeferred: persistent-mode` });
    // A budget stop keeps the question of persistent-mode and leaves out its own text.
    expect(
      combineStopOutputs([
        result('budget-guard', 'block', { decision: 'block', reason: 'B' }),
        result('persistent-mode', 'block', { decision: 'block', reason: `P\n${TEAM_QUESTION}`, ...field }),
      ]),
    ).toEqual({ decision: 'block', reason: `B\n${TEAM_QUESTION}\nDeferred: persistent-mode` });
    expect(
      combineStopOutputs([
        result('persistent-mode', 'block', { decision: 'block', reason: `P\n${TEAM_QUESTION}`, ...field }),
        result('workflow-drift-guard', 'stop', { continue: false, stopReason: 'S' }),
      ]),
    ).toEqual({ continue: false, stopReason: 'S' });
  });
});
