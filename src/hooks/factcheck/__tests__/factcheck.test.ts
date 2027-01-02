/**
 * Factcheck Guard Tests
 *
 * Ported from tests/test_factcheck.py (issue #1155).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join, sep } from 'path';
import { homedir, tmpdir } from 'os';
import { runChecks } from '../index.js';
import { cutProjectDirs } from '../checks.js';
import { getClaudeConfigDir } from '../../../utils/config-dir.js';
import type { FactcheckPolicy } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultPolicy(): FactcheckPolicy {
  return {
    enabled: true,
    mode: 'quick',
    strict_project_patterns: [],
    forbidden_path_prefixes: [join(getClaudeConfigDir(), 'plugins/cache/omc/')],
    forbidden_path_substrings: ['/.omc/', '.omc-config.json'],
    readonly_command_prefixes: [
      'ls ', 'cat ', 'find ', 'grep ', 'head ', 'tail ', 'stat ', 'echo ', 'wc ',
    ],
    warn_on_cwd_mismatch: true,
    enforce_cwd_parity_in_quick: false,
    warn_on_unverified_gates: true,
    warn_on_unverified_gates_when_no_source_files: false,
  };
}

function baseClaims(): Record<string, unknown> {
  return {
    schema_version: '1.0',
    run_id: 'abc123',
    ts: '2026-02-28T20:00:00+00:00',
    cwd: '/tmp/original',
    mode: 'declared',
    files_modified: [],
    files_created: [],
    artifacts_expected: [],
    gates: {
      selftest_ran: false,
      goldens_ran: false,
      sentinel_stop_smoke_ran: false,
      shadow_leak_check_ran: false,
    },
    commands_executed: [],
    models_used: [],
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Factcheck Guard (issue #1155)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'factcheck-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('quick mode ignores cwd mismatch by default', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();

    const result = runChecks(
      claims,
      'quick',
      policy,
      join(tempDir, 'other'),
    );

    // Quick mode skips cwd parity by default, and no source files
    // means unverified gates are ignored → PASS
    expect(result.verdict).toBe('PASS');
    expect(result.mismatches.every(m => m.check !== 'argv_parity')).toBe(true);
  });

  it('strict mode fails on false gates and cwd mismatch', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();

    const result = runChecks(claims, 'strict', policy, tempDir);

    expect(result.verdict).toBe('FAIL');
    const checks = new Set(result.mismatches.map(m => m.check));
    expect(checks.has('B')).toBe(true);
    expect(checks.has('argv_parity')).toBe(true);
  });

  it('declared mode: no gate warn when no source files', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();

    const result = runChecks(claims, 'declared', policy, '/tmp/original');

    expect(result.verdict).toBe('PASS');
    expect(result.notes.join(' ')).toContain('No source files declared');
  });

  it('forbidden prefix is blocking', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();
    (claims as Record<string, unknown>).files_created = [
      join(getClaudeConfigDir(), 'plugins/cache/omc/touched.txt'),
    ];

    const result = runChecks(claims, 'declared', policy, '/tmp/original');

    expect(result.verdict).toBe('FAIL');
    expect(result.mismatches.some(m => m.check === 'H')).toBe(true);
  });

  it('missing required fields produce FAIL', () => {
    const policy = defaultPolicy();
    const claims = { schema_version: '1.0' }; // Missing almost everything

    const result = runChecks(claims, 'quick', policy, tempDir);

    expect(result.verdict).toBe('FAIL');
    expect(result.mismatches.some(m => m.check === 'A')).toBe(true);
  });

  it('all gates true in strict mode with matching cwd passes', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();
    (claims as Record<string, unknown>).gates = {
      selftest_ran: true,
      goldens_ran: true,
      sentinel_stop_smoke_ran: true,
      shadow_leak_check_ran: true,
    };
    (claims as Record<string, unknown>).cwd = tempDir;

    const result = runChecks(claims, 'strict', policy, tempDir);

    expect(result.verdict).toBe('PASS');
    expect(result.mismatches).toHaveLength(0);
  });

  it('forbidden command in mutating context is FAIL', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();
    const forbiddenPath = join(getClaudeConfigDir(), 'plugins/cache/omc/');
    (claims as Record<string, unknown>).commands_executed = [
      `rm -rf ${forbiddenPath}data`,
    ];

    const result = runChecks(claims, 'quick', policy, tempDir);

    expect(result.verdict).toBe('FAIL');
    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden mutating command'),
    )).toBe(true);
  });

  it('readonly command in forbidden path is allowed', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();
    const forbiddenPath = join(getClaudeConfigDir(), 'plugins/cache/omc/');
    (claims as Record<string, unknown>).commands_executed = [
      `ls ${forbiddenPath}`,
      `cat ${forbiddenPath}file.txt`,
    ];

    const result = runChecks(claims, 'quick', policy, tempDir);

    // Should not have any command-related failures
    expect(result.mismatches.every(
      m => !m.detail.includes('Forbidden mutating command'),
    )).toBe(true);
  });

  it('declared mode warns on false gates when source files exist', () => {
    const policy = defaultPolicy();
    const claims = baseClaims();
    // Create a real file so "file not found" doesn't fire
    const srcFile = join(tempDir, 'src.ts');
    writeFileSync(srcFile, 'export const x = 1;');
    (claims as Record<string, unknown>).files_modified = [srcFile];
    (claims as Record<string, unknown>).cwd = '/tmp/original';

    const result = runChecks(claims, 'declared', policy, '/tmp/original');

    expect(result.verdict).toBe('WARN');
    expect(result.mismatches.some(
      m => m.check === 'B' && m.severity === 'WARN',
    )).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Review findings: command chaining, path normalization, deleted paths,
// empty cwd, gate values and relative paths
// ---------------------------------------------------------------------------

describe('Factcheck Guard review findings', () => {
  let tempDir: string;

  const cacheDir = () => join(getClaudeConfigDir(), 'plugins/cache/omc/');

  function allGatesTrue(claims: Record<string, unknown>): Record<string, unknown> {
    claims.gates = {
      selftest_ran: true,
      goldens_ran: true,
      sentinel_stop_smoke_ran: true,
      shadow_leak_check_ran: true,
    };
    return claims;
  }

  function mutatingCommandFailures(result: ReturnType<typeof runChecks>) {
    return result.mismatches.filter(
      m => m.check === 'H' && m.detail.includes('Forbidden mutating command'),
    );
  }

  /** Parts joined with backslashes, as a Windows path is spelled in a claim or a command. */
  const winStyle = (...parts: string[]) => parts.join('\\');

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'factcheck-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('readonly command chained with a mutating one is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`ls /tmp && rm -rf ${cacheDir()}foo`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(result.verdict).toBe('FAIL');
    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('readonly command redirected into a forbidden path is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`echo pwned > ${cacheDir()}hook.mjs`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('find -delete inside a forbidden path is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`find ${cacheDir()} -delete`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('command naming a forbidden path substring is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${join(tempDir, '.omc/state')}`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('project under .omc/: paths inside it are matched relative to its root, paths outside it are not', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.ts'), 'export {};\n');
    const claims = baseClaims();
    claims.files_modified = ['src/a.ts', join(worktree, 'src', 'a.ts')];
    claims.files_created = ['.omc/state/x.json', join(tempDir, '.omc', 'outside.json')];

    const result = runChecks(claims, 'quick', defaultPolicy(), worktree);
    const fragments = result.mismatches
      .filter(m => m.check === 'H' && m.detail.includes('Forbidden path fragment'))
      .map(m => m.detail);

    expect(fragments).toEqual([
      'Forbidden path fragment: .omc/state/x.json',
      `Forbidden path fragment: ${join(tempDir, '.omc', 'outside.json')}`,
    ]);
  });

  it('project under .omc/: a command naming the project root is not forbidden, one naming its .omc/ still is', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${worktree}/build`, `git -C ${worktree} status`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);

    claims.commands_executed = [`rm -rf ${worktree}/.omc/state`];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it('project under .omc/: a command naming the project root and then a shell separator is not forbidden', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`ls ${worktree}; true`, `ls ${worktree} && true`, `ls ${worktree} | wc -l`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);
  });

  it('project under .omc/: a project root closed by ) in a command substitution is not forbidden, one naming its .omc/ still is', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`x=$(ls ${worktree})`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree)).map(m => m.detail)).toEqual([]);

    claims.commands_executed = [`x=$(rm -rf ${worktree}/.omc/state)`];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree)).map(m => m.detail)).toEqual([
      `Forbidden mutating command: x=$(rm -rf ${worktree}/.omc/state)`,
    ]);
  });

  it('project under .omc/: a command that climbs out of the project with .. still names its .omc/ and is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm ${worktree}/../w2/a`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it('project under .omc/: a .. that resolves back inside the project is not an exit, so a command naming its .omc/ still is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();

    claims.commands_executed = [`rm -rf ${worktree}/src/../build`];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);

    claims.commands_executed = [`rm -rf ${worktree}/src/../.omc/state`];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it('project under .omc/: a shell separator, bracket or quote glued to a .. that leaves the project is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [
      `rm -rf ${worktree}/src/../..;true`,
      `(rm -rf ${worktree}/src/../..)`,
      `rm -rf ${worktree}/src/../..&&ls`,
      `rm -rf ${worktree}/src/../..|cat`,
      `rm -rf ${worktree}/src/../".."`,
    ];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(5);
  });

  it('project under .omc/: a .. that resolves inside the project does not make a separator-terminated command forbidden', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${worktree}/src/../build;true`, `rm -rf ${worktree}/src/../build&&ls`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);
  });

  it('a project dir that starts with // is judged by its normalized root, so a path inside it is cut and a path out of it is not', () => {
    expect(cutProjectDirs('//serwer/udzial/build', ['//serwer/udzial'])).toBe(`${sep}/build`);
    expect(cutProjectDirs('//serwer/udzial/../w2/a', ['//serwer/udzial'])).toBe('//serwer/udzial/../w2/a');
  });

  it('a quoted path with a space that leaves the project is not cut', () => {
    const out = 'rm -rf "/repo/.omc/w/a b/../../w2"';
    expect(cutProjectDirs(out, ['/repo/.omc/w'])).toBe(out);
    expect(cutProjectDirs('ls "/repo/.omc/w/a b"', ['/repo/.omc/w'])).toBe(`ls "${sep}/a b"`);
  });

  it('a space after a backslash or after a closing quote does not end the path, so a path that leaves the project is not cut', () => {
    expect(cutProjectDirs('cat /repo/.omc/w/a\\ b/../../w2', ['/repo/.omc/w'])).toBe('cat /repo/.omc/w/a\\ b/../../w2');
    expect(cutProjectDirs('cat "/repo/.omc/w/a b"/../../w2', ['/repo/.omc/w'])).toBe('cat "/repo/.omc/w/a b"/../../w2');
    expect(cutProjectDirs('ls /repo/.omc/w/a\\ b', ['/repo/.omc/w'])).toBe(`ls ${sep}/a\\ b`);
  });

  it('an unclosed quote runs the word to the end of the command, so a path that leaves the project is not cut', () => {
    expect(cutProjectDirs('rm "/repo/.omc/w/a b/../../w2', ['/repo/.omc/w'])).toBe('rm "/repo/.omc/w/a b/../../w2');
    expect(cutProjectDirs('ls "/repo/.omc/w/a b', ['/repo/.omc/w'])).toBe(`ls "${sep}/a b`);
  });

  it('a // project root matches the same path spelled with single slashes', () => {
    expect(cutProjectDirs('ls /fileserver/share/app/build', ['//fileserver/share/app'])).toBe(`ls ${sep}/build`);
  });

  it('a project dir closed by ) in a command substitution is cut', () => {
    expect(cutProjectDirs('x=$(ls /repo/.omc/app)', ['/repo/.omc/app'])).toBe(`x=$(ls ${sep})`);
  });

  it('a project dir in a substitution that is not ls or echo is not cut, and a closer or a .. after it does not end the path', () => {
    expect(cutProjectDirs('x=$(dirname /repo/.omc/app)', ['/repo/.omc/app'])).toBe('x=$(dirname /repo/.omc/app)');
    expect(cutProjectDirs('x=`dirname /repo/.omc/app`', ['/repo/.omc/app'])).toBe('x=`dirname /repo/.omc/app`');
    expect(cutProjectDirs('x=$(echo /repo/.omc/app)/../w2', ['/repo/.omc/app'])).toBe('x=$(echo /repo/.omc/app)/../w2');
    expect(cutProjectDirs('x=$(ls /repo/.omc/app);true', ['/repo/.omc/app'])).toBe(`x=$(ls ${sep});true`);
  });

  it('a project root read through a dirname substitution or a backtick names the parent .omc/ it yields, so the command is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf $(dirname ${worktree})`, 'rm -rf `dirname ' + worktree + '`'];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(2);
  });

  it('a project root closed by ) in an echo substitution followed by .. climbs out of the project, so the command is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf $(echo ${worktree})/../w2`, `rm -rf $(echo ${worktree})/build`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it('a project dir read through an echo or ls substitution and kept in the project is not forbidden', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf $(echo ${worktree}/build)`, `x=$(ls ${worktree})`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);
  });

  it('a $HOME or ~ spelling of a forbidden prefix inside a substitution is FAIL', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [join(homedir(), 'omc-cache/')];
    const claims = baseClaims();
    claims.commands_executed = ['rm -rf $(echo $HOME/omc-cache/x)', 'rm -rf $(echo ~/omc-cache/x)'];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', policy, tempDir))).toHaveLength(2);
  });

  it('a // project root (network share) read through a substitution is cut only where it stays in the project', () => {
    const worktree = '//server/share/.omc/team/w1';
    const claims = baseClaims();
    claims.commands_executed = [
      `rm -rf $(echo ${worktree})/../w2`,
      `rm -rf $(echo ${worktree}/build)`,
      `rm -rf $(dirname ${worktree})`,
    ];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(2);
  });

  it('a command that spells a // project root (network share) names the project, so its build dir is not forbidden and its .omc/ still is', () => {
    const worktree = '//server/share/.omc/team/w1';
    const claims = baseClaims();
    claims.commands_executed = ['rm -rf //server/share/.omc/team/w1/build'];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(0);

    claims.commands_executed = ['rm -rf //server/share/.omc/team/w1/.omc/state'];
    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it('run from the .omc/ directory of a git project: the project is its git root, so a relative path into .omc/ is FAIL', () => {
    const repo = join(tempDir, 'repo');
    const state = join(repo, '.omc', 'state');
    mkdirSync(state, { recursive: true });
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    writeFileSync(join(state, 'x.json'), '{}');
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [];
    const claims = baseClaims();
    claims.files_modified = ['x.json'];

    const result = runChecks(claims, 'quick', policy, state);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail === 'Forbidden path fragment: x.json',
    )).toBe(true);
  });

  it.runIf(process.platform === 'win32')('a backslash path under a forbidden fragment is FAIL, as its slash spelling is', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [];
    const claims = baseClaims();
    claims.files_created = [winStyle(tempDir, 'other', '.omc', 'state.json')];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path fragment'),
    )).toBe(true);
  });

  it.runIf(process.platform === 'win32')('a backslash command path is judged as its slash spelling, and a project under .omc/ is still not forbidden', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [];
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const forbidden = `rm -rf ${winStyle(tempDir, 'other', '.omc', 'state')}`;
    const claims = baseClaims();
    claims.commands_executed = [forbidden, `rm -rf ${winStyle(worktree, 'build')}`];

    const result = runChecks(claims, 'quick', policy, worktree);

    expect(mutatingCommandFailures(result).map(m => m.detail)).toEqual([`Forbidden mutating command: ${forbidden}`]);
  });

  it.runIf(process.platform === 'win32')('a backslash project root read through a dirname substitution is FAIL', () => {
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(worktree, { recursive: true });
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf $(dirname ${worktree})`];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(1);
  });

  it.runIf(process.platform === 'win32')('a backslash UNC project root is cut for its build dir, and a .. or a substitution that leaves it is FAIL', () => {
    const worktree = '\\\\server\\share\\.omc\\team\\w1';
    const claims = baseClaims();
    claims.commands_executed = [
      `rm -rf ${worktree}\\build`,
      `rm -rf ${worktree}\\..\\w2`,
      `rm -rf $(dirname ${worktree})`,
      `rm -rf $(echo ${worktree})\\..\\w2`,
    ];

    expect(mutatingCommandFailures(runChecks(claims, 'quick', defaultPolicy(), worktree))).toHaveLength(3);
  });

  it.skipIf(process.platform === 'win32')('a backslash in a command is a name character on POSIX, not a path separator', () => {
    const claims = baseClaims();
    claims.commands_executed = ['rg "\\.omc\\b" docs'];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(0);
  });

  it('an absolute claimed path is resolved before it is matched, so a `/./` spelling inside the project is not a forbidden fragment', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [];
    const worktree = join(tempDir, '.omc', 'team', 'w1');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.ts'), 'export {};\n');
    const claims = baseClaims();
    claims.files_modified = [`${join(tempDir, '.omc')}/./team/w1/src/a.ts`];

    const result = runChecks(claims, 'quick', policy, worktree);

    expect(result.mismatches.filter(m => m.check === 'H')).toEqual([]);
  });

  it('relative path with a forbidden fragment is FAIL', () => {
    const claims = baseClaims();
    claims.files_created = ['.omc/state/ralph-state.json'];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path fragment'),
    )).toBe(true);
  });

  it('relative path that climbs into a forbidden prefix is FAIL', () => {
    const claims = baseClaims();
    claims.files_created = ['../omc/hook.mjs'];
    const runtime = join(getClaudeConfigDir(), 'plugins/cache/other');

    const result = runChecks(claims, 'declared', defaultPolicy(), runtime);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('forbidden path listed only in files_deleted is FAIL, with no file-not-found check', () => {
    const claims = baseClaims();
    claims.files_deleted = [join(cacheDir(), 'touched.txt')];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(m => m.check === 'H')).toBe(true);
    expect(result.mismatches.some(m => m.check === 'C')).toBe(false);
  });

  it('absolute claimed directory with a trailing separator keeps it, so a forbidden fragment is still FAIL', () => {
    const claims = baseClaims();
    claims.files_deleted = [join(tempDir, '.omc', '/')];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path fragment'),
    )).toBe(true);
  });

  it('relative claimed directory with a trailing separator is FAIL, as its absolute form is', () => {
    const claims = baseClaims();
    claims.files_deleted = ['.omc/'];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path fragment'),
    )).toBe(true);
  });

  it('forbidden path also listed in files_deleted is still FAIL', () => {
    const claims = baseClaims();
    const forbidden = join(cacheDir(), 'touched.txt');
    claims.files_modified = [forbidden];
    claims.files_deleted = [forbidden];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(m => m.check === 'H')).toBe(true);
  });

  it('strict mode fails an empty or blank claims.cwd', () => {
    for (const cwd of ['', '   ']) {
      const claims = allGatesTrue(baseClaims());
      claims.cwd = cwd;

      const result = runChecks(claims, 'strict', defaultPolicy(), tempDir);

      expect(result.verdict).toBe('FAIL');
      expect(result.mismatches.some(m => m.check === 'argv_parity')).toBe(true);
    }
  });

  it('strict mode treats gate values other than true as not run', () => {
    const claims = baseClaims();
    claims.cwd = tempDir;
    claims.gates = {
      selftest_ran: 'false',
      goldens_ran: 'false',
      sentinel_stop_smoke_ran: 'false',
      shadow_leak_check_ran: 'false',
    };

    const result = runChecks(claims, 'strict', defaultPolicy(), tempDir);

    expect(result.verdict).toBe('FAIL');
    expect(result.mismatches.some(m => m.check === 'B')).toBe(true);
  });

  it('primitive claims.gates is reported as missing gates, not a crash', () => {
    const claims = baseClaims();
    claims.gates = true;

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(result.verdict).toBe('FAIL');
    expect(result.mismatches.some(m => m.check === 'A')).toBe(true);
  });

  it('relative file path is checked against the runtime cwd', () => {
    writeFileSync(join(tempDir, 'only-here.txt'), 'x');
    const claims = baseClaims();
    claims.files_created = ['only-here.txt'];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(m => m.check === 'C')).toBe(false);
  });

  it('relative command naming a forbidden fragment is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = ['rm -rf .omc/state'];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('command with repeated or /./ separators into a forbidden prefix is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${getClaudeConfigDir()}//plugins/./cache/omc/x`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('command with several consecutive /./ segments into a forbidden prefix is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${getClaudeConfigDir()}/plugins/cache/././omc/x`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('a relative forbidden prefix is matched against the runtime cwd, not process.cwd()', () => {
    mkdirSync(join(tempDir, 'secrets'));
    writeFileSync(join(tempDir, 'secrets', 'key.txt'), 'x');
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = ['secrets/'];
    const claims = baseClaims();
    claims.files_modified = ['secrets/key.txt'];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('an existing claimed path written with ~ or $HOME is not reported as missing', () => {
    const previousHome = process.env.HOME;
    process.env.HOME = tempDir;
    try {
      writeFileSync(join(tempDir, 'existing.txt'), 'x');
      for (const path of ['~/existing.txt', '$HOME/existing.txt']) {
        const claims = baseClaims();
        claims.files_created = [path];

        const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

        expect(result.mismatches.some(m => m.check === 'C')).toBe(false);
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('command naming the forbidden directory itself is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${join(getClaudeConfigDir(), 'plugins/cache/omc')}`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('a forbidden directory followed by a delimiter, a quote or a glob is FAIL', () => {
    const dir = join(getClaudeConfigDir(), 'plugins/cache/omc');
    for (const cmd of [
      `ls ${dir} 2>/dev/null; rm -rf ${dir}/x`,
      `ls ${dir} || rm -rf ${dir}/x`,
      `rm -rf "${dir}"`,
      `rm -rf ${dir}*`,
    ]) {
      const claims = baseClaims();
      claims.commands_executed = [cmd];

      const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

      expect(mutatingCommandFailures(result)).toHaveLength(1);
    }
  });

  it('find with an exec or fprint action on a forbidden path is FAIL', () => {
    for (const cmd of [
      `find ${cacheDir()} -exec rm {} +`,
      `find ${cacheDir()} -fprint ${join(tempDir, 'list')}`,
    ]) {
      const claims = baseClaims();
      claims.commands_executed = [cmd];

      const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

      expect(mutatingCommandFailures(result)).toHaveLength(1);
    }
  });

  it('readonly command with stderr to /dev/null or merged into stdout is PASS', () => {
    const claims = baseClaims();
    claims.commands_executed = [`ls ${cacheDir()} 2>/dev/null`, `ls ${cacheDir()} 2>&1`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(0);
  });

  it('readonly command piped into readonly commands is PASS', () => {
    const claims = baseClaims();
    claims.commands_executed = [
      `cat ${cacheDir()}state.json | grep pattern`,
      `head ${cacheDir()}a.json | wc -l`,
    ];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(0);
  });

  it('pipe into a command outside the readonly prefixes is FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [`cat ${cacheDir()}state.json | rm -f ${cacheDir()}x`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('a sibling directory that only shares the forbidden name is not matched', () => {
    const claims = baseClaims();
    claims.commands_executed = [`rm -rf ${getClaudeConfigDir()}/plugins/cache/omc-old/x`];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(0);
  });

  it('a glob or brace form naming the forbidden directory is FAIL, a name-continued sibling is not', () => {
    const base = join(getClaudeConfigDir(), 'plugins/cache/omc');
    for (const cmd of [
      `rm -rf ${base}*`,
      `rm -rf ${base}?`,
      `rm -rf ${base}[a]`,
      `rm -rf {${base},/x}`,
    ]) {
      const claims = baseClaims();
      claims.commands_executed = [cmd];

      const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

      expect(mutatingCommandFailures(result)).toHaveLength(1);
    }
    for (const cmd of [`rm -rf ${base}-old/x`, `rm -rf ${base}.bak/x`]) {
      const claims = baseClaims();
      claims.commands_executed = [cmd];

      const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

      expect(mutatingCommandFailures(result)).toHaveLength(0);
    }
  });

  it('a redirection to another descriptor and a pipe inside quotes are FAIL', () => {
    const claims = baseClaims();
    claims.commands_executed = [
      `echo x ${cacheDir()} >&3`,
      `cat ${cacheDir()}state.json | grep "a|b"`,
      `ls ${cacheDir()} 2>&2`,
    ];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(2);
  });

  it('~, $HOME and $CLAUDE_CONFIG_DIR spellings of a forbidden prefix are FAIL', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [join(homedir(), 'omc-cache/')];
    for (const cmd of [
      'rm -rf ~/omc-cache/x',
      'rm -rf $HOME/omc-cache/x',
      'rm -rf ${HOME}/omc-cache/x',
    ]) {
      const claims = baseClaims();
      claims.commands_executed = [cmd];

      const result = runChecks(claims, 'quick', policy, tempDir);

      expect(mutatingCommandFailures(result)).toHaveLength(1);
    }

    const claims = baseClaims();
    claims.commands_executed = ['rm -rf $CLAUDE_CONFIG_DIR/plugins/cache/omc/x'];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('a deleted path under a symlink to a forbidden directory is FAIL', () => {
    const real = join(tempDir, 'real', 'omc');
    const link = join(tempDir, 'link');
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [`${real}/`];
    const claims = baseClaims();
    claims.files_deleted = [join(link, 'hook.mjs')];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('a claimed path under a dangling symlink into a forbidden directory is FAIL', () => {
    const forbidden = join(tempDir, 'forbidden');
    const link = join(tempDir, 'link');
    symlinkSync(forbidden, link);
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [`${forbidden}/`];
    const claims = baseClaims();
    claims.files_created = [join(link, 'new.txt')];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('a claimed path with a trailing separator names the dangling link it is written with', () => {
    const forbidden = join(tempDir, 'forbidden');
    const link = join(tempDir, 'link');
    symlinkSync(forbidden, link);
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [`${forbidden}/`];
    const claims = baseClaims();
    claims.files_created = [`${link}/`];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('a forbidden prefix written through a symlink matches the real file', () => {
    const real = join(tempDir, 'real', 'omc');
    const link = join(tempDir, 'link');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'hook.mjs'), 'x');
    symlinkSync(real, link);
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [`${link}/`];
    const claims = baseClaims();
    claims.files_modified = [join(real, 'hook.mjs')];

    const result = runChecks(claims, 'declared', policy, tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
  });

  it('~ and $HOME spellings of a claimed deleted path are FAIL', () => {
    const policy = defaultPolicy();
    policy.forbidden_path_prefixes = [join(homedir(), 'omc-cache/')];
    for (const path of ['~/omc-cache/x.mjs', '$HOME/omc-cache/x.mjs']) {
      const claims = baseClaims();
      claims.files_deleted = [path];

      const result = runChecks(claims, 'declared', policy, tempDir);

      expect(result.mismatches.some(
        m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
      )).toBe(true);
    }
  });

  it('a path or command claim given as one string is one entry, not characters', () => {
    const claims = baseClaims();
    claims.files_deleted = join(cacheDir(), 'touched.txt');
    claims.commands_executed = `rm -rf ${join(cacheDir(), 'x')}`;

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'H' && m.detail.includes('Forbidden path prefix'),
    )).toBe(true);
    expect(mutatingCommandFailures(result)).toHaveLength(1);
  });

  it('non-string entries in path claims are reported, not a crash', () => {
    const claims = baseClaims();
    claims.files_created = [4242424, null];

    const result = runChecks(claims, 'declared', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'C' && m.detail === 'File not found: 4242424',
    )).toBe(true);
  });

  it('gates given as an array with gate keys still count as no gates', () => {
    const claims = baseClaims();
    claims.gates = Object.assign([], {
      selftest_ran: true,
      goldens_ran: true,
      sentinel_stop_smoke_ran: true,
      shadow_leak_check_ran: true,
    });

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'A' && m.detail.includes('selftest_ran'),
    )).toBe(true);
  });

  it('gates given as an array count as no gates', () => {
    const claims = baseClaims();
    claims.gates = [];

    const result = runChecks(claims, 'quick', defaultPolicy(), tempDir);

    expect(result.mismatches.some(
      m => m.check === 'A' && m.detail.includes('Missing required gates'),
    )).toBe(true);
  });
});
