/**
 * `omc public-check`: private text in tracked, staged or ranged content of a git repository.
 * Every test builds its own repository and config directory under a temporary root.
 */

import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { publicCheckCommand } from '../public-check.js';

let root = '';
let repo = '';
let configDir = '';
let savedConfigDir: string | undefined;
let logged: string[] = [];

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  });
}

function write(relPath: string, content: string | Buffer): void {
  const full = join(repo, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify(config));
}

function run(options: Partial<Parameters<typeof publicCheckCommand>[0]> = {}): number {
  return publicCheckCommand({ cwd: repo, ...options });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'public-check-'));
  repo = join(root, 'repo');
  configDir = join(root, 'claude');
  mkdirSync(repo);
  mkdirSync(configDir);
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  git(['init', '-q']);
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('omc public-check, tracked files (default)', () => {
  it('exits 1 and names file, line and category for a tracked local path', () => {
    write('notes.md', 'clean line\nC:\\Users\\ala\\x\n');
    git(['add', 'notes.md']);
    expect(run()).toBe(1);
    expect(logged.join('\n')).toContain('notes.md:2 local_path');
  });

  it('ignores an untracked file with the same content', () => {
    write('notes.md', 'C:\\Users\\ala\\x\n');
    expect(run()).toBe(0);
  });

  it('scans a long tracked file in time linear in its lines', () => {
    write('long.md', 'clean line\n'.repeat(200_000));
    git(['add', 'long.md']);
    const started = Date.now();
    expect(run()).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('exits 0 for a clean tracked repository', () => {
    write('readme.md', 'see https://example.com/home/docs\n');
    git(['add', 'readme.md']);
    expect(run()).toBe(0);
  });

  it('reports a tracked OMC state file even when its content is clean', () => {
    write('.omc/state/a.json', '{"ok":true}\n');
    git(['add', '.omc/state/a.json']);
    expect(run()).toBe(1);
    expect(logged.join('\n')).toContain('.omc/state/a.json:1 tracked_state');
  });

  it('skips a binary tracked file', () => {
    write('blob.bin', Buffer.from([0x00, 0x01, 0x2f, 0x68, 0x6f, 0x6d, 0x65, 0x2f, 0x61, 0x6c, 0x61]));
    git(['add', 'blob.bin']);
    expect(run()).toBe(0);
  });

  it('exits 2 when a tracked file cannot be read', () => {
    write('gone.md', 'x\n');
    git(['add', 'gone.md']);
    rmSync(join(repo, 'gone.md'));
    expect(run()).toBe(2);
  });

  it('skips a tracked submodule entry, which is a directory', () => {
    write('notes.md', 'clean\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
    expect(run()).toBe(0);
  });

  it('scans the target of a tracked symlink, the text its blob holds', () => {
    symlinkSync('/home/ala/x', join(repo, 'link.md'));
    git(['add', 'link.md']);
    expect(run()).toBe(1);
    expect(logged).toContain('link.md:1 local_path');
  });

  it('reads a sparse-checkout entry that is not on disk from its index blob', () => {
    write('notes.md', 'clean\n');
    write('sparse.md', 'see /home/ala/x\n');
    git(['add', 'notes.md', 'sparse.md']);
    git(['commit', '-q', '-m', 'base']);
    git(['update-index', '--skip-worktree', 'sparse.md']);
    rmSync(join(repo, 'sparse.md'));
    expect(run()).toBe(1);
    expect(logged).toContain('sparse.md:1 local_path');
  });

  it('prints findings as JSON without the matched text', () => {
    write('notes.md', 'C:\\Users\\ala\\x\n');
    git(['add', 'notes.md']);
    expect(run({ json: true })).toBe(1);
    const report = JSON.parse(logged.join('\n'));
    expect(report.findings).toEqual([
      expect.objectContaining({ file: 'notes.md', line: 1, category: 'local_path' }),
    ]);
    expect(logged.join('\n')).not.toContain('ala');
  });
});

describe('omc public-check, staged and ranged content', () => {
  it('scans only added lines of the staged diff', () => {
    write('notes.md', 'see /home/ala/old\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    write('notes.md', 'see /home/ala/old\nsee /home/ala/proj/x\n');
    git(['add', 'notes.md']);
    write('notes.md', 'see /home/ala/old\nclean\n');
    expect(run({ staged: true })).toBe(1);
    expect(logged.join('\n')).toContain('notes.md:2 local_path');
    expect(logged.join('\n')).not.toContain('notes.md:1');
  });

  it('scans the added lines of a revision range and not the working tree', () => {
    write('notes.md', 'see /home/ala/old\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    write('notes.md', 'see /home/ala/old\nsee /home/ala/proj/x\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'change']);
    write('notes.md', 'see /home/ala/old\nclean\n');
    expect(run({ range: 'HEAD~1..HEAD' })).toBe(1);
    expect(logged.join('\n')).toContain('notes.md:2 local_path');
    expect(logged.join('\n')).not.toContain('notes.md:1');
  });

  it('scans the added lines of the working tree against a revision', () => {
    write('notes.md', 'see /home/ala/old\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    write('notes.md', 'see /home/ala/old\nsee /home/ala/proj/x\n');
    expect(run({ range: 'HEAD' })).toBe(1);
    expect(logged.join('\n')).toContain('notes.md:2 local_path');
    expect(logged.join('\n')).not.toContain('notes.md:1');
  });

  it('reads a tracked symlink entry that is a plain file on disk as file content', () => {
    symlinkSync('/home/ala/proj/x', join(repo, 'link.txt'));
    git(['add', 'link.txt']);
    git(['commit', '-q', '-m', 'base']);
    rmSync(join(repo, 'link.txt'));
    write('link.txt', 'see /home/ala/proj/x\n');
    expect(run()).toBe(1);
    expect(logged.join('\n')).toContain('link.txt:1 local_path');
  });

  it('reads the staged paths and added lines under diff.mnemonicPrefix', () => {
    write('notes.md', 'clean\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    git(['config', 'diff.mnemonicPrefix', 'true']);
    write('notes.md', 'clean\nsee /home/ala/proj/x\n');
    git(['add', 'notes.md']);
    write('.omc/state/a.json', '{"ok":true}\n');
    git(['add', '.omc/state/a.json']);
    expect(run({ staged: true })).toBe(1);
    expect(logged).toContain('notes.md:2 local_path');
    expect(logged).toContain('.omc/state/a.json:1 tracked_state');
  });

  it('reports a staged tracked-state file that has no added line (rename, empty, binary)', () => {
    write('old.json', '{"ok":true}\n');
    git(['add', 'old.json']);
    git(['commit', '-q', '-m', 'base']);
    mkdirSync(join(repo, '.omc', 'state'), { recursive: true });
    git(['mv', 'old.json', '.omc/state/old.json']);
    write('.omc/state/empty.json', '');
    write('.omc/state/blob.bin', Buffer.from([0x00, 0x01, 0x02]));
    git(['add', '.omc/state/empty.json', '.omc/state/blob.bin']);
    expect(run({ staged: true })).toBe(1);
    for (const file of ['.omc/state/old.json', '.omc/state/empty.json', '.omc/state/blob.bin']) {
      expect(logged).toContain(`${file}:1 tracked_state`);
    }
  });

  it('reports a tracked-state file of a revision range that has no added line', () => {
    write('notes.md', 'clean\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'base']);
    write('.omc/state/empty.json', '');
    write('.omc/state/blob.bin', Buffer.from([0x00, 0x01, 0x02]));
    git(['add', '.omc/state/empty.json', '.omc/state/blob.bin']);
    git(['commit', '-q', '-m', 'change']);
    expect(run({ range: 'HEAD~1..HEAD' })).toBe(1);
    for (const file of ['.omc/state/empty.json', '.omc/state/blob.bin']) {
      expect(logged).toContain(`${file}:1 tracked_state`);
    }
  });

  it('exits 0 for a staged change without private text', () => {
    write('notes.md', 'clean\n');
    git(['add', 'notes.md']);
    expect(run({ staged: true })).toBe(0);
  });
});

describe('omc public-check, configuration', () => {
  it('reports the configured organization markers', () => {
    writeConfig({ publicBoundary: { orgMarkers: ['ACME-\\d+'] } });
    write('notes.md', 'ticket ACME-42\n');
    git(['add', 'notes.md']);
    expect(run()).toBe(1);
    expect(logged.join('\n')).toContain('notes.md:1 org_marker');
  });

  it('allows a private documentation URL that an allow-list names', () => {
    writeConfig({ publicBoundary: { orgMarkers: ['ACME-\\d+'], allowPrivateDocUrls: ['^https://docs\\.acme\\.internal/'] } });
    write('notes.md', 'see https://docs.acme.internal/ACME-42\n');
    git(['add', 'notes.md']);
    expect(run()).toBe(0);
  });

  it('still reports a URL the allow-list does not name', () => {
    writeConfig({ publicBoundary: { orgMarkers: ['ACME-\\d+'], allowPrivateDocUrls: ['^https://docs\\.acme\\.internal/'] } });
    write('notes.md', 'see https://other.example/ACME-42\n');
    git(['add', 'notes.md']);
    expect(run()).toBe(1);
  });

  it('exits 2 for an invalid organization marker expression', () => {
    writeConfig({ publicBoundary: { orgMarkers: ['['] } });
    write('notes.md', 'clean\n');
    git(['add', 'notes.md']);
    expect(run()).toBe(2);
  });

  it('exits 2 outside a git repository', () => {
    const plain = mkdtempSync(join(tmpdir(), 'public-check-plain-'));
    try {
      expect(publicCheckCommand({ cwd: plain })).toBe(2);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('exits 2 when two sources are requested together', () => {
    expect(run({ staged: true, range: 'HEAD' })).toBe(2);
  });

  it('exits 2 for a range that starts with a dash, which git would read as an option', () => {
    expect(run({ range: '--output=/tmp/public-check-never' })).toBe(2);
  });
});
