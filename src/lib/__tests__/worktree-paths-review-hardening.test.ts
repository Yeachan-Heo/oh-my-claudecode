import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearWorktreeCache,
  findWorkspaceRoot,
  isSensitiveStateLocation,
  isValidTranscriptPath,
  resolveStateWorkingDirectory,
  resolveWorkingDirectoryOrLinkedWorktree,
  warnSiblingRetrofit,
} from '../worktree-paths.js';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

describe('worktree-paths review hardening', () => {
  let scratch: string[];
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalTmpdir: string | undefined;
  let originalConfigDir: string | undefined;
  let originalTmpRootsSensitive: string | undefined;

  beforeEach(() => {
    scratch = [];
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalTmpdir = process.env.TMPDIR;
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    originalTmpRootsSensitive = process.env.OMC_STATE_TMP_ROOTS_SENSITIVE;
    clearWorktreeCache();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restoreEnv('HOME', originalHome);
    restoreEnv('TMPDIR', originalTmpdir);
    restoreEnv('CLAUDE_CONFIG_DIR', originalConfigDir);
    restoreEnv('OMC_STATE_TMP_ROOTS_SENSITIVE', originalTmpRootsSensitive);
    vi.restoreAllMocks();
    clearWorktreeCache();
    for (const dir of scratch) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not write the sibling-retrofit marker outside .omc/state for an unvalidated sessionId', () => {
    const root = makeTempDir('sibling-escape-');
    scratch.push(root);
    const anchor = join(root, 'ws');
    mkdirSync(join(anchor, 'repo-a', '.omc', 'state'), { recursive: true });
    // Four '..' segments from .omc/state/sibling-retrofit-warned- climb back to root.
    const escapedMarker = join(root, 'escaped.json');

    warnSiblingRetrofit(anchor, '/../../../../escaped');

    expect(existsSync(escapedMarker)).toBe(false);
  });

  it('still writes the sibling-retrofit marker for a valid sessionId', () => {
    const root = makeTempDir('sibling-valid-');
    scratch.push(root);
    const anchor = join(root, 'ws');
    mkdirSync(join(anchor, 'repo-a', '.omc', 'state'), { recursive: true });

    warnSiblingRetrofit(anchor, 'session-valid-1');

    expect(existsSync(join(anchor, '.omc', 'state', 'sibling-retrofit-warned-session-valid-1.json'))).toBe(true);
  });

  it('treats only the exact /tmp and /private/tmp as sensitive by default when TMPDIR points elsewhere', () => {
    const elsewhere = makeTempDir('tmpdir-elsewhere-');
    scratch.push(elsewhere);
    process.env.TMPDIR = elsewhere;
    delete process.env.OMC_STATE_TMP_ROOTS_SENSITIVE;

    expect(isSensitiveStateLocation('/tmp')).toBe(true);
    expect(isSensitiveStateLocation('/private/tmp')).toBe(true);
    expect(isSensitiveStateLocation('/tmp/omc-sensitive-probe')).toBe(false);
  });

  it('treats /tmp and /private/tmp subdirectories as sensitive when OMC_STATE_TMP_ROOTS_SENSITIVE=1', () => {
    const elsewhere = makeTempDir('tmpdir-elsewhere-');
    scratch.push(elsewhere);
    process.env.TMPDIR = elsewhere;
    process.env.OMC_STATE_TMP_ROOTS_SENSITIVE = '1';

    // Build the probe from the real /tmp: on macOS /tmp is a link to /private/tmp, and the root is compared canonically.
    expect(isSensitiveStateLocation(join(realpathSync('/tmp'), 'omc-sensitive-probe'))).toBe(true);
    expect(isSensitiveStateLocation('/private/tmp/omc-sensitive-probe')).toBe(true);
  });

  it('stops the workspace walk at $HOME when HOME is reached through a symlink', () => {
    const realHome = makeTempDir('real-home-');
    scratch.push(realHome);
    const linkParent = makeTempDir('home-link-parent-');
    scratch.push(linkParent);
    const linkHome = join(linkParent, 'home-link');
    symlinkSync(realHome, linkHome);
    writeFileSync(join(realHome, '.omc-workspace'), '');
    mkdirSync(join(realHome, 'repo-a'));
    process.env.HOME = linkHome;

    expect(findWorkspaceRoot(join(realHome, 'repo-a'))).toBeNull();
  });

  it('rejects a symlink under the temp dir whose target lies outside the allowed prefixes', () => {
    const dir = makeTempDir('transcript-link-');
    scratch.push(dir);
    const link = join(dir, 'escape.jsonl');
    symlinkSync('/etc/passwd', link);

    expect(isValidTranscriptPath(link)).toBe(false);
  });

  it('accepts a transcript that does not exist yet under a symlinked config dir', () => {
    // /var/tmp is outside every allowed prefix (temp dir, /tmp, ~/.omc), so only the config dir allows the path.
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'cfg-missing-')));
    scratch.push(base);
    const realConfig = join(base, 'config');
    mkdirSync(realConfig);
    const linkConfig = join(base, 'config-link');
    symlinkSync(realConfig, linkConfig);
    process.env.CLAUDE_CONFIG_DIR = linkConfig;

    expect(isValidTranscriptPath(join(linkConfig, 'projects', '-foo', 'missing.jsonl'))).toBe(true);
  });

  it('accepts a transcript reached through a projects directory that is itself a symlink to another disk', () => {
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'cfg-projects-link-')));
    scratch.push(base);
    const configDir = join(base, 'config');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(configDir);
    mkdirSync(join(elsewhere, 'p'), { recursive: true });
    writeFileSync(join(elsewhere, 'p', 's.jsonl'), '');
    symlinkSync(elsewhere, join(configDir, 'projects'));
    process.env.CLAUDE_CONFIG_DIR = configDir;

    expect(isValidTranscriptPath(join(configDir, 'projects', 'p', 's.jsonl'))).toBe(true);
  });

  it('rejects a transcript reached through a symlink inside projects whose target lies outside the allowed prefixes', () => {
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'cfg-subdir-')));
    scratch.push(base);
    const configDir = join(base, 'config');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(elsewhere, 'p'), { recursive: true });
    writeFileSync(join(elsewhere, 'p', 's.jsonl'), '');
    symlinkSync(join(elsewhere, 'p'), join(configDir, 'projects', 'p'));
    process.env.CLAUDE_CONFIG_DIR = configDir;

    expect(isValidTranscriptPath(join(configDir, 'projects', 'p', 's.jsonl'))).toBe(false);
  });

  it('expands only "~" and "~/" as the home directory, not "~name"', () => {
    expect(isValidTranscriptPath('~.omc/session.jsonl')).toBe(false);
    expect(isValidTranscriptPath('~/.omc/session.jsonl')).toBe(true);
  });

  it('fails closed for a no-argument state directory whose .git is not a repository', () => {
    const dir = makeTempDir('broken-git-');
    scratch.push(dir);
    mkdirSync(join(dir, '.git'));
    process.chdir(dir);

    expect(() => resolveStateWorkingDirectory()).toThrow(/git probe failed/);
  });

  it('accepts a plain subdirectory of a bare-repository container', () => {
    const root = makeTempDir('bare-subdir-');
    scratch.push(root);
    const container = join(root, 'hub');
    const docs = join(container, 'docs');
    mkdirSync(docs, { recursive: true });
    execFileSync('git', ['init', '--bare', '--initial-branch=main', '.bare'], {
      cwd: container,
      stdio: 'pipe',
    });
    writeFileSync(join(container, '.git'), 'gitdir: ./.bare\n');
    process.chdir(docs);

    const resolution = resolveWorkingDirectoryOrLinkedWorktree(docs);

    expect(resolution.status).toBe('ok');
  });
});
