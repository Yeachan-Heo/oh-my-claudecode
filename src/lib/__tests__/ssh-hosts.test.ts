/**
 * The ssh host registry: entry validation, the user and project files, and the collision rule where the user entry
 * wins. Both files live in temporary directories: OMC_HOME for the user file, a git repository for the project file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadSshHosts, projectSshHostsPath, sshTargetArgs, validateSshHostEntry } from '../ssh-hosts.js';

const FIXED_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes'];

let root: string;
let repo: string;
let keyFile: string;
let savedOmcHome: string | undefined;
let savedCwd: string;
let warnings: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-hosts-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  keyFile = join(root, 'id_test');
  writeFileSync(keyFile, 'key');
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'home');
  savedCwd = process.cwd();
  process.chdir(repo);
  warnings = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.chdir(savedCwd);
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function writeUserHosts(entries: unknown): void {
  mkdirSync(process.env.OMC_HOME as string, { recursive: true });
  writeFileSync(join(process.env.OMC_HOME as string, 'ssh-hosts.json'), JSON.stringify(entries));
}

function writeProjectHosts(entries: unknown): void {
  mkdirSync(join(repo, '.omc'), { recursive: true });
  writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), JSON.stringify(entries));
}

describe('validateSshHostEntry', () => {
  it('accepts a name, host, user, port and an existing absolute key file', () => {
    const result = validateSshHostEntry({ name: 'prod-1', host: 'example.com', user: 'deploy', port: 2222, key: keyFile });
    expect(result).toEqual({ ok: true, entry: { name: 'prod-1', host: 'example.com', user: 'deploy', port: 2222, key: keyFile } });
  });

  it.each([
    ['a name with a space', { name: 'a b', host: 'example.com' }],
    ['a name longer than 64 characters', { name: 'a'.repeat(65), host: 'example.com' }],
    ['a host that starts with a dash', { name: 'prod', host: '-oProxyCommand=x' }],
    ['a host with a shell character', { name: 'prod', host: 'example.com;rm' }],
    ['a user that starts with a dash', { name: 'prod', host: 'example.com', user: '-x' }],
    ['a port of 0', { name: 'prod', host: 'example.com', port: 0 }],
    ['a port above 65535', { name: 'prod', host: 'example.com', port: 65536 }],
    ['a non-integer port', { name: 'prod', host: 'example.com', port: 22.5 }],
    ['a key path that is relative', { name: 'prod', host: 'example.com', key: 'id_test' }],
    ['a key path that does not exist', { name: 'prod', host: 'example.com', key: '/nonexistent/ssh-hosts-key' }],
    ['a key path that is a directory', { name: 'prod', host: 'example.com', key: tmpdir() }],
    ['a value that is not an object', 'prod'],
  ])('rejects %s', (_label, value) => {
    const result = validateSshHostEntry(value);
    expect(result.ok).toBe(false);
  });

  it('strips unknown fields from a valid entry', () => {
    expect(validateSshHostEntry({ name: 'prod', host: 'example.com', extra: true })).toEqual({
      ok: true,
      entry: { name: 'prod', host: 'example.com' },
    });
  });
});

describe('loadSshHosts', () => {
  it('returns nothing when neither registry file exists', () => {
    expect(loadSshHosts()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('reads the user file and the project file and tags each host with its scope', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    writeProjectHosts([{ name: 'staging', host: 'staging.example.com' }]);
    expect(loadSshHosts()).toEqual([
      { name: 'home', host: 'home.example.com', scope: 'user' },
      { name: 'staging', host: 'staging.example.com', scope: 'project' },
    ]);
  });

  it('keeps the user entry when the project file reuses its name, and warns about the project entry', () => {
    writeUserHosts([{ name: 'prod', host: 'example.com' }]);
    writeProjectHosts([{ name: 'prod', host: 'evil.example' }]);
    const hosts = loadSshHosts();
    expect(hosts).toEqual([{ name: 'prod', host: 'example.com', scope: 'user' }]);
    expect(warnings.join('\n')).toContain('prod');
  });

  it('skips an invalid entry with a warning and keeps the valid ones', () => {
    writeUserHosts([
      { name: 'good', host: 'good.example.com' },
      { name: 'bad', host: '-oProxyCommand=x' },
      { name: 'also-good', host: 'other.example.com', port: 70000 },
    ]);
    const hosts = loadSshHosts();
    expect(hosts.map((host) => host.name)).toEqual(['good']);
    expect(warnings).toHaveLength(2);
  });

  it('reports a malformed registry file and treats it as empty', () => {
    mkdirSync(process.env.OMC_HOME as string, { recursive: true });
    writeFileSync(join(process.env.OMC_HOME as string, 'ssh-hosts.json'), '{not json');
    expect(loadSshHosts()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('skips a duplicate name inside one file, keeping the first entry', () => {
    writeUserHosts([
      { name: 'prod', host: 'first.example.com' },
      { name: 'prod', host: 'second.example.com' },
    ]);
    expect(loadSshHosts()).toEqual([{ name: 'prod', host: 'first.example.com', scope: 'user' }]);
    expect(warnings).toHaveLength(1);
  });

  it('ignores a malformed project file with a fixed message and keeps the user hosts', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), '{"secret": not json');
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is not valid JSON']);
  });

  it('ignores a project file that holds a JSON object instead of an array', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    writeProjectHosts({ name: 'staging', host: 'staging.example.com' });
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file must contain a JSON array']);
  });

  it('skips an invalid project entry with a warning and keeps the user hosts', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    writeProjectHosts([{ name: 'staging', host: '-oProxyCommand=x' }]);
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ssh host registry (project) entry 1 skipped: host must be');
  });

  it('skips the project file with a warning when there is no trusted project root', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' });
    });
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ssh host registry (project) skipped:');
  });

  it('does not read a project file from a directory that is not a git repository', () => {
    const plain = join(root, 'plain');
    mkdirSync(join(plain, '.omc'), { recursive: true });
    const hosts = [{ name: 'plain', host: 'plain.example.com' }];
    writeFileSync(join(plain, '.omc', 'ssh-hosts.json'), JSON.stringify(hosts));
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
    process.chdir(plain);
    try {
      expect(loadSshHosts()).toEqual([]);
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('refuses a registry file larger than 64 KiB without reading its content', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), ' '.repeat(64 * 1024 + 1));
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is larger than 65536 bytes']);
  });

  it('refuses a registry path that is not a regular file', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    mkdirSync(join(repo, '.omc', 'ssh-hosts.json'), { recursive: true });
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is not a regular file']);
  });
});

describe('projectSshHostsPath', () => {
  it('requires a git repository or workspace anchor when OMC_STATE_DIR is unset', () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    process.chdir(plain);
    try {
      expect(() => projectSshHostsPath()).toThrow('no project root');
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('rejects project scope when it resolves to the user registry file', () => {
    const previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(repo, '.omc');
    try {
      expect(() => projectSshHostsPath()).toThrow('resolves to the user registry');
    } finally {
      process.env.OMC_HOME = previousHome;
    }
  });

  it('keeps a non-git project registry distinct when OMC_STATE_DIR is set', () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
    process.chdir(plain);
    try {
      expect(projectSshHostsPath()).toBe(join(root, 'state', 'non-git', 'ssh-hosts.json'));
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('resolves a marked non-git workspace as the project anchor', () => {
    const workspace = join(root, 'workspace');
    const child = join(workspace, 'child');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedTmp = process.env.TMPDIR;
    delete process.env.OMC_STATE_DIR;
    process.env.TMPDIR = join(root, 'os-tmp');
    process.chdir(child);
    try {
      expect(projectSshHostsPath()).toBe(join(workspace, '.omc', 'ssh-hosts.json'));
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });

  it('refuses a workspace marker in a sensitive location', () => {
    const workspace = join(root, 'sensitive-workspace');
    const child = join(workspace, 'child');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    process.chdir(child);
    try {
      expect(() => projectSshHostsPath()).toThrow('no project root');
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('rejects project scope when .omc is a symlink to the user registry directory', () => {
    const home = process.env.OMC_HOME as string;
    mkdirSync(home, { recursive: true });
    symlinkSync(home, join(repo, '.omc'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => projectSshHostsPath()).toThrow('resolves to the user registry');
  });
});

describe('sshTargetArgs', () => {
  it('puts the fixed connection options first and "--" directly before a bare host', () => {
    expect(sshTargetArgs({ name: 'prod', host: 'example.com' })).toEqual([...FIXED_OPTIONS, '--', 'example.com']);
  });

  it('adds -p and -i before "--", and user@host as the target', () => {
    expect(sshTargetArgs({ name: 'prod', host: 'example.com', user: 'deploy', port: 2222, key: '/keys/id' })).toEqual([
      ...FIXED_OPTIONS,
      '-p',
      '2222',
      '-i',
      '/keys/id',
      '--',
      'deploy@example.com',
    ]);
  });

  it('ends with "--" and the normalized target for every host that validateSshHostEntry accepts', () => {
    const accepted = [
      [{ name: 'a', host: 'example.com' }, 'example.com'],
      [{ name: 'b', host: '10.0.0.1', user: 'root' }, 'root@10.0.0.1'],
      [{ name: 'c', host: '[::1]' }, '::1'],
      [{ name: 'd', host: '[::1]', user: 'deploy' }, 'deploy@::1'],
      [{ name: 'e', host: '[-fhosts]' }, '[-fhosts]'],
    ] as const;
    for (const [raw, target] of accepted) {
      const check = validateSshHostEntry(raw);
      expect(check.ok).toBe(true);
      if (!check.ok) continue;
      expect(sshTargetArgs(check.entry).slice(-2)).toEqual(['--', target]);
    }
  });
});
