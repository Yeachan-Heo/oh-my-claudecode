import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { adaptCommand } from '../adapt.js';

const OWNERS = ['omc-owned', 'shared-contract', 'target-observed'];
const ENV_KEYS = [
  'OMC_STATE_DIR',
  'OMC_ADAPT',
  'OMC_HERDR_BRIDGE',
  'CLAUDE_CONFIG_DIR',
  'HERDR_ENV',
  'HERDR_PANE_ID',
  'HERDR_SOCKET_PATH',
  'HERDR_BIN_PATH',
  'OMC_OPENCLAW',
  'OMC_OPENCLAW_CONFIG',
];

let tmp: string;
let cwd: string;
let stateRoot: string;
let saved: Record<string, string | undefined>;
let logged: string[];

function listFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? listFiles(path) : [relative(stateRoot, path)];
  }).sort();
}

function contents(root: string): Record<string, string> {
  return Object.fromEntries(listFiles(root).map((file) => [file, readFileSync(join(stateRoot, file), 'utf8')]));
}

function output(): string {
  return logged.join('\n');
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-adapt-'));
  cwd = join(tmp, 'project');
  mkdirSync(cwd, { recursive: true });
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OMC_STATE_DIR = join(tmp, 'central');
  process.env.OMC_ADAPT = '1';
  // The probe reads the Claude config directory; keep it in the sandbox so the developer's real config is never read.
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude-config');
  stateRoot = getOmcRoot(cwd);
  mkdirSync(join(stateRoot, 'state'), { recursive: true });
  writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), '{"active":false}\n');
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
    logged.push(String(message));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('omc adapt switch', () => {
  it('without OMC_ADAPT=1 exits 2, names the switch, and reads or writes nothing', async () => {
    delete process.env.OMC_ADAPT;
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    const before = contents(stateRoot);
    expect(await adaptCommand('herdr', 'status', { json: true, cwd })).toBe(2);
    expect(await adaptCommand('openclaw', 'probe', { json: true, cwd })).toBe(2);
    expect(await adaptCommand('herdr', 'doctor', { json: true, cwd })).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_ADAPT=1'));
    expect(logged).toEqual([]);
    expect(contents(stateRoot)).toEqual(before);
  });

  it('any value other than 1 is refused too', async () => {
    process.env.OMC_ADAPT = 'true';
    expect(await adaptCommand('herdr', 'status', { json: true, cwd })).toBe(2);
    expect(logged).toEqual([]);
  });
});

describe('omc adapt state root', () => {
  it('reads the state the herdr bridge wrote in the git worktree when run from a subdirectory without OMC_STATE_DIR', async () => {
    delete process.env.OMC_STATE_DIR;
    const repo = join(tmp, 'repo');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const seqDir = join(repo, '.omc', 'adapters', 'herdr', 'seq');
    mkdirSync(seqDir, { recursive: true });
    writeFileSync(join(seqDir, 'omc-runtime.json'), JSON.stringify({ seq: 7, updated_at: '2026-12-19T10:00:00Z' }));
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    expect(await adaptCommand('herdr', 'status', { json: true, cwd: sub })).toBe(0);
    expect(JSON.parse(output()).seq).toBe(7);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

describe('omc adapt herdr', () => {
  it('status --json names the target and gives every capability an owner', async () => {
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    const code = await adaptCommand('herdr', 'status', { json: true, cwd });
    expect(code).toBe(0);
    const report = JSON.parse(output());
    expect(report.target).toBe('herdr');
    expect(report.capabilities.length).toBeGreaterThan(0);
    for (const capability of report.capabilities) {
      expect(OWNERS).toContain(capability.owner);
    }
    expect(report.env.paneId).toBe('w1:p1');
  });

  it('status --json shows the last seq and each authority record under the state root', async () => {
    const seqDir = join(stateRoot, 'adapters', 'herdr', 'seq');
    mkdirSync(seqDir, { recursive: true });
    writeFileSync(join(seqDir, 'omc-runtime.json'), JSON.stringify({ seq: 1700000000000, updated_at: '2026-12-19T10:00:00Z' }));
    const authorityDir = join(stateRoot, 'adapters', 'herdr', 'authority');
    mkdirSync(authorityDir, { recursive: true });
    const record = { pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: 4242, session_id: 's1', acquired_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z' };
    writeFileSync(join(authorityDir, 'w1-p1.json'), JSON.stringify(record));
    expect(await adaptCommand('herdr', 'status', { json: true, cwd })).toBe(0);
    const report = JSON.parse(output());
    expect(report.seq).toBe(1700000000000);
    expect(report.authority).toEqual([record]);
  });

  it('reports the transport and a trusted binary from an absolute HERDR_BIN_PATH and an existing HERDR_SOCKET_PATH', async () => {
    const bin = join(tmp, 'herdr');
    writeFileSync(bin, '#!/bin/sh\n');
    const socket = join(tmp, 'herdr.sock');
    writeFileSync(socket, '');
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    process.env.HERDR_BIN_PATH = bin;
    process.env.HERDR_SOCKET_PATH = socket;
    expect(await adaptCommand('herdr', 'doctor', { json: true, cwd })).toBe(0);
    const checks = JSON.parse(output()).checks as Array<{ name: string; ok: boolean }>;
    expect(checks.find((c) => c.name === 'transport')?.ok).toBe(true);
    logged = [];
    expect(await adaptCommand('herdr', 'status', { json: true, cwd })).toBe(0);
    expect(JSON.parse(output()).env.binTrusted).toBe(true);
  });

  it('probe leaves out the capabilities', async () => {
    expect(await adaptCommand('herdr', 'probe', { json: true, cwd })).toBe(0);
    expect(JSON.parse(output())).not.toHaveProperty('capabilities');
  });

  it('prints key: value lines in plain mode', async () => {
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    expect(await adaptCommand('herdr', 'status', { cwd })).toBe(0);
    expect(logged).toContain('target: herdr');
    expect(logged.some((line) => line.startsWith('seq: '))).toBe(true);
    expect(logged.some((line) => line.startsWith('authority: '))).toBe(true);
  });

  it('has no init op: exits 2 and writes nothing under the state root', async () => {
    const before = contents(stateRoot);
    expect(await adaptCommand('herdr', 'init', { cwd })).toBe(2);
    expect(contents(stateRoot)).toEqual(before);
    expect(existsSync(join(stateRoot, 'adapters'))).toBe(false);
  });

  it('doctor reports in-pane from the pane variables alone, so a missing switch is the only failed gate', async () => {
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'w1:p1';
    expect(await adaptCommand('herdr', 'doctor', { json: true, cwd })).toBe(0);
    const checks = JSON.parse(output()).checks as Array<{ name: string; ok: boolean }>;
    expect(checks.find((c) => c.name === 'in-pane')?.ok).toBe(true);
    expect(checks.find((c) => c.name === 'gate')?.ok).toBe(false);
  });

  it('doctor reports in-pane false outside a pane', async () => {
    expect(await adaptCommand('herdr', 'doctor', { json: true, cwd })).toBe(0);
    const checks = JSON.parse(output()).checks as Array<{ name: string; ok: boolean }>;
    expect(checks.find((c) => c.name === 'in-pane')?.ok).toBe(false);
  });

  it('envelope and doctor print JSON for the target', async () => {
    expect(await adaptCommand('herdr', 'envelope', { json: true, cwd })).toBe(0);
    expect(JSON.parse(output()).target).toBe('herdr');
    logged = [];
    expect(await adaptCommand('herdr', 'doctor', { json: true, cwd })).toBe(0);
    expect(Array.isArray(JSON.parse(output()).checks)).toBe(true);
  });
});

describe('omc adapt openclaw', () => {
  it('probe without OMC_OPENCLAW reports the gate off, exits 0 and writes nothing', async () => {
    const before = contents(stateRoot);
    expect(await adaptCommand('openclaw', 'probe', { json: true, cwd })).toBe(0);
    expect(JSON.parse(output()).gate).toBe('off');
    expect(contents(stateRoot)).toEqual(before);
  });

  it('probe with the gate on reports the configured file without claiming OpenClaw confirmed anything', async () => {
    const config = join(tmp, 'openclaw.json');
    writeFileSync(config, '{"enabled":true}\n');
    process.env.OMC_OPENCLAW = '1';
    process.env.OMC_OPENCLAW_CONFIG = config;
    expect(await adaptCommand('openclaw', 'probe', { json: true, cwd })).toBe(0);
    const report = JSON.parse(output());
    expect(report.gate).toBe('on');
    expect(report.configPath).toBe(config);
    expect(report.confirmedByOpenClaw).toBeUndefined();
  });

  it('doctor config check fails for invalid JSON and for enabled false, and passes for a usable file', async () => {
    const config = join(tmp, 'openclaw.json');
    process.env.OMC_OPENCLAW = '1';
    process.env.OMC_OPENCLAW_CONFIG = config;
    const configCheck = async (text: string | null): Promise<boolean | undefined> => {
      if (text !== null) writeFileSync(config, text);
      logged = [];
      expect(await adaptCommand('openclaw', 'doctor', { json: true, cwd })).toBe(0);
      const checks = JSON.parse(output()).checks as Array<{ name: string; ok: boolean }>;
      return checks.find((c) => c.name === 'config')?.ok;
    };
    expect(await configCheck(null)).toBe(false);
    expect(await configCheck('{not json')).toBe(false);
    expect(await configCheck('{"enabled":false,"gateways":{},"hooks":{}}')).toBe(false);
    expect(await configCheck('{"enabled":true,"gateways":{},"hooks":{}}')).toBe(true);
  });
});

describe('omc adapt argument handling', () => {
  it('exits 2 for an unknown target', async () => {
    expect(await adaptCommand('nope', 'status', { json: true, cwd })).toBe(2);
  });

  it('exits 2 for the removed hermes target and writes nothing', async () => {
    const before = contents(stateRoot);
    expect(await adaptCommand('hermes', 'probe', { json: true, cwd })).toBe(2);
    expect(contents(stateRoot)).toEqual(before);
  });
});
