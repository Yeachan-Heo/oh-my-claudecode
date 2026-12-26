import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deckCommand, deckReply, deckStatus } from '../commands/deck.js';
import * as secretStore from '../../../scripts/lib/secret-store.mjs';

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

const ENV_NAMES = ['PATH', 'OMC_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS', 'FAKE_CMUX_LOG', 'FAKE_CMUX_SCREEN', 'FAKE_CLAUDE_AGENTS'];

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

function enableDeck(enabled: boolean): void {
  mkdirSync(join(root, 'claude'), { recursive: true });
  writeFileSync(join(root, 'claude', '.omc-config.json'), JSON.stringify({ deck: { enabled } }));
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

// The host row of an interactive session in `claude agents --json`: status 'waiting' and waitingFor 'permission prompt'.
const waitingPermission = [{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt' }];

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
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.FAKE_CMUX_LOG = logPath;
  process.env.FAKE_CMUX_SCREEN = 'Bash(npm publish) needs permission';
  enableDeck(true);
  setAgents(waitingPermission);
});

afterEach(() => {
  vi.restoreAllMocks();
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
    writeEntry({ kind: 'idle', tool_name: null }, 'plain');
    const byName = Object.fromEntries(deckStatus().map((row) => [row.session, row.coordinator]));
    expect(byName).toEqual({ 'coord-q': 'submit_answer', 'coord-p': 'decide_permission', plain: null });
  });

  it('lists rows oldest first in the --json form', async () => {
    writeEntry({ created_at: '2026-12-18T11:00:00.000Z' }, 'deck-late');
    writeEntry({ created_at: '2026-12-18T09:00:00.000Z' }, 'deck-early');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    expect(await deckCommand('status', ['--json'])).toBe(0);
    const sessions = (JSON.parse(logs.join('\n')) as { sessions: Array<{ session: string }> }).sessions;
    expect(sessions.map((row) => row.session)).toEqual(['deck-early', 'deck-late']);
  });

  it('skips a malformed entry beside a valid one and leaves its file in place', () => {
    writeEntry();
    writeFileSync(entryFile('broken'), JSON.stringify({ id: '1' }));
    expect(deckStatus().map((row) => row.session)).toEqual([SESSION]);
    expect(existsSync(entryFile('broken'))).toBe(true);
  });

  it('lists no rows while deck.enabled is off, and keeps the files', () => {
    writeEntry();
    enableDeck(false);
    expect(deckStatus()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('drops and removes the entry of a host process that is gone', () => {
    writeEntry({ host_pid: DEAD_PID });
    expect(deckStatus()).toEqual([]);
    expect(existsSync(entryFile())).toBe(false);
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

  it('refuses while deck.enabled is off, with exit 2 and no key', async () => {
    writeEntry();
    enableDeck(false);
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

  it('sends for a permission when the interactive row waits for a permission prompt', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('refuses a background row with no status, with exit 2, no send-key and the entry kept', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, kind: 'background', state: 'blocked' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('removes a permission entry when the interactive row is busy, and sends nothing', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'busy' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('answers once when two replies with the same id run at the same time', async () => {
    writeEntry();
    const [first, second] = await Promise.all([
      deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv()),
      deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv()),
    ]);
    expect([first.exitCode, second.exitCode].sort()).toEqual([0, 2]);
    expect(sendCalls()).toHaveLength(1);
  });

  it('refuses a permission entry when the host waits for a question, and keeps the entry', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('refuses without removing the entry when the waitingFor text has an unknown shape', async () => {
    writeEntry();
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'waiting for approval' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('refuses when the screen does not show the tool name or the question, with exit 2', async () => {
    writeEntry();
    process.env.FAKE_CMUX_SCREEN = 'Welcome';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
  });

  it('refuses a permission whose tool name appears only far above the prompt on the screen', async () => {
    writeEntry();
    process.env.FAKE_CMUX_SCREEN = ['Bash(git log) ran earlier', ...Array.from({ length: 20 }, (_, i) => `output line ${i}`)].join('\n');
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
  });

  it('sends for a question when the screen shows the question text with other spacing', async () => {
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Which branch?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Which   branch?\n  1. main';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('sends for the first of two questions when the screen shows it', async () => {
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Which branch?\nWhich env?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Which branch?\n  1. main\n  2. dev';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('matches a stored-secret question when the screen still shows the original literal', async () => {
    const value = 'stored-deck-value-42';
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_KEY', kind: 'env', value, allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Use [REDACTED] now?\nSecond question?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = `Use ${value} now?\n  1. yes`;
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('matches a stored-secret question when the stored value occurs inside the mask token', async () => {
    const value = 'CTED';
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_KEY', kind: 'env', value, allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Use [REDACTED] now?\nSecond question?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use CTED now?\n  1. yes';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('matches a question when a stored secret literal sits inside a credential field name', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_LABEL', kind: 'env', value: 'PASS', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: 'Use PASSWORD=private-alphabetic-value?',
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).not.toContain('private-alphabetic-value');
    expect(deckStatus()[0].question).not.toContain('private-alphabetic-value');
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use PASSWORD=private-alphabetic-value?\n  1. yes';
    const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  describe('credential and stored secret masks keep the union in deckStatus and reply matching', () => {
    const cases = [
      { label: 'a space in the stored value', secrets: ['violet harbor lantern'], question: 'Use PASSWORD=violet harbor lantern?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'a semicolon and ampersand in the stored value', secrets: ['violet;harbor&lantern'], question: 'Use PASSWORD=violet;harbor&lantern?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'a comma and quote in the stored value', secrets: ['violet,harbor"lantern'], question: 'Use TOKEN=violet,harbor"lantern ok?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'several stored secrets at once', secrets: ['violet harbor', 'harbor lantern', 'amber cedar'], question: 'Use PASSWORD=violet harbor lantern and TOKEN=amber cedar?', fragments: ['violet', 'harbor', 'lantern', 'amber', 'cedar'] },
    ];

    it.each(cases)('lists and stores no fragment for $label', async ({ secrets, question, fragments }) => {
      secrets.forEach((value, index) => {
        secretStore.setSecret(join(root, 'omc', 'secrets'), { name: `DECK_STATUS_${index}`, kind: 'env', value, allowedHosts: [] });
      });
      process.env.OMC_ENABLE_TOOLS = 'secrets';
      const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
      const entry = writeDeckEntry({
        sessionId: SESSION,
        kind: 'question',
        toolName: 'AskUserQuestion',
        question,
        env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
      });
      expect(entry).not.toBeNull();
      const raw = readFileSync(entryFile(), 'utf8');
      const row = deckStatus()[0];
      expect(row).toBeDefined();
      for (const fragment of fragments) {
        expect(raw).not.toContain(fragment);
        expect(entry!.question).not.toContain(fragment);
        expect(row.question).not.toContain(fragment);
      }
    });

    it('matches a question when the screen wraps a stored value across a line', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_WRAP', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: 'Use violet harbor lantern for the push?',
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).toBe('Use [REDACTED] for the push?');
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use violet harbor\nlantern for the push?\n  1. yes';
    const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('masks a stored value with another whitespace run in the question before writing it, and matches the screen', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_SPACING', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: 'Use violet  harbor lantern now?',
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).toBe('Use [REDACTED] now?');
    const raw = readFileSync(entryFile(), 'utf8');
    const listedQuestion = deckStatus()[0].question ?? '';
    for (const fragment of ['violet', 'harbor', 'lantern']) {
      expect(raw).not.toContain(fragment);
      expect(listedQuestion).not.toContain(fragment);
    }
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use violet  harbor lantern now?\n  1. yes';
    const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('masks a stored value that wraps across the first line of a multi-line question, keeping the other line breaks', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_WRAP_QUESTION', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: 'Use violet\nharbor lantern now?\nWhich env?',
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).toBe('Use [REDACTED] now?\nWhich env?');
    const raw = readFileSync(entryFile(), 'utf8');
    for (const fragment of ['violet', 'harbor', 'lantern']) expect(raw).not.toContain(fragment);
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use violet\nharbor lantern now?\n  1. yes\n  2. no';
    const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('keeps an existing [REDACTED] token intact while masking a stored value with another whitespace run', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_TOKEN_SPACING', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_TOKEN_PART', kind: 'env', value: 'CTED', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: 'Use [REDACTED] now, not violet  harbor  lantern?',
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).toBe('Use [REDACTED] now, not [REDACTED]?');
  });

  it('masks a stored value that crosses the question length cut without persisting a fragment', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_CUT', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
    const prefix = 'Use '.repeat(498);
    const request = `${prefix}violet  harbor  lantern now?`;
    const entry = writeDeckEntry({
      sessionId: SESSION,
      kind: 'question',
      toolName: 'AskUserQuestion',
      question: request,
      env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
    });
    expect(entry).not.toBeNull();
    expect(entry!.question).toHaveLength(2000);
    const raw = readFileSync(entryFile(), 'utf8');
    const listedQuestion = deckStatus()[0].question ?? '';
    for (const fragment of ['violet', 'harbor', 'lantern']) {
      expect(raw).not.toContain(fragment);
      expect(entry!.question).not.toContain(fragment);
      expect(listedQuestion).not.toContain(fragment);
    }
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = `${request}\n  1. yes`;
    const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('refuses a different question when the stored value is wrapped on the screen', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_WRAP_DIFFERENT', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Use [REDACTED] for the push?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Use violet harbor\nlantern for the pull?\n  1. yes';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
  });

  it('still matches the reply screen when the question and the screen hold a union-masked value', async () => {
      secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_UNION_SCREEN', kind: 'env', value: 'violet harbor lantern', allowedHosts: [] });
      process.env.OMC_ENABLE_TOOLS = 'secrets';
      const { writeDeckEntry } = await import('../../../scripts/lib/deck-events.mjs');
      const entry = writeDeckEntry({
        sessionId: SESSION,
        kind: 'question',
        toolName: 'AskUserQuestion',
        question: 'Use PASSWORD=violet harbor lantern?\nSecond question?',
        env: { ...process.env, CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE },
      });
      expect(entry).not.toBeNull();
      setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
      process.env.FAKE_CMUX_SCREEN = 'Use PASSWORD=violet harbor lantern?\n  1. yes';
      const result = await deckReply(SESSION, { id: entry!.id, key: '1' }, replyEnv());
      expect(result.exitCode).toBe(0);
      expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
    });
  });

  it('matches a permission when the tool name is also a stored secret literal', async () => {
    secretStore.setSecret(join(root, 'omc', 'secrets'), { name: 'DECK_TOOL', kind: 'env', value: 'Bash', allowedHosts: [] });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    writeEntry();
    process.env.FAKE_CMUX_SCREEN = 'Bash(npm publish) needs permission';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('sends to an idle session when the screen is an idle prompt', async () => {
    writeEntry({ kind: 'idle', tool_name: null });
    setAgents([{ sessionId: SESSION, status: 'idle' }]);
    process.env.FAKE_CMUX_SCREEN = 'Welcome\n❯ ';
    const result = await deckReply(SESSION, { id: 'evt-42', key: 'enter' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} enter`]);
  });

  it('refuses a second reply with the same id after the key was sent', async () => {
    writeEntry();
    expect((await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv())).exitCode).toBe(0);
    const second = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(second.exitCode).toBe(2);
    expect(sendCalls()).toHaveLength(1);
  });

  it('refuses a reply and keeps the newer entry when a new action is written while the screen is read', async () => {
    writeEntry();
    const newer = { id: 'evt-43', kind: 'permission', session_id: SESSION, tool_name: 'Bash', question: null, cmux: { CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE }, host_pid: ALIVE_PID, created_at: '2026-12-18T10:05:00.000Z' };
    // The fake cmux writes the newer entry at the session's own path during read-screen, as a hook does while the reply checks run.
    writeFileSync(join(binDir, 'cmux'), `#!/bin/sh
echo "$*" >> "$FAKE_CMUX_LOG"
if [ "$1" = read-screen ]; then printf '%s' '${JSON.stringify(newer)}' > '${entryFile()}'; printf '%s' "$FAKE_CMUX_SCREEN"; fi
exit 0
`);
    chmodSync(join(binDir, 'cmux'), 0o755);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('newer pending action');
    expect(sendCalls()).toEqual([]);
    expect(JSON.parse(readFileSync(entryFile(), 'utf8')).id).toBe('evt-43');
  });

  it('keeps a question entry marked answered after a key, and refuses a second key while the host still waits', async () => {
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Which branch?' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'input needed' }]);
    process.env.FAKE_CMUX_SCREEN = 'Which branch?\n  1. main';
    expect((await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv())).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(entryFile(), 'utf8')).answered_at).toEqual(expect.any(String));
    const second = await deckReply(SESSION, { id: 'evt-42', key: '2' }, replyEnv());
    expect(second.exitCode).toBe(2);
    expect(sendCalls()).toHaveLength(1);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('removes an answered question entry when the host has moved on to busy', async () => {
    writeEntry({ kind: 'question', tool_name: 'AskUserQuestion', question: 'Which branch?', answered_at: '2026-12-22T10:00:00.000Z' });
    setAgents([{ sessionId: SESSION, kind: 'interactive', status: 'busy' }]);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '2' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(false);
  });

  it('refuses a permission of a registered coordinator session with exit 2, no cmux call and the entry kept', async () => {
    mkdirSync(join(root, 'omc', 'state', 'coordinator'), { recursive: true });
    writeFileSync(join(root, 'omc', 'state', 'coordinator', 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ key: 'k1', sessionId: SESSION }] }));
    writeEntry();
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('coordinator session');
    expect(cmuxCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('sends a permission of a session added with register_session, since the coordinator has no gate for it', async () => {
    mkdirSync(join(root, 'omc', 'state', 'coordinator'), { recursive: true });
    writeFileSync(join(root, 'omc', 'state', 'coordinator', 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ key: 'k1', sessionId: SESSION, registered: true }] }));
    writeEntry();
    expect(deckStatus()[0].coordinator).toBeNull();
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(0);
    expect(sendCalls()).toEqual([`send-key-surface --surface ${SURFACE} --workspace ${WORKSPACE} 1`]);
  });

  it('refuses an unknown key with exit 2 and no cmux call', async () => {
    writeEntry();
    const result = await deckReply(SESSION, { id: 'evt-42', key: 'ctrl+c' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('unknown key');
    expect(cmuxCalls()).toEqual([]);
  });

  it('refuses with exit 2 when the agent list cannot be read', async () => {
    writeEntry();
    process.env.FAKE_CLAUDE_AGENTS = '{"error":"boom"}';
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('could not be read');
    expect(sendCalls()).toEqual([]);
    expect(existsSync(entryFile())).toBe(true);
  });

  it('exits 1 when read-screen fails for another reason than a missing binary', async () => {
    writeEntry();
    writeFileSync(join(binDir, 'cmux'), '#!/bin/sh\necho "surface gone" >&2\nexit 3\n');
    chmodSync(join(binDir, 'cmux'), 0o755);
    const result = await deckReply(SESSION, { id: 'evt-42', key: '1' }, replyEnv());
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('cmux read-screen failed');
    expect(sendCalls()).toEqual([]);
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

  it('exits 2 with the usage text and no cmux call when reply has no --id', async () => {
    writeEntry();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await deckCommand('reply', [SESSION, '--key', '1'])).toBe(2);
    expect(cmuxCalls()).toEqual([]);
  });
});
