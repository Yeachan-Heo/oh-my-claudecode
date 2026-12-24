import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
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

  it.skipIf(IS_WINDOWS)('loads from a CJS bundle built like the CLI, with no secret-command.cjs beside it, and reads through the shared runner', () => {
    fakeOpOnPath();
    const bundleDir = join(home, 'bundle');
    mkdirSync(bundleDir, { recursive: true });
    const bundle = join(bundleDir, 'onepassword.cjs');
    // The define and banner of scripts/build-cli.mjs: import.meta.url becomes the bundle's own file URL.
    buildSync({
      entryPoints: [join(import.meta.dirname, '../../../scripts/lib/onepassword.mjs')],
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outfile: bundle,
      banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
      define: { 'import.meta.url': 'importMetaUrl' },
    });
    const run = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require(process.argv[1]).opRead("op://V/I/f", { deadlineMs: 5000 })))', bundle], { encoding: 'utf8', timeout: 20_000 });
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, value: '123:ABC' });
  });
});

// 1Password items in the secrets store: no value on disk, a policy per item, a time-limited grant and an audit table.
const T0 = Date.parse('2026-12-19T10:00:00Z');
const MINUTE = 60_000;
const REF = 'op://V/I/deploy';
const IS_WINDOWS = process.platform === 'win32';
const POST_TOOL_VERIFIER = join(import.meta.dirname, '../../../scripts/post-tool-verifier.mjs');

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

/** A fake `op` on PATH that prints 123:ABC for op://V/I/f after delayMs, and the service token file (mode 0600). */
function fakeOpOnPath(delayMs = 0): void {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const op = join(bin, 'op');
  writeFileSync(op, `#!${process.execPath}\nif (process.argv[2] === 'read' && ['op://V/I/f', 'op://V/Deploy Keys/f'].includes(process.argv[3])) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs}); process.stdout.write('123:ABC\\n'); }\nelse process.exit(2);\n`);
  chmodSync(op, 0o755);
  mkdirSync(dir, { recursive: true });
  const tokenFile = join(dir, 'op-token');
  writeFileSync(tokenFile, 'ops_test_service_token\n');
  chmodSync(tokenFile, 0o600);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
}

/** The PostToolUse hook for a Bash command whose output is `response`; the hook returns JSON. */
function postToolUse(command: string, response: string): { hookSpecificOutput?: { additionalContext?: string; updatedToolOutput?: unknown } } {
  const raw = execFileSync('node', [POST_TOOL_VERIFIER], {
    cwd: home,
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: { stdout: response, stderr: '' },
      session_id: 'sess-op-mask',
      cwd: home,
    }),
    encoding: 'utf8',
    env: {
      ...(process.env as Record<string, string>),
      HOME: home,
      USERPROFILE: home,
      OMC_HOME: join(home, 'omc'),
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_ENABLE_TOOLS: 'secrets',
    },
    timeout: 20_000,
  });
  return JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string; updatedToolOutput?: unknown } };
}

/** Runs a rewritten command under bash, with an `omc` on PATH that runs `stub`; returns the exit status. */
function runWithStubOmc(command: string, stub: string): number | null {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const omc = join(bin, 'omc');
  writeFileSync(omc, `#!/bin/sh\n${stub}\n`);
  chmodSync(omc, 0o755);
  const result = spawnSync('bash', ['-c', command], {
    cwd: home,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
  });
  return result.status;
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

  it.skipIf(IS_WINDOWS)('accepts a reference with spaces in its names, and reads it as one argument', async () => {
    fakeOpOnPath();
    setTerminal(true);
    await secretCommand().parseAsync(['node', 'secret', 'op', 'DEPLOY', '--ref', 'op://V/Deploy Keys/f', '--policy', 'auto'], { from: 'node' });
    expect(store.listSecrets(dir)).toEqual([expect.objectContaining({ name: 'DEPLOY', kind: 'op', policy: 'auto' })]);
    const nonce = store.issueNonce(dir, 'DEPLOY');
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    await secretCommand().parseAsync(['node', 'secret', 'get', 'DEPLOY', '--nonce', nonce], { from: 'node' });
    expect(written.join('')).toBe('123:ABC');
    expect(process.exitCode).toBeUndefined();
  });

  it.skipIf(IS_WINDOWS)('a failed 1Password read stops the command; a read that works runs it with the value', () => {
    store.setOpItem(dir, { name: 'DEPLOY', ref: REF, policy: 'auto' }, T0);
    const command = rewriteSecretCommand('echo {{omc-secret:DEPLOY}} > out.txt', { dir, now: T0 })?.command ?? '';
    expect(command).toMatch(/^OMC_OP_DEPLOY="\$\(omc secret get DEPLOY --nonce [A-Za-z0-9_-]+\)" && \{/);
    expect(runWithStubOmc(command, "echo 'read failed' >&2; exit 1")).not.toBe(0);
    expect(existsSync(join(home, 'out.txt'))).toBe(false);
    expect(runWithStubOmc(command, "printf '%s' '123:ABC'")).toBe(0);
    expect(readFileSync(join(home, 'out.txt'), 'utf8')).toBe('123:ABC\n');
  });

  it.skipIf(IS_WINDOWS)('masks the value of an item in the output of the command that used it, read again in memory', () => {
    fakeOpOnPath();
    store.setOpItem(dir, { name: 'DEPLOY', ref: 'op://V/I/f', policy: 'auto' }, T0);
    const command = rewriteSecretCommand('echo {{omc-secret:DEPLOY}}', { dir, now: T0 })?.command ?? '';
    const out = postToolUse(command, 'out 123:ABC');
    expect(JSON.stringify(out)).not.toContain('123:ABC');
    expect(JSON.stringify(out.hookSpecificOutput?.updatedToolOutput)).toContain('[REDACTED]');
    expect(readAudit(dir).map((row) => row.decision)).toContain('read');
  });

  it.skipIf(IS_WINDOWS)('withholds the output when the value of an item cannot be read to mask it, and names the item and the reason', () => {
    fakeOpOnPath();
    store.setOpItem(dir, { name: 'OTHER', ref: 'op://V/I/missing', policy: 'auto' }, T0);
    const out = postToolUse('omc secret get OTHER --nonce abc', 'out 123:ABC');
    expect(out.hookSpecificOutput?.additionalContext).toMatch(/OTHER \(failed\) could not be read to mask it/);
    expect(out.hookSpecificOutput?.updatedToolOutput).toEqual({ stdout: expect.stringContaining('OTHER (failed)'), stderr: '' });
    expect(JSON.stringify(out)).not.toContain('123:ABC');
  });

  it.skipIf(IS_WINDOWS)('shares one budget across the reads of a command: an item the budget runs out before is not read, and the output is withheld', () => {
    fakeOpOnPath(8_000);
    store.setOpItem(dir, { name: 'SLOW_A', ref: 'op://V/I/f', policy: 'auto' }, T0);
    store.setOpItem(dir, { name: 'SLOW_B', ref: 'op://V/I/f', policy: 'auto' }, T0);
    const out = postToolUse('omc secret get SLOW_A --nonce a && omc secret get SLOW_B --nonce b', 'out 123:ABC');
    expect(out.hookSpecificOutput?.additionalContext).toMatch(/SLOW_A \(timeout\), SLOW_B \(skipped\) could not be read to mask it/);
    expect(out.hookSpecificOutput?.updatedToolOutput).toEqual({ stdout: expect.stringContaining('SLOW_A (timeout)'), stderr: '' });
    expect(JSON.stringify(out)).not.toContain('123:ABC');
  }, 20_000);

  it('withholds the output when the store cannot be read to mask an env secret the command used', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'store.json'), '{ not json');
    const out = postToolUse('omc secret get STRIPE_KEY --nonce abc', 'value sk-env-value-5150');
    expect(JSON.stringify(out)).not.toContain('sk-env-value-5150');
    expect(out.hookSpecificOutput?.updatedToolOutput).toEqual({ stdout: expect.stringContaining('STRIPE_KEY'), stderr: '' });
  });

  it.each(['op-probe.mjs', 'probe-github-identity.mjs'])('%s imports hardenWindowsExeSearch and calls it before its first child starts', (file) => {
    const source = readFileSync(join(import.meta.dirname, '../../../scripts', file), 'utf8');
    expect(source).toContain("import { hardenWindowsExeSearch } from './lib/windows-search.mjs';");
    const call = source.indexOf('hardenWindowsExeSearch();');
    const firstChild = file === 'op-probe.mjs' ? 'opRead(ref, {' : 'const gh = (args)';
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(source.indexOf(firstChild));
  });
});
