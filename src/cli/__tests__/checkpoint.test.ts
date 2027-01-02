/**
 * `omc checkpoint` command wiring: create, list, rollback (whole tree, --path, --turn) run through parseAsync in a real
 * temporary git repository. The snapshot and rollback semantics are covered by src/features/checkpoint/index.ts callers.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listCheckpoints, recordTurnPoint, recordWorkPoint } from '../../features/checkpoint/index.js';
import { checkpointCommand } from '../checkpoint.js';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitAll(cwd: string, message: string): void {
  git(cwd, ['add', '-A']);
  git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message]);
}

/** A real repository with two committed files, base.txt and other.txt, both holding "v1". */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-checkpoint-cli-'));
  tempDirs.push(dir);
  git(dir, ['init', '-q']);
  // Restored files are compared byte for byte, whatever core.autocrlf the machine sets.
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'base.txt'), 'v1\n');
  writeFileSync(join(dir, 'other.txt'), 'v1\n');
  commitAll(dir, 'init');
  return dir;
}

/** Runs one `omc checkpoint` invocation with `dir` as the working directory, as the CLI reads it from process.cwd(). */
async function runCheckpoint(dir: string, args: string[]): Promise<void> {
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  await checkpointCommand().parseAsync(['node', 'checkpoint', ...args], { from: 'node' });
}

/** The text of every call of a console spy, one call per line. */
function output(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => call.join(' ')).join('\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe('omc checkpoint create', () => {
  it('stores the snapshot under the given label and prints its id', async () => {
    const dir = makeRepo();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['create', '--label', 'before refactor']);

    const [entry] = listCheckpoints(dir);
    expect(entry.label).toBe('before refactor');
    expect(output(log)).toContain(entry.id);
    expect(output(log)).toContain('created (before refactor)');
    expect(process.exitCode).toBeFalsy();
  });
});

describe('omc checkpoint list', () => {
  it('prints "No checkpoints." for a repository without snapshots', async () => {
    const dir = makeRepo();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['list']);

    expect(output(log)).toBe('No checkpoints.');
  });

  it('prints the id and label of each snapshot', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'first']);
    const [entry] = listCheckpoints(dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['list']);

    expect(output(log)).toContain(entry.id);
    expect(output(log)).toContain('first');
  });
});

describe('omc checkpoint rollback', () => {
  it('restores a clean tree without --force and reports no discarded changes', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    commitAll(dir, 'v2');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id]);

    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v1\n');
    expect(output(log)).toContain('Rolled back to');
    expect(output(log)).not.toContain('discarded');
    expect(process.exitCode).toBeFalsy();
  });

  it('refuses a dirty tree without --force and leaves the changes in place', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id]);

    expect(process.exitCode).toBe(2);
    expect(output(error)).toContain('--force');
    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v2\n');
  });

  it('discards uncommitted changes with --force and says so', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v1\n');
    expect(output(log)).toContain('uncommitted changes were discarded');
    expect(process.exitCode).toBeFalsy();
  });

  it('reports an unknown id as an error with exit code 1', async () => {
    const dir = makeRepo();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', 'deadbeefdead']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('unknown checkpoint "deadbeefdead"');
  });

  it('says that a file the rollback left in place is no longer in the index', async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    git(dir, ['add', 'big.bin']);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', listCheckpoints(dir)[0].id, '--force']);

    expect(output(log)).toContain('no longer in the index');
    expect(git(dir, ['ls-files', 'big.bin'])).toBe('');
    expect(existsSync(join(dir, 'big.bin'))).toBe(true);
  });

  it('does not advise git add for a credential-looking file the rollback left in place', async () => {
    const dir = makeRepo();
    // The automatic point is taken before the credentials file exists, so the rollback keeps the file and names it.
    recordTurnPoint(dir, 'sess1', 1, 'auto t1 sess1/main: before the edit');
    writeFileSync(join(dir, 'credentials.json'), '{"token":"placeholder"}\n');
    commitAll(dir, 'add credentials');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', '--turn', '1']);

    expect(output(log)).toContain('credentials.json');
    expect(output(log)).not.toContain('git add');
    expect(existsSync(join(dir, 'credentials.json'))).toBe(true);
    expect(process.exitCode).toBeFalsy();
  });

  it('advises git add only for a file left out for its size, and names a credential-looking file apart from it', async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    git(dir, ['add', 'big.bin']);
    writeFileSync(join(dir, 'credentials.json'), '{"token":"placeholder"}\n');
    commitAll(dir, 'add files');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', listCheckpoints(dir)[0].id, '--force']);

    const lines = output(log).split('\n');
    // The paths listed under the git add advice: the indented lines right after its header.
    const header = lines.findIndex((line) => line.includes('git add'));
    expect(header).toBeGreaterThanOrEqual(0);
    const underAdvice: string[] = [];
    for (let i = header + 1; i < lines.length && lines[i].startsWith('  '); i++) underAdvice.push(lines[i].trim());
    expect(underAdvice).toEqual(['big.bin']);
    expect(lines).toContain('  credentials.json');
    expect(lines.filter((line) => line.includes('git add'))).toHaveLength(1);
    expect(existsSync(join(dir, 'big.bin'))).toBe(true);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(true);
    expect(process.exitCode).toBeFalsy();
  });

  it('restores only the given --path and leaves the other files as they are', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    writeFileSync(join(dir, 'other.txt'), 'v2\n');
    writeFileSync(join(dir, 'extra.txt'), 'made after the checkpoint\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--path', 'base.txt']);

    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v1\n');
    expect(readFileSync(join(dir, 'other.txt'), 'utf8')).toBe('v2\n');
    expect(readFileSync(join(dir, 'extra.txt'), 'utf8')).toBe('made after the checkpoint\n');
    expect(output(log)).toContain('Restored 1 path(s)');
    expect(process.exitCode).toBeFalsy();
  });

  it('restores several --path values together and no other path', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    writeFileSync(join(dir, 'other.txt'), 'v2\n');

    await runCheckpoint(dir, ['rollback', entry.id, '--path', 'base.txt', '--path', 'other.txt']);

    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v1\n');
    expect(readFileSync(join(dir, 'other.txt'), 'utf8')).toBe('v1\n');
    expect(process.exitCode).toBeFalsy();
  });

  it('restores the first automatic checkpoint of a turn with --turn', async () => {
    const dir = makeRepo();
    // The turn point is written as the hook writes it: recordTurnPoint sets the turn alias that --turn reads.
    recordTurnPoint(dir, 'sess1', 1, 'auto t1 sess1/agent: before the edit');
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    commitAll(dir, 'v2');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', '--turn', '1']);

    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v1\n');
    expect(output(log)).toContain('Rolled back to');
    expect(process.exitCode).toBeFalsy();
  });

  it('refuses an id together with --turn and changes nothing', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'auto t1 sess1/agent: before the edit']);
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--turn', '1']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('give either <id> or --turn, not both');
    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('v2\n');
  });

  it('keeps the intent-to-add flag of a kept file, and no entry of a removed one, when the restore fails', async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'new.txt'), 'new\n');
    git(dir, ['add', '-N', 'big.bin', 'new.txt']);
    // A smudge filter that fails makes `git restore` stop after the rollback has dropped the index entries. big.bin is kept, not removed.
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['diff-files', '--name-only', '--diff-filter=A'])).toBe('big.bin');
    expect(existsSync(join(dir, 'big.bin'))).toBe(true);
    // new.txt was removed before the restore failed. Its entry would come back as a staged empty file.
    expect(existsSync(join(dir, 'new.txt'))).toBe(false);
    expect(git(dir, ['ls-files', '--', 'new.txt'])).toBe('');
  });

  it('keeps the skip-worktree flag of a sparse-checkout path when the restore fails', async () => {
    const dir = makeRepo();
    await runCheckpoint(dir, ['create', '--label', 'v1']);
    const [entry] = listCheckpoints(dir);
    // A tracked path outside the sparse cone, created after the checkpoint: the rollback drops its index entry.
    mkdirSync(join(dir, 'other'), { recursive: true });
    writeFileSync(join(dir, 'other', 'tracked.txt'), 'out\n');
    git(dir, ['add', 'other/tracked.txt']);
    commitAll(dir, 'add other');
    git(dir, ['sparse-checkout', 'init', '--cone']);
    expect(git(dir, ['ls-files', '-t', '--', 'other/tracked.txt'])).toMatch(/^S /);
    // A failing smudge filter stops `git restore` after the rollback has dropped the index entry.
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['ls-files', '-t', '--', 'other/tracked.txt'])).toMatch(/^S /);
  });

  it('keeps the recorded mode of an intent-to-add file, also outside the sparse cone, when the restore fails', async () => {
    const dir = makeRepo();
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 'tracked.txt'), 'v1\n');
    commitAll(dir, 'add other');
    git(dir, ['config', 'core.fileMode', 'false']);
    git(dir, ['sparse-checkout', 'init', '--cone']);
    mkdirSync(join(dir, 'other'), { recursive: true });
    writeFileSync(join(dir, 'run.sh'), '0123456789');
    writeFileSync(join(dir, 'other', 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    git(dir, ['add', '-N', '--chmod=+x', 'run.sh']);
    git(dir, ['add', '-N', '--sparse', 'other/big.bin']);
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['ls-files', '--stage', '--', 'run.sh'])).toMatch(/^100755 /);
    expect(git(dir, ['diff-files', '--name-only', '--diff-filter=A']).split('\n').sort()).toEqual(['other/big.bin', 'run.sh']);
  });

  it.skipIf(process.platform === 'win32')('keeps the index mode of an intent-to-add file whose executable bit changed on disk, when the restore fails', async () => {
    const dir = makeRepo();
    git(dir, ['config', 'core.fileMode', 'true']);
    writeFileSync(join(dir, 'run.sh'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    git(dir, ['add', '-N', 'run.sh']);
    chmodSync(join(dir, 'run.sh'), 0o755);
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['ls-files', '--stage', '--', 'run.sh'])).toMatch(/^100644 /);
    expect(git(dir, ['diff-files', '--name-only', '--diff-filter=A'])).toBe('run.sh');
    expect(existsSync(join(dir, 'run.sh'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the entry and the other flags when an intent-to-add flag cannot be put back', async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 'tracked.txt'), 'out\n');
    git(dir, ['add', 'other/tracked.txt']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add other']);
    git(dir, ['sparse-checkout', 'init', '--cone']);
    git(dir, ['add', '-N', 'big.bin']);
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A git that fails only for `add -N`, first on PATH.
    const bin = mkdtempSync(join(tmpdir(), 'omc-checkpoint-git-'));
    tempDirs.push(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = -N ] && { echo "$a" >> "${bin}/refused"; exit 1; }; done\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    vi.unstubAllEnvs();
    expect(existsSync(join(bin, 'refused'))).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['ls-files', '--', 'big.bin'])).toBe('big.bin');
    expect(git(dir, ['ls-files', '-t', '--', 'other/tracked.txt'])).toMatch(/^S /);
    // The fallback put took the entries back, so nothing is reported as missing from the index.
    expect(output(error)).not.toContain('could not be put back');
  });

  it.skipIf(process.platform === 'win32')('keeps an intent-to-add entry when the plain entries cannot be put back', async () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'big.bin'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    writeFileSync(join(dir, 'plain.txt'), 'plain\n');
    git(dir, ['add', 'plain.txt']);
    git(dir, ['add', '-N', 'big.bin']);
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A git, first on PATH, that fails for `update-index --index-info` once `git restore` has run.
    const bin = mkdtempSync(join(tmpdir(), 'omc-checkpoint-git-'));
    tempDirs.push(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do\n  [ "$a" = restore ] && : > "${bin}/restored"\n  [ "$a" = --index-info ] && [ -e "${bin}/restored" ] && { echo "$a" >> "${bin}/refused"; exit 1; }\ndone\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    await runCheckpoint(dir, ['rollback', entry.id, '--force']);

    vi.unstubAllEnvs();
    expect(existsSync(join(bin, 'refused'))).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(output(error)).toContain('Some staged entries could not be put back in the index; check git status. The pre-rollback checkpoint holds the files as they were, except the ones it left out for their size or as secrets.');
    expect(git(dir, ['ls-files', '--', 'big.bin'])).toBe('big.bin');
    expect(git(dir, ['ls-files', '--', 'plain.txt'])).toBe('');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps the intent-to-add flag of a file whose directory loses its permissions during the restore, when the restore fails', async () => {
    const dir = makeRepo();
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'a.txt'), '0123456789');
    writeFileSync(join(dir, 'root.txt'), '0123456789');
    writeFileSync(join(dir, 'sub', 'run.sh'), '#!/bin/sh\necho run\n');
    chmodSync(join(dir, 'sub', 'run.sh'), 0o755);
    writeFileSync(join(dir, 'sub', 'link'), '0123456789');
    recordWorkPoint(dir, 'work s/a in r: before Bash', { maxFileBytes: 4 });
    const [entry] = listCheckpoints(dir);
    // The point left the file out for its size, so the rollback keeps the link that took its place.
    rmSync(join(dir, 'sub', 'link'));
    symlinkSync('a.txt', join(dir, 'sub', 'link'));
    git(dir, ['add', '-N', 'sub/a.txt', 'root.txt', 'sub/run.sh', 'sub/link']);
    // The smudge filter runs while `git restore` writes base.txt, after the plan has read the disk: it takes the directory's permissions away and fails.
    writeFileSync(join(dir, '.git', 'info', 'attributes'), 'base.txt filter=failing\n');
    git(dir, ['config', 'filter.failing.clean', 'cat']);
    git(dir, ['config', 'filter.failing.smudge', 'chmod 000 sub && false']);
    git(dir, ['config', 'filter.failing.required', 'true']);
    writeFileSync(join(dir, 'base.txt'), 'v2\n');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await runCheckpoint(dir, ['rollback', entry.id, '--force']);
    } finally {
      chmodSync(join(dir, 'sub'), 0o755);
    }

    expect(process.exitCode).toBe(1);
    expect(output(error)).toContain('git restore failed');
    expect(git(dir, ['ls-files', '--stage', '--', 'sub/a.txt'])).toMatch(/^100644 e69de29/);
    expect(git(dir, ['ls-files', '--stage', '--', 'sub/run.sh'])).toMatch(/^100755 e69de29/);
    expect(git(dir, ['ls-files', '--stage', '--', 'sub/link'])).toMatch(/^120000 e69de29/);
    expect(git(dir, ['diff-files', '--name-only', '--diff-filter=A']).split('\n').sort()).toEqual(['root.txt', 'sub/a.txt', 'sub/link', 'sub/run.sh']);
    expect(readFileSync(join(dir, 'sub', 'a.txt'), 'utf8')).toBe('0123456789');
  });
});
