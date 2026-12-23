/**
 * Windows only. The file ACL is read with icacls and accounts are compared by SID, so these tests use real files and
 * SID-based icacls rights (`*S-1-1-0` is Everyone in every language). Runs in the ci.yml `test-windows` job.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseIcaclsReaders, windowsReadableByOthers } from '../windows-acl.js';

const EVERYONE_SID = 'S-1-1-0';

function icacls(...args: string[]): void {
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), args, { windowsHide: true, stdio: 'pipe' });
}

function currentUserSid(): string {
  const csv = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = csv.trim().split(',')[1]?.replace(/"/g, '');
  if (!sid?.startsWith('S-1-')) throw new Error(`cannot read the current user SID from: ${csv}`);
  return sid;
}

describe.skipIf(process.platform !== 'win32')('windows file ACL readers', () => {
  let root: string;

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

  it('reports a file that Everyone can read, matched by SID', () => {
    const file = privateFile('shared.json');
    icacls(file, '/grant', `*${EVERYONE_SID}:R`);
    expect(windowsReadableByOthers(file)).toBe(true);
  });

  it('throws with the path when the ACL cannot be read, and does not report the file as private', () => {
    const missing = join(root, 'missing.json');
    expect(() => windowsReadableByOthers(missing)).toThrow(/cannot read the ACL of/);
  });

  it('keeps the principals with a read right and skips denied ones, whatever the system language', () => {
    const file = 'C:\\data\\a.json';
    const output = [
      'C:\\data\\a.json NT AUTHORITY\\SYSTEM:(I)(F)',
      '  Jeder:(I)(R)',
      '  Deny:(DENY)(R)',
      '  Writers:(W)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
      '',
    ].join('\r\n');
    expect(parseIcaclsReaders(output, file)).toEqual(['NT AUTHORITY\\SYSTEM', 'Jeder']);
  });
});
