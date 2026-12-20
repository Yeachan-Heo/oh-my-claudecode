import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deckReply, deckStatus } from '../commands/deck.js';

// Fake binaries on PATH: `cmux` logs every call's argv and prints FAKE_CMUX_SCREEN for read-screen; `claude agents --json`
// prints FAKE_CLAUDE_AGENTS. No test reaches a real cmux or a real Claude Code host.
const FAKE_CMUX = `#!/bin/sh
echo "$*" >> "$FAKE_CMUX_LOG"
if [ "$1" = read-screen ]; then printf '%s' "$FAKE_CMUX_SCREEN"; fi
exit 0
`;
const FAKE_CLAUDE = `#!/bin/sh
printf '%s' "$FAKE_CLAUDE_AGENTS"
exit 0
`;

const SESSION = 'deck-session-7';
const SURFACE = 'surf-9';
const WORKSPACE = 'ws-4';
const ALIVE_PID = process.pid;
const DEAD_PID = 2147483646;

let root: string;
let binDir: string;
let logPath: string;
let saved: Record<string, string | undefined>;

const ENV_NAMES = ['PATH', 'OMC_HOME', 'FAKE_CMUX_LOG', 'FAKE_CMUX_SCREEN', 'FAKE_CLAUDE_AGENTS'];

function entryFile(session = SESSION): string {
  return join(root, 'omc', 'state', 'deck', `${session}.json`);
}

function writeEntry(overrides: Record<string, unknown> = {}, session = SESSION): void {
  mkdirSync(join(root, 'omc', 'state', 'deck'), { recursive: true });
  const entry = {
    id: 'evt-42',
    kind: 'permission',
    session_id: session,
    tool_name: 'Bash',
    question: null,
    cmux: { CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    host_pid: ALIVE_PID,
    created_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
  writeFileSync(entryFile(session), JSON.stringify(entry));
}

function setAgents(rows: unknown[]): void {
  process.env.FAKE_CLAUDE_AGENTS = JSON.stringify(rows);
}

function cmuxCalls(): string[] {
  return existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : [];
}

function sendCalls(): string[] {
  return cmuxCalls().filter((line) => line.startsWith('send-key-surface'));
}

const waitingPermission = [{ sessionId: SESSION, status: 'waiting', waitingFor: 'permission prompt' }];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-deck-'));
  binDir = join(root, 'bin');
  logPath = join(root, 'cmux.log');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'cmux'), FAKE_CMUX);
  writeFileSync(join(binDir, 'claude'), FAKE_CLAUDE);
  chmodSync(join(binDir, 'cmux'), 0o755);
  chmodSync(join(binDir, 'claude'), 0o755);
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
  process.env.OMC_HOME = join(root, 'omc');
  process.env.FAKE_CMUX_LOG = logPath;
  process.env.FAKE_CMUX_SCREEN = 'Bash(npm publish) needs permission';
  setAgents(waitingPermission);
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

function replyEnv(): NodeJS.ProcessEnv {
  return { ...process.env, OMC_JEV_SESSION_STARTER: join(binDir, 'claude') };
}

describe.skipIf(process.platform === 'win32')('omc deck status', () => {
  it('marks a session without a cmux surface as unreachable', () => {
    writeEntry({ cmux: {} });
    const [row] = deckStatus();
    expect(row.reachable).toBe(false);
    expect(row.session).toBe(SESSION);
  });

  it('names the coordinator tool for a registered question and a registered permission', () => {
    mkdirSync(join(root, 'omc', 'state', 'coordinator'), { recursive: true });
    writeFileSync(join(root, 'omc', 'state', 'coordinator', 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: [
        { key: 'k1', sessionId: 'coord-q' },
        { key: 'k2', sessionId: 'coord-p' },
      ],
    }));
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Which branch?' }, 'coord-q');
    writeEntry({ kind: 'permission' }, 'coord-p');
    writeEntry({ kind: 'idle' }, 'plain');
    const byName = Object.fromEntries(deckStatus().map((row) => [row.session, row.coordinator]));
    expect(byName).toEqual({ 'coord-q': 'submit_answer', 'coord-p': 'decide_permission', plain: null });
  });
});

describe.skipIf(process.platform === 'win32')('omc deck reply', () => {
  it('sends one key with the surface and the workspace in argv when every check passes', async () => {
    writeEntry();
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('refuses a stale id with exit 2 and makes no cmux call', async () => {
    writeEntry();
    const result = await deckReply(SESSION, { id: 'evt-old', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(cmuxCalls()).toEqual([]);
  });

  it('names the missing CMUX_WORKSPACE_ID with exit 2', async () => {
    writeEntry({ cmux: { CMUX_SURFACE_ID: SURFACE } });
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('CMUX_WORKSPACE_ID');
    expect(cmuxCalls()).toEqual([]);
  });

  it('refuses a host process that is gone, with exit 2 and no cmux call', async () => {
    writeEntry({ host_pid: DEAD_PID });
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(cmuxCalls()).toEqual([]);
  });

  it('refuses when the host shows the session busy, with exit 2, no key and the entry removed', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, status: 'busy' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('refuses when the screen does not show the tool name or the question, with exit 2', async () => {
    writeEntry();
    process.env.FAKE_CMUX_SCREEN = 'Welcome';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
  });

  it('sends to an idle session when the screen is an idle prompt', async () => {
    writeEntry({ kind: 'idle', tool_name: null });
    setAgents([{ sessionId: SESSION, status: 'idle' }]);
    process.env.FAKE_CMUX_SCREEN = 'Welcome\n❯ ';
    const result = await deckReply(SESSION, { id: 'evt-42', key: 'enter' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} enter`]);
  });

  it('exits 1 when cmux is not in PATH', async () => {
    writeEntry();
    process.env.PATH = join(root, 'empty');
    mkdirSync(join(root, 'empty'));
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('cmux is not in PATH');
  });

  it('sends shift+tab as one key event', async () => {
    writeEntry();
    const result = await deckReply(SESSION, { id: 'evt-42', key: 'shift+tab' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} shift+tab`]);
  });
});
