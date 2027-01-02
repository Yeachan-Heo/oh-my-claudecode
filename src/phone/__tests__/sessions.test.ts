/**
 * `omc phone prompt` and `omc phone check` in src/phone/sessions.ts: the states of a reply, the body read from a file, the turn
 * waited for, and the checks before a prompt. The coordinator is a fake, and the host is a fake `claude` script; no real session,
 * claude or network is reached.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoordinatorError } from '../../coordinator/envelope.js';
import { registerSession, sendPrompt, waitTurn } from '../../coordinator/turns.js';
import { checkSession, promptSession, PROMPT_DEFAULT_WAIT_MS, PROMPT_MAX_WAIT_MS } from '../sessions.js';

vi.mock('../../coordinator/turns.js', () => ({
  registerSession: vi.fn(),
  sendPrompt: vi.fn(),
  waitTurn: vi.fn(),
}));

const SESSION = 'session-test-0001';
const PROMPT = 'Check the open tasks, please.';
const ENV: NodeJS.ProcessEnv = { OMC_TEST_MARKER: 'sessions' };

let dir: string;
let bodyFile: string;

beforeEach(() => {
  vi.clearAllMocks();
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-sessions-')));
  bodyFile = join(dir, 'body.txt');
  writeFileSync(bodyFile, PROMPT);
  vi.mocked(registerSession).mockReturnValue({ key: SESSION, registered: true });
  vi.mocked(sendPrompt).mockReturnValue({ key: SESSION, after_seq: 7, id: 'abc123', forked: false });
  vi.mocked(waitTurn).mockResolvedValue({ completed: true, turn_id: 8, last_assistant_message: 'Two tasks are open.' });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('promptSession: a new prompt from a file', () => {
  it('registers the session, sends the file content as the prompt, and waits for the turn after the send', async () => {
    const reply = await promptSession({ session: SESSION, bodyFile, waitMs: 60_000 }, ENV);
    expect(reply).toEqual({ state: 'done', turn: '8', text: 'Two tasks are open.' });
    expect(registerSession).toHaveBeenCalledWith({ session_id: SESSION }, ENV);
    expect(sendPrompt).toHaveBeenCalledWith({ session: SESSION, prompt: PROMPT }, ENV);
    expect(waitTurn).toHaveBeenCalledWith({ session: SESSION }, ENV, 7, 60_000);
  });

  it('waits the longest time when no wait is given', async () => {
    await promptSession({ session: SESSION, bodyFile }, ENV);
    expect(waitTurn).toHaveBeenCalledWith({ session: SESSION }, ENV, 7, PROMPT_DEFAULT_WAIT_MS);
    expect(PROMPT_DEFAULT_WAIT_MS).toBe(PROMPT_MAX_WAIT_MS);
  });

  it('reports working, with the turn to wait for again, when the wait runs out', async () => {
    vi.mocked(waitTurn).mockResolvedValueOnce({ timed_out: true });
    expect(await promptSession({ session: SESSION, bodyFile, waitMs: 1_000 }, ENV)).toEqual({ state: 'working', turn: '7', text: '' });
  });

  it('reports blocked when the session waits for an answer at the computer', async () => {
    vi.mocked(waitTurn).mockResolvedValueOnce({ blocked: true, waiting_for: 'permission' });
    expect(await promptSession({ session: SESSION, bodyFile }, ENV)).toEqual({ state: 'blocked', turn: '7', text: '' });
  });

  it('reports lost when the wait fails with a coordinator error', async () => {
    vi.mocked(waitTurn).mockRejectedValueOnce(new CoordinatorError('turn_failed', 'the turn failed: internal'));
    expect(await promptSession({ session: SESSION, bodyFile }, ENV)).toEqual({ state: 'lost', turn: '7', text: '' });
  });

  it('reports failed, and waits for nothing, when the session is busy', async () => {
    vi.mocked(sendPrompt).mockImplementationOnce(() => {
      throw new CoordinatorError('session_busy', 'the session is working; wait for its turn to end');
    });
    expect(await promptSession({ session: SESSION, bodyFile }, ENV)).toEqual({ state: 'failed', turn: null, text: '' });
    expect(waitTurn).not.toHaveBeenCalled();
  });

  it('reports failed, and sends nothing, when the session cannot be registered', async () => {
    vi.mocked(registerSession).mockImplementationOnce(() => {
      throw new CoordinatorError('hooks_not_enabled', 'register_session needs coordinator.enabled');
    });
    expect(await promptSession({ session: SESSION, bodyFile }, ENV)).toEqual({ state: 'failed', turn: null, text: '' });
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('lets an error that is not a coordinator refusal through', async () => {
    vi.mocked(sendPrompt).mockImplementationOnce(() => {
      throw new TypeError('unexpected');
    });
    await expect(promptSession({ session: SESSION, bodyFile }, ENV)).rejects.toThrow('unexpected');
  });

  it('fails before anything is sent when the body file does not exist', async () => {
    await expect(promptSession({ session: SESSION, bodyFile: join(dir, 'missing.txt') }, ENV)).rejects.toThrow();
    expect(registerSession).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('replies with exactly the state, the turn and the text', async () => {
    const reply = await promptSession({ session: SESSION, bodyFile }, ENV);
    expect(Object.keys(reply).sort()).toEqual(['state', 'text', 'turn']);
  });
});

describe('promptSession: waiting for a turn of an earlier prompt', () => {
  it('waits for the turn given, and registers and sends nothing', async () => {
    const reply = await promptSession({ session: SESSION, turn: '12', waitMs: 5_000 }, ENV);
    expect(reply.state).toBe('done');
    expect(waitTurn).toHaveBeenCalledWith({ session: SESSION }, ENV, 12, 5_000);
    expect(registerSession).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('refuses a turn that is not a whole number, before it waits', async () => {
    await expect(promptSession({ session: SESSION, turn: '7a' })).rejects.toThrow(RangeError);
    expect(waitTurn).not.toHaveBeenCalled();
  });
});

describe('promptSession: the request', () => {
  it('takes exactly one of a body file and a turn', async () => {
    await expect(promptSession({ session: SESSION })).rejects.toThrow(RangeError);
    await expect(promptSession({ session: SESSION, bodyFile, turn: '3' })).rejects.toThrow(RangeError);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(waitTurn).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, PROMPT_MAX_WAIT_MS + 1])('refuses the wait %s', async (waitMs) => {
    await expect(promptSession({ session: SESSION, bodyFile, waitMs })).rejects.toThrow(RangeError);
    expect(registerSession).not.toHaveBeenCalled();
  });
});

describe('checkSession: the checks before a prompt, with nothing registered and nothing sent', () => {
  const SESSION_ID = '7c5dcf5d-1111-4222-8333-444455556666';
  const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const;
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let roots: string;
  let projectDir: string;
  let env: NodeJS.ProcessEnv;

  /** One row of `claude agents --json`: a background session that is done, in a directory under the roots. */
  function background(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { id: 'bg1234', sessionId: SESSION_ID, state: 'done', cwd: projectDir, ...extra };
  }

  /** An interactive session: it has a status, and no state. */
  function interactive(status: string): Record<string, unknown> {
    return { id: 'ia5678', sessionId: SESSION_ID, status, cwd: projectDir };
  }

  /** A fake `claude` that prints the rows as `claude agents --json` does, or exits with the code given. */
  function host(rows: Record<string, unknown>[], exitCode = 0): void {
    const output = join(home, 'agents.json');
    writeFileSync(output, JSON.stringify({ agents: rows }));
    const starter = join(home, 'claude.cjs');
    writeFileSync(
      starter,
      `#!${process.execPath}\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(output)}, 'utf8'));\nprocess.exit(${exitCode});\n`,
    );
    chmodSync(starter, 0o755);
    env = { ...process.env, OMC_JEV_SESSION_STARTER: starter, OMC_COORDINATOR_MCP_ROOTS: roots };
  }

  /** Writes the config the coordinator reads; coordinator.enabled is the value given. */
  function coordinator(enabled: boolean): void {
    mkdirSync(join(home, 'claude'), { recursive: true });
    writeFileSync(join(home, 'claude', '.omc-config.json'), JSON.stringify({ coordinator: { enabled } }));
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-check-')));
    roots = join(home, 'roots');
    projectDir = join(roots, 'project');
    mkdirSync(projectDir, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
    coordinator(true);
    host([background()]);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('accepts a background session that is done, under the roots, and registers and sends nothing', () => {
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: true, code: null });
    expect(registerSession).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ['working', 'session_busy'],
    ['blocked', 'waiting_for_input'],
    ['failed', 'session_not_running'],
  ])('refuses a background session whose state is %s with %s', (state, code) => {
    host([background({ state })]);
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: false, code });
  });

  it.each([
    ['idle', 'session_not_background'],
    ['busy', 'session_busy'],
    ['waiting', 'waiting_for_input'],
  ])('refuses an interactive session whose status is %s with %s', (status, code) => {
    host([interactive(status)]);
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: false, code });
  });

  it('refuses a session that is not on the host list with session_not_found', () => {
    host([background()]);
    expect(checkSession('7c5dcf5d-9999-4222-8333-444455556666', env)).toEqual({ ok: false, code: 'session_not_found' });
  });

  it('takes the full session id as the address: the short id of a row is not found', () => {
    host([background()]);
    expect(checkSession('bg1234', env)).toEqual({ ok: false, code: 'session_not_found' });
  });

  it('refuses a session whose directory is outside the roots with root_not_allowed', () => {
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere);
    host([background({ cwd: elsewhere })]);
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: false, code: 'root_not_allowed' });
  });

  it('refuses with hooks_not_enabled when coordinator.enabled is false', () => {
    coordinator(false);
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: false, code: 'hooks_not_enabled' });
  });

  it('refuses a session id that is not a coordinator key with session_id_invalid', () => {
    expect(checkSession('not a key', env)).toEqual({ ok: false, code: 'session_id_invalid' });
  });

  it('refuses with host_read_failed when claude agents --json fails', () => {
    host([], 3);
    expect(checkSession(SESSION_ID, env)).toEqual({ ok: false, code: 'host_read_failed' });
  });
});
