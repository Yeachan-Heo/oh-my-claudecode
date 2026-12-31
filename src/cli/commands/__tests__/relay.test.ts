/**
 * Tests for `omc relay status|flush` (src/cli/commands/relay.ts), driven through the real CLI program.
 * The outbox lives under a temporary OMC_HOME. Only an empty queue is flushed, so no request leaves the test.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { enqueueDelivery } from '../../../notifications/outbox.js';
import { enqueueChat } from '../../../notifications/chat-outbox.js';

let program: Command;
let root: string;
let savedHome: string | undefined;
let savedSkip: string | undefined;
let logged: string[];

async function runCli(...args: string[]): Promise<void> {
  process.exitCode = undefined;
  await program.parseAsync(['node', 'omc', 'relay', ...args]);
}

beforeAll(async () => {
  savedSkip = process.env.OMC_CLI_SKIP_PARSE;
  process.env.OMC_CLI_SKIP_PARSE = '1';
  program = (await import('../../index.js')).buildProgram();
}, 60_000);

afterAll(() => {
  if (savedSkip === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = savedSkip;
});

beforeEach(() => {
  savedHome = process.env.OMC_HOME;
  root = mkdtempSync(join(tmpdir(), 'omc-relay-cli-'));
  process.env.OMC_HOME = join(root, 'omc-home');
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

describe('omc relay', () => {
  it('status prints the outbox counts and counts a queued delivery', async () => {
    await runCli('status');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({ queued: 0, corrupt: 0, expired: 0 });

    enqueueDelivery('delivery-1', {
      kind: 'notify',
      url: 'https://relay.example/ingest',
      method: 'POST',
      secretEnv: null,
      sessionIds: [],
      createdAt: new Date().toISOString(),
      body: { event: 'notify-a' },
    });
    logged = [];
    await runCli('status');
    expect(JSON.parse(logged.join('\n'))).toEqual({ queued: 1, corrupt: 0, expired: 0 });
  });

  it('flush on an empty queue exits 0 and prints the drain report with nothing sent', async () => {
    await runCli('flush');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({ sent: 0, corrupt: 0, expired: 0, refused: 0, offRecord: 0, pending: 0 });
  });
});

describe('omc relay with the chat queue', () => {
  let savedSwitch: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    savedSwitch = process.env.OMC_NOTIFY_OUTBOX;
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    // No notifications config in this directory, so a queued chat message has no chat to go to.
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    delete process.env.OMC_NOTIFY_OUTBOX;
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = savedSwitch;
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  });

  it('has no chat field without OMC_NOTIFY_OUTBOX', async () => {
    await runCli('status');
    expect(JSON.parse(logged.join('\n'))).toEqual({ queued: 0, corrupt: 0, expired: 0 });
    logged = [];
    await runCli('flush');
    expect(JSON.parse(logged.join('\n'))).toEqual({ sent: 0, corrupt: 0, expired: 0, refused: 0, offRecord: 0, pending: 0 });
  });

  it('adds the chat queue to status and flush with OMC_NOTIFY_OUTBOX=1', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    await runCli('status');
    expect(JSON.parse(logged.join('\n'))).toEqual({ queued: 0, corrupt: 0, expired: 0, chat: { queued: 0, expired: 0 } });
    logged = [];
    await runCli('flush');
    expect(JSON.parse(logged.join('\n'))).toEqual({
      sent: 0, corrupt: 0, expired: 0, refused: 0, offRecord: 0, pending: 0,
      chat: { sent: 0, dropped: 0, pending: 0, busy: false },
    });
  });

  it('counts a queued chat message in status and leaves it queued in flush', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    expect(enqueueChat({
      purpose: 'alert',
      platform: 'discord-bot',
      target: 'relay-test-channel',
      event: 'ask-user-question',
      ownerSessionId: 's1',
      sessionIds: ['s1'],
      parts: ['held'],
    })).toBe(true);

    await runCli('status');
    expect(JSON.parse(logged.join('\n')).chat).toEqual({ queued: 1, expired: 0 });
    logged = [];
    await runCli('flush');
    expect(JSON.parse(logged.join('\n')).chat).toEqual({ sent: 0, dropped: 0, pending: 1, busy: false });
  });
});
