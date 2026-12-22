import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { readAudit } from '../../../scripts/lib/secret-audit.mjs';
import { rewriteSecretCommand, secretStoreDenial } from '../../../scripts/lib/secret-substitute.mjs';
import { opTokenFile } from '../onepassword.js';
import { secretCommand } from '../../cli/commands/secret.js';

describe('the 1Password service token', () => {
  it('lies in the secrets directory, so the agent cannot read, search, edit or run a command on it', () => {
    const token = opTokenFile();
    expect(token).toBe(join(dir, 'op-token'));
    expect(secretStoreDenial('Read', { file_path: token }, { dir })).not.toBeNull();
    expect(secretStoreDenial('Grep', { pattern: 'ops_', path: token }, { dir })).not.toBeNull();
    expect(secretStoreDenial('Edit', { file_path: token, old_string: 'a', new_string: 'b' }, { dir })).not.toBeNull();
    expect(secretStoreDenial('Bash', { command: `cat ${token}` }, { dir })).not.toBeNull();
  });
});

// 1Password items in the secrets store: no value on disk, a policy per item, a time-limited grant and an audit table.
const T0 = Date.parse('2026-12-19T10:00:00Z');
const MINUTE = 60_000;
const REF = 'op://V/I/deploy';
const IS_WINDOWS = process.platform === 'win32';

let home: string;
let dir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-op-'));
  dir = join(home, 'omc', 'secrets');
  vi.stubEnv('OMC_HOME', join(home, 'omc'));
  vi.stubEnv('OMC_ENABLE_TOOLS', 'secrets');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setTerminal(false);
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** `omc secret op` and `omc secret approve` run only on a terminal: stdin and stdout both report a TTY. */
function setTerminal(on: boolean): void {
  for (const stream of [process.stdin, process.stdout]) {
    Object.defineProperty(stream, 'isTTY', { value: on, configurable: true, writable: true });
  }
}

/** A fake `op` on PATH that prints 123:ABC for op://V/I/f, and the service token file (mode 0600). */
function fakeOpOnPath(): void {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const op = join(bin, 'op');
  writeFileSync(op, `#!${process.execPath}\nif (process.argv[2] === 'read' && process.argv[3] === 'op://V/I/f') process.stdout.write('123:ABC\\n');\nelse process.exit(2);\n`);
  chmodSync(op, 0o755);
  mkdirSync(dir, { recursive: true });
  const tokenFile = join(dir, 'op-token');
  writeFileSync(tokenFile, 'ops_test_service_token\n');
  chmodSync(tokenFile, 0o600);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
}

function auditRowsRaw(): Record<string, unknown>[] {
  const db = new Database(join(dir, 'audit.sqlite'), { readonly: true });
  try {
    return db.prepare('SELECT * FROM secret_audit').all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe('1Password items in the secrets store', () => {
  it('stores an op item with its reference and policy, and no value', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'auto', allowedHosts: ['deploy.example.com'] }, T0);
    const file = JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')) as { entries: Record<string, unknown>[] };
    expect(file.entries).toHaveLength(1);
    expect(file.entries[0]).toMatchObject({
      name: 'DEPLOY',
      source: 'op',
      ref: REF,
      policy: 'auto',
      grantTtlHours: 1,
      allowedHosts: ['deploy.example.com'],
    });
    expect(file.entries[0]).not.toHaveProperty('value');
  });

  it('refuses a reference that is not op:// and a policy it does not know', () => {
    expect(() => store.setOpItem(dir, { name: 'DEPLOY', ref: 'https://example.com/x', policy: 'auto' })).toThrow(/op:\/\//);
    expect(() => store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'maybe' })).toThrow(/policy/);
  });

  it('a deny item is refused in a Bash marker and the refusal is audited', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'deny' }, T0);
    const result = rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 });
    expect(result?.command).toBeUndefined();
    expect(result?.deny).toMatch(/DEPLOY/);
    expect(readAudit(dir).map((row) => [row.name, row.decision])).toEqual([['DEPLOY', 'deny']]);
  });

  it('an auto item is rewritten and audited as an allowed use', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'auto' }, T0);
    const result = rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 });
    expect(result?.deny).toBeUndefined();
    expect(result?.command).toMatch(/omc secret get DEPLOY --nonce [A-Za-z0-9_-]+/);
    const rows = auditRowsRaw();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'DEPLOY', decision: 'allow' });
  });

  it('a marker of an auto item inside single quotes is refused and writes no allow row', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'auto' }, T0);
    const result = rewriteSecretCommand("echo '{{omc-secret:DEPLOY}}'", { dir, now: T0 });
    expect(result?.command).toBeUndefined();
    expect(result?.deny).toMatch(/single quotes/);
    expect(readAudit(dir)).toEqual([]);
  });

  it('a nonce of an approve item is not redeemed after its grant has run out, nor of a deny item', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'approve', grantTtlHours: 1 }, T0);
    store.grantOp(dir, 'DEPLOY', T0);
    // Issued at minute 55: the nonce lives to minute 65, the grant ends at minute 60, so the read at minute 61 meets only the grant.
    const nonce = store.issueNonce(dir, 'DEPLOY', T0 + 55 * MINUTE);
    expect(() => store.redeemNonceTarget(dir, 'DEPLOY', nonce, T0 + 61 * MINUTE)).toThrow(/grant/);
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'deny' }, T0);
    const denied = store.issueNonce(dir, 'DEPLOY', T0);
    expect(() => store.redeemNonceTarget(dir, 'DEPLOY', denied, T0)).toThrow(/deny/);
  });

  it('an approve item is refused without a grant, passes with a one-hour grant, and is refused again after 61 minutes', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'approve', grantTtlHours: 1 }, T0);
    expect(rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 })?.deny).toMatch(/omc secret approve DEPLOY/);
    store.grantOp(dir, 'DEPLOY', T0);
    expect(rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 + MINUTE })?.deny).toBeUndefined();
    expect(rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 + 61 * MINUTE })?.deny).toMatch(/omc secret approve DEPLOY/);
  });

  it('the nonce read of an op item returns its reference, not a value', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'auto' }, T0);
    const nonce = store.issueNonce(dir, 'DEPLOY', T0);
    expect(store.redeemNonceTarget(dir, 'DEPLOY', nonce, T0)).toEqual({ source: 'op', ref: REF });
  });

  it('omc secret op and omc secret approve store and grant the item from a terminal', async () => {
    setTerminal(true);
    await secretCommand().parseAsync(['node', 'secret', 'op', 'DEPLOY', '--ref', REF, '--policy', 'approve', '--grant-ttl-hours', '1'], { from: 'node' });
    await secretCommand().parseAsync(['node', 'secret', 'approve', 'DEPLOY'], { from: 'node' });
    expect(store.listSecrets(dir)).toEqual([expect.objectContaining({ name: 'DEPLOY', kind: 'op', policy: 'approve' })]);
    expect(rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir })?.deny).toBeUndefined();
  });

  it('omc secret op and omc secret approve refuse a process without a terminal, and the item keeps its policy and gets no grant', async () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'approve', grantTtlHours: 1 }, T0);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    setTerminal(false);
    await secretCommand().parseAsync(['node', 'secret', 'op', 'DEPLOY', '--ref', REF, '--policy', 'auto'], { from: 'node' });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await secretCommand().parseAsync(['node', 'secret', 'approve', 'DEPLOY'], { from: 'node' });
    expect(errors).toHaveLength(2);
    expect(errors.every((line) => /terminal/.test(line))).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(store.listSecrets(dir)).toEqual([expect.objectContaining({ name: 'DEPLOY', policy: 'approve', grantUntil: null })]);
    expect(rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir })?.deny).toMatch(/omc secret approve DEPLOY/);
  });

  it.skipIf(IS_WINDOWS)('omc secret get reads the item with opRead when the nonce is valid, and audits the read', async () => {
    fakeOpOnPath();
    store.setOpItem(dir, { name: 'DEPLOY', ref: 'op://V/I/f', policy: 'auto' });
    const nonce = store.issueNonce(dir, 'DEPLOY');
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    await secretCommand().parseAsync(['node', 'secret', 'get', 'DEPLOY', '--nonce', nonce], { from: 'node' });
    expect(written.join('')).toBe('123:ABC');
    expect(readAudit(dir).map((row) => row.decision)).toEqual(['read']);
    expect(JSON.stringify(auditRowsRaw())).not.toContain('123:ABC');
  });
});
