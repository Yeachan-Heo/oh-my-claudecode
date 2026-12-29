import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as store from '../../../scripts/lib/secret-store.mjs';

// The PreToolUse hook applies the policy of a 1Password item before a Bash command runs, and audits the decision.
const SCRIPT = join(import.meta.dirname, '../../../scripts/pre-tool-enforcer.mjs');
const REF = 'op://V/I/deploy';

let home: string;
let secrets: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-op-hook-'));
  secrets = join(home, 'omc', 'secrets');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function hookFor(command: string): { raw: string; out: Record<string, unknown> } {
  const raw = execFileSync('node', [SCRIPT], {
    cwd: home,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: 'sess-op', cwd: home }),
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
  return { raw, out: JSON.parse(raw) };
}

function hookSpecific(out: Record<string, unknown>): Record<string, unknown> {
  return (out.hookSpecificOutput ?? {}) as Record<string, unknown>;
}

function auditRows(): Record<string, unknown>[] {
  const file = join(secrets, 'audit.sqlite');
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare('SELECT * FROM secret_audit').all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe('PreToolUse with 1Password items', () => {
  it('denies a marker of a deny item and audits the refusal', () => {
    store.setOpItem(secrets, { name: 'DEPLOY', ref: REF, policy: 'deny' });
    const { out } = hookFor('echo {{omc-secret:DEPLOY}}');
    expect(hookSpecific(out).permissionDecision).toBe('deny');
    expect(auditRows()).toEqual([expect.objectContaining({ name: 'DEPLOY', decision: 'deny' })]);
  });

  it('rewrites a marker of an auto item to a nonce read and audits the allowed use', () => {
    store.setOpItem(secrets, { name: 'DEPLOY', ref: REF, policy: 'auto' });
    const { out } = hookFor('echo {{omc-secret:DEPLOY}}');
    const updated = hookSpecific(out).updatedInput as { command: string };
    expect(updated.command).toMatch(/omc secret get DEPLOY --nonce [A-Za-z0-9_-]+/);
    expect(auditRows()).toEqual([expect.objectContaining({ name: 'DEPLOY', decision: 'allow' })]);
  });

  it.each([
    ['an absolute path', '/usr/local/bin/omc secret approve DEPLOY'],
    ['npx', 'npx omc secret approve DEPLOY'],
    ['an environment prefix', 'FOO=1 omc secret approve DEPLOY'],
    ['bash -c', "bash -c 'omc secret approve DEPLOY'"],
    ['extra spaces', 'omc  secret  approve DEPLOY'],
    ['op', 'omc secret op DEPLOY --ref op://V/I/f --policy auto'],
  ])('refuses a model-written approve or op written with %s, and says why', (_form, command) => {
    store.setOpItem(secrets, { name: 'DEPLOY', ref: REF, policy: 'deny' });
    const specific = hookSpecific(hookFor(command).out);
    expect(specific.permissionDecision).toBe('deny');
    expect(String(specific.permissionDecisionReason)).toMatch(/terminal/);
  });

  it('does not refuse the commands the person and the agent may run: list, and proxy doctor', () => {
    store.setOpItem(secrets, { name: 'DEPLOY', ref: REF, policy: 'deny' });
    expect(hookSpecific(hookFor('omc secret list').out).permissionDecision).not.toBe('deny');
    expect(hookSpecific(hookFor('omc secret proxy doctor').out).permissionDecision).not.toBe('deny');
  });

  it('refuses a model-written omc secret approve or op, and the item keeps its deny policy', () => {
    store.setOpItem(secrets, { name: 'DEPLOY', ref: REF, policy: 'deny' });
    expect(hookSpecific(hookFor('omc secret approve DEPLOY && echo done').out).permissionDecision).toBe('deny');
    expect(hookSpecific(hookFor('omc secret op DEPLOY --ref op://V/I/f --policy auto').out).permissionDecision).toBe('deny');
    expect(store.listSecrets(secrets)).toEqual([expect.objectContaining({ name: 'DEPLOY', policy: 'deny' })]);
  });
});
