/**
 * Tests for `omc ledger status|query|verify` (src/cli/commands/ledger.ts), driven through the real
 * CLI program. The ledger lives under a temporary OMC_HOME; records are written by appendEvent.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { appendEvent } from '../../../notifications/ledger.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';

// The ledger keeps raw records for 7 days, so the segment is named after today's UTC day.
const NOW = new Date().toISOString();
const SEGMENT = `events-${NOW.slice(0, 10)}.jsonl`;

let program: Command;
let root: string;
let savedHome: string | undefined;
let savedSkip: string | undefined;
let logged: string[];
let errors: string[];

function ledgerQueryCommand(): Command | undefined {
  return program.commands.find((command) => command.name() === 'ledger')?.commands.find((command) => command.name() === 'query');
}

/** Commander keeps option values between parses of the same program, so the query options are cleared after each test. */
function resetQueryOptions(): void {
  const query = ledgerQueryCommand();
  if (!query) return;
  for (const option of query.options) query.setOptionValue(option.attributeName(), undefined);
}

async function runCli(...args: string[]): Promise<void> {
  process.exitCode = undefined;
  await program.parseAsync(['node', 'omc', 'ledger', ...args]);
}

async function record(event: string, reason: string): Promise<void> {
  await appendEvent(event, { sessionId: 'session-1', timestamp: NOW, reason });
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
  root = mkdtempSync(join(tmpdir(), 'omc-ledger-cli-'));
  process.env.OMC_HOME = join(root, 'omc-home');
  logged = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { errors.push(parts.join(' ')); });
});

afterEach(() => {
  resetQueryOptions();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

describe('omc ledger', () => {
  it('status prints the segment and record counts', async () => {
    await record('notify-a', 'alpha beta');
    await record('notify-b', 'gamma');

    await runCli('status');

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({ rawSegments: 1, rawRecords: 2, summarySegments: 0, lastCompactionAt: null });
  });

  it('query splits --keywords on commas, trims and lowercases them, and every keyword must match', async () => {
    await record('notify-a', 'Alpha beta');
    await record('notify-b', 'gamma');

    await runCli('query', '--keywords', ' Alpha , BETA ');
    expect(process.exitCode).toBe(0);
    expect((JSON.parse(logged.join('\n')) as Array<{ event: string }>).map((row) => row.event)).toEqual(['notify-a']);

    logged = [];
    await runCli('query', '--keywords', 'alpha,gamma');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual([]);
  });

  it('query exits 1 for a --limit that is not an integer', async () => {
    await record('notify-a', 'alpha');

    await runCli('query', '--limit', 'abc');

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('--limit must be an integer');
    expect(logged).toEqual([]);
  });

  it('query exits 1 for a time bound that is not a date', async () => {
    await record('notify-a', 'alpha');

    await runCli('query', '--since', 'not-a-date');

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('time bound is not a date');
    expect(logged).toEqual([]);
  });

  it('verify exits 0 on a clean segment and 1 on a corrupt line, naming the file and the line', async () => {
    await record('notify-a', 'alpha');

    await runCli('verify');
    expect(process.exitCode).toBe(0);
    expect(logged.join('\n')).toContain('ledger verify: ok');

    appendFileSync(join(getGlobalOmcStatePath('event-ledger', 'raw'), SEGMENT), 'not json\n');
    logged = [];
    await runCli('verify');

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(`ledger verify: ${SEGMENT}:2: line is not JSON`);
  });
});
