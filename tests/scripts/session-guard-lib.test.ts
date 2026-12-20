/**
 * Library of the session guard (scripts/lib/session-guard.mjs): the state file, the freeze verdict and the careful label.
 * The hook and the CLI are tested through their own runs in src/__tests__/session-guard.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WRITE_PATH_FIELDS, WRITE_TOOLS } from '../../scripts/lib/kernel-path.mjs';
import {
  carefulLabel,
  freezeVerdict,
  guardStatePath,
  readGuardState,
  removeGuardState,
  writeGuardState,
} from '../../scripts/lib/session-guard.mjs';

const UNREADABLE = 'a command the guard cannot read';

let root = '';
let base = '';
let stateDir = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-guard-lib-'));
  base = realpathSync(root);
  stateDir = join(base, 'state');
  mkdirSync(join(base, 'src'));
  mkdirSync(join(base, 'other'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('guardStatePath', () => {
  it('names the file after a session id made of letters, digits, underscores and dashes', () => {
    expect(guardStatePath(stateDir, 'ses_A-1')).toBe(join(stateDir, 'guard', 'ses_A-1.json'));
  });

  it('hashes a session id that is not a plain name', () => {
    const hash = createHash('sha256').update('../x').digest('hex');
    expect(guardStatePath(stateDir, '../x')).toBe(join(stateDir, 'guard', `${hash}.json`));
  });
});

describe('guard state file', () => {
  it('reads back what was written and returns null after removal', () => {
    writeGuardState(stateDir, 'ses-1', { careful: true, freeze: join(base, 'src'), since: '2026-12-18T00:00:00.000Z' });
    expect(readGuardState(stateDir, 'ses-1')).toEqual({
      careful: true,
      freeze: join(base, 'src'),
      since: '2026-12-18T00:00:00.000Z',
    });
    removeGuardState(stateDir, 'ses-1');
    expect(readGuardState(stateDir, 'ses-1')).toBeNull();
  });

  it('returns null for a missing or corrupt file', () => {
    expect(readGuardState(stateDir, 'ses-missing')).toBeNull();
    mkdirSync(join(stateDir, 'guard'), { recursive: true });
    writeFileSync(guardStatePath(stateDir, 'ses-bad'), '{not json');
    expect(readGuardState(stateDir, 'ses-bad')).toBeNull();
  });
});

describe('freezeVerdict', () => {
  const guard = () => ({ careful: false, freeze: join(base, 'src'), since: 'now' });

  it('denies a Write outside the frozen directory and names it', () => {
    const verdict = freezeVerdict('Write', { file_path: join(base, 'README.md') }, base, guard());
    expect(verdict).toEqual({ path: join(base, 'README.md'), frozen: join(base, 'src') });
  });

  it('passes a Write inside the frozen directory, relative paths included', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'a.ts') }, base, guard())).toBeNull();
    expect(freezeVerdict('Edit', { file_path: 'src/a.ts' }, base, guard())).toBeNull();
  });

  it('denies a path that leaves the frozen directory with ".."', () => {
    expect(freezeVerdict('Edit', { file_path: 'src/../README.md' }, base, guard())).not.toBeNull();
  });

  it('denies a write through a link that leaves the frozen directory', () => {
    symlinkSync(join(base, 'other'), join(base, 'src', 'out'));
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'out', 'x') }, base, guard())).not.toBeNull();
  });

  it('judges only the write tools, calls without a path, and guards without a freeze', () => {
    expect(freezeVerdict('Bash', { command: 'rm -rf x' }, base, guard())).toBeNull();
    expect(freezeVerdict('Write', { content: 'x' }, base, guard())).toBeNull();
    expect(freezeVerdict('Write', { file_path: join(base, 'README.md') }, base, { careful: true, freeze: null })).toBeNull();
  });

  const pairs = [...WRITE_TOOLS].flatMap((tool) => WRITE_PATH_FIELDS.map((field) => [tool, field] as const));

  it.each(pairs)('denies %s with %s outside the frozen directory', (tool, field) => {
    expect(freezeVerdict(tool, { [field]: join(base, 'README.md') }, base, guard())).toEqual({
      path: join(base, 'README.md'),
      frozen: join(base, 'src'),
    });
  });

  it.each(pairs)('passes %s with %s inside the frozen directory', (tool, field) => {
    expect(freezeVerdict(tool, { [field]: join(base, 'src', 'a.ts') }, base, guard())).toBeNull();
  });

  it('denies a sibling directory whose name starts with the frozen name', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src2', 'x.ts') }, base, guard())).not.toBeNull();
    expect(freezeVerdict('Write', { file_path: join(base, 'src-evil', 'x.ts') }, base, guard())).not.toBeNull();
  });

  it('denies a path through a dangling link (fail closed)', () => {
    symlinkSync(join(base, 'missing'), join(base, 'src', 'dangling'));
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'dangling', 'x') }, base, guard())).not.toBeNull();
  });

  it('denies a path that uses a regular file as a directory (fail closed)', () => {
    writeFileSync(join(base, 'src', 'file.txt'), 'x');
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'file.txt', 'x') }, base, guard())).not.toBeNull();
  });

  it('judges every path field of a call, not only the first', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'a.ts'), path: join(base, 'README.md') }, base, guard())).toEqual({
      path: join(base, 'README.md'),
      frozen: join(base, 'src'),
    });
  });
});

describe('carefulLabel', () => {
  it.each([
    'rm -rf build',
    'rm -r dir',
    'rm --recursive dir',
    'sudo rm -rf x',
    'env FOO=1 rm -r x',
    'echo ok && rm -rf x',
    'echo $(rm -rf x)',
    'bash -c "rm -rf x"',
    'git push --force origin main',
    'git push -f origin main',
    'git push --force-with-lease origin main',
    'git -C repo push --force',
    'git reset --hard',
    'git clean -fd',
    'psql -c "DROP TABLE users"',
    'mysql -e "DELETE FROM users"',
    'sqlite3 db.sqlite "TRUNCATE t"',
    'psql mydb <<EOF\nDROP TABLE x;\nEOF\n',
    'for d in a b; do rm -rf "$d"; done',
    'if [ -d x ]; then rm -rf x; fi',
    '{ rm -rf x; }',
    '! git push -f origin main',
    'while read f; do rm -rf "$f"; done < list.txt',
    'timeout 5 rm -rf x',
    'sudo -u root rm -rf x',
    'xargs rm -r',
    'sh -lc "rm -rf x"',
    'echo `rm -rf x`',
    'git push -uf origin main',
    'git push -fu origin main',
    'psql -c "DELETE FROM users; SELECT 1 WHERE true"',
    'sqlite3 db "DELETE FROM users" "SELECT 1 WHERE 1"',
    'psql -c "SELECT 1; DELETE FROM users"',
    'sqlite3 db "DELETE FROM users -- WHERE omitted"',
    'sqlite3 db "DELETE FROM users /* WHERE id = 1 */"',
    'mysql -e "DELETE FROM users # WHERE omitted"',
    'mysql -e "DELETE LOW_PRIORITY FROM users"',
    'mysql -e "DELETE LOW_PRIORITY QUICK IGNORE FROM users"',
    'mysql -e "DELETE IGNORE FROM users"',
    'mysql -e "DELETE /**/ FROM users"',
    '$RM -rf dir',
    "$'\\x72m' -rf dir",
    'bash -c "$CMD"',
    'echo "rm',
  ])('asks before running %j', (command) => {
    expect(carefulLabel(command)).toEqual(expect.any(String));
  });

  it('names the reason of each kind of command', () => {
    expect(carefulLabel('rm -rf build')).toBe('rm -r (recursive delete)');
    expect(carefulLabel('git push -uf origin main')).toBe('git push --force');
    expect(carefulLabel('psql -c "DELETE FROM users; SELECT 1 WHERE true"')).toBe('SQL DROP, TRUNCATE or DELETE without WHERE');
  });

  it('names a command the guard cannot read: a tokenizer error, or an expanded command name', () => {
    expect(carefulLabel('echo "rm')).toBe(UNREADABLE);
    expect(carefulLabel('$RM -rf dir')).toBe(UNREADABLE);
    expect(carefulLabel("$'\\x72m' -rf dir")).toBe(UNREADABLE);
    expect(carefulLabel('bash -c "$CMD"')).toBe(UNREADABLE);
  });

  it.each([
    'ls -la',
    'echo "rm -rf x"',
    'grep "DROP TABLE" a.sql',
    'rm file.txt',
    'git push origin main',
    'git status',
    'git clean -n',
    'psql -c "SELECT 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE id = 1"',
    'sqlite3 db.sqlite "SELECT 1; DELETE FROM t WHERE id = 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE id = 1 -- DROP TABLE t"',
    'sqlite3 db.sqlite "SELECT 1 -- DROP TABLE t"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'DROP TABLE t\'"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'-- WHERE omitted\' AND id = 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'; DROP TABLE t\'"',
    'for f in a b; do echo "$f"; done',
  ])('does not ask before running %j', (command) => {
    expect(carefulLabel(command)).toBeNull();
  });
});
