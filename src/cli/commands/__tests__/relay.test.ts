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
