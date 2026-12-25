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
  lstatSync,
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
import { delimiter, join, resolve, sep } from 'path';

const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;
const ACTIVE_FILE = '.active';

// Never copied, cloned, exported or imported: credentials, account state,
// project history, sessions, pasted text, backups of account state and notification
// tokens. `.omc-launch*` is the runtime directory `omc launch` builds; it links to
// the credentials and projects.
const NEVER_COPIED = new Set([
  '.credentials.json',
  '.claude.json',
  'backups',
  '.omc',
  '.omc-config.json',
  'projects',
  'history.jsonl',
  'sessions',
  'session-env',
  'file-history',
  'paste-cache',
  'plans',
  'tasks',
  'image-cache',
  'usage-data',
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

// Alias names that would hide the commands `omc launch` itself runs.
const RESERVED_ALIAS_NAMES = new Set(['omc', 'claude', 'node', 'git']);

// Settings keys (env names, in particular) that hold secrets; export removes them. A name ends in one of
// these words (APIKEY, GHTOKEN, PGPASSWORD and clientSecret included; MONKEY matches KEY too, as on dev), or has TOKEN, SECRET or PASSWORD as a whole part (AWS_BEARER_TOKEN_BEDROCK).
// WEBHOOK(_URL), DSN, PAT and COOKIE count only as the last word after `_` or `-`, so COOKIE_JAR_PATH and WEBHOOK_TIMEOUT_MS do not match. MAX_OUTPUT_TOKENS does not match.
const SECRET_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH|HEADERS)$|(?:^|[_-])(?:WEBHOOK(?:_URL)?|DSN|PAT|COOKIE)$|(?:^|[_-])(?:TOKEN|SECRET|PASSWORD|PASSWD)(?:[_-]|$)/i;

// Temp files of OMC's atomic writes are `.<file>.tmp.<uuid>` (src/lib/atomic-write.ts, scripts/lib/atomic-write.mjs).
// `..credentials.json.tmp.<uuid>` and `.settings.json.tmp.<uuid>` hold the same secrets as their originals, and the
// prefixes checked in isNeverCopied do not match them because of the leading dot.
const ATOMIC_TEMP_PATTERN = /^\..+\.tmp\.[0-9a-f-]{36}$/i;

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

// Claude Code writes `.claude.json.backup*`, `.claude.json.corrupted.*` and `.claude.json.tmp*`
// beside `.claude.json`; they hold the same account state, so the prefix covers them too. The same goes
// for the copies and temp files of settings (`settings.json.bak`, `settings.json.tmp.*`) and of
// credentials (`.credentials.json.tmp.*`): they hold the settings and tokens of the original. The same goes for
// the copies of `.omc-config.json` (notification tokens and webhook URLs), e.g. `.omc-config.json.bak`.
function isNeverCopied(name: string): boolean {
  return (
    NEVER_COPIED.has(name) ||
    ATOMIC_TEMP_PATTERN.test(name) ||
    name.startsWith('.claude.json') ||
    name.startsWith('.omc-config.json') ||
    name.startsWith('.omc-launch') ||
    name.startsWith('.credentials.json') ||
    name.startsWith('settings.json.') ||
    name.startsWith('settings.local.json.')
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * Directory for `omc launch`: an explicit --profile wins, then a CLAUDE_CONFIG_DIR
 * set by the caller, then the sticky profile from `omc profile use`. Returns
 * undefined when none applies.
 */
export function resolveLaunchProfileDir(explicitName: string | undefined): string | undefined {
  const root = profilesRoot();
  if (explicitName !== undefined) return requireExisting(root, explicitName);
  if (process.env.CLAUDE_CONFIG_DIR?.trim()) return undefined;
  const file = join(root, ACTIVE_FILE);
  if (!existsSync(file)) return undefined;
  // A sticky file that names no existing profile is an error. Falling back to the default directory would
  // start Claude Code on another account and memory than the one the user chose.
  const active = readFileSync(file, 'utf8').trim();
  const dir = isProfileName(active) ? join(root, active) : undefined;
  if (dir === undefined || !existsSync(dir)) {
    throw new ProfileError(
      `Sticky profile "${active}" (${file}) does not exist. Choose one with: omc profile use <name>, or remove ${file} to use the default Claude config directory.`,
      1,
    );
  }
  return dir;
}

/**
 * Copies a file or directory tree. Symbolic links are skipped rather than
 * followed, so a link cannot pull credentials, projects or other data into the copy.
 */
function copyTree(src: string, dst: string): void {
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) {
    console.log(chalk.yellow(`Skipped symbolic link ${src}: clone and export do not follow links.`));
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(dst);
    for (const name of readdirSync(src)) copyTree(join(src, name), join(dst, name));
    return;
  }
  if (!stat.isFile()) throw new ProfileError(`Refusing to copy ${src}: not a regular file or directory.`, 1);
  copyFileSync(src, dst);
}

function cloneProfile(srcDir: string, dstDir: string, opts: { all: boolean; plugins: boolean }): void {
  mkdirSync(dstDir);
  for (const name of readdirSync(srcDir)) {
    if (isNeverCopied(name)) continue;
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

function aliasBinDir(): string {
  return join(homedir(), '.local', 'bin');
}

/** True when a file named `name` is on PATH, ignoring the alias path itself. */
function onPath(name: string, ignored: string): boolean {
  // On Windows cmd finds a command by any PATHEXT extension, so each one is a candidate as well.
  const suffixes =
    process.platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean)]
      : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (candidate === ignored) continue;
      try {
        if (statSync(candidate).isFile()) return true;
      } catch {
        // Not on this PATH entry, or a dangling link.
      }
    }
  }
  return false;
}

function assertAliasName(name: string): void {
  if (RESERVED_ALIAS_NAMES.has(name) || onPath(name, join(aliasBinDir(), aliasFileName(name)))) {
    throw new ProfileError(
      `Alias "${name}" would shadow an existing command; pick another profile name or omit --alias.`,
      1,
    );
  }
}

/** Windows runs an alias through cmd, so it is a .cmd file; elsewhere it is an executable shell script. */
function aliasFileName(name: string): string {
  return process.platform === 'win32' ? `${name}.cmd` : name;
}

function writeAlias(name: string): void {
  const binDir = aliasBinDir();
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, aliasFileName(name));
  const windows = process.platform === 'win32';
  const body = windows
    ? `@echo off\r\nomc launch --profile ${name} %*\r\n`
    : `#!/bin/sh\nexec omc launch --profile ${name} "$@"\n`;
  // 'wx' fails on any existing entry, including a dangling symlink, so nothing is written through it.
  try {
    writeFileSync(script, body, { mode: 0o755, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    console.log(chalk.yellow(`Alias ${script} already exists; left unchanged.`));
    return;
  }
  if (!windows) chmodSync(script, 0o755);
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
  if (opts.alias) assertAliasName(name);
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
  if (opts.alias) writeAlias(name);
}

function listProfiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isProfileName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// Shell expansions ($VAR, ${VAR}, $(...), `...`) are resolved when the hook runs, so their text is not a secret.
const SHELL_EXPANSION = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?!$-]|`[^`]*`/g;
// The value after `Authorization:` or `Bearer`, with an optional scheme word; group 2 is the value.
const AUTHORIZATION_VALUE = /\b(?:authorization\s*:\s*|bearer\s+)(?:(?:bearer|basic|token)\s+)?(["']?)((?:\$\([^)]*\)|`[^`]*`|[^"'\s;&|])*)/gi;
// `NAME=value` where NAME starts a word, so `--sort-key=name` and `--pat=*.ts` are not assignments. NAME may also follow a quote,
// `=` or `?`: `-e "API_KEY=x"`, `--env=API_TOKEN=x`, `bash -c "API_TOKEN=x ./y"`, `?token=x`.
const ASSIGNMENT = /(?:^|[\s;&|("'=?])([A-Za-z_][A-Za-z0-9_]*)=((?:\$\([^)]*\)|`[^`]*`|[^\s;&|])*)/g;

/** True when `value` has text outside shell expansions and quotes, so it is a literal credential. */
function hasLiteralText(value: string): boolean {
  const text = value.replace(SHELL_EXPANSION, '').replace(/["'\s]/g, '');
  // A redirect (`--with-token < file`) is not a credential, and neither is a bare number (`--max-token 100`).
  return text.length > 0 && !/^[<>]/.test(text);
}

// Each pattern captures a value as its last group. `X-API-Key: value` and `X-Auth-Token: value`:
// The header name starts after a space, a quote or `-H`, so `${NAME_TOKEN:-}`, `/run/secrets/token:` and `https://x-access-token:` are not headers.
const HEADER_VALUE = /(?<=^|[\s"']|-H)[\w-]*(?:api-?key|token|secret)\s*:\s*(["']?)((?:\$\([^)]*\)|`[^`]*`|[^"'\s;&|])*)/gi;
// `--token value`, `--token=value`, `--api-key value`, `--api_key=value`, `--accessToken=value`; `--sort-key` and `--token-file` do not match.
const FLAG_VALUE = /(?:^|\s)--[\w-]*?(?:token|secret|password|passwd|api[-_]?key)(?:=|\s+)(?!\d+(?=[\s;&|"']|$))(["']?)((?:\$\([^)]*\)|`[^`]*`|[^"'\s;&|])*)/gi;
// `curl -u user:password`, `curl -su user:password`, `curl -uuser:password` and `--user user:password`: the password follows
// the first colon. It is matched only inside a curl command (CURL_COMMAND), so `date -u` and `docker run --user` do not match.
const CURL_USER = /(?:^|\s)(?:-[a-z]*u|--user)(?:=|\s+)?(["']?)[^\s:"';&|]*:((?:\$\([^)]*\)|`[^`]*`|[^"'\s;&|])*)/gi;
// A curl command: from `curl` up to the next shell separator.
const CURL_COMMAND = /\bcurl\b[^;&|\n]*/gi;
// `https://user:password@host`.
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@'"]*:((?:\$\([^)]*\)|[^\s\/@'"])*)@/gi;
// A Slack or Discord webhook URL: the part after the fixed prefix is the secret.
const WEBHOOK_URL = /https?:\/\/(?:hooks\.slack\.com\/services\/|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\/)((?:\$\([^)]*\)|[^\s"'])*)/gi;
const SECRET_VALUE_PATTERNS = [AUTHORIZATION_VALUE, HEADER_VALUE, FLAG_VALUE, URL_PASSWORD, WEBHOOK_URL];

/**
 * True for a hook command that carries a literal credential: an Authorization or Bearer value, a secret header, flag,
 * password or webhook URL, or an assignment to a variable whose name matches SECRET_KEY_PATTERN. A value that comes
 * only from a shell expansion is not a credential.
 */
function hasSecretInCommand(command: string): boolean {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    for (const match of command.matchAll(pattern)) {
      if (hasLiteralText(match[match.length - 1])) return true;
    }
  }
  for (const curl of command.matchAll(CURL_COMMAND)) {
    for (const match of curl[0].matchAll(CURL_USER)) {
      if (hasLiteralText(match[match.length - 1])) return true;
    }
  }
  for (const match of command.matchAll(ASSIGNMENT)) {
    if (SECRET_KEY_PATTERN.test(match[1]) && hasLiteralText(match[2])) return true;
  }
  return false;
}

/** True for a hook whose command, URL or header values carry a literal credential. */
function hookHasSecret(hook: Record<string, unknown>): boolean {
  if (typeof hook.command === 'string' && hasSecretInCommand(hook.command)) return true;
  if (typeof hook.url === 'string' && hasSecretInCommand(hook.url)) return true;
  return (
    isJsonObject(hook.headers) &&
    Object.entries(hook.headers).some(
      ([name, value]) => typeof value === 'string' && hasSecretInCommand(`${name}: ${value}`),
    )
  );
}

/**
 * Drops the hook entries whose command carries a literal credential and adds one line per removed hook to `removed`,
 * without the command text. Only the whole entry can be removed safely: the command is not parsed to find the secret part.
 */
function redactHookCommands(settings: Record<string, unknown>, removed: string[]): void {
  const hooks = settings.hooks;
  if (!isJsonObject(hooks)) return;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isJsonObject(group) || !Array.isArray(group.hooks)) continue;
      group.hooks = group.hooks.filter((hook: unknown) => {
        if (!isJsonObject(hook) || !hookHasSecret(hook)) return true;
        const matcher = typeof group.matcher === 'string' ? ` matcher ${group.matcher}` : '';
        removed.push(`hook ${event}${matcher}`);
        return false;
      });
    }
  }
}

/**
 * Removes secret env values, apiKeyHelper and hooks that carry a literal credential from a staged settings file. A file
 * that is not a JSON object cannot be checked, so it is left out of the archive. Returns one line per removal, without values.
 */
function redactSettings(file: string): string[] {
  if (!existsSync(file)) return [];
  const settings = readSettingsObject(file);
  if (!settings) {
    rmSync(file, { force: true });
    return ['file is not a JSON object; left out'];
  }
  const removed: string[] = [];
  if ('apiKeyHelper' in settings) {
    delete settings.apiKeyHelper;
    removed.push('apiKeyHelper');
  }
  redactHookCommands(settings, removed);
  const env = settings.env;
  if (isJsonObject(env)) {
    for (const key of Object.keys(env)) {
      if (SECRET_KEY_PATTERN.test(key) || hasCredentials(key, env[key])) {
        delete env[key];
        removed.push(`env ${key}`);
      }
    }
  }
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return removed;
}

/**
 * True for an env value that carries credentials: a URL with a password, or a value of a *_PROXY key that contains `@`.
 * `user:pass@proxy:8080` has no scheme for URL to parse, and `http://user:pa#ss@proxy:8080` makes URL throw.
 */
function hasCredentials(key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (/_PROXY$/i.test(key) && value.includes('@')) return true;
  try {
    return new URL(value).password !== '';
  } catch {
    return false;
  }
}

function readSettingsObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Windows: the System32 tar. A tar from Git for Windows reads a drive letter such as `C:` as a remote host. */
function tarBinary(): string {
  return process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

function exportProfile(root: string, name: string, file: string): void {
  const source = requireExisting(root, name);
  withTempDir(root, 'export', (tmp) => {
    cloneProfile(source, join(tmp, name), { all: true, plugins: true });
    for (const settings of ['settings.json', 'settings.local.json']) {
      for (const item of redactSettings(join(tmp, name, settings))) {
        console.log(chalk.yellow(`Removed from ${settings}: ${item}`));
      }
    }
    execFileSync(tarBinary(), ['-czf', resolve(file), '-C', tmp, name]);
  });
  console.log(chalk.green(`Exported "${name}" without credentials or secret settings to ${resolve(file)}`));
}

/**
 * Refuses an entry name that could leave the profile. The rule is the same on every system:
 * a Windows tar reads a backslash as a separator, so a real backslash is refused; a leading slash,
 * a drive letter (C:) or a `..` segment is refused as well.
 *
 * `tar -t` does not print names as they are. GNU tar (and bsdtar, depending on the locale) writes
 * a real backslash as `\\` and every byte outside printable ASCII as an octal `\ooo`, so `\305\202`
 * is the Polish letter Ł. Such an escape is read as one neutral character: tar never escapes `/`, `.`
 * or `:`, so no escape can form a separator or a `..` segment. A listing without escapes prints `\123`
 * as it is, and that is a separator on Windows, so the name is also checked with every backslash
 * read as a separator.
 */
function checkArchiveEntry(entry: string): void {
  const decoded = entry.replace(/\\\\|\\[0-7]{3}/g, (match) => (match === '\\\\' ? '\\' : '_'));
  if (decoded.includes('\\')) {
    throw new ProfileError(`Archive entry uses a backslash, which is refused on every system: ${entry}`, 1);
  }
  const asSeparators = entry.replace(/\\/g, '/');
  for (const view of [decoded, asSeparators]) {
    if (view.startsWith('/') || view.split('/').some((part) => part === '..' || /^[A-Za-z]:/.test(part))) {
      throw new ProfileError(`Archive entry escapes the profile: ${entry}`, 1);
    }
  }
}

// Archive listings are read whole. A listing over this size is refused with a message, never cut short.
const ARCHIVE_LISTING_MAX_BYTES = 64 * 1024 * 1024;

function listArchive(archive: string, flags: '-tzf' | '-tvzf'): string[] {
  try {
    return execFileSync(tarBinary(), [flags, archive], { encoding: 'utf8', maxBuffer: ARCHIVE_LISTING_MAX_BYTES })
      .split('\n')
      .filter(Boolean);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOBUFS') {
      const mib = ARCHIVE_LISTING_MAX_BYTES / (1024 * 1024);
      throw new ProfileError(`Archive listing is larger than ${mib} MiB; refusing to import ${archive}.`, 1);
    }
    throw err;
  }
}

/** Rejects archives with absolute or parent paths, or with links and devices, before extraction. */
function checkArchive(archive: string): string {
  const names = listArchive(archive, '-tzf');
  const tops = new Set<string>();
  for (const entry of names) {
    checkArchiveEntry(entry);
    tops.add(entry.split('/')[0]);
  }
  if (tops.size !== 1) throw new ProfileError('Archive must contain exactly one top-level profile directory.', 1);
  // The verbose listing has one line per name, in the same order. An entry line ends with its name; a hard link adds " link to <target>" after it,
  // and its target is never checked, so it is refused.
  const types = listArchive(archive, '-tvzf');
  if (types.length !== names.length) throw new ProfileError('Archive listing does not match its entries; refusing to import.', 1);
  const linkTo = ' link to ';
  const occurrences = (text: string) => text.split(linkTo).length - 1;
  for (let i = 0; i < types.length; i++) {
    // Some tar builds do not mark a hard link with the h type, so the text decides too. A regular file may hold " link to " in its name: the text
    // counts only when the name holds it as many times.
    const line = types[i];
    const plain = (line[0] === '-' || line[0] === 'd') && line.endsWith(names[i]) && occurrences(line) === occurrences(names[i]);
    if (!plain) {
      throw new ProfileError('Archive contains a link or special file; refusing to import.', 1);
    }
  }
  return [...tops][0];
}

function importProfile(root: string, file: string, name: string | undefined): void {
  const archive = resolve(file);
  const top = checkArchive(archive);
  const target = profileDirOf(root, name ?? top);
  if (existsSync(target)) throw new ProfileError(`Profile "${basenameOf(target)}" already exists.`, 1);
  withTempDir(root, 'import', (tmp) => {
    execFileSync(tarBinary(), ['-xzf', archive, '-C', tmp]);
    const extracted = join(tmp, top);
    for (const entry of readdirSync(extracted)) {
      if (isNeverCopied(entry)) rmSync(join(extracted, entry), { recursive: true, force: true });
    }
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
  console.log(
    'Note: paths written at setup time (for example the statusLine command) are absolute and still point at the old' +
      ' directory after clone, rename or import.',
  );
}

/**
 * Runs a profile subcommand. ProfileError sets its exit code; any other failure
 * (missing tar, unreadable or dangling files) prints a message and exits 1.
 */
function run(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (err instanceof ProfileError) {
      console.error(chalk.red(err.message));
      process.exitCode = err.exitCode;
      return;
    }
    console.error(chalk.red(`omc profile: ${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
  }
}

export function profileCommand(deps: ProfileCommandDeps = {}): Command {
  const runSetup = deps.runSetup ?? defaultRunSetup;
  const command = new Command('profile');
  command
    .description('Isolated Claude Code configuration profiles (CLAUDE_CONFIG_DIR)')
    .addHelpText(
      'after',
      `
Profiles are config directories under $XDG_CONFIG_HOME/claude-omc/profiles (default ~/.config/claude-omc/profiles).
OMC_PROFILES_DIR sets another root.
  omc profile use <name>            Make a profile sticky: omc launch uses it until changed
  omc launch --profile <name>       Use a profile for one launch (-P <name> also works)
Without a sticky profile or --profile, omc launch uses the default Claude config directory.`,
    )
    .exitOverride();

  command
    .command('create <name>')
    .description('Create a profile; without --clone it runs omc setup inside it')
    .option('--clone <source>', 'Copy the default set of files from an existing profile')
    .option(
      '--clone-all',
      'With --clone: copy everything except the data that export leaves out (credentials, account state, projects, history, sessions, backups, pasted text, plans, tasks, caches and notification settings)',
    )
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
    .description(
      'Export a profile to a .tgz archive without credentials, account state, projects, history, sessions, backups, settings copies or notification settings. ' +
        'Settings lose apiKeyHelper, the env values whose names end in KEY, CREDENTIAL(S), AUTH, HEADERS, WEBHOOK(_URL), DSN, PAT or COOKIE or have TOKEN, SECRET or PASSWORD as a name part, and env URLs with a password. ' +
        'A hook entry is removed as a whole only when its command, url or headers hold a literal secret: an Authorization or Bearer value, a --token or --api-key value, an X-API-Key style header, curl -u password, a password in a URL or a Slack or Discord webhook URL. Shell expansions such as $VAR are not secrets. Each removed hook or key is printed without its value',
    )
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
