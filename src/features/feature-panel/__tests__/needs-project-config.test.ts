import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigJson } from '../config-store.js';
import { missingNeeds, type NeedContext } from '../needs.js';
import type { Need } from '../types.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-needs-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes the project file `.claude/omc.jsonc` of the temporary project directory. */
function writeProjectConfig(text: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), text);
}

/** A context whose user file holds `user`; the project file is read from the temporary directory. */
function contextWith(user: Record<string, ConfigJson>): NeedContext {
  return {
    envValue: () => undefined,
    processEnv: {},
    cwd: dir,
    featureOn: () => false,
    config: (_file, path) =>
      path in user ? { ok: true, present: true, value: user[path] } : { ok: true, present: false },
  };
}

const COMMANDS: ConfigJson = [{ name: 'test', run: 'npm test' }];
const finalizeCommands: Need = { kind: 'config', file: 'omc-jsonc', path: 'finalize.commands' };

describe('config needs read the project file', () => {
  it('counts finalize.commands set in the project file, which omc finalize reads', () => {
    writeProjectConfig(JSON.stringify({ finalize: { commands: COMMANDS } }));
    expect(missingNeeds([finalizeCommands], contextWith({}))).toEqual([]);
  });

  it('does not count finalize.commands set only in the user file, which omc finalize ignores', () => {
    expect(missingNeeds([finalizeCommands], contextWith({ 'finalize.commands': COMMANDS }))).toEqual([
      'Set finalize.commands in the project file .claude/omc.jsonc.',
    ]);
  });

  it('names the project file for a missing finalize key, and the config file for any other key', () => {
    const need: Need = { kind: 'config', file: 'omc-jsonc', path: 'companyContext.name' };
    expect(missingNeeds([finalizeCommands, need], contextWith({}))).toEqual([
      'Set finalize.commands in the project file .claude/omc.jsonc.',
      'Set companyContext.name in the config file.',
    ]);
  });

  it('reports a project file that cannot be read for finalize.commands', () => {
    writeProjectConfig('{ "finalize": ');
    expect(missingNeeds([finalizeCommands], contextWith({}))).toEqual([
      'The config key finalize.commands cannot be read.',
    ]);
  });

  it('counts companyContext.tool set in the project file', () => {
    writeProjectConfig(JSON.stringify({ companyContext: { tool: 'mcp__acme__get_company_context' } }));
    const need: Need = { kind: 'config', file: 'omc-jsonc', path: 'companyContext.tool' };
    expect(missingNeeds([need], contextWith({}))).toEqual([]);
  });
});
