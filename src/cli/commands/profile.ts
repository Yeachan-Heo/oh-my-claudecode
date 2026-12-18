/**
 * `omc profile`: isolated Claude Code configuration directories.
 *
 * A profile is a directory used as CLAUDE_CONFIG_DIR. It separates config,
 * memory, skills and sessions. It is not a sandbox, and the Claude Console
 * login without an API key is kept outside the config directory, so profiles
 * do not separate it (`omc profile show` says so).
 *
 * Idea from hermes-agent apps/docs/content/en/user-guide/profiles.md (MIT):
 * a profile is a separate home directory, and a clone is built beside the
 * target and published with one rename after credentials are removed.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { execFileSync, spawnSync } from 'child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { join, resolve, sep } from 'path';

const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;
const ACTIVE_FILE = '.active';

// Never copied, cloned, exported or imported: credentials, account state,
// project history and sessions.
const NEVER_COPIED = new Set([
  '.credentials.json',
  '.claude.json',
  '.omc',
  'projects',
  'history.jsonl',
  'sessions',
  'file-history',
  'shell-snapshots',
  'todos',
  'debug',
  'cache',
  'telemetry',
  'statsig',
  'ide',
]);

// Entries copied by `create --clone` without --clone-all.
const DEFAULT_CLONE = ['settings.json', 'CLAUDE.md', 'CLAUDE-omc.md', 'commands', 'agents', 'skills', 'rules', 'plugins'];

export interface ProfileCommandDeps {
  /** Runs `omc setup` with CLAUDE_CONFIG_DIR set to the new profile; returns the exit code. */
  runSetup?: (profileDir: string) => number;
}

export class ProfileError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
  }
}

export function isProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name);
}

export function profilesRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OMC_PROFILES_DIR?.trim();
  if (explicit) return resolve(explicit);
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(configHome, 'claude-omc', 'profiles');
}

function requireName(name: string): string {
  if (!isProfileName(name)) {
    throw new ProfileError(`Invalid profile name "${name}": use 2-50 lowercase letters, digits and hyphens.`, 2);
  }
  return name;
}

function profileDirOf(root: string, name: string): string {
  return join(root, requireName(name));
}

function requireExisting(root: string, name: string): string {
  const dir = profileDirOf(root, name);
  if (!existsSync(dir)) throw new ProfileError(`Profile "${name}" does not exist.`, 1);
  return dir;
}

export function activeProfileName(root: string = profilesRoot()): string | undefined {
  const file = join(root, ACTIVE_FILE);
  if (!existsSync(file)) return undefined;
  const name = readFileSync(file, 'utf8').trim();
  return isProfileName(name) ? name : undefined;
}

/**
 * Directory for `omc launch`: an explicit --profile wins, then the sticky
 * profile from `omc profile use`. Returns undefined when neither applies.
 */
export function resolveLaunchProfileDir(explicitName: string | undefined): string | undefined {
  const root = profilesRoot();
  if (explicitName !== undefined) return requireExisting(root, explicitName);
  const active = activeProfileName(root);
  if (!active) return undefined;
  const dir = profileDirOf(root, active);
  return existsSync(dir) ? dir : undefined;
}

function copyTree(src: string, dst: string): void {
  // statSync follows symlinks, so a link is copied as the regular file or directory it points to.
  if (statSync(src).isDirectory()) {
    mkdirSync(dst);
    for (const name of readdirSync(src)) copyTree(join(src, name), join(dst, name));
    return;
  }
  copyFileSync(src, dst);
}

function cloneProfile(srcDir: string, dstDir: string, opts: { all: boolean; plugins: boolean }): void {
  mkdirSync(dstDir);
  for (const name of readdirSync(srcDir)) {
    if (NEVER_COPIED.has(name)) continue;
    if (!opts.all && !DEFAULT_CLONE.includes(name)) continue;
    if (!opts.plugins && name === 'plugins') continue;
    copyTree(join(srcDir, name), join(dstDir, name));
  }
}

function withTempDir<T>(root: string, prefix: string, fn: (tmp: string) => T): T {
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(root, `.tmp-${prefix}-`));
  try {
    return fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function writeActive(root: string, name: string): void {
  writeFileSync(join(root, ACTIVE_FILE), `${name}\n`);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeAlias(name: string, profileDir: string): void {
  const binDir = join(homedir(), '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, name);
  if (existsSync(script)) {
    console.log(chalk.yellow(`Alias ${script} already exists; left unchanged.`));
    return;
  }
  writeFileSync(script, `CLAUDE_CONFIG_DIR=${shellQuote(profileDir)} exec omc launch "$@"\n`, { mode: 0o755 });
  chmodSync(script, 0o755);
  console.log(chalk.gray(`Alias written: ${script}`));
}

function defaultRunSetup(profileDir: string): number {
  const result = spawnSync('omc', ['setup', '--quiet'], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: profileDir },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) console.error(chalk.red(`Could not run omc setup: ${result.error.message}`));
  return result.status ?? 1;
}

function createProfile(
  root: string,
  name: string,
  opts: { clone?: string; cloneAll?: boolean; plugins: boolean; alias?: boolean },
  runSetup: (dir: string) => number,
): void {
  requireName(name);
  if (opts.cloneAll && opts.clone === undefined) {
    throw new ProfileError('--clone-all needs --clone <source>.', 2);
  }
  const target = profileDirOf(root, name);
  if (existsSync(target)) throw new ProfileError(`Profile "${name}" already exists.`, 1);

  mkdirSync(root, { recursive: true });
  if (opts.clone !== undefined) {
    const source = requireExisting(root, opts.clone);
    withTempDir(root, 'clone', (tmp) => {
      const staged = join(tmp, name);
      cloneProfile(source, staged, { all: !!opts.cloneAll, plugins: opts.plugins });
      renameSync(staged, target);
    });
  } else {
    mkdirSync(target);
    const code = runSetup(target);
    if (code !== 0) {
      rmSync(target, { recursive: true, force: true });
      throw new ProfileError(`omc setup failed for profile "${name}" (exit ${code}); profile removed.`, 1);
    }
  }
  console.log(chalk.green(`Created profile "${name}": ${target}`));
  if (opts.alias) writeAlias(name, target);
}

function listProfiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isProfileName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function exportProfile(root: string, name: string, file: string): void {
  const source = requireExisting(root, name);
  withTempDir(root, 'export', (tmp) => {
    cloneProfile(source, join(tmp, name), { all: true, plugins: true });
    execFileSync('tar', ['-czf', resolve(file), '-C', tmp, name]);
  });
  console.log(chalk.green(`Exported "${name}" without credentials to ${resolve(file)}`));
}

/** Rejects archives with absolute or parent paths, or with links and devices, before extraction. */
function checkArchive(file: string): string {
  const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const tops = new Set<string>();
  for (const entry of names) {
    const parts = entry.split('/');
    if (entry.startsWith('/') || parts.includes('..')) {
      throw new ProfileError(`Archive entry escapes the profile: ${entry}`, 1);
    }
    tops.add(parts[0]);
  }
  if (tops.size !== 1) throw new ProfileError('Archive must contain exactly one top-level profile directory.', 1);
  const types = execFileSync('tar', ['-tvzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const line of types) {
    if (line[0] !== '-' && line[0] !== 'd') {
      throw new ProfileError('Archive contains a link or special file; refusing to import.', 1);
    }
  }
  return [...tops][0];
}

function importProfile(root: string, file: string, name: string | undefined): void {
  const top = checkArchive(file);
  const target = profileDirOf(root, name ?? top);
  if (existsSync(target)) throw new ProfileError(`Profile "${basenameOf(target)}" already exists.`, 1);
  withTempDir(root, 'import', (tmp) => {
    execFileSync('tar', ['-xzf', resolve(file), '-C', tmp]);
    const extracted = join(tmp, top);
    for (const entry of NEVER_COPIED) rmSync(join(extracted, entry), { recursive: true, force: true });
    renameSync(extracted, target);
  });
  console.log(chalk.green(`Imported profile "${basenameOf(target)}": ${target}`));
}

function basenameOf(path: string): string {
  return path.split(sep).pop() ?? path;
}

function deleteProfile(root: string, name: string): void {
  const dir = requireExisting(root, name);
  rmSync(dir, { recursive: true, force: true });
  if (activeProfileName(root) === name) rmSync(join(root, ACTIVE_FILE), { force: true });
  console.log(chalk.green(`Deleted profile "${name}".`));
}

function renameProfile(root: string, from: string, to: string): void {
  const dir = requireExisting(root, from);
  requireName(to);
  const target = profileDirOf(root, to);
  if (existsSync(target)) throw new ProfileError(`Profile "${to}" already exists.`, 1);
  renameSync(dir, target);
  if (activeProfileName(root) === from) writeActive(root, to);
  console.log(chalk.green(`Renamed profile "${from}" to "${to}".`));
}

function useProfile(root: string, name: string): void {
  requireExisting(root, name);
  mkdirSync(root, { recursive: true });
  writeActive(root, name);
  console.log(chalk.green(`Sticky profile: "${name}" (used by omc launch unless --profile is given).`));
}

function showProfile(root: string, name: string, asJson: boolean): void {
  const dir = requireExisting(root, name);
  const active = activeProfileName(root) === name;
  if (asJson) {
    console.log(JSON.stringify({ name, directory: dir, active }, null, 2));
    return;
  }
  console.log(`Profile:   ${name}`);
  console.log(`Directory: ${dir}`);
  console.log(`Sticky:    ${active ? 'yes' : 'no'}`);
  console.log(
    'Note: the Claude Console login without an API key is stored outside the config directory,' +
      ' so profiles do not separate it. Profiles isolate configuration, memory, skills and sessions; they are not a sandbox.',
  );
}

/** Runs a profile subcommand and maps ProfileError to its exit code. */
function run(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (err instanceof ProfileError) {
      console.error(chalk.red(err.message));
      process.exitCode = err.exitCode;
      return;
    }
    throw err;
  }
}

export function profileCommand(deps: ProfileCommandDeps = {}): Command {
  const runSetup = deps.runSetup ?? defaultRunSetup;
  const command = new Command('profile');
  command.description('Isolated Claude Code configuration profiles (CLAUDE_CONFIG_DIR)').exitOverride();

  command
    .command('create <name>')
    .description('Create a profile; without --clone it runs omc setup inside it')
    .option('--clone <source>', 'Copy the default set of files from an existing profile')
    .option('--clone-all', 'With --clone: copy everything except credentials, projects, history and sessions')
    .option('--no-plugins', 'Do not copy plugins/')
    .option('--alias', 'Write ~/.local/bin/<name> that launches omc with this profile')
    .action((name: string, options: { clone?: string; cloneAll?: boolean; plugins: boolean; alias?: boolean }) => {
      run(() => createProfile(profilesRoot(), name, options, runSetup));
    });

  command
    .command('list')
    .description('List profiles; the sticky one is marked')
    .action(() => {
      const root = profilesRoot();
      const active = activeProfileName(root);
      for (const name of listProfiles(root)) {
        console.log(`${name === active ? '*' : ' '} ${name}`);
      }
    });

  command
    .command('show <name>')
    .description('Show a profile directory and what profiles do not separate')
    .option('--json', 'Print JSON')
    .action((name: string, options: { json?: boolean }) => {
      run(() => showProfile(profilesRoot(), name, !!options.json));
    });

  command
    .command('use <name>')
    .description('Make a profile sticky for omc launch')
    .action((name: string) => {
      run(() => useProfile(profilesRoot(), name));
    });

  command
    .command('rename <from> <to>')
    .description('Rename a profile directory')
    .action((from: string, to: string) => {
      run(() => renameProfile(profilesRoot(), from, to));
    });

  command
    .command('delete <name>')
    .description('Delete a profile directory (requires --yes)')
    .option('--yes', 'Confirm deletion')
    .action((name: string, options: { yes?: boolean }) => {
      if (!options.yes) {
        console.error(chalk.red(`Refusing to delete "${name}" without --yes. Nothing was removed.`));
        process.exitCode = 1;
        return;
      }
      run(() => deleteProfile(profilesRoot(), name));
    });

  command
    .command('export <name> <file>')
    .description('Export a profile to a .tgz archive without credentials')
    .action((name: string, file: string) => {
      run(() => exportProfile(profilesRoot(), name, file));
    });

  command
    .command('import <file>')
    .description('Import a profile archive written by export')
    .option('--name <name>', 'Name for the imported profile')
    .action((file: string, options: { name?: string }) => {
      run(() => importProfile(profilesRoot(), file, options.name));
    });

  return command;
}
