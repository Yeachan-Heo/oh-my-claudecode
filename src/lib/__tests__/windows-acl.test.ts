/**
 * The rule parser and the decision are checked on text, on any platform. The last block uses real files and PowerShell
 * and runs only on win32; it is listed in the ci.yml `test-windows` job. `*S-1-1-0` is Everyone in every language.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { othersCanRead, parseAccessRules, windowsReadableByOthers } from '../windows-acl.js';
import type { AccessRule } from '../windows-acl.js';

const USER = 'S-1-5-21-1-2-3-1001';
const EVERYONE_SID = 'S-1-1-0';
/** FileSystemRights of icacls (R): ReadData, ReadAttributes, ReadEA, ReadPermissions. */
const READ_MASK = 0x120089;
/** FileSystemRights of icacls (W): WriteData, AppendData, WriteEA, WriteAttributes, ReadPermissions, Synchronize. */
const WRITE_MASK = 0x116;
/** InheritanceFlags and PropagationFlags as PowerShell reports them. */
const CONTAINER_INHERIT = 0x1;
const OBJECT_INHERIT = 0x2;
const INHERIT_ONLY = 0x2;

/** A rule on a SID; inheritance and propagation default to none, which is a rule on this object only. */
function rule(sid: string, allow: boolean, rights: number, inheritance = 0, propagation = 0): AccessRule {
  return { sid, allow, rights, inheritance, propagation };
}

function onFile(rules: AccessRule[]): boolean {
  return othersCanRead({ user: USER, folder: false, rules });
}

function inFolder(rules: AccessRule[]): boolean {
  return othersCanRead({ user: USER, folder: true, rules });
}

describe('access rules from PowerShell', () => {
  it('reads the user SID, the object kind and each rule as SID, type, mask and flags', () => {
    const parsed = parseAccessRules([USER, '0', '2', `${USER} Allow -1610612736 0 0`, `${EVERYONE_SID} Deny ${READ_MASK} 3 2`, ''].join('\r\n'));
    expect(parsed).toEqual({
      user: USER,
      folder: false,
      rules: [
        { sid: USER, allow: true, rights: 2684354560, inheritance: 0, propagation: 0 },
        { sid: EVERYONE_SID, allow: false, rights: READ_MASK, inheritance: 3, propagation: 2 },
      ],
    });
  });

  it('reads the object kind: 1 for a folder', () => {
    expect(parseAccessRules(`${USER}\n1\n0\n`).folder).toBe(true);
  });

  it('throws on an object kind other than 0 or 1', () => {
    expect(() => parseAccessRules(`${USER}\nyes\n0\n`)).toThrow(/object kind/);
  });

  it('throws when the rule count does not match the lines', () => {
    expect(() => parseAccessRules(`${USER}\n0\n2\n${EVERYONE_SID} Allow 1 0 0\n`)).toThrow(/rule count/);
  });

  it('throws on an account name instead of a SID, so a name is never compared', () => {
    expect(() => parseAccessRules(`${USER}\n0\n1\nJeder Allow 1 0 0\n`)).toThrow(/unexpected access rule/);
  });

  it('throws on a rule without its inheritance and propagation flags', () => {
    expect(() => parseAccessRules(`${USER}\n0\n1\n${EVERYONE_SID} Allow 1\n`)).toThrow(/unexpected access rule/);
  });

  it('throws on output without a user SID', () => {
    expect(() => parseAccessRules('')).toThrow(/no user SID/);
  });
});

describe('decision on the rules', () => {
  it('reads a read-data right for another account, whatever other rights it has', () => {
    expect(onFile([rule(EVERYONE_SID, true, 0x3)])).toBe(true);
    expect(onFile([rule(EVERYONE_SID, true, READ_MASK)])).toBe(true);
    expect(onFile([rule(EVERYONE_SID, true, 0x10000000)])).toBe(true);
    expect(onFile([rule(EVERYONE_SID, true, 0x80000000)])).toBe(true);
  });

  it('does not read a write-only right as read', () => {
    expect(onFile([rule(EVERYONE_SID, true, WRITE_MASK)])).toBe(false);
  });

  it("ignores a deny rule and the file's own accounts", () => {
    const rules = [
      rule(USER, true, 0x1f01ff),
      rule(EVERYONE_SID, false, 0x1),
      rule('S-1-5-18', true, 0x1f01ff),
      rule('S-1-5-32-544', true, 0x1f01ff),
      rule('S-1-3-0', true, 0x1f01ff),
      rule('S-1-3-4', true, 0x1),
    ];
    expect(onFile(rules)).toBe(false);
  });

  it('ignores an inherit-only rule on a file, because it does not apply to the file itself', () => {
    expect(onFile([rule(EVERYONE_SID, true, READ_MASK, OBJECT_INHERIT, INHERIT_ONLY)])).toBe(false);
  });

  it('for a folder, reads only the rules a new file inside it inherits', () => {
    expect(inFolder([rule(EVERYONE_SID, true, READ_MASK)])).toBe(false);
    expect(inFolder([rule(EVERYONE_SID, true, READ_MASK, CONTAINER_INHERIT, INHERIT_ONLY)])).toBe(false);
    expect(inFolder([rule(EVERYONE_SID, true, READ_MASK, CONTAINER_INHERIT, 0)])).toBe(false);
    expect(inFolder([rule(EVERYONE_SID, true, READ_MASK, OBJECT_INHERIT, INHERIT_ONLY)])).toBe(true);
    expect(inFolder([rule(EVERYONE_SID, true, READ_MASK, OBJECT_INHERIT | CONTAINER_INHERIT, 0)])).toBe(true);
  });

  it('throws when there is no access rule, because the file is not known to be private', () => {
    expect(() => onFile([])).toThrow(/no access rules/);
    expect(() => inFolder([])).toThrow(/no access rules/);
  });
});

describe.skipIf(process.platform !== 'win32')('windows file ACL readers on real files', () => {
  let root: string;

  function icacls(...args: string[]): void {
    execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), args, { windowsHide: true, stdio: 'pipe' });
  }

  function currentUserSid(): string {
    const csv = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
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

  /** A real folder whose ACL grants access to the current user only, with inherited ACEs removed. */
  function privateFolder(name: string): string {
    const folder = join(root, name);
    mkdirSync(folder);
    icacls(folder, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`);
    return folder;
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
    // RD, not R: R also denies the attributes, and then the cleanup of the test folder fails with EPERM on lstat.
    icacls(file, '/deny', `*${EVERYONE_SID}:(RD)`);
    expect(windowsReadableByOthers(file)).toBe(false);
  });

  it('reports a folder whose new files Everyone can read', () => {
    const folder = privateFolder('shared');
    icacls(folder, '/grant', `*${EVERYONE_SID}:(OI)(R)`);
    expect(windowsReadableByOthers(folder)).toBe(true);
  });

  it('does not report a folder that Everyone reads only for its subfolders', () => {
    const folder = privateFolder('subfolders');
    icacls(folder, '/grant', `*${EVERYONE_SID}:(CI)(R)`);
    expect(windowsReadableByOthers(folder)).toBe(false);
  });

  it('throws with the path when the ACL cannot be read, and does not report the file as private', () => {
    const missing = join(root, 'missing.json');
    expect(() => windowsReadableByOthers(missing)).toThrow(/cannot read the ACL of/);
  });
});
