import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent } from '../../../scripts/lib/coordinator-events.mjs';
import { callCoordinatorTool } from '../tools.js';
import { readRegistry, updateRegistry } from '../registry.js';
import { coordinatorStateDir } from '../paths.js';

// A stand-in for the claude command. The host rows come from FAKE_AGENTS (a JSON file the test rewrites), `--resume`
// prints the file named by FAKE_RESUME_OUTPUT, `logs` prints FAKE_LOGS, and every call is logged to ARGV_LOG.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === 'agents') process.stdout.write(fs.readFileSync(process.env.FAKE_AGENTS, 'utf8'));
else if (argv[0] === 'logs') process.stdout.write(fs.readFileSync(process.env.FAKE_LOGS, 'utf8'));
else if (argv[0] === 'stop') process.stdout.write('stopped\\n');
else if (argv.includes('--resume')) process.stdout.write(fs.readFileSync(process.env.FAKE_RESUME_OUTPUT, 'utf8'));
`;

const SESSION_ID = '7c5dcf5d-1111-4222-8333-444455556666';
let root: string;
let agents: string;
let resumeOutput: string;
let logsOutput: string;
let argvLog: string;
let claudeConfig: string;
const saved: Record<string, string | undefined> = {};
const CALL = { mutations: true };

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

function setHost(rows: unknown[]): void {
  writeFileSync(agents, JSON.stringify(rows));
}

function calls(): string[][] {
  if (!existsSync(argvLog)) return [];
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

/** Registers a started session directly in the registry (as start_session would), with a known full session id. */
function registerDirect(key: string, id: string, withSessionId: boolean): void {
  const now = new Date().toISOString();
  updateRegistry((entries) => ({
    entries: [...entries, { key, id, sessionId: withSessionId ? SESSION_ID : null, settingsPath: join(root, `${key}.json`), cwd: root, idempotencyKey: null, name: key, profile: null, registered: false, forked: false, createdAt: now, updatedAt: now }],
    value: undefined,
  }));
  writeFileSync(join(root, `${key}.json`), JSON.stringify({ env: { OMC_COORDINATOR_SESSION_KEY: key } }));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-turns-'));
  const starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  agents = join(root, 'agents.json');
  resumeOutput = join(root, 'resume.txt');
  logsOutput = join(root, 'logs.txt');
  argvLog = join(root, 'argv.log');
  claudeConfig = join(root, 'claude-config');
  mkdirSync(claudeConfig, { recursive: true });
  writeFileSync(join(claudeConfig, '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
  setEnv({
    OMC_HOME: join(root, 'omc-home'),
    CLAUDE_CONFIG_DIR: claudeConfig,
    OMC_JEV_SESSION_STARTER: starter,
    OMC_COORDINATOR_MCP_ROOTS: root,
    ARGV_LOG: argvLog,
    FAKE_AGENTS: agents,
    FAKE_RESUME_OUTPUT: resumeOutput,
    FAKE_LOGS: logsOutput,
  });
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
  writeFileSync(resumeOutput, 'backgrounded \u00b7 7c5dcf5d\n');
  writeFileSync(logsOutput, 'turn text with token sk-abcdefghijklmnopqrstuvwxyz123456 inside\n');
  setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, name: 'alpha', state: 'done', status: 'idle' }]);
  rmSync(join(claudeConfig, '.omc-config.json'), { force: true });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const KEY = 'turn-key-a';

describe('send_prompt', () => {
  it('a session that is working refuses a prompt with session_busy and no resume', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, state: 'working', status: 'busy' }]);
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'next step' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'session_busy' } });
    expect(calls().some((argv) => argv.includes('--resume'))).toBe(false);
  });

  it('a blocked session refuses with waiting_for_input and the wait it is in', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, state: 'blocked', status: 'idle', waitingFor: 'permission: Bash' }]);
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'next step' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'waiting_for_input' } });
    expect((result as { error: { message: string } }).error.message).toContain('permission: Bash');
  });

  it('a prompt starting with / or ! is refused before any host call', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    for (const prompt of ['/clear', '!ls']) {
      const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt }, CALL);
      expect(result).toMatchObject({ ok: false, error: { code: 'prompt_not_allowed' } });
    }
    expect(calls()).toHaveLength(0);
  });

  it('a prompt that starts with a dash is refused as an argument before any host call or resume', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    for (const prompt of ['--dangerously-skip-permissions', '--permission-mode=bypassPermissions', '--settings=/tmp/x.json', ' -x']) {
      const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt }, CALL);
      expect(result).toMatchObject({ ok: false, error: { code: 'argument_not_allowed' } });
    }
    expect(calls()).toHaveLength(0);
  });

  it('a session without its full session id refuses with session_id_pending', async () => {
    registerDirect(KEY, '7c5dcf5d', false);
    setHost([{ id: '7c5dcf5d', state: 'done', status: 'idle' }]);
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'next' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'session_id_pending' } });
  });

  it('a done session gets the resume with the full id and the same settings file, and returns the log end before the send as after_seq', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    appendCoordinatorEvent(KEY, { type: 'session_registered', session_id: SESSION_ID });
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'next step' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { after_seq: 1, forked: false, id: '7c5dcf5d' } });
    const [resume] = calls().filter((argv) => argv.includes('--resume'));
    expect(resume).toEqual(['--bg', '--resume', SESSION_ID, '--settings', join(root, `${KEY}.json`), 'next step']);
  });

  it('a copy under a new id is adopted by default: the registry takes the new id and forked is true', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    writeFileSync(resumeOutput, 'backgrounded \u00b7 bbbbbbbb\nnote: resumed as a copy of the session\n');
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'copy' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { forked: true, id: 'bbbbbbbb' } });
    expect(readRegistry().find((entry) => entry.key === KEY)).toMatchObject({ id: 'bbbbbbbb', forked: true });
  });

  it('with on_fork stop the copy is stopped and the call fails with session_forked and the new id', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    writeFileSync(resumeOutput, 'backgrounded \u00b7 cccccccc\nnote: resumed as a copy of the session\n');
    const result = await callCoordinatorTool('send_prompt', { session: KEY, prompt: 'copy', on_fork: 'stop' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'session_forked' } });
    expect((result as { error: { message: string } }).error.message).toContain('cccccccc');
    expect(calls().at(-1)).toEqual(['stop', 'cccccccc']);
  });
});

describe('wait_turn, read_turn and read_tail', () => {
  it('a turn_completed row alone does not end the wait while the host says working', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, state: 'working' }]);
    appendCoordinatorEvent(KEY, { type: 'turn_completed', session_id: SESSION_ID, last_assistant_message: 'early' });
    const result = await callCoordinatorTool('wait_turn', { session: KEY, after_seq: 0, timeout_ms: 300 }, CALL);
    expect(result).toMatchObject({ ok: true, data: { timed_out: true } });
  });

  it('turn_completed and state done end the wait with the text of the turn', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    appendCoordinatorEvent(KEY, { type: 'turn_completed', session_id: SESSION_ID, last_assistant_message: 'the report is written' });
    const result = await callCoordinatorTool('wait_turn', { session: KEY, after_seq: 0, timeout_ms: 2000 }, CALL);
    expect(result).toMatchObject({ ok: true, data: { completed: true, turn_id: 1, last_assistant_message: 'the report is written' } });
  });

  it('a blocked host state ends the wait with blocked and what it waits for', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, state: 'blocked', waitingFor: 'question: Which?' }]);
    const result = await callCoordinatorTool('wait_turn', { session: KEY, after_seq: 0, timeout_ms: 2000 }, CALL);
    expect(result).toMatchObject({ ok: true, data: { blocked: true, waiting_for: 'question: Which?' } });
  });

  it('a turn_failed row ends the wait with the turn_failed error', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    appendCoordinatorEvent(KEY, { type: 'turn_failed', session_id: SESSION_ID, error: 'rate_limit' });
    const result = await callCoordinatorTool('wait_turn', { session: KEY, after_seq: 0, timeout_ms: 2000 }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'turn_failed' } });
  });

  it('done with no event for three reads ends the wait with turn_ended_without_event', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    const result = await callCoordinatorTool('wait_turn', { session: KEY, after_seq: 0, timeout_ms: 5000 }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'turn_ended_without_event' } });
  });

  it('read_turn returns the text of the turn that ends at turn_id, and a missing turn is turn_not_found', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    appendCoordinatorEvent(KEY, { type: 'turn_completed', session_id: SESSION_ID, last_assistant_message: 'text one' });
    const listed = (await callCoordinatorTool('read_events', { session: KEY }, CALL)) as { data: { events: Array<{ seq: number; type: string }> } };
    const seq = listed.data.events.find((event) => event.type === 'turn_completed')?.seq ?? 0;
    expect(await callCoordinatorTool('read_turn', { session: KEY, turn_id: seq }, CALL)).toMatchObject({ ok: true, data: { last_assistant_message: 'text one' } });
    expect(await callCoordinatorTool('read_turn', { session: KEY, turn_id: 999 }, CALL)).toMatchObject({ ok: false, error: { code: 'turn_not_found' } });
  });

  it('read_tail returns the last lines of claude logs with the secret masked', async () => {
    registerDirect(KEY, '7c5dcf5d', true);
    const result = await callCoordinatorTool('read_tail', { session: KEY, lines: 5 }, CALL);
    expect(result).toMatchObject({ ok: true });
    const text = (result as { data: { text: string } }).data.text;
    expect(text).toContain('***');
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
  });
});

describe('register_session', () => {
  it('is refused with hooks_not_enabled while coordinator.enabled is off', async () => {
    const result = await callCoordinatorTool('register_session', { session_id: SESSION_ID }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'hooks_not_enabled' } });
  });

  it('with coordinator.enabled a host session is added with its session id as key and no gates', async () => {
    setHost([{ id: '7c5dcf5d', sessionId: SESSION_ID, name: 'alpha', state: 'done', status: 'idle', cwd: root }]);
    writeFileSync(join(claudeConfig, '.omc-config.json'), JSON.stringify({ coordinator: { enabled: true } }));
    const result = await callCoordinatorTool('register_session', { session_id: SESSION_ID }, CALL);
    expect(result).toMatchObject({ ok: true, data: { key: SESSION_ID, registered: true } });
    expect(readRegistry().find((entry) => entry.key === SESSION_ID)).toMatchObject({ registered: true, id: '7c5dcf5d' });
  });

  it('a session id that is not on the host is session_not_found', async () => {
    writeFileSync(join(claudeConfig, '.omc-config.json'), JSON.stringify({ coordinator: { enabled: true } }));
    const result = await callCoordinatorTool('register_session', { session_id: '99999999-0000-4000-8000-000000000000' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'session_not_found' } });
  });
});
