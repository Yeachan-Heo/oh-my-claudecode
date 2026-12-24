/**
 * AskUserQuestion guard during an ultragoal run (opt-in OMC_ULTRAGOAL_ASK_GUARD=1) in pre-tool-enforcer.mjs, and the
 * blocker marker that post-tool-verifier.mjs writes after a successful `omc ultragoal record-user-blocker`.
 *
 * Each case runs the real hook scripts. ALLOW_ULTRAGOAL_WITHOUT_GOAL=1 is set for the question cases, so the /goal guard
 * (which runs first) does not refuse the call for its own reason.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PRE_HOOK = join(ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const POST_HOOK = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
const SESSION = 'ultragoal-ask-s1';
const OTHER_SESSION = 'ultragoal-ask-s2';
const BLOCKER_CMD = 'omc ultragoal record-user-blocker --goal-id g1 --evidence "the production database password is needed and only the user has it"';

const Q = (question) => ({
  question,
  header: 'Question',
  multiSelect: false,
  options: [{ label: 'Yes', description: 'Yes option' }, { label: 'No', description: 'No option' }],
});
const ONE = [Q('Which region should the bucket use?')];
const TWO = [Q('Which region should the bucket use?'), Q('Which tier should the bucket use?')];

describe('ultragoal AskUserQuestion guard (OMC_ULTRAGOAL_ASK_GUARD)', () => {
  let dir;
  let previousCwd;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ultragoal-ask-guard-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    previousCwd = process.cwd();
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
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
      OMC_ULTRAGOAL_ASK_GUARD: '1',
      OMC_JEV_STOP_PROGRESS: '1',
      OMC_JEV_LOG_DIR: join(dir, 'jev-log'),
      ALLOW_ULTRAGOAL_WITHOUT_GOAL: '1',
    };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }

  const sessionDir = (session) => join(dir, '.omc', 'state', 'sessions', session);
  const markerPath = (session) => join(sessionDir(session), 'ultragoal-ask-guard.json');
  const journalPath = () => join(dir, 'jev-log', 'ultragoal-ask-guard.jsonl');

  function writeUltragoalState(session, extra = {}) {
    const now = new Date().toISOString();
    mkdirSync(sessionDir(session), { recursive: true });
    writeFileSync(join(sessionDir(session), 'ultragoal-state.json'), JSON.stringify({
      active: true,
      current_phase: 'executing',
      session_id: session,
      started_at: now,
      updated_at: now,
      last_checked_at: now,
      ...extra,
    }));
  }

  function runHook(script, payload, env) {
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ cwd: dir, ...payload }),
      cwd: dir,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    let json = null;
    try { json = JSON.parse(result.stdout); } catch { /* not JSON */ }
    return {
      status: result.status,
      json,
      decision: json?.hookSpecificOutput?.permissionDecision,
      reason: String(json?.hookSpecificOutput?.permissionDecisionReason ?? ''),
    };
  }

  function askHook(questions, { session = SESSION, env, agentId } = {}) {
    return runHook(PRE_HOOK, {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions },
      tool_use_id: `toolu_${session}_${Math.random().toString(36).slice(2)}`,
      session_id: session,
      permission_mode: 'default',
      ...(agentId ? { agent_id: agentId } : {}),
    }, env ?? hookEnv());
  }

  function bashHook(command, { session = SESSION, env } = {}) {
    return runHook(PRE_HOOK, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: `toolu_bash_${Math.random().toString(36).slice(2)}`,
      session_id: session,
      permission_mode: 'default',
    }, env ?? hookEnv());
  }

  // The PostToolUse payload of a Bash call that ran; the hook sees only the successful calls.
  function postBash(command, { session = SESSION, env } = {}) {
    return runHook(POST_HOOK, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: { stdout: 'ok', stderr: '', interrupted: false },
      tool_use_id: `toolu_post_${Math.random().toString(36).slice(2)}`,
      session_id: session,
      permission_mode: 'default',
    }, env ?? hookEnv());
  }

  function journalRows() {
    if (!existsSync(journalPath())) return [];
    return readFileSync(journalPath(), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  it('refuses a question during an active run with no blocker recorded, and names the blocker route', () => {
    writeUltragoalState(SESSION);
    const r = askHook(ONE);
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('record-user-blocker');
    expect(r.reason).toContain('BLOCKED:');
  });

  it('admits one question after a recorded blocker, then refuses the next one', () => {
    writeUltragoalState(SESSION);
    const recorded = postBash(BLOCKER_CMD);
    expect(recorded.status, recorded.reason).toBe(0);
    expect(existsSync(markerPath(SESSION))).toBe(true);

    expect(askHook(ONE).decision).not.toBe('deny');
    expect(existsSync(markerPath(SESSION))).toBe(false);
    expect(askHook(ONE).decision).toBe('deny');
  });

  it('refuses a call with two questions after a recorded blocker, and admits a later call with one', () => {
    writeUltragoalState(SESSION);
    postBash(BLOCKER_CMD);

    const refused = askHook(TWO);
    expect(refused.decision).toBe('deny');
    expect(refused.reason).toContain('exactly one question');
    expect(existsSync(markerPath(SESSION))).toBe(true);

    expect(askHook(ONE).decision).not.toBe('deny');
  });

  it('passes the question and logs one would-deny row when OMC_JEV_STOP_PROGRESS is off', () => {
    writeUltragoalState(SESSION);
    const r = askHook(ONE, { env: hookEnv({ OMC_JEV_STOP_PROGRESS: undefined }) });
    expect(r.decision).not.toBe('deny');
    const rows = journalRows();
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ point: 'ultragoal-ask-guard', decision: 'would-deny' });
  });

  it('passes a question while the state awaits confirmation with a fresh timestamp', () => {
    writeUltragoalState(SESSION, { awaiting_confirmation: true, awaiting_confirmation_set_at: new Date().toISOString() });
    expect(askHook(ONE).decision).not.toBe('deny');
  });

  it('passes a question from a session that does not own the active state', () => {
    writeUltragoalState(OTHER_SESSION);
    expect(askHook(ONE, { session: SESSION }).decision).not.toBe('deny');
  });

  it('passes a question from a subagent (hook input with agent_id)', () => {
    writeUltragoalState(SESSION);
    expect(askHook(ONE, { agentId: 'agent-1' }).decision).not.toBe('deny');
  });

  it('passes every question when the switch is off', () => {
    writeUltragoalState(SESSION);
    expect(askHook(ONE, { env: hookEnv({ OMC_ULTRAGOAL_ASK_GUARD: undefined }) }).decision).not.toBe('deny');
    expect(existsSync(journalPath())).toBe(false);
  });

  it('lets the recording command through the /goal guard during an active run', () => {
    writeUltragoalState(SESSION);
    const r = bashHook(BLOCKER_CMD, { env: hookEnv({ ALLOW_ULTRAGOAL_WITHOUT_GOAL: undefined }) });
    expect(r.decision).not.toBe('deny');
  });

  it('does not treat a chained command as the recording command', () => {
    writeUltragoalState(SESSION);
    postBash(`${BLOCKER_CMD} && npm test`);
    expect(existsSync(markerPath(SESSION))).toBe(false);
  });

  it('writes no marker for another ultragoal command', () => {
    writeUltragoalState(SESSION);
    postBash('omc ultragoal status');
    expect(existsSync(markerPath(SESSION))).toBe(false);
  });

  it('writes no marker when the switch is off', () => {
    writeUltragoalState(SESSION);
    postBash(BLOCKER_CMD, { env: hookEnv({ OMC_ULTRAGOAL_ASK_GUARD: undefined }) });
    expect(existsSync(markerPath(SESSION))).toBe(false);
  });
});
