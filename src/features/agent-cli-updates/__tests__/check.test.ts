import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliProbeResult } from '../../../team/cli-detection.js';
import type { BuiltinAgentType } from '../../../team/providers.js';
import { markAgentsUsed, runAgentCliCheck, scheduleAgentCliCheck, updatesLine } from '../check.js';
import { agentCliUpdateStatePath, readAgentCliUpdateState, updateAgentCliUpdateState } from '../state.js';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

let codexLatest = '0.180.0';
let codexStatus = 200;
let requests: string[] = [];
let server: Server;
let base: string;
let tmp: string;
let previousEnv: { claude?: string; enabled?: string; base?: string; background?: string };

function handle(req: IncomingMessage, res: ServerResponse): void {
  requests.push(req.url ?? '');
  if (req.url === '/@openai/codex/latest') {
    res.statusCode = codexStatus;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: codexLatest }));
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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'agent-cli-updates-'));
  previousEnv = {
    claude: process.env.CLAUDE_CONFIG_DIR,
    enabled: process.env.OMC_AGENT_CLI_UPDATE_CHECK,
    base: process.env.OMC_UPDATE_REGISTRY_BASE,
    background: process.env.OMC_HOOK_BACKGROUND_CHILD,
  };
  process.env.CLAUDE_CONFIG_DIR = tmp;
  process.env.OMC_AGENT_CLI_UPDATE_CHECK = '1';
  process.env.OMC_UPDATE_REGISTRY_BASE = base;
  delete process.env.OMC_HOOK_BACKGROUND_CHILD;
  codexLatest = '0.180.0';
  codexStatus = 200;
  requests = [];
});

afterEach(() => {
  restore('CLAUDE_CONFIG_DIR', previousEnv.claude);
  restore('OMC_AGENT_CLI_UPDATE_CHECK', previousEnv.enabled);
  restore('OMC_UPDATE_REGISTRY_BASE', previousEnv.base);
  restore('OMC_HOOK_BACKGROUND_CHILD', previousEnv.background);
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const fakeSpawn = () => vi.fn(() => ({ on: () => undefined, unref: () => undefined }));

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
    const state = { used: {}, agents: { codex: { installed: '0.177.0', latest: '0.180.0' } }, tried: { codex: '0.180.0' } };
    expect(updatesLine(state)).toBeNull();
  });

  it('starts at most one check a day', () => {
    markAgentsUsed(['codex'], { now: NOW });
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(true);
    expect(readAgentCliUpdateState().checkedAt).toBe(NOW);
    expect(scheduleAgentCliCheck({ now: NOW + HOUR, spawnFn })).toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);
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

  it('does not schedule from a background child or when nothing is used', () => {
    const spawnFn = fakeSpawn();
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(false);
    markAgentsUsed(['codex'], { now: NOW });
    process.env.OMC_HOOK_BACKGROUND_CHILD = '1';
    expect(scheduleAgentCliCheck({ now: NOW, spawnFn })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('reads a corrupt file as empty', () => {
    writeFileSync(agentCliUpdateStatePath(), '{not json');
    expect(readAgentCliUpdateState()).toEqual({ used: {}, agents: {}, tried: {} });
    updateAgentCliUpdateState((state) => ({ ...state, tried: { codex: '1.0.0' } }));
    expect(readAgentCliUpdateState().tried).toEqual({ codex: '1.0.0' });
  });
});
