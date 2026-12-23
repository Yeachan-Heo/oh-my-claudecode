import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../file-lock.js';
import {
  consumeConsent,
  consentsLogPath,
  grantConsent,
  listConsents,
  projectRootOf,
  revokeConsent,
} from '../standing-consents.js';

const T0 = new Date('2026-12-18T10:00:00.000Z');
const LATER = new Date('2026-12-18T11:00:00.000Z');
const COMMAND = 'git push origin dev';

let tmp = '';
let projectA = '';
let projectB = '';
let previousConfigDir: string | undefined;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'standing-consents-')));
  projectA = join(tmp, 'project-a');
  projectB = join(tmp, 'project-b');
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  rmSync(tmp, { recursive: true, force: true });
});

function appendRaw(lines: string[]): void {
  mkdirSync(dirname(consentsLogPath()), { recursive: true });
  appendFileSync(consentsLogPath(), lines.map((line) => `${line}\n`).join(''));
}

describe('standing consents log', () => {
  it('keeps the log in the Claude config directory', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });

    expect(consentsLogPath()).toBe(join(process.env.CLAUDE_CONFIG_DIR as string, 'consents.jsonl'));
    expect(existsSync(consentsLogPath())).toBe(true);
    expect(existsSync(join(projectA, 'consents.jsonl'))).toBe(false);
  });

  it('creates the log readable by the owner only', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });

    expect(statSync(consentsLogPath()).mode & 0o777).toBe(0o600);
  });

  it('allows the command up to max_uses and then no more', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 2, now: T0 });

    const first = consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 });
    const second = consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 });
    const third = consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 });

    expect(first?.kind).toBe('bash');
    expect(second).not.toBeNull();
    expect(third).toBeNull();
    expect(readFileSync(consentsLogPath(), 'utf8').match(/"type":"use"/g)).toHaveLength(2);
  });

  it('gives no consent once expires_at has passed', () => {
    grantConsent({
      kind: 'bash',
      subject: COMMAND,
      granularity: 'global',
      projectRoot: projectA,
      maxUses: 5,
      expiresAt: new Date(T0.getTime() - 1000),
      now: T0,
    });

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).toBeNull();
  });

  it('gives no consent when a grant and a revoke carry the same timestamp', () => {
    const grant = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    appendRaw([JSON.stringify({ type: 'revoke', id: grant.id, ts: T0.toISOString() })]);

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).toBeNull();
    expect(listConsents(T0)[0].status).toBe('conflict');
  });

  it('ends the consent at a later revoke and opens it again at a later grant', () => {
    const grant = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 5, now: T0 });
    expect(revokeConsent(grant.id, LATER)).toBe(true);
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: LATER })).toBeNull();

    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: new Date(LATER.getTime() + 1000) });
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: LATER })).not.toBeNull();
  });

  it('returns false when revoking an unknown id', () => {
    expect(revokeConsent('00000000-0000-0000-0000-000000000000', LATER)).toBe(false);
  });

  it('matches only the exact command text', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });

    expect(consumeConsent({ kind: 'bash', subject: `${COMMAND}; rm -rf x`, projectRoot: projectA, now: T0 })).toBeNull();
    expect(consumeConsent({ kind: 'bash', subject: 'git push origin main', projectRoot: projectA, now: T0 })).toBeNull();
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).not.toBeNull();
  });

  it('applies a project scope only to the project it was granted in', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'project', projectRoot: projectA, maxUses: 2, now: T0 });

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectB, now: T0 })).toBeNull();
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).not.toBeNull();
  });

  it('scopes a project grant to the git root when it is used from a subdirectory', () => {
    const repo = join(tmp, 'repo');
    const deep = join(repo, 'src', 'deep');
    mkdirSync(deep, { recursive: true });
    execFileSync('git', ['init', '--quiet', repo], { stdio: 'pipe' });
    expect(projectRootOf(deep)).toBe(repo);

    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'project', projectRoot: projectRootOf(repo), maxUses: 1, now: T0 });

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectRootOf(deep), now: T0 })).not.toBeNull();
  });

  it('applies a global scope in any project', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 2, now: T0 });

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectB, now: T0 })).not.toBeNull();
  });

  it('ignores malformed log lines', () => {
    appendRaw(['{not json', '{"type":"grant"}', '']);
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).not.toBeNull();
  });

  it('throws and records no use while the log lock is held elsewhere', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    const held = acquireFileLockSync(lockPathFor(consentsLogPath()));
    expect(held).not.toBeNull();
    try {
      expect(() => consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).toThrow();
    } finally {
      releaseFileLockSync(held!);
    }

    expect(readFileSync(consentsLogPath(), 'utf8')).not.toContain('"type":"use"');
  });

  it('rejects a max_uses below one', () => {
    expect(() =>
      grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 0, now: T0 }),
    ).toThrow(RangeError);
  });

  it('lists each grant with its status', () => {
    const active = grantConsent({ kind: 'bash', subject: 'ls -la', granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    const revoked = grantConsent({ kind: 'bash', subject: 'npm test', granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    revokeConsent(revoked.id, LATER);

    const statuses = Object.fromEntries(listConsents(LATER).map((entry) => [entry.grant.id, entry.status]));
    expect(statuses[active.id]).toBe('active');
    expect(statuses[revoked.id]).toBe('revoked');
  });

  it('ends the consent at a revoke stamped before the grant, when the clock stepped back', () => {
    const grant = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 5, now: LATER });
    expect(revokeConsent(grant.id, T0)).toBe(true);
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: LATER })).toBeNull();
  });

  it('keeps the use counter growing after a torn last line', () => {
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    appendFileSync(consentsLogPath(), '{"type":"use","id":"torn"');

    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: T0 })).not.toBeNull();
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: LATER })).toBeNull();
  });

  it('ends every grant of a scope at a revoke of one of them, by design', () => {
    const older = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 5, now: T0 });
    grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 5, now: new Date(LATER.getTime() - 1000) });

    expect(revokeConsent(older.id, LATER)).toBe(true);
    expect(consumeConsent({ kind: 'bash', subject: COMMAND, projectRoot: projectA, now: LATER })).toBeNull();
  });

  it('lists an older grant of a scope in conflict as superseded, not as conflict', () => {
    const older = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: T0 });
    const newer = grantConsent({ kind: 'bash', subject: COMMAND, granularity: 'global', projectRoot: projectA, maxUses: 1, now: LATER });
    appendRaw([JSON.stringify({ type: 'revoke', id: newer.id, ts: LATER.toISOString() })]);

    const statuses = Object.fromEntries(listConsents(LATER).map((entry) => [entry.grant.id, entry.status]));
    expect(statuses[older.id]).toBe('superseded');
    expect(statuses[newer.id]).toBe('conflict');
  });
});
