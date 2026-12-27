/**
 * The guard set and the mode of the user switch file: setGuardSet and setMode (scripts/lib/tool-policy.mjs), and the omc tool-policy
 * guard-set and mode commands that call them (toolPolicyGuardSet and toolPolicyMode).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { GUARD_SET } from '../../scripts/lib/tool-policy-catalog.mjs';
import { loadToolPolicyConfig, setGuardSet, setMode, setPolicyEnabled } from '../../scripts/lib/tool-policy.mjs';
import { toolPolicyGuardSet, toolPolicyMode } from '../cli/commands/tool-policy.js';

let tmp = '';
let cwd = '';
let home = '';

const userFile = () => join(home, '.omc', 'tool-policies.json');
const projectFile = () => join(cwd, '.omc', 'tool-policies.json');
const userData = () => JSON.parse(readFileSync(userFile(), 'utf8'));

function writeJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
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
  it('enables the five guards, logs them in observe per rule, and leaves the global mode alone', () => {
    setGuardSet({ cwd, home, enabled: true });
    expect(userData().enabledPolicies).toEqual([...GUARD_SET]);
    expect(userData().observePolicies).toEqual([...GUARD_SET]);
    expect(userData().guardSetAdded).toEqual([...GUARD_SET]);
    expect(userData()).not.toHaveProperty('mode');
    const config = loadToolPolicyConfig(cwd, home);
    expect(config.mode).toBe('enforce');
    for (const name of GUARD_SET) expect(config.observe.has(name)).toBe(true);
  });

  it('does not observe or change a rule the user file already enables, and keeps the enforce mode', () => {
    writeJson(userFile(), { enabledPolicies: ['block-sudo'], mode: 'enforce' });
    setGuardSet({ cwd, home, enabled: true });
    expect(userData().mode).toBe('enforce');
    expect(userData().enabledPolicies).toContain('block-sudo');
    expect(userData().observePolicies).not.toContain('block-sudo');
    expect(loadToolPolicyConfig(cwd, home).observe.has('block-sudo')).toBe(false);
  });

  it('does not observe a rule that a project file enables, and enforces it', () => {
    writeJson(projectFile(), { enabledPolicies: ['protect-env-files'] });
    setGuardSet({ cwd, home, enabled: true });
    const config = loadToolPolicyConfig(cwd, home);
    expect(config.enabled.has('protect-env-files')).toBe(true);
    expect(config.observe.has('protect-env-files')).toBe(false);
    expect(config.observe.has('block-curl-pipe-sh')).toBe(true);
  });

  it('enabling twice does not duplicate names or drop the record of what was added', () => {
    setGuardSet({ cwd, home, enabled: true });
    setGuardSet({ cwd, home, enabled: true });
    expect(userData().enabledPolicies).toEqual([...GUARD_SET]);
    expect(userData().guardSetAdded).toEqual([...GUARD_SET]);
  });

  it('disable removes only the names the set added, and removes the file when nothing else is in it', () => {
    setGuardSet({ cwd, home, enabled: true });
    setGuardSet({ cwd, home, enabled: false });
    expect(existsSync(userFile())).toBe(false);
  });

  it('disable restores the file as it was before enabling, with the rules written by hand and the hint kept', () => {
    const before = { enabledPolicies: ['block-sudo', 'protect-env-files'], hint: 'keep me', policyParams: {} };
    writeJson(userFile(), before);
    setGuardSet({ cwd, home, enabled: true });
    setGuardSet({ cwd, home, enabled: false });
    expect(userData()).toEqual(before);
  });

  it('disable writes nothing when the user file does not exist', () => {
    setGuardSet({ cwd, home, enabled: false });
    expect(existsSync(userFile())).toBe(false);
  });

  it('refuses a user file that does not read as a JSON object, and does not overwrite it', () => {
    mkdirSync(dirname(userFile()), { recursive: true });
    writeFileSync(userFile(), '{ "enabledPolicies": [');
    expect(() => setGuardSet({ cwd, home, enabled: true })).toThrow('does not read as a JSON object');
    expect(readFileSync(userFile(), 'utf8')).toBe('{ "enabledPolicies": [');
  });
});

describe('project scope in the home directory', () => {
  it('an enable with the default project scope writes the user file, so it clears the observe and added records of that rule', () => {
    setGuardSet({ cwd: home, home, enabled: true });
    expect(userData().observePolicies).toContain('infra-terraform-destroy');
    setPolicyEnabled({ cwd: home, home, scope: 'project', name: 'infra-terraform-destroy', enabled: true });
    expect(userData().enabledPolicies).toContain('infra-terraform-destroy');
    expect(userData().observePolicies ?? []).not.toContain('infra-terraform-destroy');
    expect(userData().guardSetAdded ?? []).not.toContain('infra-terraform-destroy');
    expect(loadToolPolicyConfig(home, home).observe.has('infra-terraform-destroy')).toBe(false);
  });
});

describe('setMode', () => {
  it('writes observe and enforce, and keeps the policies already enabled', () => {
    setGuardSet({ cwd, home, enabled: true });
    setMode({ cwd, home, mode: 'enforce' });
    expect(userData().mode).toBe('enforce');
    expect(userData().enabledPolicies).toEqual([...GUARD_SET]);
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

  it('guard-set enable prints the rules logged in observe, and the file it wrote', () => {
    const { lines, ctx: c } = ctx();
    expect(toolPolicyGuardSet('enable', c)).toBe(0);
    expect(lines[0]).toContain(userFile());
    expect(lines).toContain(`observe (logged, not refused): ${GUARD_SET.join(', ')}`);
  });

  it('guard-set disable is refused while another switch file enables one of the guards, and writes nothing', () => {
    const { lines, ctx: c } = ctx();
    toolPolicyGuardSet('enable', c);
    writeJson(projectFile(), { enabledPolicies: ['infra-terraform-destroy'] });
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
    writeJson(projectFile(), { mode: 'enforce' });
    expect(toolPolicyMode('observe', c)).toBe(0);
    expect(lines.at(-1)).toContain('the effective mode is enforce');
  });
});
