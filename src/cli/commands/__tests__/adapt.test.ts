import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { adaptCommand } from '../adapt.js';

const OWNERS = ['omc-owned', 'shared-contract', 'target-observed'];
const ENV_KEYS = ['OMC_STATE_DIR', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'HERDR_BIN_PATH', 'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'HERMES_HOME'];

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
  stateRoot = getOmcRoot(cwd);
  mkdirSync(join(stateRoot, 'state'), { recursive: true });
  writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), '{"active":false}\n');
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
    logged.push(String(message));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(tmp, { recursive: true, force: true });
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

  it('init --write changes only the adapters/herdr tree', async () => {
    const before = contents(stateRoot);
    const code = await adaptCommand('herdr', 'init', { write: true, cwd });
    expect(code).toBe(0);
    const after = contents(stateRoot);
    const added = Object.keys(after).filter((file) => !(file in before));
    expect(added.length).toBeGreaterThan(0);
    for (const file of added) expect(file.startsWith(join('adapters', 'herdr') + '/')).toBe(true);
    for (const file of Object.keys(before)) expect(after[file]).toBe(before[file]);
  });

  it('init without --write writes nothing', async () => {
    const before = contents(stateRoot);
    expect(await adaptCommand('herdr', 'init', { cwd })).toBe(0);
    expect(contents(stateRoot)).toEqual(before);
    expect(existsSync(join(stateRoot, 'adapters'))).toBe(false);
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
});

describe('omc adapt hermes', () => {
  it('probe lists the files under HERMES_HOME and changes nothing there', async () => {
    const home = join(tmp, 'hermes');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(join(home, 'config.yaml'), 'model: x\n');
    process.env.HERMES_HOME = home;
    const before = readFileSync(join(home, 'config.yaml'), 'utf8');
    expect(await adaptCommand('hermes', 'probe', { json: true, cwd })).toBe(0);
    const report = JSON.parse(output());
    expect(report.present).toBe(true);
    expect(report.entries).toEqual(expect.arrayContaining(['config.yaml', 'sessions']));
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe(before);
    expect(statSync(home).isDirectory()).toBe(true);
  });
});

describe('omc adapt argument handling', () => {
  it('exits 2 for an unknown target', async () => {
    expect(await adaptCommand('nope', 'status', { json: true, cwd })).toBe(2);
  });
});
