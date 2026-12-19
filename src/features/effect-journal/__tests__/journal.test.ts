/**
 * Effect journal: one record per effect key, written under a lock before the provider is called.
 */

import { spawn } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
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
} from '../journal.js';

const BINDING_A = sha256Hex('binding-a');
const BINDING_B = sha256Hex('binding-b');
const RECEIPT = { receipt_id: 'r-1', decision: 'accepted' as const, projection: { tag: 'v1' }, source: 'provider' as const };
const JOURNAL_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'journal.ts')).href;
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
    const second = beginEffect({ stateDir, scope: 'release', key: 'e1', bindingSha256: BINDING_A });
    expect(second.status).toBe('existing');
    expect(second.record.state).toBe('intent');
    expect(second.record.binding_sha256).toBe(BINDING_A);
  });

  it('reports binding_conflict for the same key with another binding and changes nothing', () => {
    const conflict = beginEffect({ stateDir, scope: 'release', key: 'e1', bindingSha256: BINDING_B });
    expect(conflict.status).toBe('binding_conflict');
    expect(conflict.record.binding_sha256).toBe(BINDING_A);
    expect(readEffectRecord(stateDir, 'release', 'e1')?.binding_sha256).toBe(BINDING_A);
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
    const dispatched = transitionEffect({ stateDir, scope: 'release', key: 'e1', bindingSha256: BINDING_A, to: 'dispatched' });
    expect(dispatched.record.state).toBe('dispatched');

    const accepted = transitionEffect({
      stateDir,
      scope: 'release',
      key: 'e1',
      bindingSha256: BINDING_A,
      to: 'accepted',
      receipt: RECEIPT,
    });
    expect(accepted.changed).toBe(true);
    expect(accepted.record.receipt).toEqual(RECEIPT);

    const later = transitionEffect({ stateDir, scope: 'release', key: 'e1', bindingSha256: BINDING_A, to: 'outcome_unknown' });
    expect(later.changed).toBe(false);
    expect(later.record.state).toBe('accepted');
    expect(later.record.receipt).toEqual(RECEIPT);
  });

  it('refuses a transition that carries another binding', () => {
    const other = transitionEffect({ stateDir, scope: 'release', key: 'e2', bindingSha256: BINDING_B, to: 'dispatched' });
    expect(other.status).toBe('binding_conflict');
    expect(readEffectRecord(stateDir, 'release', 'e2')?.state).toBe('intent');
  });

  it('finds every record of a key across scopes and nothing for an unknown key', () => {
    beginEffect({ stateDir, scope: 'merge', key: 'e1', bindingSha256: BINDING_A });
    expect(findEffectRecordsByKey(stateDir, 'e1').map((record) => record.scope).sort()).toEqual(['merge', 'release']);
    expect(findEffectRecordsByKey(stateDir, 'missing')).toEqual([]);
    expect(existsSync(effectRecordPath(stateDir, 'merge', 'missing'))).toBe(false);
  });
});
