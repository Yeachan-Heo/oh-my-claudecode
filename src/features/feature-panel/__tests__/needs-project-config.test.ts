import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigJson } from '../config-store.js';
import { missingNeeds, type NeedContext } from '../needs.js';
import { readsSessionLayers, REGISTRY } from '../registry.js';
import type { FeatureEntry, Need } from '../types.js';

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

/** A context whose environment holds `env` and nothing else. */
function contextWithEnv(env: Record<string, string>): NeedContext {
  return { ...contextWith({}), envValue: (name) => env[name] };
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

describe('env needs read a 0 as the program does', () => {
  it('is not met by OMC_TELEGRAM=0, which the notification code reads as off', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_TELEGRAM'] };
    expect(missingNeeds([need], contextWithEnv({ OMC_TELEGRAM: '0' }))).toEqual(['Set OMC_TELEGRAM.']);
    expect(missingNeeds([need], contextWithEnv({ OMC_TELEGRAM: '1' }))).toEqual([]);
  });

  it('is met by another platform switch when OMC_TELEGRAM=0 is set', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_TELEGRAM', 'OMC_DISCORD'] };
    expect(missingNeeds([need], contextWithEnv({ OMC_TELEGRAM: '0', OMC_DISCORD: '1' }))).toEqual([]);
  });

  it('is not met by OMC_SUBAGENT_STOP_GATE=0, which the stop gate reads as off', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_SUBAGENT_STOP_GATE'] };
    expect(missingNeeds([need], contextWithEnv({ OMC_SUBAGENT_STOP_GATE: '0' }))).toEqual(['Set OMC_SUBAGENT_STOP_GATE.']);
  });

  it('is not met by a zero run budget, which the budget gate reads as no limit', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_RUN_BUDGET_TOKENS'] };
    expect(missingNeeds([need], contextWithEnv({ OMC_RUN_BUDGET_TOKENS: '0' }))).toEqual(['Set OMC_RUN_BUDGET_TOKENS.']);
    expect(missingNeeds([need], contextWithEnv({ OMC_RUN_BUDGET_TOKENS: '1000' }))).toEqual([]);
  });

  it('is not met by a zero batch price, which the cost gate refuses', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_BATCH_INPUT_PRICE_PER_1M_USD'] };
    expect(missingNeeds([need], contextWithEnv({ OMC_BATCH_INPUT_PRICE_PER_1M_USD: '0.0' }))).toEqual([
      'Set OMC_BATCH_INPUT_PRICE_PER_1M_USD.',
    ]);
    expect(missingNeeds([need], contextWithEnv({ OMC_BATCH_INPUT_PRICE_PER_1M_USD: '3' }))).toEqual([]);
  });

  it('is met by a zero where the program reads the value as a path, key or list', () => {
    const roots: Need = { kind: 'env', anyOf: ['OMC_COORDINATOR_MCP_ROOTS'] };
    const token: Need = { kind: 'env', anyOf: ['OMC_TOOLS_HTTP_TOKEN'] };
    expect(missingNeeds([roots, token], contextWithEnv({ OMC_COORDINATOR_MCP_ROOTS: '0', OMC_TOOLS_HTTP_TOKEN: '0' }))).toEqual([]);
  });
});

/** The registry entry with this id. */
function entryOf(id: string): FeatureEntry {
  const entry = REGISTRY.features.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error(`no registry entry ${id}`);
  return entry;
}

describe('session-read and endpoint-profile needs', () => {
  it('counts OMC_JEV_ENDPOINT_PROFILE as the Jev endpoint that jev-onnx asks for', () => {
    const endpoint = entryOf('jev-onnx').needs.filter((need) => need.kind === 'env');
    expect(missingNeeds(endpoint, contextWithEnv({ OMC_JEV_ENDPOINT_PROFILE: 'local' }))).toEqual([]);
    expect(missingNeeds(endpoint, contextWithEnv({}))).toEqual(['Set OMC_JEV_ENDPOINT or OMC_JEV_ENDPOINT_PROFILE.']);
  });

  it('has the session read both Jev endpoint variables of jev-onnx, so settings.json values count', () => {
    expect(readsSessionLayers(entryOf('jev-onnx'), 'OMC_JEV_ENDPOINT_PROFILE')).toBe(true);
    expect(readsSessionLayers(entryOf('jev-onnx'), 'OMC_JEV_ENDPOINT')).toBe(true);
  });

  it('has the session read the suggestion switch of review-suggest-units, which the review skill checks', () => {
    expect(readsSessionLayers(entryOf('review-suggest-units'), 'OMC_REVIEW_SUGGEST_UNITS')).toBe(true);
  });

  it('asks for git, jq and gh, which the PR consent review runs on', () => {
    const context = { ...contextWith({}), processEnv: { PATH: '' } };
    expect(missingNeeds(entryOf('psm-pr-consent').needs, context)).toEqual([
      'git is not on PATH.',
      'jq is not on PATH.',
      'gh is not on PATH.',
    ]);
  });
});
