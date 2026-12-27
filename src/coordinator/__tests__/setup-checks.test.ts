import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSetup, CODEX_BEGIN } from '../setup.js';

// The host checks and the smoke run of `omc session-coordinator setup`, against a fake claude whose version, agents list and
// argv are set per test. The Codex config is a temporary file, never the user's.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === '--version') process.stdout.write(process.env.FAKE_VERSION + '\\n');
else if (argv[0] === 'agents') process.stdout.write(process.env.FAKE_AGENTS_JSON);
else if (argv[0] === 'stop') process.stdout.write('stopped\\n');
else if (argv.includes('--bg')) process.stdout.write('backgrounded \\u00b7 7c5dcf5d\\n');
`;

let root: string;
let starter: string;
let argvLog: string;
let codexHome: string;
const saved: Record<string, string | undefined> = {};

function envFor(version: string, agents = '[]'): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OMC_HOME: join(root, 'omc-home'),
    OMC_JEV_SESSION_STARTER: starter,
    ARGV_LOG: argvLog,
    FAKE_VERSION: version,
    FAKE_AGENTS_JSON: agents,
    // The smoke run starts in the test working directory: it must be a root, and the trust check must not refuse it.
    OMC_COORDINATOR_MCP_ROOTS: process.cwd(),
    CLAUDE_CODE_SANDBOXED: '1',
    OMC_JEV_POOL: '0',
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-setup-checks-'));
  starter = join(root, 'claude');
  argvLog = join(root, 'argv.log');
  codexHome = join(root, 'codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  for (const [key, value] of Object.entries({ CODEX_HOME: codexHome, OMC_HOME: join(root, 'omc-home') })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('session-coordinator setup checks', () => {
  it('a host older than 2.1.257 fails --check with host_too_old and exit 1', async () => {
    const result = await runSetup({ client: 'claude', check: true }, envFor('2.1.100 (Claude Code)'));
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toMatch(/host_too_old/);
  });

  it('a starter that prints no version fails --check with host_missing and exit 1', async () => {
    const result = await runSetup({ client: 'claude', check: true }, envFor(''));
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toMatch(/host_missing/);
  });

  it('a version of 2.1.300 passes --check and lists the agents', async () => {
    const result = await runSetup({ client: 'claude', check: true }, envFor('2.1.300 (Claude Code)'));
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual(expect.arrayContaining(['claude agents --json: ok']));
  });

  it('a smoke run whose turn never completes stops its session and exits 1', async () => {
    writeFileSync(argvLog, '');
    const env = envFor('2.1.300 (Claude Code)', '[{"id":"7c5dcf5d","sessionId":"sess-smoke","state":"done"}]');
    const result = await runSetup({ client: 'claude', smoke: true }, env);
    expect(result.exitCode).toBe(1);
    const calls = readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    expect(calls).toContainEqual(['stop', '7c5dcf5d']);
    expect(result.lines.join('\n')).toMatch(/smoke: stopped 7c5dcf5d|smoke: stopped/);
  }, 20_000);

  it('refuses to rewrite a Codex config whose coordinator block has only one marker, and leaves the file as it was', async () => {
    const config = join(codexHome, 'config.toml');
    const text = `[model]\nname = "x"\n${CODEX_BEGIN}\n[mcp_servers.omc_coordinator]\ncommand = "node"\n\n[user_setting]\nkeep = true\n`;
    writeFileSync(config, text);
    const result = await runSetup({ client: 'codex', write: true }, envFor('2.1.300 (Claude Code)'));
    expect(result.exitCode).toBe(1);
    expect(readFileSync(config, 'utf8')).toBe(text);
  });

  it('refuses a Codex config that already has the coordinator table outside the markers', async () => {
    const config = join(codexHome, 'config.toml');
    const text = '[mcp_servers.omc_coordinator]\ncommand = "node"\n';
    writeFileSync(config, text);
    const result = await runSetup({ client: 'codex', write: true }, envFor('2.1.300 (Claude Code)'));
    expect(result.exitCode).toBe(1);
    expect(readFileSync(config, 'utf8')).toBe(text);
  });
});
