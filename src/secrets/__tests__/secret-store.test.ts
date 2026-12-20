import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../../../scripts/lib/secret-store.mjs';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'secret-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('secret store', () => {
  it('writes store.json with mode 0600 in a 0700 directory', () => {
    store.setSecret(dir, { name: 'STRIPE_KEY', kind: 'env', value: 'sk-test-1234' });
    expect(statSync(join(dir, 'store.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('lists name, kind, hosts and updatedAt, never the value', () => {
    const meta = store.setSecret(dir, { name: 'STRIPE_KEY', kind: 'env', value: 'sk-test-1234', allowedHosts: ['api.stripe.com'] }, 1000);
    expect(meta).toEqual({ name: 'STRIPE_KEY', kind: 'env', allowedHosts: ['api.stripe.com'], updatedAt: new Date(1000).toISOString() });
    const listed = JSON.stringify(store.listSecrets(dir));
    expect(listed).toContain('STRIPE_KEY');
    expect(listed).not.toContain('sk-test-1234');
  });

  it('rejects a name outside ^[A-Z][A-Z0-9_]{1,63}$', () => {
    for (const name of ['bad name', 'lower', 'A', '1ABC', 'X'.repeat(65)]) {
      expect(() => store.setSecret(dir, { name, kind: 'env', value: 'v' }), name).toThrow(/invalid secret name/);
    }
  });

  it('rejects an unknown kind and a malformed host', () => {
    expect(() => store.setSecret(dir, { name: 'ABC', kind: 'plain', value: 'v' })).toThrow(/kind/);
    expect(() => store.setSecret(dir, { name: 'ABC', kind: 'env', value: 'v', allowedHosts: ['https://x.y'] })).toThrow(/host/);
  });

  it('replaces the value and moves updatedAt on a second set', () => {
    store.setSecret(dir, { name: 'ABC_KEY', kind: 'env', value: 'first-value' }, 1000);
    const second = store.setSecret(dir, { name: 'ABC_KEY', kind: 'env', value: 'second-value' }, 2000);
    expect(second.updatedAt).toBe(new Date(2000).toISOString());
    expect(store.listSecrets(dir)).toHaveLength(1);
    expect(readFileSync(join(dir, 'store.json'), 'utf8')).toContain('second-value');
  });

  it('deletes an entry and reports whether one existed', () => {
    store.setSecret(dir, { name: 'ABC_KEY', kind: 'env', value: 'v' });
    expect(store.deleteSecret(dir, 'ABC_KEY')).toBe(true);
    expect(store.deleteSecret(dir, 'ABC_KEY')).toBe(false);
    expect(store.listSecrets(dir)).toEqual([]);
  });

  it('answers a request with pending until the value is stored, then with the metadata', () => {
    const pending = store.requestSecret(dir, { name: 'ABC_KEY', reason: 'deploy token', allowedHosts: ['example.com'] }, 1000);
    expect(pending).toEqual({ state: 'pending', name: 'ABC_KEY', command: 'omc secret set ABC_KEY' });
    store.setSecret(dir, { name: 'ABC_KEY', kind: 'env', value: 'v' }, 2000);
    const stored = store.requestSecret(dir, { name: 'ABC_KEY', reason: 'deploy token' }, 3000);
    expect(stored).toEqual({ state: 'stored', name: 'ABC_KEY', kind: 'env', allowedHosts: [], updatedAt: new Date(2000).toISOString() });
    expect(JSON.stringify(stored)).not.toContain('"value"');
  });
});
