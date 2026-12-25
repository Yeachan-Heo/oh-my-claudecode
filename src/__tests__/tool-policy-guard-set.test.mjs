/**
 * The guard set and the mode of the user switch file: setGuardSet and setMode (scripts/lib/tool-policy.mjs), and the omc tool-policy
 * guard-set and mode commands that call them (toolPolicyGuardSet and toolPolicyMode).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { GUARD_SET } from '../../scripts/lib/tool-policy-catalog.mjs';
import { loadToolPolicyConfig, setGuardSet, setMode } from '../../scripts/lib/tool-policy.mjs';
import { toolPolicyGuardSet, toolPolicyMode } from '../cli/commands/tool-policy.js';

let tmp = '';
let cwd = '';
let home = '';

const userFile = () => join(home, '.omc', 'tool-policies.json');
const userData = () => JSON.parse(readFileSync(userFile(), 'utf8'));

function writeUser(data) {
  mkdirSync(dirname(userFile()), { recursive: true });
  writeFileSync(userFile(), `${JSON.stringify(data, null, 2)}\n`);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'guard-set-'));
  cwd = join(tmp, 'project');
  home = join(tmp, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('setGuardSet', () => {
  it('enables the five guards and starts in observe mode when the user file has no mode', () => {
    setGuardSet({ cwd, home, enabled: true });
    expect([...userData().enabledPolicies].sort()).toEqual([...GUARD_SET].sort());
    expect(userData().mode).toBe('observe');
    expect(loadToolPolicyConfig(cwd, home).mode).toBe('observe');
  });

  it('keeps a mode the user file already has', () => {
    setMode({ cwd, home, mode: 'enforce' });
    setGuardSet({ cwd, home, enabled: true });
    expect(userData().mode).toBe('enforce');
  });

  it('returns the path of the user file', () => {
    expect(setGuardSet({ cwd, home, enabled: true })).toBe(userFile());
    expect(setGuardSet({ cwd, home, enabled: false })).toBe(userFile());
  });

  it('disable removes only the guard names and keeps the rules written by hand', () => {
    writeUser({ enabledPolicies: ['block-sudo', ...GUARD_SET], mode: 'observe' });
    setGuardSet({ cwd, home, enabled: false });
    expect(userData().enabledPolicies).toEqual(['block-sudo']);
    expect(userData().mode).toBe('observe');
    const config = loadToolPolicyConfig(cwd, home);
    expect(config.enabled.has('block-sudo')).toBe(true);
    for (const name of GUARD_SET) expect(config.enabled.has(name)).toBe(false);
  });

  it('disable writes nothing when the user file does not exist', () => {
    setGuardSet({ cwd, home, enabled: false });
    expect(existsSync(userFile())).toBe(false);
  });
});

describe('setMode', () => {
  it('writes observe and enforce, and keeps the policies already enabled', () => {
    setGuardSet({ cwd, home, enabled: true });
    setMode({ cwd, home, mode: 'enforce' });
    expect(userData().mode).toBe('enforce');
    expect(userData().enabledPolicies).toHaveLength(GUARD_SET.length);
    setMode({ cwd, home, mode: 'observe' });
    expect(userData().mode).toBe('observe');
  });

  it('refuses a mode that is neither observe nor enforce, and leaves the file as it was', () => {
    setMode({ cwd, home, mode: 'enforce' });
    expect(() => setMode({ cwd, home, mode: 'warn' })).toThrow('unknown mode: warn');
    expect(userData().mode).toBe('enforce');
  });

  it('refuses a user file that does not read as a JSON object, and does not overwrite it', () => {
    mkdirSync(dirname(userFile()), { recursive: true });
    writeFileSync(userFile(), '{ "enabledPolicies": [');
    expect(() => setMode({ cwd, home, mode: 'observe' })).toThrow('does not read as a JSON object');
    expect(readFileSync(userFile(), 'utf8')).toBe('{ "enabledPolicies": [');
  });
});

describe('omc tool-policy guard-set and mode', () => {
  const ctx = () => {
    const lines = [];
    return { lines, ctx: { cwd, home, out: (line) => lines.push(line) } };
  };

  it('guard-set enable prints the file and the effective mode', () => {
    const { lines, ctx: c } = ctx();
    expect(toolPolicyGuardSet('enable', c)).toBe(0);
    expect(lines[0]).toContain(userFile());
    expect(lines).toContain('mode: observe');
    expect(userData().mode).toBe('observe');
  });

  it('guard-set disable is refused while another switch file enables one of the guards, and writes nothing', () => {
    const { lines, ctx: c } = ctx();
    toolPolicyGuardSet('enable', c);
    mkdirSync(join(cwd, '.omc'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'tool-policies.json'), JSON.stringify({ enabledPolicies: ['infra-terraform-destroy'] }));
    const before = readFileSync(userFile(), 'utf8');
    lines.length = 0;
    expect(toolPolicyGuardSet('disable', c)).toBe(1);
    expect(lines[0]).toContain('stays enabled by');
    expect(readFileSync(userFile(), 'utf8')).toBe(before);
  });

  it('guard-set refuses an action other than enable or disable, and writes nothing', () => {
    const { lines, ctx: c } = ctx();
    expect(toolPolicyGuardSet('on', c)).toBe(1);
    expect(lines[0]).toContain('guard-set takes enable or disable');
    expect(existsSync(userFile())).toBe(false);
  });

  it('mode writes the user file, and refuses a value that is not observe or enforce', () => {
    const { lines, ctx: c } = ctx();
    expect(toolPolicyMode('enforce', c)).toBe(0);
    expect(userData().mode).toBe('enforce');
    expect(toolPolicyMode('warn', c)).toBe(1);
    expect(lines.at(-1)).toContain('mode takes observe or enforce');
    expect(userData().mode).toBe('enforce');
  });

  it('mode says when a project switch file sets the effective mode', () => {
    const { lines, ctx: c } = ctx();
    mkdirSync(join(cwd, '.omc'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'tool-policies.json'), JSON.stringify({ mode: 'enforce' }));
    expect(toolPolicyMode('observe', c)).toBe(0);
    expect(lines.at(-1)).toContain('the effective mode is enforce');
  });
});
