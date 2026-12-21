/**
 * `omc ssh` scope and key options: invalid scopes, project scope isolation, workspace and symlink guards, and key paths.
 * HOME and OMC_HOME point at temporary directories, so no real registry is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { sshCommand } from '../ssh.js';

let root: string;
let repo: string;
let bin: string;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;
let logs: string[];
let errors: string[];

function userRegistryPath(): string {
  return join(root, 'omc-home', 'ssh-hosts.json');
}

function projectRegistryPath(): string {
  return join(repo, '.omc', 'ssh-hosts.json');
}

function readRegistry(path: string): unknown[] {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown[];
}

async function run(args: string[]): Promise<void> {
  await sshCommand().parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-scope-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  savedEnv = { HOME: process.env.HOME, OMC_HOME: process.env.OMC_HOME, PATH: process.env.PATH };
  savedCwd = process.cwd();
  process.env.HOME = join(root, 'home');
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
  process.chdir(repo);
  logs = [];
  errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc ssh scope and key options', () => {
  it('refuses an invalid --scope for add, list and remove', async () => {
    await run(['add', 'prod', 'example.com', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['list', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['remove', 'prod', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    expect(errors.filter((line) => line === 'scope must be user or project')).toHaveLength(3);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('lists only the registry that --scope names', async () => {
    await run(['add', 'home', 'home.example.com']);
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
    logs.length = 0;
    await run(['list', '--scope', 'project']);
    expect(logs.join('\n')).toContain('staging');
    expect(logs.join('\n')).not.toContain('home.example.com');
  });

  it('uses a marked non-git workspace for project scope without touching the user registry', async () => {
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
      await run(['add', 'home', 'home.example.com']);
      await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
      expect(process.exitCode).toBeUndefined();
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'home', host: 'home.example.com' }]);
      expect(readRegistry(join(workspace, '.omc', 'ssh-hosts.json'))).toEqual([
        { name: 'staging', host: 'staging.example.com' },
      ]);
      await run(['remove', 'home', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'home', host: 'home.example.com' }]);
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });

  it('refuses project scope when .omc points at the user registry directory', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    symlinkSync(join(root, 'omc-home'), join(repo, '.omc'), process.platform === 'win32' ? 'junction' : 'dir');
    await run(['add', 'prod', 'example.com']);
    expect(process.exitCode).toBeUndefined();
    await run(['remove', 'prod', '--scope', 'project']);
    expect(process.exitCode).toBe(1);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('refuses project scope outside a git repository or workspace without touching the user registry', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    process.chdir(plain);
    try {
      await run(['add', 'prod', 'example.com']);
      await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('no project root');
      process.exitCode = undefined;
      await run(['remove', 'prod', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('removes a host from the project registry with --scope project and leaves the user registry alone', async () => {
    await run(['add', 'prod', 'example.com']);
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
    await run(['remove', 'staging', '--scope', 'project']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(projectRegistryPath())).toEqual([]);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('stores --key as an absolute path and refuses a key file that does not exist', async () => {
    writeFileSync(join(repo, 'id_test'), 'key');
    await run(['add', 'prod', 'example.com', '--key', 'id_test']);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', key: join(repo, 'id_test') }]);
    await run(['add', 'other', 'example.com', '--key', 'missing_key']);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('key must be an absolute path to an existing file');
    expect(readRegistry(userRegistryPath())).toHaveLength(1);
  });

  it('lists a host with its user, port and absolute key path', async () => {
    const key = join(repo, 'id_test');
    writeFileSync(key, 'key');
    await run(['add', 'prod', 'example.com', '--user', 'deploy', '--port', '2222', '--key', 'id_test']);
    expect(process.exitCode).toBeUndefined();
    logs.length = 0;
    await run(['list']);
    expect(logs).toEqual([`prod  deploy@example.com  port 2222  key ${key}  [user]`]);
  });
});
