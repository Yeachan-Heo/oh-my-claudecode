/**
 * parseEffectAcceptRules: a rules file is loaded whole or refused whole, and every refusal names the rule it failed on.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findProtectedRule,
  isEffectRulesWrite,
  isGuardedToolName,
  loadEffectAcceptRules,
  parseEffectAcceptRules,
} from '../../scripts/lib/effect-accept.mjs';

describe('effect acceptance rules file', () => {
  const valid = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

  it('loads a well-formed rule list unchanged', () => {
    expect(parseEffectAcceptRules(JSON.stringify([valid, { ...valid, require: 'strict' }]))).toEqual({
      rules: [valid, { ...valid, require: 'strict' }],
    });
  });

  it.each([
    ['not JSON', '{not json', 'not JSON'],
    ['a non-array', JSON.stringify({ ...valid }), 'not an array'],
    ['a null rule', JSON.stringify([null]), 'rule 0: not an object'],
    ['a string rule', JSON.stringify(['Bash']), 'rule 0: not an object'],
    ['an array rule', JSON.stringify([[]]), 'rule 0: not an object'],
    ['an unknown field', JSON.stringify([{ ...valid, requires: 'strict' }]), 'rule 0: unknown field requires'],
    ['an empty tool', JSON.stringify([{ ...valid, tool: '' }]), 'rule 0: tool must be a non-empty string'],
    ['a missing tool', JSON.stringify([{ match: 'gh release create', effect_kind: 'release' }]), 'rule 0: tool must be a non-empty string'],
    ['a non-string tool', JSON.stringify([{ ...valid, tool: 5 }]), 'rule 0: tool must be a non-empty string'],
    ['a missing match', JSON.stringify([{ tool: 'Bash', effect_kind: 'release' }]), 'rule 0: match must be a non-empty string'],
    ['a non-string match', JSON.stringify([{ ...valid, match: 1 }]), 'rule 0: match must be a non-empty string'],
    ['an empty match', JSON.stringify([{ ...valid, match: '' }]), 'rule 0: match must be a non-empty string'],
    ['a bad effect_kind', JSON.stringify([{ ...valid, effect_kind: 'Release Now' }]), 'rule 0: effect_kind is not valid'],
    ['a missing effect_kind', JSON.stringify([{ tool: 'Bash', match: 'gh release create' }]), 'rule 0: effect_kind is not valid'],
    ['a non-string effect_kind', JSON.stringify([{ ...valid, effect_kind: 5 }]), 'rule 0: effect_kind is not valid'],
    ['an unknown require value', JSON.stringify([{ ...valid, require: 'loose' }]), 'rule 0: require must be strict or explicit_no_blind_retry'],
    [
      'explicit_no_blind_retry without an owner authorization',
      JSON.stringify([{ ...valid, require: 'explicit_no_blind_retry' }]),
      'rule 0: explicit_no_blind_retry needs owner_authorization_ref',
    ],
    [
      'an owner authorization without explicit_no_blind_retry',
      JSON.stringify([{ ...valid, owner_authorization_ref: 'ref-1' }]),
      'rule 0: owner_authorization_ref needs explicit_no_blind_retry',
    ],
    [
      'explicit_no_blind_retry with an empty owner authorization',
      JSON.stringify([{ ...valid, require: 'explicit_no_blind_retry', owner_authorization_ref: '' }]),
      'rule 0: explicit_no_blind_retry needs owner_authorization_ref',
    ],
    [
      'explicit_no_blind_retry with a non-string owner authorization',
      JSON.stringify([{ ...valid, require: 'explicit_no_blind_retry', owner_authorization_ref: 5 }]),
      'rule 0: explicit_no_blind_retry needs owner_authorization_ref',
    ],
    [
      'strict with an owner authorization',
      JSON.stringify([{ ...valid, require: 'strict', owner_authorization_ref: 'ref-1' }]),
      'rule 0: owner_authorization_ref needs explicit_no_blind_retry',
    ],
    [
      'an empty owner authorization without explicit_no_blind_retry',
      JSON.stringify([{ ...valid, owner_authorization_ref: '' }]),
      'rule 0: owner_authorization_ref needs explicit_no_blind_retry',
    ],
    ['a bad rule after a good one', JSON.stringify([valid, { ...valid, match: '' }]), 'rule 1: match must be a non-empty string'],
  ])('refuses the whole file for %s', (_name, text, error) => {
    expect(parseEffectAcceptRules(text)).toEqual({ rules: [], error });
  });

  it('accepts an explicit_no_blind_retry rule that names its owner authorization', () => {
    const rule = { ...valid, require: 'explicit_no_blind_retry', owner_authorization_ref: 'ref-1' };
    expect(parseEffectAcceptRules(JSON.stringify([rule]))).toEqual({ rules: [rule] });
  });
});

describe('effect acceptance rule matching', () => {
  const release = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

  it('returns the rule when its tool is the call tool and its match occurs in the input', () => {
    expect(findProtectedRule([release], 'Bash', { command: 'gh release create v1' })).toBe(release);
  });

  it('does not match another tool with the same input', () => {
    expect(findProtectedRule([release], 'PowerShell', { command: 'gh release create v1' })).toBeUndefined();
  });

  it('matches a Monitor call, which runs its command in a shell', () => {
    expect(findProtectedRule([release], 'Monitor', { command: 'gh release create v1' })).toBe(release);
  });

  it('does not match a Monitor call without a command string, even when its other input has the match text', () => {
    expect(findProtectedRule([release], 'Monitor', { description: 'gh release create v1' })).toBeUndefined();
    expect(findProtectedRule([release], 'Monitor', { command: 42, description: 'gh release create v1' })).toBeUndefined();
  });

  it('does not match when the match text is absent or differs in case', () => {
    expect(findProtectedRule([release], 'Bash', { command: 'gh release list' })).toBeUndefined();
    expect(findProtectedRule([release], 'Bash', { command: 'GH RELEASE CREATE' })).toBeUndefined();
  });

  it('covers every input of the tool with a * match', () => {
    const star = { tool: 'Bash', match: '*', effect_kind: 'shell' };
    expect(findProtectedRule([star], 'Bash', { command: 'ls' })).toBe(star);
    expect(findProtectedRule([star], 'Bash', {})).toBe(star);
    expect(findProtectedRule([star], 'Write', { command: 'ls' })).toBeUndefined();
  });

  it('returns the first rule that covers the call', () => {
    const broad = { tool: 'Bash', match: 'gh', effect_kind: 'broad' };
    expect(findProtectedRule([broad, release], 'Bash', { command: 'gh release create v1' })).toBe(broad);
    expect(findProtectedRule([release, broad], 'Bash', { command: 'gh release create v1' })).toBe(release);
  });

  it('searches the string values nested in the input', () => {
    expect(findProtectedRule([release], 'Bash', { args: { steps: ['echo', 'gh release create v1'] } })).toBe(release);
  });

  it('ignores non-string fields of the input', () => {
    const star = { tool: 'Bash', match: '*', effect_kind: 'shell' };
    expect(findProtectedRule([release], 'Bash', { command: 'gh release create v1', retries: 3, dryRun: false, note: null })).toBe(release);
    expect(findProtectedRule([release], 'Bash', { retries: 3, dryRun: false, note: null })).toBeUndefined();
    expect(findProtectedRule([star], 'Bash', { retries: 3, dryRun: false, note: null })).toBe(star);
  });

  it('treats a null, undefined or non-object input as empty text', () => {
    const star = { tool: 'Bash', match: '*', effect_kind: 'shell' };
    for (const input of [null, undefined, 42, false]) {
      expect(findProtectedRule([release], 'Bash', input)).toBeUndefined();
      expect(findProtectedRule([star], 'Bash', input)).toBe(star);
      expect(findProtectedRule([star], 'Write', input)).toBeUndefined();
    }
  });
});

describe('effect acceptance rules file writes', () => {
  it.each([
    ['Write', { file_path: '/repo/.omc/effect-accept.json' }],
    ['Edit', { file_path: 'effect-accept.json' }],
    ['MultiEdit', { file_path: '/repo/.omc/effect-accept.json' }],
    ['NotebookEdit', { notebook_path: '/repo/.omc/effect-accept.json' }],
    ['Write', { path: '/repo/.omc/effect-accept.json' }],
    ['Write', { file_path: '/repo/.omc/EFFECT-ACCEPT.JSON' }],
    ['Edit', { file_path: '/repo/.omc/Effect-Accept.Json' }],
    ['Bash', { command: 'echo [] > .omc/effect-accept.json' }],
    ['Bash', { command: 'echo [] > .omc/EFFECT-ACCEPT.JSON' }],
    ['PowerShell', { command: 'Set-Content .omc/effect-accept.json' }],
    ['Bash', { command: 'mv .omc .omc.bak' }],
    ['Monitor', { command: 'echo [] > .omc/effect-accept.json' }],
    ['Monitor', { command: 'rm -rf .omc' }],
    ['Bash', { command: 'rm -rf .omc' }],
    ['Bash', { command: "python3 -c \"import shutil; shutil.rmtree('.omc')\"" }],
    ['Write', { file_path: '/repo/.omc' }],
  ])('counts a %s call that writes the rules file', (tool, input) => {
    expect(isEffectRulesWrite(tool, input)).toBe(true);
  });

  it('ignores other files, other tools and missing input', () => {
    expect(isEffectRulesWrite('Write', { file_path: '/repo/src/index.ts' })).toBe(false);
    expect(isEffectRulesWrite('Write', { file_path: '/repo/effect-accept.json/x.ts' })).toBe(false);
    expect(isEffectRulesWrite('Read', { file_path: '/repo/.omc/effect-accept.json' })).toBe(false);
    expect(isEffectRulesWrite('Write', { file_path: '/repo/effect-accept.json.bak' })).toBe(false);
    expect(isEffectRulesWrite('Bash', { command: 'npm test' })).toBe(false);
    expect(isEffectRulesWrite('Bash', { command: 'ls .omc' })).toBe(false);
    expect(isEffectRulesWrite('Bash', { command: 'cat .omc/state/effects/x.json' })).toBe(false);
    expect(isEffectRulesWrite('Bash', { command: 'rm -f .omc/state/ralph-state.json' })).toBe(false);
    expect(isEffectRulesWrite('Write', null)).toBe(false);
    expect(isEffectRulesWrite('Bash', null)).toBe(false);
  });
});

describe('effect acceptance guarded tools', () => {
  it.each([
    ['Bash', true],
    ['PowerShell', true],
    ['Monitor', true],
    ['mcp__calendar__create', true],
    ['Read', false],
    ['Write', false],
  ])('treats %s as guarded: %s', (tool, guarded) => {
    expect(isGuardedToolName(tool)).toBe(guarded);
  });
});

describe('effect acceptance rules loading', () => {
  const rule = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'effect-accept-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a missing file as no protected call, without an error', () => {
    expect(loadEffectAcceptRules(join(dir, 'absent.json'))).toStrictEqual({ rules: [] });
  });

  it('reports a directory in place of the rules file as unreadable', () => {
    const path = join(dir, 'as-dir');
    mkdirSync(path);
    expect(loadEffectAcceptRules(path)).toStrictEqual({ rules: [], error: 'unreadable' });
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without waiting for a writer', () => {
    const path = join(dir, 'fifo');
    execFileSync('mkfifo', [path]);
    expect(loadEffectAcceptRules(path)).toStrictEqual({ rules: [], error: 'unreadable' });
  });

  // An unsearchable parent makes the lookup fail with EACCES: that is not an absent file, so the policy must not be
  // silently disabled. root ignores the mode bits, and Windows has no comparable check.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a rules file under an inaccessible parent as unreadable',
    () => {
      const locked = join(dir, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'effect-accept.json'), JSON.stringify([rule]));
      chmodSync(locked, 0o000);
      try {
        expect(loadEffectAcceptRules(join(locked, 'effect-accept.json'))).toStrictEqual({ rules: [], error: 'unreadable' });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it('loads a valid file and refuses an invalid one whole', () => {
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify([rule]));
    expect(loadEffectAcceptRules(good)).toStrictEqual({ rules: [rule] });

    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    expect(loadEffectAcceptRules(bad)).toStrictEqual({ rules: [], error: 'not JSON' });
  });
});
