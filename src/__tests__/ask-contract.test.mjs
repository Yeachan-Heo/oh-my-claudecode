/**
 * AskUserQuestion contract in pre-tool-enforcer.mjs (opt-in OMC_ASK_CONTRACT=1).
 *
 * The deep-interview state is written by the real state_write handler with the payload shape of
 * skills/deep-interview/SKILL.md, so the root fields the hook reads are the ones a model really produces.
 * Each case runs the real hook script. A refused question must leave no notification behind: the fake
 * plugin root below records every notify call in a file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { stateWriteTool } from '../tools/state-tools.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HOOK = join(ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ask-contract-s1';
const OTHER_SESSION = 'ask-contract-s2';
const STALE_MS = 3 * 60 * 60 * 1000;

const Q = (question, labels = ['Yes', 'No']) => ({
  question,
  header: 'Question',
  multiSelect: false,
  options: labels.map((label) => ({ label, description: `${label} option` })),
});
const VALID = [Q('Should the export include archived records?')];
const TWO = [Q('Which storage backend?', ['Postgres', 'SQLite']), Q('Which auth method?', ['Password', 'SSO'])];

describe('AskUserQuestion contract (OMC_ASK_CONTRACT)', () => {
  let dir;
  let pluginRoot;
  let notifiedLog;
  let previousCwd;
  let allowed;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ask-contract-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    pluginRoot = join(dir, 'plugin');
    mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
    notifiedLog = join(pluginRoot, 'notified.log');
    writeFileSync(
      join(pluginRoot, 'dist', 'notifications', 'index.js'),
      `import { appendFileSync } from 'node:fs';\n` +
        `export async function notify(type, payload) { appendFileSync(${JSON.stringify(notifiedLog)}, type + '\\n'); }\n`,
    );
    allowed = false;
    previousCwd = process.cwd();
    process.chdir(dir);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    // An allowed question starts a detached notify child that writes its log after the hook has exited. The retries of rmSync do not
    // list a directory again, so a log that appears during the cleanup would fail it with ENOTEMPTY.
    if (allowed) await expect.poll(() => existsSync(notifiedLog), { timeout: 10_000, interval: 25 }).toBe(true);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  function hookEnv(extra = {}) {
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: join(dir, 'config'),
      CLAUDE_CONFIG_DIR: join(dir, 'claude'),
      NODE_NO_WARNINGS: '1',
      OMC_DISABLE_MULTIREPO: '1',
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '0',
      OMC_ASK_CONTRACT: '1',
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }

  function askHook(questions, { session = SESSION, env } = {}) {
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions },
        tool_use_id: `toolu_${session}`,
        cwd: dir,
        session_id: session,
        permission_mode: 'default',
      }),
      cwd: dir,
      env: env ?? hookEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    let json = null;
    try { json = JSON.parse(result.stdout); } catch { /* not JSON */ }
    if (json?.hookSpecificOutput?.permissionDecision !== 'deny') allowed = true;
    return {
      decision: json?.hookSpecificOutput?.permissionDecision,
      reason: String(json?.hookSpecificOutput?.permissionDecisionReason ?? ''),
    };
  }

  // The payload of the first state_write in skills/deep-interview/SKILL.md, through the real handler.
  async function writeInterviewState({ session = SESSION, threshold = true, frontier, topology } = {}) {
    const state = {
      interview_id: 'ask-contract-interview',
      type: 'greenfield',
      initial_idea: 'Build an export tool',
      initial_context_summary: null,
      rounds: [],
      current_ambiguity: 1.0,
      threshold: 0.2,
      codebase_context: null,
      topology: topology ?? { status: 'pending', confirmed_at: null, components: [], deferrals: [], last_targeted_component_id: null },
      challenge_modes_used: [],
      ontology_snapshots: [],
    };
    if (threshold) state.threshold_source = 'default';
    if (frontier !== undefined) state.frontier_mode = frontier;
    const result = await stateWriteTool.handler({
      mode: 'deep-interview',
      active: true,
      current_phase: 'deep-interview',
      session_id: session,
      workingDirectory: dir,
      state,
    });
    expect(result.isError).not.toBe(true);
  }

  const stateFile = (session) => join(dir, '.omc', 'state', 'sessions', session, 'deep-interview-state.json');

  function ageState(session, msAgo) {
    const path = stateFile(session);
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state._meta.updatedAt = new Date(Date.now() - msAgo).toISOString();
    writeFileSync(path, JSON.stringify(state));
  }

  it('refuses a blank question text (ASK_EMPTY_QUESTION)', () => {
    const r = askHook([Q('   ')]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_EMPTY_QUESTION');
  });

  it('refuses an Other option, the host adds its own (ASK_PSEUDO_OTHER)', () => {
    const r = askHook([Q('Pick one', ['Yes', 'Other'])]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_PSEUDO_OTHER');
  });

  it('refuses a blank option label (ASK_EMPTY_OPTION)', () => {
    const r = askHook([Q('Pick one', ['Yes', ' '])]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_EMPTY_OPTION');
  });

  it('refuses two options with the same label regardless of case (ASK_DUPLICATE_OPTION)', () => {
    const r = askHook([Q('Pick one', ['Yes', 'YES'])]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_DUPLICATE_OPTION');
  });

  it('refuses an empty question list (ASK_NO_QUESTIONS)', () => {
    const r = askHook([]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_NO_QUESTIONS');
  });

  it('allows a valid question without interview state', () => {
    expect(askHook(VALID).decision).not.toBe('deny');
  });

  it('refuses a question while the interview state has no threshold_source (DI_NO_THRESHOLD)', async () => {
    await writeInterviewState({ threshold: false });
    const r = askHook(VALID);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('DI_NO_THRESHOLD');
  });

  it('refuses two questions per round without frontier_mode (DI_BATCHED)', async () => {
    await writeInterviewState({ frontier: undefined });
    const r = askHook(TWO);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('DI_BATCHED');
    expect(r.reason).toContain('ask one question per round or set frontier_mode');
  });

  it('allows two questions per round with frontier_mode true', async () => {
    await writeInterviewState({ frontier: true });
    expect(askHook(TWO).decision).not.toBe('deny');
  });

  it('refuses a confirmed topology without confirmed_at (DI_TOPOLOGY_INCOMPLETE)', async () => {
    await writeInterviewState({
      frontier: false,
      topology: { status: 'confirmed', confirmed_at: null, components: [], deferrals: [], last_targeted_component_id: null },
    });
    const r = askHook(VALID);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('DI_TOPOLOGY_INCOMPLETE');
  });

  it('skips the round checks for a stale interview state', async () => {
    await writeInterviewState({ frontier: false });
    ageState(SESSION, STALE_MS);
    expect(askHook(TWO).decision).not.toBe('deny');
  });

  it('skips the round checks when the state belongs to another session', async () => {
    await writeInterviewState({ session: OTHER_SESSION, frontier: false });
    expect(askHook(TWO, { session: SESSION }).decision).not.toBe('deny');
  });

  it('skips the round checks on an unreadable state but keeps the content checks', async () => {
    mkdirSync(join(dir, '.omc', 'state', 'sessions', SESSION), { recursive: true });
    writeFileSync(stateFile(SESSION), '{ not json');
    expect(askHook(TWO).decision).not.toBe('deny');
    const r = askHook([Q(' ')]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('ASK_EMPTY_QUESTION');
  });

  it('does not notify the user about a refused question', async () => {
    const r = askHook([Q('   ')]);
    expect(r.decision).toBe('deny');
    // A refused question starts no notify child; the wait only guards a child that would be started late.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(notifiedLog)).toBe(false);
  });

  it('notifies the user about an allowed question', async () => {
    expect(askHook(VALID).decision).not.toBe('deny');
    // The detached notify child writes the log after the hook has exited.
    await expect.poll(() => existsSync(notifiedLog), { timeout: 10_000, interval: 25 }).toBe(true);
  });

  it('applies no content check when the switch is off', () => {
    const r = askHook([Q('   ')], { env: hookEnv({ OMC_ASK_CONTRACT: undefined }) });
    expect(r.decision).not.toBe('deny');
  });
});
