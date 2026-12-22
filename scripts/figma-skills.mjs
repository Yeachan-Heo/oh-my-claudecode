#!/usr/bin/env node
/* global console */
// Fetches Figma's skill modules from one pinned revision into a data directory.
// The modules are third-party materials under the Figma Developer Terms, so they are
// never stored in this repository: only their names, paths and hashes are.
//
// Usage:
//   node scripts/figma-skills.mjs fetch --accept-figma-terms [--dest <dir>] [--lock <file>]
//   node scripts/figma-skills.mjs status [--dest <dir>] [--lock <file>]
//   node scripts/figma-skills.mjs path <module> [--dest <dir>] [--lock <file>]
// --dest defaults to $CLAUDE_PLUGIN_DATA/figma-skills, or <config dir>/plugins/data/oh-my-claudecode-omc/figma-skills,
// where the config dir is CLAUDE_CONFIG_DIR or ~/.claude.
//   node scripts/figma-skills.mjs lock --from <checkout> --repo <url> --revision <sha> --skills <a,b> [--out <file>]
// Exit 0 = done; 1 = failure (hash mismatch, not fetched, unknown module); 2 = usage or missing terms consent.
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

hardenWindowsExeSearch();

const TERMS_URL = 'https://www.figma.com/legal/developer-terms/';
const DEFAULT_LOCK = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'figma', 'figma-skills.lock.json');
const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const FILE_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

class UsageError extends Error {}

function parseArgs(argv, flags, values) {
  const positional = [];
  const options = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) {
      options.set(name, true);
    } else if (values.includes(name)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new UsageError(`--${name} needs a value`);
      options.set(name, argv[i + 1]);
      i += 1;
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  return { positional, options };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateLock(lock) {
  if (!lock || typeof lock !== 'object') throw new Error('lock must be an object');
  if (typeof lock.repository !== 'string' || lock.repository.length === 0 || lock.repository.startsWith('-')) {
    throw new Error('lock.repository must be a repository URL or path');
  }
  if (typeof lock.revision !== 'string' || !SHA_RE.test(lock.revision)) throw new Error('lock.revision must be a full commit SHA');
  if (!Array.isArray(lock.skills) || lock.skills.length === 0) throw new Error('lock.skills must be a non-empty array');
  if (new Set(lock.skills).size !== lock.skills.length) throw new Error('lock.skills must be unique');
  for (const skill of lock.skills) {
    if (typeof skill !== 'string' || !SKILL_NAME_RE.test(skill)) throw new Error(`invalid skill name in lock: ${skill}`);
  }
  if (!Array.isArray(lock.files)) throw new Error('lock.files must be an array');
  const seen = new Set();
  const covered = new Set();
  for (const file of lock.files) {
    const parts = typeof file?.path === 'string' ? file.path.split('/') : [];
    const skill = parts[0];
    if (!lock.skills.includes(skill) || !FILE_RE.test(file.path) || parts.some((part) => part === '.' || part === '..')) {
      throw new Error(`invalid file path in lock: ${file?.path}`);
    }
    if (seen.has(file.path)) throw new Error(`duplicate file path in lock: ${file.path}`);
    if (typeof file.sha256 !== 'string' || !DIGEST_RE.test(file.sha256)) throw new Error(`invalid sha256 for ${file.path}`);
    seen.add(file.path);
    covered.add(skill);
  }
  for (const skill of lock.skills) {
    if (!covered.has(skill)) throw new Error(`skill ${skill} has no files in lock`);
  }
  return lock;
}

function readLock(file) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read lock ${file}: ${error.message}`);
  }
  return validateLock(lock);
}

// `git rev-parse --local-env-vars` (git 2.47), less GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, which are transport settings, plus GIT_NAMESPACE.
const REPOSITORY_ENV = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]);

function gitBytes(cwd, args) {
  const env = { ...process.env };
  // Repository-pointing variables go: a git hook exports GIT_DIR and GIT_OBJECT_DIRECTORY, and either would point git at another repository.
  // Transport settings stay (GIT_SSL_*, GIT_SSH*, GIT_CONFIG_*, GIT_EXEC_PATH): the fetch needs them to reach the upstream.
  for (const key of Object.keys(env)) {
    if (REPOSITORY_ENV.has(key)) delete env[key];
  }
  try {
    return execFileSync('git', args, {
      cwd,
      env,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String(error.stderr ?? '').trim() || error.message;
    throw new Error(`git ${args[0]} failed: ${detail}`);
  }
}

// Reads every locked file from the fetched commit and checks its hash before anything is written.
function fetchVerified(lock) {
  const work = mkdtempSync(join(tmpdir(), 'figma-skills-'));
  try {
    gitBytes(work, ['init', '-q']);
    gitBytes(work, ['fetch', '--depth', '1', '--no-tags', '--quiet', lock.repository, lock.revision]);
    const head = gitBytes(work, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).toString('utf8').trim();
    if (head !== lock.revision) throw new Error(`fetched ${head}, expected ${lock.revision}`);
    const contents = new Map();
    for (const file of lock.files) {
      const bytes = gitBytes(work, ['cat-file', 'blob', `${head}:skills/${file.path}`]);
      if (sha256(bytes) !== file.sha256) throw new Error(`sha256 mismatch: ${file.path}`);
      contents.set(file.path, bytes);
    }
    return contents;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Stages the verified files next to the target, then renames them into place.
function install(dest, lock, contents) {
  const target = join(dest, lock.revision);
  mkdirSync(dest, { recursive: true });
  const staging = mkdtempSync(join(dest, `.${lock.revision}-`));
  try {
    for (const [path, bytes] of contents) {
      const file = join(staging, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

// Returns the absolute path of an installed file, or throws when it is missing or its hash differs.
function installedFile(dest, lock, path) {
  const file = resolve(dest, lock.revision, path);
  const bytes = readFileSync(file);
  const expected = lock.files.find((entry) => entry.path === path);
  if (!expected) throw new Error(`${path} is not in the lock`);
  if (sha256(bytes) !== expected.sha256) throw new Error(`sha256 mismatch: ${path}`);
  return file;
}

function isFetched(dest, lock) {
  try {
    for (const file of lock.files) installedFile(dest, lock, file.path);
    return true;
  } catch {
    return false;
  }
}

function listFiles(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(join(dir, entry.name), rel);
    if (entry.isFile()) return [rel];
    throw new Error(`unsupported entry (not a regular file or directory): ${rel}`);
  });
}

function writeLock(options) {
  const from = options.get('from');
  const repository = options.get('repo');
  const revision = options.get('revision');
  const skillsOption = options.get('skills');
  if (!from || !repository || !revision || !skillsOption) throw new UsageError('lock needs --from, --repo, --revision and --skills');
  if (!SHA_RE.test(revision)) throw new UsageError('--revision must be a full commit SHA');
  const skills = skillsOption.split(',').map((skill) => skill.trim());
  const root = resolve(from, 'skills');
  const files = [];
  for (const skill of skills) {
    if (!SKILL_NAME_RE.test(skill)) throw new UsageError(`invalid skill name: ${skill}`);
    const dir = join(root, skill);
    let stats;
    try {
      stats = lstatSync(dir);
    } catch {
      throw new Error(`no skill directory ${skill} under ${root}`);
    }
    if (!stats.isDirectory()) throw new Error(`${skill} is not a directory`);
    for (const rel of listFiles(dir)) {
      files.push({ path: `${skill}/${rel}`, sha256: sha256(readFileSync(join(dir, rel))) });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lock = validateLock({ repository, revision, skills: [...skills].sort(), files });
  const out = options.get('out') ?? DEFAULT_LOCK;
  writeFileSync(out, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`wrote ${out}: ${lock.skills.length} modules, ${lock.files.length} files`);
  return 0;
}

// --dest wins. Otherwise the modules go to figma-skills under the plugin data directory, so the skill text never has to
// expand a variable that the Bash tool does not receive.
function destDirectory(options) {
  if (options.has('dest')) {
    const dest = options.get('dest');
    if (!dest) throw new UsageError('--dest needs a directory');
    return resolve(dest);
  }
  const data = process.env.CLAUDE_PLUGIN_DATA ?? join(getClaudeConfigDir(), 'plugins', 'data', 'oh-my-claudecode-omc');
  if (!data) throw new UsageError('CLAUDE_PLUGIN_DATA is empty; pass --dest');
  return join(resolve(data), 'figma-skills');
}

function fetchCommand(options, lockFile) {
  if (options.get('accept-figma-terms') !== true) {
    console.error(`Figma Developer Terms apply to these materials: ${TERMS_URL}`);
    console.error('Ask the user to accept them, then re-run with --accept-figma-terms.');
    return 2;
  }
  const dest = destDirectory(options);
  const lock = readLock(lockFile);
  const contents = fetchVerified(lock);
  install(dest, lock, contents);
  console.log(`fetched ${lock.revision}`);
  console.log(`modules: ${lock.skills.join(' ')}`);
  return 0;
}

function statusCommand(options, lockFile) {
  const dest = destDirectory(options);
  const lock = readLock(lockFile);
  if (!isFetched(dest, lock)) {
    console.log('not fetched');
    return 0;
  }
  console.log(`fetched ${lock.revision}`);
  console.log(`modules: ${lock.skills.join(' ')}`);
  return 0;
}

function pathCommand(positional, options, lockFile) {
  const [module] = positional;
  if (!module) throw new UsageError('path needs <module>');
  const lock = readLock(lockFile);
  if (!lock.skills.includes(module)) {
    console.error(`figma-skills: unknown module ${module}`);
    return 1;
  }
  const resolvedDest = destDirectory(options);
  if (!isFetched(resolvedDest, lock)) {
    console.error('figma-skills: not fetched; run fetch after the user accepts the Figma terms');
    return 1;
  }
  console.log(installedFile(resolvedDest, lock, `${module}/SKILL.md`));
  return 0;
}

function main(argv) {
  const [command = '', ...rest] = argv;
  switch (command) {
    case 'fetch': {
      const { options } = parseArgs(rest, ['accept-figma-terms'], ['dest', 'lock']);
      return fetchCommand(options, options.get('lock') ?? DEFAULT_LOCK);
    }
    case 'status': {
      const { options } = parseArgs(rest, [], ['dest', 'lock']);
      return statusCommand(options, options.get('lock') ?? DEFAULT_LOCK);
    }
    case 'path': {
      const { positional, options } = parseArgs(rest, [], ['dest', 'lock']);
      return pathCommand(positional, options, options.get('lock') ?? DEFAULT_LOCK);
    }
    case 'lock': {
      const { options } = parseArgs(rest, [], ['from', 'repo', 'revision', 'skills', 'out']);
      return writeLock(options);
    }
    default:
      throw new UsageError('usage: figma-skills.mjs fetch|status|path|lock (see the header of this file)');
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`figma-skills: ${error.message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
