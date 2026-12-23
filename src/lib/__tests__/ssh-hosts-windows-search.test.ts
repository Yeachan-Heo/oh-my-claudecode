/**
 * The ssh host registry spawns git to resolve a project root. On Windows the executable search is hardened before that
 * lookup, so a git.exe planted in the working directory is never run by registry discovery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { harden } = vi.hoisted(() => ({ harden: vi.fn() }));
vi.mock('../../utils/windows-search.js', () => ({ hardenWindowsExeSearch: harden }));

import { loadSshHosts, projectSshHostsPath } from '../ssh-hosts.js';

describe('ssh registry executable search hardening', () => {
  let root: string;
  let repo: string;
  let savedCwd: string;
  let savedOmcHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ssh-hosts-harden-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    savedCwd = process.cwd();
    savedOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(root, 'home');
    process.chdir(repo);
    harden.mockClear();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    rmSync(root, { recursive: true, force: true });
  });

  it('hardens before resolving the project registry from the process working directory', () => {
    projectSshHostsPath();
    expect(harden).toHaveBeenCalledTimes(1);
  });

  it('hardens before resolving the registry for an explicit session working directory', () => {
    loadSshHosts(repo);
    expect(harden).toHaveBeenCalled();
  });
});
