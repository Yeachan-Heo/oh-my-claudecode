import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDelegateCommand, delegateCheckCommand, delegateInitCommand } from '../delegate.js';

let root = '';
let logged: string[] = [];
let savedSwitch: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'delegate-cli-'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  savedSwitch = process.env.OMC_DELEGATE;
  delete process.env.OMC_DELEGATE;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedSwitch === undefined) delete process.env.OMC_DELEGATE;
  else process.env.OMC_DELEGATE = savedSwitch;
  rmSync(root, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown>): void {
  mkdirSync(join(root, '.omc'), { recursive: true });
  writeFileSync(join(root, '.omc', 'delegate.jsonc'), JSON.stringify(config));
}

// The evidence paths point into the temporary root, so the real home and managed directories are never read.
function evidence() {
  return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
}

const LEVEL3 = {
  level: 3,
  tools: { read: ['mcp__gmail__search*'], draft: [], send: ['mcp__gmail__send*'], admin: ['mcp__gmail__settings*'] },
  audit: true,
};

describe('omc delegate init (sub-step 1)', () => {
  it('writes the file and prints the permissions fragment to paste', () => {
    const code = delegateInitCommand({ cwd: root, level: 1, read: ['mcp__gmail__search*'], send: ['mcp__gmail__send*'] });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8'));
    expect(written).toMatchObject({ level: 1, tools: { read: ['mcp__gmail__search*'], send: ['mcp__gmail__send*'] }, audit: true });
    const fragment = JSON.parse(logged.join('\n'));
    expect(fragment.permissions.deny).toEqual(['mcp__gmail__send*']);
  });

  it('refuses to overwrite an existing file and exits 2', () => {
    writeConfig({ level: 1 });
    expect(delegateInitCommand({ cwd: root, level: 1 })).toBe(2);
    expect(JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8'))).toEqual({ level: 1 });
  });

  it('exits 2 for a level that is not 1, 2 or 3', () => {
    expect(delegateInitCommand({ cwd: root, level: 7 })).toBe(2);
    expect(existsSync(join(root, '.omc', 'delegate.jsonc'))).toBe(false);
  });

  it('is registered as the delegate command group with init and check', () => {
    const names = buildDelegateCommand().commands.map((command) => command.name());
    expect(names).toEqual(['init', 'check']);
  });
});

describe('omc delegate check (sub-step 4)', () => {
  it('exits 1 with hardBlocks missing at level 3 when the list is absent', () => {
    writeConfig(LEVEL3);
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: false, missing: ['hardBlocks'] });
  });

  it('exits 0 at level 3 when hardBlocks, audit and standing orders are present and no policy file exists', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['mcp__gmail__export*'] });
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, missing: [], policy: 'not-checked' });
  });

  it('lists audit and standing-orders when they are missing or off', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['x'], audit: false });
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n')).missing).toEqual(['audit', 'standing-orders']);
  });

  it('counts a sandbox finding of the policy file as missing at level 3', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['x'] });
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    mkdirSync(join(root, '.omc'), { recursive: true });
    writeFileSync(join(root, '.omc', 'policy.jsonc'), JSON.stringify({ sandbox: { requireEnabled: true } }));
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ missing: ['policy'], policy: 'checked' });
  });

  it('only reports the switch at level 1 and 2 and asks nothing of the policy', () => {
    writeConfig({ level: 1, tools: { send: ['mcp__gmail__send*'] } });
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, level: 1, guard: 'off', missing: [] });
  });

  it('reports the guard switch as on when OMC_DELEGATE is 1', () => {
    process.env.OMC_DELEGATE = '1';
    writeConfig({ level: 1 });
    delegateCheckCommand({ cwd: root, evidence: evidence() });
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ guard: 'on' });
  });

  it('exits 2 when there is no delegate file', () => {
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(2);
  });
});
