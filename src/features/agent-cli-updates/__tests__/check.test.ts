import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliProbeResult } from '../../../team/cli-detection.js';
import type { BuiltinAgentType } from '../../../team/providers.js';
import { updatesLine } from '../../../hud/elements/update-hint.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { manualCheckTargets, markAgentsUsed, runAgentCliCheck, scheduleAgentCliCheck } from '../check.js';
import { agentCliUpdateStatePath, readAgentCliUpdateState, updateAgentCliUpdateState } from '../state.js';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// The schedule tests inject the module path. The detached child is a fake spawn, so this path is never imported.
const CHECK_MODULE = '/fake/dist/features/agent-cli-updates/check.js';

let codexLatest = '0.180.0';
let codexStatus = 200;
let requests: string[] = [];
let server: Server;
let base: string;
let tmp: string;
let previousEnv: Record<string, string | undefined>;

function handle(req: IncomingMessage, res: ServerResponse): void {
  requests.push(req.url ?? '');
  if (req.url === '/@openai/codex/latest') {
    res.statusCode = codexStatus;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: codexLatest }));
    return;
  }
  const opencodeVersion = req.url === '/@opencode/cli/latest' ? '2.1.0' : req.url === '/opencode-ai/latest' ? '1.9.0' : undefined;
  if (opencodeVersion !== undefined) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: opencodeVersion }));
    return;
  }
  res.statusCode = 404;
  res.end();
}

// Only codex and gemini are installed in these tests; the probe never starts a real program.
const probe = (agent: BuiltinAgentType): CliProbeResult => (agent === 'codex'
  ? { found: true, version: 'codex-cli 0.177.0' }
  : agent === 'gemini' ? { found: true, version: 'gemini 1.2.0' } : { found: false });

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const ENV_NAMES = [
  'CLAUDE_CONFIG_DIR',
  'OMC_AGENT_CLI_UPDATE_CHECK',
  'OMC_AGENT_CLI_AUTO_UPDATE',
  'OMC_UPDATE_REGISTRY_BASE',
  'OMC_HOOK_BACKGROUND_CHILD',
  'OMC_SECURITY',
  'HOME',
  'USERPROFILE',
];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-cli-updates-')));
  previousEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  process.env.CLAUDE_CONFIG_DIR = tmp;
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  process.env.OMC_AGENT_CLI_UPDATE_CHECK = '1';
  delete process.env.OMC_AGENT_CLI_AUTO_UPDATE;
  process.env.OMC_UPDATE_REGISTRY_BASE = base;
  delete process.env.OMC_HOOK_BACKGROUND_CHILD;
  delete process.env.OMC_SECURITY;
  clearSecurityConfigCache();
  codexLatest = '0.180.0';
  codexStatus = 200;
  requests = [];
});

afterEach(() => {
  for (const name of ENV_NAMES) restore(name, previousEnv[name]);
  clearSecurityConfigCache();
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const fakeSpawn = () => vi.fn((_command: string, _args: string[], _options: SpawnOptions) => ({ on: () => undefined, unref: () => undefined }));

// The source the detached child runs: the last argument of the spawn.
function spawnedSource(spawnFn: ReturnType<typeof fakeSpawn>): string {
  return spawnFn.mock.calls[0][1][2];
}

describe('agent CLI version check', () => {
  it('reports codex 0.180.0 against the installed 0.177.0', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe });
    expect(readAgentCliUpdateState().agents.codex).toEqual({ installed: '0.177.0', latest: '0.180.0' });
    expect(updatesLine(readAgentCliUpdateState())).toBe('codex 0.180.0 (installed 0.177.0)');
  });

  it('gives null when the installed version is the latest', async () => {
    codexLatest = '0.177.0';
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe });
    expect(updatesLine(readAgentCliUpdateState())).toBeNull();
  });

  it('keeps the previous entry when the probe finds no version', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe });
    await runAgentCliCheck({ now: NOW + HOUR, probe: () => ({ found: true }) });
    expect(readAgentCliUpdateState().agents.codex).toEqual({ installed: '0.177.0', latest: '0.180.0' });
  });

  it('keeps the release suffix of an installed prerelease', async () => {
    codexLatest = '0.180.0';
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe: () => ({ found: true, version: 'codex-cli 0.180.0-alpha.1' }) });
    expect(updatesLine(readAgentCliUpdateState())).toBe('codex 0.180.0 (installed 0.180.0-alpha.1)');
  });

  it('drops the entry of an agent that is no longer used', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    updateAgentCliUpdateState((state) => ({
      ...state,
      agents: { ...state.agents, gemini: { installed: '1.2.0', latest: '1.4.0' } },
    }));
    await runAgentCliCheck({ now: NOW, probe });
    expect(Object.keys(readAgentCliUpdateState().agents)).toEqual(['codex']);
  });

  it('picks the opencode package by the core version of a prerelease', async () => {
    markAgentsUsed(['opencode'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe: () => ({ found: true, version: 'opencode 2.0.0-beta.1' }) });
    expect(requests).toEqual(['/@opencode/cli/latest']);
    expect(readAgentCliUpdateState().agents.opencode).toEqual({ installed: '2.0.0-beta.1', latest: '2.1.0' });
  });

  it('returns the agent whose newest version the source did not give', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    codexStatus = 500;
    expect(await runAgentCliCheck({ now: NOW, probe })).toEqual(['codex']);
    expect(readAgentCliUpdateState().agents.codex).toBeUndefined();
  });

  it('returns the agent whose installed version cannot be read', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    expect(await runAgentCliCheck({ now: NOW, probe: () => ({ found: true }) })).toEqual(['codex']);
  });

  it('returns no agent when every used agent was checked', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    expect(await runAgentCliCheck({ now: NOW, probe })).toEqual([]);
  });

  it('makes no request for an agent that is not in used', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe });
    expect(requests).toEqual(['/@openai/codex/latest']);
  });

  it('keeps the previous data when the source does not answer', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    await runAgentCliCheck({ now: NOW, probe });
    codexStatus = 500;
    await runAgentCliCheck({ now: NOW + HOUR, probe: () => ({ found: true, version: 'codex-cli 0.178.0' }) });
    expect(readAgentCliUpdateState().agents.codex).toEqual({ installed: '0.177.0', latest: '0.180.0' });
  });

  it('skips the version already in tried', () => {
    const state = { used: {}, checkedAgents: [], agents: { codex: { installed: '0.177.0', latest: '0.180.0' } }, tried: { codex: '0.180.0' } };
    expect(updatesLine(state)).toBeNull();
  });

  it('starts at most one check a day', () => {
    markAgentsUsed(['codex'], { now: NOW });
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    expect(readAgentCliUpdateState().checkedAt).toBe(NOW);
    expect(readAgentCliUpdateState().checkedAgents).toEqual(['codex']);
    expect(scheduleAgentCliCheck({ now: NOW + HOUR, spawnFn, checkPath: CHECK_MODULE })).toBe(false);
    expect(scheduleAgentCliCheck({ now: NOW + DAY, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('starts the check again the same day for an agent the last check did not cover', () => {
    markAgentsUsed(['codex'], { now: NOW });
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    expect(scheduleAgentCliCheck({ now: NOW + HOUR, spawnFn, checkPath: CHECK_MODULE })).toBe(false);
    markAgentsUsed(['gemini'], { now: NOW + 2 * HOUR });
    expect(scheduleAgentCliCheck({ now: NOW + 2 * HOUR, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('does not start the check again the same day when the source failed for an agent the last check covered', async () => {
    markAgentsUsed(['codex'], { now: NOW });
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    codexStatus = 500;
    await runAgentCliCheck({ now: NOW, probe });
    expect(readAgentCliUpdateState().agents.codex).toBeUndefined();
    expect(scheduleAgentCliCheck({ now: NOW + HOUR, spawnFn, checkPath: CHECK_MODULE })).toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('drops the entries when no used agent is left to check', () => {
    markAgentsUsed(['codex'], { now: NOW - 31 * DAY });
    updateAgentCliUpdateState((state) => ({
      ...state,
      agents: { codex: { installed: '0.177.0', latest: '0.180.0' } },
    }));
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(false);
    expect(readAgentCliUpdateState().agents).toEqual({});
    expect(updatesLine(readAgentCliUpdateState())).toBeNull();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('does nothing when the switch is off', async () => {
    delete process.env.OMC_AGENT_CLI_UPDATE_CHECK;
    markAgentsUsed(['codex'], { now: NOW });
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(false);
    await runAgentCliCheck({ now: NOW, probe });
    expect(spawnFn).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(updatesLine(readAgentCliUpdateState())).toBeNull();
    expect(existsSync(agentCliUpdateStatePath())).toBe(false);
  });

  it('does not schedule from a background child or when no used agent has a release source', () => {
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(false);
    markAgentsUsed(['claude'], { now: NOW });
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(false);
    expect(readAgentCliUpdateState().checkedAt).toBeUndefined();
    markAgentsUsed(['codex'], { now: NOW });
    process.env.OMC_HOOK_BACKGROUND_CHILD = '1';
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('reads a corrupt file as empty', () => {
    mkdirSync(dirname(agentCliUpdateStatePath()), { recursive: true });
    writeFileSync(agentCliUpdateStatePath(), '{not json');
    expect(readAgentCliUpdateState()).toEqual({ used: {}, checkedAgents: [], agents: {}, tried: {} });
    updateAgentCliUpdateState((state) => ({ ...state, tried: { codex: '1.0.0' } }));
    expect(readAgentCliUpdateState().tried).toEqual({ codex: '1.0.0' });
  });

  it('reads a state file written before checkedAgents existed', () => {
    mkdirSync(dirname(agentCliUpdateStatePath()), { recursive: true });
    writeFileSync(agentCliUpdateStatePath(), JSON.stringify({ used: { codex: new Date(NOW).toISOString() }, checkedAt: NOW, agents: {}, tried: {} }));
    const state = readAgentCliUpdateState();
    expect(state.checkedAgents).toEqual([]);
    expect(state.used).toEqual({ codex: new Date(NOW).toISOString() });
    expect(state.checkedAt).toBe(NOW);
  });
});

describe('agent CLI check for omc update --agents', () => {
  it('checks an explicit agent list with force, even when the switch is off', async () => {
    delete process.env.OMC_AGENT_CLI_UPDATE_CHECK;
    await runAgentCliCheck({ now: NOW, probe, force: true, agents: ['codex'] });
    expect(requests).toEqual(['/@openai/codex/latest']);
    expect(readAgentCliUpdateState().agents.codex).toEqual({ installed: '0.177.0', latest: '0.180.0' });
  });

  it('gives the used agents, or every built-in agent with a release source when none was used', () => {
    expect(manualCheckTargets(readAgentCliUpdateState(), NOW)).toEqual(expect.arrayContaining(['codex', 'gemini', 'grok', 'openhands']));
    expect(manualCheckTargets(readAgentCliUpdateState(), NOW)).not.toContain('claude');
    markAgentsUsed(['codex'], { now: NOW });
    expect(manualCheckTargets(readAgentCliUpdateState(), NOW)).toEqual(['codex']);
  });

  it('makes the child update the agents only when the auto switch is on', () => {
    markAgentsUsed(['codex'], { now: NOW });
    process.env.OMC_AGENT_CLI_AUTO_UPDATE = '1';
    const on = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn: on, checkPath: CHECK_MODULE })).toBe(true);
    expect(spawnedSource(on)).toContain('updateAgents');
    expect(spawnedSource(on)).toContain('install.js');
    expect(spawnedSource(on)).not.toContain('runAgentCliCheck');

    delete process.env.OMC_AGENT_CLI_AUTO_UPDATE;
    const off = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW + DAY, spawnFn: off, checkPath: CHECK_MODULE })).toBe(true);
    expect(spawnedSource(off)).toContain('runAgentCliCheck');
    expect(spawnedSource(off)).not.toContain('updateAgents');
  });

  it('keeps the child to the check when security config disables auto update', () => {
    markAgentsUsed(['codex'], { now: NOW });
    process.env.OMC_AGENT_CLI_AUTO_UPDATE = '1';
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn, checkPath: CHECK_MODULE })).toBe(true);
    expect(spawnedSource(spawnFn)).toContain('runAgentCliCheck');
    expect(spawnedSource(spawnFn)).not.toContain('updateAgents');
  });
});
