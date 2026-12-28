import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { captureWish } from '../../scripts/lib/wishlist.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'session-start.mjs');
const SESSION = 'lean-native-session';

// Text of each block the lean worker start skips, and the text of the blocks it keeps.
const SKIPPED = {
  wiki: '[LLM Wiki:',
  ralph: '[RALPH LOOP RESTORED]',
  pendingTasks: '[PENDING TASKS DETECTED]',
  hud: 'HUD not configured',
  wishes: '[WISHES 1 open]',
};
const KEPT = {
  routing: '[MODEL ROUTING OVERRIDE',
  projectMemory: '[PROJECT MEMORY]',
  testCommand: 'test=pytest',
  notepad: 'Lean notepad line: keep this.',
};
const NATIVE_LINE = 'For a plain request, use /init, /code-review or /security-review';

interface StartOutput {
  context: string;
  system: string;
}

function runHook(project: string, home: string, stateDir: string, env: Record<string, string> = {}, source = 'startup'): StartOutput {
  const stdout = execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: SESSION, cwd: project }),
    encoding: 'utf-8',
    // Only the names the hook needs: a variable of the shell that runs the tests (OMC_TEAM_WORKER, the switches) must not change what
    // this test sees.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      XDG_STATE_HOME: join(home, '.local', 'state'),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_NOTIFY: '0',
      OMC_STATE_DIR: stateDir,
      NODE_ENV: 'test',
      ...env,
    },
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout) as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  return { context: parsed.hookSpecificOutput?.additionalContext ?? '', system: parsed.systemMessage ?? '' };
}

describe('lean team worker start and the native-first line', () => {
  let root: string;
  let project: string;
  let home: string;
  let stateDir: string;
  let omcRoot: string;
  let previousStateDir: string | undefined;

  // The blocks a lead start shows for this project; a worker start with the lean switches on must drop the skipped ones.
  const leadEnv = { OMC_ROUTING_FORCE_INHERIT: 'true', OMC_WISHLIST: '1' };
  const workerEnv = { ...leadEnv, OMC_TEAM_WORKER: 'worker-1' };
  const leanEnv = { ...workerEnv, OMC_WORKER_LEAN_START: '1' };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-start-lean-'));
    project = join(root, 'app');
    home = join(root, 'home');
    stateDir = join(root, 'state');
    mkdirSync(project, { recursive: true });
    // A repository is a workspace; the pyproject.toml makes the project memory detect a test command.
    execFileSync('git', ['init', '-q', project]);
    writeFileSync(join(project, 'pyproject.toml'), '[project]\nname = "lean-app"\n');
    mkdirSync(home, { recursive: true });
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    omcRoot = getOmcRoot(project);

    // Blocks the lead start shows: an active ralph loop of this session, an open todo, a notepad priority, a wiki page and index, a wish.
    const sessionDir = join(omcRoot, 'state', 'sessions', SESSION);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'ralph-state.json'),
      JSON.stringify({ active: true, session_id: SESSION, prompt: 'Lean ralph task', iteration: 2, max_iterations: 5 }),
    );
    writeFileSync(join(omcRoot, 'todos.json'), JSON.stringify({ todos: [{ id: '1', content: 'Lean todo', status: 'pending' }] }));
    writeFileSync(join(omcRoot, 'notepad.md'), '# Notepad\n\n## Priority Context\n\nLean notepad line: keep this.\n\n## Other\n');
    const wikiDir = join(omcRoot, 'wiki');
    mkdirSync(wikiDir, { recursive: true });
    writeFileSync(join(wikiDir, 'index.md'), '# Wiki Index\n\n- [Lean page](lean-page.md)\n');
    writeFileSync(join(wikiDir, 'lean-page.md'), '# Lean page\n\nLean page text.\n');
    captureWish(omcRoot, { wish_key: 'lean-wish-1', kind: 'question', text: 'Lean wish text', evidence: 'scripts/session-start.mjs:1' });
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('lead and worker on one project: the lead shows each skipped block, the lean worker start drops them', () => {
    const lead = runHook(project, home, stateDir, leadEnv);
    for (const text of Object.values(SKIPPED)) expect(lead.context + lead.system).toContain(text);

    const worker = runHook(project, home, stateDir, leanEnv);
    for (const text of Object.values(SKIPPED)) expect(worker.context + worker.system).not.toContain(text);
  });

  it('skips each block that the fixture above makes present in a lead start', () => {
    const worker = runHook(project, home, stateDir, leanEnv);
    const shown = worker.context + worker.system;
    expect(shown).not.toContain(SKIPPED.wiki);
    expect(shown).not.toContain(SKIPPED.ralph);
    expect(shown).not.toContain(SKIPPED.pendingTasks);
    expect(shown).not.toContain(SKIPPED.hud);
    expect(shown).not.toContain(SKIPPED.wishes);
  });

  it('keeps the model routing override, project memory with its test command, and the notepad in a lean worker start', () => {
    const worker = runHook(project, home, stateDir, leanEnv);
    expect(worker.context).toContain(KEPT.routing);
    expect(worker.context).toContain(KEPT.projectMemory);
    expect(worker.context).toContain(KEPT.testCommand);
    expect(worker.context).toContain(KEPT.notepad);
  });

  it('ends a lean worker start without a leftover advisory child', () => {
    // A rescan or wiki child that stays connected keeps the hook alive past execFileSync's timeout, which then throws.
    expect(() => runHook(project, home, stateDir, leanEnv)).not.toThrow();
  });

  it('leaves the lead start unchanged when only OMC_WORKER_LEAN_START is set, because the lead has no OMC_TEAM_WORKER', () => {
    const lead = runHook(project, home, stateDir, { ...leadEnv, OMC_WORKER_LEAN_START: '1' });
    for (const text of Object.values(SKIPPED)) expect(lead.context + lead.system).toContain(text);
    for (const text of Object.values(KEPT)) expect(lead.context).toContain(text);
  });

  it('with both switches off, a worker start keeps every block a lead start shows', () => {
    const worker = runHook(project, home, stateDir, workerEnv);
    for (const text of Object.values(SKIPPED)) expect(worker.context + worker.system).toContain(text);
    for (const text of Object.values(KEPT)) expect(worker.context).toContain(text);
    expect(worker.context).not.toContain(NATIVE_LINE);
  });

  it('adds the native-first line to a main session with OMC_NATIVE_FIRST=1', () => {
    const lead = runHook(project, home, stateDir, { ...leadEnv, OMC_NATIVE_FIRST: '1' });
    expect(lead.context).toContain(NATIVE_LINE);
    expect(lead.context).toContain('OMC when the user names OMC');
  });

  it('adds no native-first line to a team worker, even with OMC_NATIVE_FIRST=1', () => {
    const worker = runHook(project, home, stateDir, { ...workerEnv, OMC_NATIVE_FIRST: '1' });
    expect(worker.context).not.toContain(NATIVE_LINE);
  });

  it('keeps the native-first line inside the start budget', () => {
    const budget = 700;
    const lead = runHook(project, home, stateDir, { ...leadEnv, OMC_NATIVE_FIRST: '1', OMC_SESSION_START_CONTEXT_BUDGET: String(budget) });
    expect(lead.context.length).toBeLessThanOrEqual(budget);
  });
});
