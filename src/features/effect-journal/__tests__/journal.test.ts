/**
 * Effect journal: one record per effect key, written under a lock before the provider is called.
 */

import { spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  beginEffect,
  effectRecordPath,
  findEffectRecordsByKey,
  readEffectRecord,
  sha256Hex,
  transitionEffect,
} from '../index.js';

const BINDING_A = sha256Hex('binding-a');
const BINDING_B = sha256Hex('binding-b');
const RECEIPT = { receipt_id: 'r-1', decision: 'accepted' as const, projection: { tag: 'v1' }, source: 'provider' as const };
const JOURNAL_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.ts')).href;
// One process: wait until START_AT, then begin the key once and print the status.
const RACE_CHILD = `
const { beginEffect } = await import(process.env.JOURNAL_URL);
await new Promise((resolve) => setTimeout(resolve, Number(process.env.START_AT) - Date.now()));
process.stdout.write(beginEffect({ stateDir: process.env.STATE_DIR, scope: 'release', key: 'race', bindingSha256: process.env.BINDING_SHA256 }).status);
`;

function beginInChild(env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', RACE_CHILD], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

let tmp = '';
let stateDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'effect-journal-'));
  stateDir = join(tmp, 'state');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('effect journal records', () => {
  it('writes the first begin as intent under state/effects/<scope>/<sha256(key)>.json with hashes only', () => {
    const first = beginEffect({ stateDir, scope: 'release', key: 'e1', bindingSha256: BINDING_A });
    expect(first.status).toBe('created');
    expect(first.record.state).toBe('intent');

    const file = effectRecordPath(stateDir, 'release', 'e1');
    expect(file).toBe(join(stateDir, 'effects', 'release', `${sha256Hex('e1')}.json`));
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk).toEqual({
      scope: 'release',
      key: 'e1',
      binding_sha256: BINDING_A,
      state: 'intent',
      updated_at: expect.any(String),
    });
  });

  it('returns the stored record to a second begin with the same key and binding', () => {
    const key = 'second-begin';
    expect(beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A }).status).toBe('created');
    const second = beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A });
    expect(second.status).toBe('existing');
    expect(second.record.state).toBe('intent');
    expect(second.record.binding_sha256).toBe(BINDING_A);
  });

  it('reports binding_conflict for the same key with another binding and changes nothing', () => {
    const key = 'binding-conflict';
    expect(beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A }).status).toBe('created');
    const conflict = beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_B });
    expect(conflict.status).toBe('binding_conflict');
    expect(conflict.record.binding_sha256).toBe(BINDING_A);
    expect(readEffectRecord(stateDir, 'release', key)?.binding_sha256).toBe(BINDING_A);
  });

  it('creates one record when two begins for one key run in turn', () => {
    const results = [1, 2].map(() => beginEffect({ stateDir, scope: 'release', key: 'e2', bindingSha256: BINDING_A }));
    expect(results.filter((result) => result.status === 'created')).toHaveLength(1);
    expect(results.every((result) => result.record.state === 'intent')).toBe(true);
  });

  it('creates one record when several processes begin one key at the same time', async () => {
    const raceDir = join(tmp, 'race-state');
    const env = {
      JOURNAL_URL,
      STATE_DIR: raceDir,
      BINDING_SHA256: BINDING_A,
      START_AT: String(Date.now() + 5_000),
    };
    const statuses = await Promise.all(Array.from({ length: 6 }, () => beginInChild(env)));
    expect(statuses.filter((status) => status === 'created')).toHaveLength(1);
    expect(statuses.filter((status) => status === 'existing')).toHaveLength(5);
    expect(readEffectRecord(raceDir, 'release', 'race')?.state).toBe('intent');
  }, 60_000);

  it('moves a non-terminal record forward with its receipt and keeps a terminal record unchanged', () => {
    const key = 'lifecycle';
    expect(beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A }).status).toBe('created');
    const dispatched = transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'dispatched' });
    expect(dispatched.record.state).toBe('dispatched');

    const accepted = transitionEffect({
      stateDir,
      scope: 'release',
      key,
      bindingSha256: BINDING_A,
      to: 'accepted',
      receipt: RECEIPT,
    });
    expect(accepted.changed).toBe(true);
    expect(accepted.record.receipt).toEqual(RECEIPT);

    const later = transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'outcome_unknown' });
    expect(later.changed).toBe(false);
    expect(later.record.state).toBe('accepted');
    expect(later.record.receipt).toEqual(RECEIPT);
  });

  it('refuses a transition that carries another binding', () => {
    const key = 'other-binding';
    expect(beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A }).status).toBe('created');
    const other = transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_B, to: 'dispatched' });
    expect(other.status).toBe('binding_conflict');
    expect(readEffectRecord(stateDir, 'release', key)?.state).toBe('intent');
  });

  it('finds every record of a key across scopes and nothing for an unknown key', () => {
    const key = 'cross-scope';
    beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A });
    beginEffect({ stateDir, scope: 'merge', key, bindingSha256: BINDING_A });
    expect(findEffectRecordsByKey(stateDir, key).map((record) => record.scope).sort()).toEqual(['merge', 'release']);
    expect(findEffectRecordsByKey(stateDir, 'missing')).toEqual([]);
    expect(existsSync(effectRecordPath(stateDir, 'merge', 'missing'))).toBe(false);
  });

  it('refuses a key with an unpaired surrogate instead of aliasing the replacement character', () => {
    const replacement = `alias-${String.fromCodePoint(0xfffd)}`;
    const lone = 'alias-\uD800';
    // Both strings have the same UTF-8 bytes, so a hash of the key alone would give them one record.
    expect(sha256Hex(lone)).toBe(sha256Hex(replacement));

    expect(beginEffect({ stateDir, scope: 'release', key: replacement, bindingSha256: BINDING_A }).status).toBe('created');
    expect(() => beginEffect({ stateDir, scope: 'release', key: lone, bindingSha256: BINDING_A })).toThrow('invalid effect key');
    expect(() => readEffectRecord(stateDir, 'release', lone)).toThrow('invalid effect key');
    expect(() => findEffectRecordsByKey(stateDir, lone)).toThrow('invalid effect key');
    expect(() => transitionEffect({ stateDir, scope: 'release', key: lone, to: 'dispatched' })).toThrow('invalid effect key');
    expect(readEffectRecord(stateDir, 'release', replacement)).toMatchObject({ key: replacement, state: 'intent' });
  });

  it('refuses a standalone low surrogate in every key-based API', () => {
    const replacement = `low-${String.fromCodePoint(0xfffd)}`;
    const lone = `low-${String.fromCharCode(0xdc00)}`;
    expect(sha256Hex(lone)).toBe(sha256Hex(replacement));

    expect(beginEffect({ stateDir, scope: 'release', key: replacement, bindingSha256: BINDING_A }).status).toBe('created');
    expect(() => beginEffect({ stateDir, scope: 'release', key: lone, bindingSha256: BINDING_A })).toThrow('invalid effect key');
    expect(() => readEffectRecord(stateDir, 'release', lone)).toThrow('invalid effect key');
    expect(() => findEffectRecordsByKey(stateDir, lone)).toThrow('invalid effect key');
    expect(() => transitionEffect({ stateDir, scope: 'release', key: lone, to: 'dispatched' })).toThrow('invalid effect key');
    expect(readEffectRecord(stateDir, 'release', replacement)).toMatchObject({ key: replacement, state: 'intent' });
  });

  it('refuses a high surrogate followed by a code unit above the low-surrogate range', () => {
    const replacement = `upper-${String.fromCodePoint(0xfffd)}${String.fromCharCode(0xe000)}`;
    const lone = `upper-\uD800\uE000`;
    expect(sha256Hex(lone)).toBe(sha256Hex(replacement));

    expect(beginEffect({ stateDir, scope: 'release', key: replacement, bindingSha256: BINDING_A }).status).toBe('created');
    expect(() => beginEffect({ stateDir, scope: 'release', key: lone, bindingSha256: BINDING_A })).toThrow('invalid effect key');
    expect(() => readEffectRecord(stateDir, 'release', lone)).toThrow('invalid effect key');
    expect(() => findEffectRecordsByKey(stateDir, lone)).toThrow('invalid effect key');
    expect(() => transitionEffect({ stateDir, scope: 'release', key: lone, to: 'dispatched' })).toThrow('invalid effect key');
    expect(readEffectRecord(stateDir, 'release', replacement)).toMatchObject({ key: replacement, state: 'intent' });
  });

  it('refuses a high surrogate followed by a code unit below the low-surrogate range', () => {
    const replacement = `lower-${String.fromCodePoint(0xfffd)}x`;
    const lone = 'lower-\uD800x';
    expect(sha256Hex(lone)).toBe(sha256Hex(replacement));

    expect(beginEffect({ stateDir, scope: 'release', key: replacement, bindingSha256: BINDING_A }).status).toBe('created');
    expect(() => beginEffect({ stateDir, scope: 'release', key: lone, bindingSha256: BINDING_A })).toThrow('invalid effect key');
    expect(() => readEffectRecord(stateDir, 'release', lone)).toThrow('invalid effect key');
    expect(() => findEffectRecordsByKey(stateDir, lone)).toThrow('invalid effect key');
    expect(() => transitionEffect({ stateDir, scope: 'release', key: lone, to: 'dispatched' })).toThrow('invalid effect key');
    expect(readEffectRecord(stateDir, 'release', replacement)).toMatchObject({ key: replacement, state: 'intent' });
  });

  it('accepts a key with a well-formed surrogate pair', () => {
    const key = 'pair-😀';
    expect(beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A }).status).toBe('created');
    expect(readEffectRecord(stateDir, 'release', key)?.key).toBe(key);
  });

  it('finds nothing for a key before the effects directory exists', () => {
    const fresh = join(tmp, 'fresh-state');
    expect(findEffectRecordsByKey(fresh, 'missing')).toEqual([]);
    expect(existsSync(join(fresh, 'effects'))).toBe(false);
  });

  it('skips scope directories that do not hold the key', () => {
    beginEffect({ stateDir, scope: 'release', key: 'idle-key', bindingSha256: BINDING_A });
    mkdirSync(join(stateDir, 'effects', 'idle'));
    expect(findEffectRecordsByKey(stateDir, 'idle-key').map((record) => record.scope)).toEqual(['release']);
  });

  it('transitions a record without a binding, as the owner command does', () => {
    beginEffect({ stateDir, scope: 'release', key: 'cov-1', bindingSha256: BINDING_A });
    const result = transitionEffect({ stateDir, scope: 'release', key: 'cov-1', to: 'dispatched' });
    expect(result).toMatchObject({ status: 'updated', changed: true });
    expect(result.record).toMatchObject({ state: 'dispatched', binding_sha256: BINDING_A });
  });

  it('throws when the transition names a key with no record', () => {
    expect(() =>
      transitionEffect({ stateDir, scope: 'release', key: 'cov-missing', bindingSha256: BINDING_A, to: 'dispatched' }),
    ).toThrow('effect record not found for scope release');
  });

  it.each(['rejected', 'no_change'] as const)('keeps a record that ended as %s', (decision) => {
    const key = `cov-${decision}`;
    beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A });
    transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'dispatched' });
    transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: decision, receipt: { ...RECEIPT, decision } });
    const later = transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'accepted', receipt: RECEIPT });
    expect(later).toMatchObject({ status: 'unchanged', changed: false });
    expect(later.record).toMatchObject({ state: decision, receipt: { decision } });
  });

  it('reports binding_conflict before the terminal check on a terminal record', () => {
    beginEffect({ stateDir, scope: 'release', key: 'cov-3', bindingSha256: BINDING_A });
    transitionEffect({ stateDir, scope: 'release', key: 'cov-3', bindingSha256: BINDING_A, to: 'dispatched' });
    transitionEffect({ stateDir, scope: 'release', key: 'cov-3', bindingSha256: BINDING_A, to: 'accepted', receipt: RECEIPT });
    const other = transitionEffect({ stateDir, scope: 'release', key: 'cov-3', bindingSha256: BINDING_B, to: 'dispatched' });
    expect(other).toMatchObject({ status: 'binding_conflict', changed: false });
    expect(other.record.state).toBe('accepted');
  });

  it('refuses a terminal transition without a receipt of that decision', () => {
    beginEffect({ stateDir, scope: 'release', key: 'sm-1', bindingSha256: BINDING_A });
    transitionEffect({ stateDir, scope: 'release', key: 'sm-1', bindingSha256: BINDING_A, to: 'dispatched' });
    expect(() =>
      transitionEffect({ stateDir, scope: 'release', key: 'sm-1', bindingSha256: BINDING_A, to: 'accepted' }),
    ).toThrow('terminal state accepted needs a receipt with decision accepted');
    expect(() =>
      transitionEffect({
        stateDir,
        scope: 'release',
        key: 'sm-1',
        bindingSha256: BINDING_A,
        to: 'accepted',
        receipt: { ...RECEIPT, decision: 'rejected' },
      }),
    ).toThrow('terminal state accepted needs a receipt with decision accepted');
    expect(readEffectRecord(stateDir, 'release', 'sm-1')?.state).toBe('dispatched');
  });

  it('refuses a receipt on a non-terminal transition', () => {
    beginEffect({ stateDir, scope: 'release', key: 'sm-2', bindingSha256: BINDING_A });
    expect(() =>
      transitionEffect({ stateDir, scope: 'release', key: 'sm-2', bindingSha256: BINDING_A, to: 'dispatched', receipt: RECEIPT }),
    ).toThrow('state dispatched takes no receipt');
    expect(readEffectRecord(stateDir, 'release', 'sm-2')?.state).toBe('intent');
  });

  it('never moves a record back to intent', () => {
    beginEffect({ stateDir, scope: 'release', key: 'sm-3', bindingSha256: BINDING_A });
    transitionEffect({ stateDir, scope: 'release', key: 'sm-3', bindingSha256: BINDING_A, to: 'dispatched' });
    expect(() =>
      transitionEffect({ stateDir, scope: 'release', key: 'sm-3', bindingSha256: BINDING_A, to: 'intent' }),
    ).toThrow('no transition from dispatched to intent');
    expect(readEffectRecord(stateDir, 'release', 'sm-3')?.state).toBe('dispatched');
  });

  it('refuses a terminal decision straight from intent', () => {
    beginEffect({ stateDir, scope: 'release', key: 'sm-4', bindingSha256: BINDING_A });
    expect(() =>
      transitionEffect({ stateDir, scope: 'release', key: 'sm-4', bindingSha256: BINDING_A, to: 'accepted', receipt: RECEIPT }),
    ).toThrow('no transition from intent to accepted');
    expect(readEffectRecord(stateDir, 'release', 'sm-4')?.state).toBe('intent');
  });

  it.each(['accepted', 'rejected', 'no_change'] as const)(
    'does not move outcome_unknown back to dispatched and resolves it as %s',
    (decision) => {
      const key = `outcome-${decision}`;
      const receipt = { ...RECEIPT, decision };
      beginEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A });
      transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'dispatched' });
      transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'outcome_unknown' });
      expect(() =>
        transitionEffect({ stateDir, scope: 'release', key, bindingSha256: BINDING_A, to: 'dispatched' }),
      ).toThrow('no transition from outcome_unknown to dispatched');
      expect(readEffectRecord(stateDir, 'release', key)?.state).toBe('outcome_unknown');

      const resolved = transitionEffect({
        stateDir,
        scope: 'release',
        key,
        bindingSha256: BINDING_A,
        to: decision,
        receipt,
      });
      expect(resolved).toMatchObject({ status: 'updated', changed: true });
      expect(resolved.record).toMatchObject({ state: decision, receipt });
    },
  );

  it.each(['../../x', '..', '.', '', 'a/b', 'Release', 'release.', 'con', 'nul', 'aux', 'com1', 'lpt9'])(
    'refuses the scope %j and writes nothing',
    (scope) => {
      expect(() => beginEffect({ stateDir, scope, key: 'scope-1', bindingSha256: BINDING_A })).toThrow('invalid effect scope');
      expect(existsSync(join(stateDir, '..', 'x'))).toBe(false);
    },
  );
});
