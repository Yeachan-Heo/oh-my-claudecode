/**
 * The rule parser and the decision are checked on text, on any platform. The last block uses real files and PowerShell
 * and runs only on win32; it is listed in the ci.yml `test-windows` job. `*S-1-1-0` is Everyone in every language.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { othersCanRead, parseAccessRules, windowsReadableByOthers } from '../windows-acl.js';

const USER = 'S-1-5-21-1-2-3-1001';
const EVERYONE_SID = 'S-1-1-0';
/** FileSystemRights of icacls (R): ReadData, ReadAttributes, ReadEA, ReadPermissions. */
const READ_MASK = 0x120089;
/** FileSystemRights of icacls (W): WriteData, AppendData, WriteEA, WriteAttributes, ReadPermissions, Synchronize. */
const WRITE_MASK = 0x116;

describe('access rules from PowerShell', () => {
  it('reads the user SID and each rule as SID, type and unsigned mask', () => {
    const parsed = parseAccessRules([USER, '2', `${USER} Allow -1610612736`, `${EVERYONE_SID} Deny ${READ_MASK}`, ''].join('\r\n'));
    expect(parsed).toEqual({
      user: USER,
      rules: [
        { sid: USER, allow: true, rights: 2684354560 },
        { sid: EVERYONE_SID, allow: false, rights: READ_MASK },
      ],
    });
  });

  it('throws when the rule count does not match the lines', () => {
    expect(() => parseAccessRules(`${USER}\n2\n${EVERYONE_SID} Allow 1\n`)).toThrow(/rule count/);
  });

  it('throws on an account name instead of a SID, so a name is never compared', () => {
    expect(() => parseAccessRules(`${USER}\n1\nJeder Allow 1\n`)).toThrow(/unexpected access rule/);
  });

  it('throws on output without a user SID', () => {
    expect(() => parseAccessRules('')).toThrow(/no user SID/);
  });
});

describe('decision on the rules', () => {
  it('reads a read-data right for another account, whatever other rights it has', () => {
    expect(othersCanRead({ user: USER, rules: [{ sid: EVERYONE_SID, allow: true, rights: 0x3 }] })).toBe(true);
    expect(othersCanRead({ user: USER, rules: [{ sid: EVERYONE_SID, allow: true, rights: READ_MASK }] })).toBe(true);
    expect(othersCanRead({ user: USER, rules: [{ sid: EVERYONE_SID, allow: true, rights: 0x10000000 }] })).toBe(true);
    expect(othersCanRead({ user: USER, rules: [{ sid: EVERYONE_SID, allow: true, rights: 0x80000000 }] })).toBe(true);
  });

  it('does not read a write-only right as read', () => {
    expect(othersCanRead({ user: USER, rules: [{ sid: EVERYONE_SID, allow: true, rights: WRITE_MASK }] })).toBe(false);
  });

  it("ignores a deny rule and the file's own accounts", () => {
    const rules = [
      { sid: USER, allow: true, rights: 0x1f01ff },
      { sid: EVERYONE_SID, allow: false, rights: 0x1 },
      { sid: 'S-1-5-18', allow: true, rights: 0x1f01ff },
      { sid: 'S-1-5-32-544', allow: true, rights: 0x1f01ff },
      { sid: 'S-1-3-0', allow: true, rights: 0x1f01ff },
      { sid: 'S-1-3-4', allow: true, rights: 0x1 },
    ];
    expect(othersCanRead({ user: USER, rules })).toBe(false);
  });

  it('throws when there is no access rule, because the file is not known to be private', () => {
    expect(() => othersCanRead({ user: USER, rules: [] })).toThrow(/no access rules/);
  });
});

describe.skipIf(process.platform !== 'win32')('windows file ACL readers on real files', () => {
  let root: string;

  function icacls(...args: string[]): void {
    execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), args, { windowsHide: true, stdio: 'pipe' });
  }

  function currentUserSid(): string {
    const csv = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const sid = csv.trim().split(',')[1]?.replace(/"/g, '');
    if (!sid?.startsWith('S-1-')) throw new Error(`cannot read the current user SID from: ${csv}`);
    return sid;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-acl-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A real file whose ACL grants access to the current user only, with inherited ACEs removed. */
  function privateFile(name: string): string {
    const file = join(root, name);
    writeFileSync(file, '{}');
    icacls(file, '/inheritance:r', '/grant:r', `*${currentUserSid()}:F`);
    return file;
  }

  it('does not report a file that only the current user can access', () => {
    expect(windowsReadableByOthers(privateFile('private.json'))).toBe(false);
  });

  it('reports a file that Everyone can read with the rights (R,W)', () => {
    const file = privateFile('shared.json');
    icacls(file, '/grant', `*${EVERYONE_SID}:(R,W)`);
    expect(windowsReadableByOthers(file)).toBe(true);
  });

  it('does not report a file that Everyone can only write', () => {
    const file = privateFile('write-only.json');
    icacls(file, '/grant', `*${EVERYONE_SID}:(W)`);
    expect(windowsReadableByOthers(file)).toBe(false);
  });

  it('does not report a file that Everyone is denied', () => {
    const file = privateFile('denied.json');
    icacls(file, '/deny', `*${EVERYONE_SID}:(R)`);
    expect(windowsReadableByOthers(file)).toBe(false);
  });

  it('throws with the path when the ACL cannot be read, and does not report the file as private', () => {
    const missing = join(root, 'missing.json');
    expect(() => windowsReadableByOthers(missing)).toThrow(/cannot read the ACL of/);
  });
});
