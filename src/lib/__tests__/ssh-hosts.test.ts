/**
 * The ssh host registry: entry validation, the user and project files, and the collision rule where the user entry
 * wins. Both files live in temporary directories: OMC_HOME for the user file, a git repository for the project file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import {
  loadSshHosts,
  onSshHostsChanged,
  projectSshHostsPath,
  sshTargetArgs,
  validateSshHostEntry,
  watchSshHostFiles,
} from '../ssh-hosts.js';

const fsTestHooks = vi.hoisted(() => ({
  readSync: null as null | ((fd: number, length: number) => 'default' | Error | number),
  closedFds: [] as number[],
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number => {
      const action = fsTestHooks.readSync?.(fd, length) ?? 'default';
      if (action instanceof Error) throw action;
      if (typeof action === 'number') {
        return actual.readSync(fd, buffer, offset, Math.min(length, action), position);
      }
      return actual.readSync(fd, buffer, offset, length, position);
    },
    closeSync: (fd: number): void => {
      fsTestHooks.closedFds.push(fd);
      actual.closeSync(fd);
    },
  };
});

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

  it('returns only the known fields of an accepted entry', () => {
    const result = validateSshHostEntry({ name: 'prod', host: 'example.com', extra: 'ignored' });
    expect(result).toEqual({ ok: true, entry: { name: 'prod', host: 'example.com' } });
  });

  it.each([
    ['an entry that is undefined', undefined, 'the entry is not an object'],
    ['an entry that is null', null, 'the entry is not an object'],
    ['an entry that is an array', ['prod'], 'the entry is not an object'],
    ['an entry without a name', { host: 'example.com' }, 'name must be 1 to 64 characters: letters, digits, "_" or "-"'],
    ['an entry whose name and host are both invalid', { host: '-x' }, 'name must be 1 to 64 characters: letters, digits, "_" or "-"'],
    ['a user that is null', { name: 'prod', host: 'example.com', user: null }, 'user has the same form as host'],
    ['a port that is a string', { name: 'prod', host: 'example.com', port: '22' }, 'port must be an integer from 1 to 65535'],
    [
      'a key that does not exist',
      { name: 'prod', host: 'example.com', key: '/nonexistent/ssh-hosts-key' },
      'key must be an absolute path to an existing file',
    ],
    [
      'a root that is relative',
      { name: 'prod', host: 'example.com', root: 'srv/app' },
      'root must be an absolute path of at most 4096 characters, without a NUL character',
    ],
    [
      'a root that contains a NUL character',
      { name: 'prod', host: 'example.com', root: '/srv/\0app' },
      'root must be an absolute path of at most 4096 characters, without a NUL character',
    ],
  ])('reports the first problem for %s', (_label, value, reason) => {
    expect(validateSshHostEntry(value)).toEqual({ ok: false, reason });
  });

  it.each(['id%foo', 'id${OMC_REVIEW_KEY}', 'id$OMC_REVIEW_KEY'])(
    'rejects a key path containing OpenSSH expansion syntax: %s',
    (filename) => {
      const keyPath = join(root, filename);
      writeFileSync(keyPath, 'key');
      const result = validateSshHostEntry({ name: 'prod', host: 'example.com', key: keyPath });
      expect(result).toEqual({ ok: false, reason: 'key path must not contain "$" or "%"' });
    },
  );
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

  it('keeps a user name reserved when its user entry fails validation, instead of falling back to the project entry', () => {
    writeUserHosts([{ name: 'prod', host: 'user.example.com', key: join(root, 'missing-key') }]);
    writeProjectHosts([{ name: 'prod', host: 'project.example.com' }]);
    expect(loadSshHosts()).toEqual([]);
    expect(warnings.join('\n')).toContain('"prod" is already registered in the user registry');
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

  it('skips project hosts when the existing user registry cannot be loaded', () => {
    mkdirSync(process.env.OMC_HOME as string, { recursive: true });
    writeFileSync(join(process.env.OMC_HOME as string, 'ssh-hosts.json'), '{not json');
    writeProjectHosts([{ name: 'prod', host: 'project.example.com' }]);
    expect(loadSshHosts()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ssh host registry (user) is ignored');
  });

  it.skipIf(process.platform === 'win32')('skips project hosts when the user registry is a dangling symlink', () => {
    mkdirSync(process.env.OMC_HOME as string, { recursive: true });
    symlinkSync(join(root, 'missing-user-hosts.json'), join(process.env.OMC_HOME as string, 'ssh-hosts.json'));
    writeProjectHosts([{ name: 'prod', host: 'project.example.com' }]);
    expect(loadSshHosts()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ssh host registry (user) is ignored');
  });

  it('rejects a bound session directory when the git probe fails instead of using the central non-git registry', () => {
    const sessionDir = join(root, 'session');
    mkdirSync(sessionDir);
    const stateDir = join(root, 'central-state');
    mkdirSync(join(stateDir, 'non-git'), { recursive: true });
    writeFileSync(
      join(stateDir, 'non-git', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'prod', host: 'central.example.com' }]),
    );
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedPath = process.env.PATH;
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin);
    process.env.OMC_STATE_DIR = stateDir;
    process.env.PATH = emptyBin;
    try {
      expect(loadSshHosts(sessionDir)).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
      expect(warnings.join('\n')).toContain('ssh host registry (project) skipped:');
    } finally {
      process.env.PATH = savedPath;
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('reads the central non-git registry for a genuine non-git bound session directory', () => {
    const sessionDir = join(root, 'plain-session');
    mkdirSync(sessionDir);
    const stateDir = join(root, 'central-state');
    mkdirSync(join(stateDir, 'non-git'), { recursive: true });
    writeFileSync(
      join(stateDir, 'non-git', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'plain', host: 'plain.example.com' }]),
    );
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      expect(loadSshHosts(sessionDir)).toEqual([{ name: 'plain', host: 'plain.example.com', scope: 'project' }]);
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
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
    const stateDir = join(root, 'state');
    mkdirSync(join(stateDir, 'non-git'), { recursive: true });
    writeFileSync(join(stateDir, 'non-git', 'ssh-hosts.json'), JSON.stringify(hosts));
    process.env.OMC_STATE_DIR = stateDir;
    process.chdir(plain);
    try {
      expect(loadSshHosts()).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('ssh host registry (project) skipped:');
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('does not reread the user registry as the project registry from a non-git directory', () => {
    const plain = join(root, 'plain-user');
    const home = join(plain, '.omc');
    mkdirSync(home, { recursive: true });
    const savedHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
    process.chdir(plain);
    try {
      writeFileSync(join(home, 'ssh-hosts.json'), JSON.stringify([{ name: 'home', host: 'home.example.com' }]));
      expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
      expect(warnings).toEqual([expect.stringContaining('ssh host registry (project) skipped:')]);
    } finally {
      if (savedHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = savedHome;
    }
  });

  it('reads a project file from a non-git directory with a non-sensitive workspace marker', () => {
    const workspaceBase = mkdtempSync(join(homedir(), 'omc-ssh-hosts-test-'));
    const workspace = join(workspaceBase, 'workspace');
    mkdirSync(join(workspace, '.omc'), { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    writeFileSync(
      join(workspace, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'workspace', host: 'workspace.example.com' }]),
    );
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedDirectory = process.cwd();
    delete process.env.OMC_STATE_DIR;
    process.chdir(workspace);
    try {
      expect(loadSshHosts()).toEqual([{ name: 'workspace', host: 'workspace.example.com', scope: 'project' }]);
      expect(warnings).toEqual([]);
    } finally {
      process.chdir(savedDirectory);
      rmSync(workspaceBase, { recursive: true, force: true });
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('skips a project file from a workspace marker in a sensitive directory', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    const workspace = join(root, '.sensitive-workspace');
    mkdirSync(join(workspace, '.omc'), { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    writeFileSync(
      join(workspace, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'workspace', host: 'workspace.example.com' }]),
    );
    process.chdir(workspace);
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ssh host registry (project) skipped:');
  });

  it('retries an interrupted project read, resumes a partial read, and closes the descriptor', () => {
    writeProjectHosts([{ name: 'staging', host: 'staging.example.com' }]);
    const requestedLengths: number[] = [];
    let calls = 0;
    let projectFd: number | undefined;
    fsTestHooks.closedFds.length = 0;
    fsTestHooks.readSync = (fd, length) => {
      calls += 1;
      projectFd ??= fd;
      requestedLengths.push(length);
      if (calls === 1) return Object.assign(new Error('interrupted'), { code: 'EINTR' });
      if (calls === 2) return 7;
      return 'default';
    };
    try {
      expect(loadSshHosts()).toEqual([{ name: 'staging', host: 'staging.example.com', scope: 'project' }]);
      expect(calls).toBeGreaterThanOrEqual(4);
      expect(requestedLengths.every((length) => length <= 64 * 1024 + 1)).toBe(true);
      expect(projectFd).toBeDefined();
      expect(fsTestHooks.closedFds).toContain(projectFd);
    } finally {
      fsTestHooks.readSync = null;
    }
  });

  it('closes the project descriptor and keeps user hosts when a read fails', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    writeProjectHosts([{ name: 'staging', host: 'staging.example.com' }]);
    const requestedLengths: number[] = [];
    let calls = 0;
    let failedFd: number | undefined;
    fsTestHooks.closedFds.length = 0;
    fsTestHooks.readSync = (fd, length) => {
      calls += 1;
      requestedLengths.push(length);
      if (calls <= 2) return 'default';
      failedFd ??= fd;
      return Object.assign(new Error('simulated read failure'), { code: 'EIO' });
    };
    try {
      expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
      expect(warnings).toEqual(['ssh host registry (project) is ignored: simulated read failure']);
      expect(requestedLengths.every((length) => length <= 64 * 1024 + 1)).toBe(true);
      expect(failedFd).toBeDefined();
      expect(fsTestHooks.closedFds).toContain(failedFd);
      expect(fsTestHooks.closedFds).toHaveLength(2);
    } finally {
      fsTestHooks.readSync = null;
    }
  });

  it('refuses a registry file larger than 64 KiB without reading its content', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), ' '.repeat(64 * 1024 + 1));
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is larger than 65536 bytes']);
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/proc/kallsyms'))(
    'refuses a registry symlink to a size-zero pseudo-file that yields more than 64 KiB',
    () => {
      writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
      mkdirSync(join(repo, '.omc'), { recursive: true });
      symlinkSync('/proc/kallsyms', join(repo, '.omc', 'ssh-hosts.json'));
      expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
      expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is larger than 65536 bytes']);
    },
  );

  it('refuses a registry path that is not a regular file', () => {
    writeUserHosts([{ name: 'home', host: 'home.example.com' }]);
    mkdirSync(join(repo, '.omc', 'ssh-hosts.json'), { recursive: true });
    expect(loadSshHosts()).toEqual([{ name: 'home', host: 'home.example.com', scope: 'user' }]);
    expect(warnings).toEqual(['ssh host registry (project) is ignored: the file is not a regular file']);
  });
});

describe('projectSshHostsPath', () => {
  it('rejects project scope when it resolves to the user registry file', () => {
    const previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(repo, '.omc');
    try {
      expect(() => projectSshHostsPath()).toThrow('resolves to the user registry');
    } finally {
      process.env.OMC_HOME = previousHome;
    }
  });

  it('rejects a project .omc symlink to the user registry directory', () => {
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

  it('quotes the known_hosts path, so a temporary directory with a space stays one ssh argument', () => {
    expect(sshTargetArgs({ name: 'prod', host: 'example.com' }, '/tmp/John Smith/omc-ssh-root-1/known_hosts')).toEqual([
      ...FIXED_OPTIONS,
      '-o',
      'UserKnownHostsFile="/tmp/John Smith/omc-ssh-root-1/known_hosts"',
      '--',
      'example.com',
    ]);
  });

  it('escapes a backslash and a quote inside the quoted known_hosts path', () => {
    expect(sshTargetArgs({ name: 'prod', host: 'example.com' }, 'C:\\Users\\a "b"\\known_hosts')).toEqual([
      ...FIXED_OPTIONS,
      '-o',
      'UserKnownHostsFile="C:\\\\Users\\\\a \\"b\\"\\\\known_hosts"',
      '--',
      'example.com',
    ]);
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

  it('keeps brackets that are not a valid IPv6 literal', () => {
    expect(sshTargetArgs({ name: 'odd', host: '[-fhosts]' })).toEqual([...FIXED_OPTIONS, '--', '[-fhosts]']);
  });

  it('removes brackets from bracketed IPv6 hosts in bare and user-qualified targets', () => {
    expect(sshTargetArgs({ name: 'v6', host: '[::1]' })).toEqual([...FIXED_OPTIONS, '--', '::1']);
    expect(sshTargetArgs({ name: 'v6', host: '[2001:db8::1]', user: 'root', port: 2222 })).toEqual([
      ...FIXED_OPTIONS,
      '-p',
      '2222',
      '--',
      'root@2001:db8::1',
    ]);
  });

  it('ends with "--" and the target for every host that validateSshHostEntry accepts', () => {
    const accepted = [
      { name: 'a', host: 'example.com' },
      { name: 'b', host: '10.0.0.1', user: 'root' },
      { name: 'c', host: '[::1]' },
    ];
    for (const raw of accepted) {
      const check = validateSshHostEntry(raw);
      expect(check.ok).toBe(true);
      if (!check.ok) continue;
      const host = check.entry.host.startsWith('[') && check.entry.host.endsWith(']')
        ? check.entry.host.slice(1, -1)
        : check.entry.host;
      const target = check.entry.user !== undefined ? `${check.entry.user}@${host}` : host;
      expect(sshTargetArgs(check.entry).slice(-2)).toEqual(['--', target]);
    }
  });
});

describe('ssh host registry dependencies', () => {
  it('loads without the zod package', async () => {
    vi.resetModules();
    vi.doMock('zod', () => {
      throw new Error('the ssh host registry must not load zod');
    });
    try {
      const module = await import('../ssh-hosts.js');
      expect(module.validateSshHostEntry({ name: 'prod', host: 'example.com' })).toEqual({
        ok: true,
        entry: { name: 'prod', host: 'example.com' },
      });
    } finally {
      vi.doUnmock('zod');
      vi.resetModules();
    }
  });
});

describe('watchSshHostFiles', () => {
  it('notifies when a registry file is replaced with the same size and mtime', async () => {
    const userPath = join(process.env.OMC_HOME as string, 'ssh-hosts.json');
    writeUserHosts([{ name: 'prod', host: 'old.example.com' }]);
    const before = statSync(userPath);
    const replacement = JSON.stringify([{ name: 'prod', host: 'new.example.com' }]);
    expect(Buffer.byteLength(replacement)).toBe(before.size);
    let notifications = 0;
    const unsubscribe = onSshHostsChanged(() => {
      notifications++;
    });
    const stop = watchSshHostFiles();
    try {
      await new Promise((resolve) => setTimeout(resolve, 2300));
      const temp = join(process.env.OMC_HOME as string, 'ssh-hosts.next');
      writeFileSync(temp, replacement);
      utimesSync(temp, before.atime, before.mtime);
      renameSync(temp, userPath);
      const deadline = Date.now() + 5000;
      while (notifications === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(notifications).toBeGreaterThan(0);
    } finally {
      stop();
      unsubscribe();
    }
  }, 12000);
});
