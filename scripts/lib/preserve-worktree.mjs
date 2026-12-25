/**
 * Snapshots of a work tree that a destructive command is about to change.
 *
 * A snapshot is a directory <git common dir>/omc-preserve/<stamp>-<random>/. It lies outside every work tree, so clean, reset,
 * checkout and the removal of a work tree do not reach it. A git snapshot holds the tracked changes as a stash commit kept by
 * refs/omc/preserve/<name> (the stash list is not touched), diff.patch, and copies of the untracked and ignored files that would
 * be removed under untracked/. A directory that is not a work tree of its own is copied whole under plain/. Nothing is removed,
 * reset or checked out here: a snapshot only adds files and refs.
 *
 * snapshotComplete is true only when every step succeeded, no file was over the byte limit and the time budget held. The
 * reasons are listed in incompleteReasons.
 */

import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';

const SNAPSHOT_ROOT = 'omc-preserve';
const REF_PREFIX = 'refs/omc/preserve/';
const DEFAULT_BUDGET_MS = 15000;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const PRUNE_BUDGET_MS = 1000;
const DEFAULT_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{8}$/;
// Commits made by the snapshot are internal: they name the snapshot, not a person.
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'omc-preserve',
  GIT_AUTHOR_EMAIL: 'omc-preserve@localhost',
  GIT_COMMITTER_NAME: 'omc-preserve',
  GIT_COMMITTER_EMAIL: 'omc-preserve@localhost',
};

function runGit(cwd, args, env) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'buffer',
    timeout: BOUNDED_GIT_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed in ${cwd}`);
  }
  return result.stdout;
}

function tryGit(cwd, args) {
  try {
    return runGit(cwd, args);
  } catch {
    return null;
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function commonDirOfRepository(home) {
  const out = tryGit(home, ['rev-parse', '--git-common-dir']);
  return out === null ? null : resolve(home, out.toString('utf8').trim());
}

function topLevelOf(dir) {
  const out = tryGit(dir, ['rev-parse', '--show-toplevel']);
  return out === null ? null : out.toString('utf8').trim();
}

function snapshotName(now = Date.now()) {
  return `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
}

function snapshotTime(name) {
  const match = STAMP.exec(name);
  if (!match) return null;
  const [y, mo, d, h, mi, s, ms] = match.slice(1).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

function snapshotRoot(commonDir) {
  return join(commonDir, SNAPSHOT_ROOT);
}

function makeSnapshotDir(commonDir) {
  const name = snapshotName();
  const path = join(snapshotRoot(commonDir), name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return { name, path };
}

/** Removes snapshots older than maxAgeDays with their refs. Only directories named by a snapshot stamp are touched. */
export function prunePreserved(commonDir, maxAgeDays = DEFAULT_MAX_AGE_DAYS) {
  const root = snapshotRoot(commonDir);
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const deadline = Date.now() + PRUNE_BUDGET_MS;
  const cutoff = Date.now() - maxAgeDays * DAY_MS;
  for (const name of names) {
    if (Date.now() > deadline) break;
    const time = snapshotTime(name);
    if (time === null || time > cutoff) continue;
    tryGit(commonDir, ['update-ref', '-d', `${REF_PREFIX}${name}`]);
    try {
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      // A snapshot that cannot be removed stays; it is retried on the next call.
    }
  }
}

function newestManifest(commonDir) {
  let names;
  try {
    names = readdirSync(snapshotRoot(commonDir)).filter((name) => STAMP.test(name)).sort().reverse();
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const manifest = JSON.parse(readFileSync(join(snapshotRoot(commonDir), name, 'manifest.json'), 'utf8'));
      return { name, manifest };
    } catch {
      // A snapshot without a readable manifest is incomplete: the next one is the newest.
    }
  }
  return null;
}

function outcome({ dirty, path = null, stashRef = null, reasons = [], deduplicated = false }) {
  const incompleteReasons = [...new Set(reasons)];
  return {
    dirty,
    path,
    stashRef,
    snapshotComplete: incompleteReasons.length === 0,
    incompleteReasons,
    deduplicated,
  };
}

function makeContext({ budgetMs, maxBytes }) {
  const deadline = Date.now() + budgetMs;
  const ctx = {
    maxBytes,
    bytes: 0,
    reasons: new Set(),
    overBudget: () => Date.now() > deadline,
  };
  return ctx;
}

// Walks a path (a file, a symbolic link or a directory; '' is the root) into entries. Paths are posix-style, relative to the root.
function walkInto(root, rel, out, ctx) {
  const abs = rel === '' ? root : join(root, ...rel.split('/'));
  let stat;
  try {
    stat = lstatSync(abs);
  } catch {
    ctx.reasons.add('unreadable');
    out.push({ path: rel, type: 'other', reason: 'unreadable' });
    return;
  }
  if (stat.isDirectory()) {
    if (ctx.overBudget()) {
      ctx.reasons.add('budget');
      return;
    }
    let children;
    try {
      children = readdirSync(abs);
    } catch {
      ctx.reasons.add('unreadable');
      out.push({ path: rel, type: 'other', reason: 'unreadable' });
      return;
    }
    for (const child of children) walkInto(root, rel === '' ? child : `${rel}/${child}`, out, ctx);
    return;
  }
  if (stat.isSymbolicLink()) {
    out.push({ path: rel, type: 'symlink', abs, target: readlinkSync(abs), mtimeMs: stat.mtimeMs });
    return;
  }
  if (stat.isFile()) {
    out.push({ path: rel, type: 'file', abs, size: stat.size, mtimeMs: stat.mtimeMs });
    return;
  }
  ctx.reasons.add('not-regular');
  out.push({ path: rel, type: 'other', reason: 'not-regular' });
}

// Entries for the paths, with the content hash of every file and link that fits in the byte limit. A file over the limit is not copied.
function inventory(root, rels, ctx) {
  const entries = [];
  for (const rel of rels) walkInto(root, rel, entries, ctx);
  for (const entry of entries) {
    if (entry.type === 'symlink') {
      entry.sha256 = sha256(entry.target);
      entry.copyable = true;
    } else if (entry.type === 'file') {
      if (ctx.overBudget()) {
        ctx.reasons.add('budget');
        entry.reason = 'budget';
      } else if (ctx.bytes + entry.size > ctx.maxBytes) {
        ctx.reasons.add('max-bytes');
        entry.reason = 'max-bytes';
      } else {
        entry.sha256 = sha256(readFileSync(entry.abs));
        entry.copyable = true;
        ctx.bytes += entry.size;
      }
    }
  }
  return entries;
}

function copyEntries(entries, srcRoot, destRoot, ctx) {
  for (const entry of entries) {
    if (!entry.copyable) continue;
    if (ctx.overBudget()) {
      ctx.reasons.add('budget');
      return;
    }
    const dest = join(destRoot, ...entry.path.split('/'));
    try {
      mkdirSync(dirname(dest), { recursive: true });
      if (entry.type === 'symlink') symlinkSync(entry.target, dest);
      else copyFileSync(join(srcRoot, ...entry.path.split('/')), dest);
      entry.copied = true;
    } catch {
      ctx.reasons.add('copy-failed');
    }
  }
}

function manifestEntries(entries) {
  return entries.map(({ path, type, size, sha256: hash, copied, reason }) => ({
    path,
    type,
    ...(size === undefined ? {} : { size }),
    ...(hash === undefined ? {} : { sha256: hash }),
    copied: copied === true,
    ...(reason === undefined ? {} : { reason }),
  }));
}

const C_ESCAPES = { a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '"': 0x22, '\\': 0x5c };

// git quotes a path with control characters, quotes, backslashes or non-ASCII bytes as a C string: "a\"b", "nl\nname", "\303\251".
// The text is latin1 (one character per byte), so the escapes give back the exact bytes of the name. A name that is not valid
// UTF-8 throws instead of being decoded to another name, so the snapshot fails closed.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function unquoteGitPath(text) {
  const raw = Buffer.from(text, 'latin1');
  if (raw[0] !== 0x22) return strictUtf8.decode(raw);
  const bytes = [];
  let i = 1;
  for (; i < raw.length && raw[i] !== 0x22; i += 1) {
    if (raw[i] !== 0x5c) {
      bytes.push(raw[i]);
      continue;
    }
    const next = raw[i + 1];
    if (next >= 0x30 && next <= 0x37) {
      const digits = raw.toString('latin1', i + 1, i + 4);
      if (!/^[0-3][0-7]{2}$/.test(digits)) throw new Error('malformed octal escape in quoted git clean path');
      bytes.push(parseInt(digits, 8));
      i += 3;
    } else {
      const escaped = C_ESCAPES[String.fromCharCode(next)];
      if (escaped === undefined) throw new Error('unknown escape in quoted git clean path');
      bytes.push(escaped);
      i += 1;
    }
  }
  if (i !== raw.length - 1) throw new Error('quoted git clean path does not end at its closing quote');
  return strictUtf8.decode(Uint8Array.from(bytes));
}

// Lists of paths the clean would remove, as git clean -n prints them, without the paths under .omc (the OMC state of the work tree).
// The clean runs in dir, so git names its paths relative to dir: the prefix of dir (its path in the work tree) makes them paths of the tree.
// The listing reads the clean's arguments one by one, as git's parse-options does: --end-of-options by its exact name, the other long
// options by unambiguous prefix, --no- negation included. Only d, x, X, the exclude patterns, the pathspecs and the force count reach the listing; q, n, i,
// --quiet, --dry-run, --interactive and their --no- forms are dropped, and --dry-run comes first, so no argument can turn the listing
// into a removal. Two or more forces go in as -ff: git then removes nested repositories too. An unknown or ambiguous option, or a
// value-taking option without its value, throws: the snapshot is then incomplete.
const CLEAN_LONG_OPTIONS = [
  'quiet', 'dry-run', 'force', 'interactive', 'exclude',
  'no-quiet', 'no-dry-run', 'no-force', 'no-interactive',
];
const DROPPED_CLEAN_SHORTS = new Set(['n', 'i', 'q']);

// Resolves a long option (with its leading --) to the git clean option it names: --end-of-options by its exact name, the others by
// unambiguous prefix. end-of-options is not in CLEAN_LONG_OPTIONS, so no prefix such as --e resolves to it.
function cleanLongOption(name) {
  if (name === '--end-of-options') return 'end-of-options';
  const matches = CLEAN_LONG_OPTIONS.filter((option) => option.startsWith(name.slice(2)));
  if (matches.length !== 1) throw new Error(`${matches.length === 0 ? 'unknown' : 'ambiguous'} git clean option ${name}`);
  return matches[0];
}

function listingCleanArgs(cleanArgs) {
  let forces = 0;
  const flags = new Set();
  const excludes = [];
  const operands = [];
  for (let i = 0; i < cleanArgs.length; i += 1) {
    const arg = cleanArgs[i];
    if (arg === '--') {
      operands.push(...cleanArgs.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const option = cleanLongOption(eq < 0 ? arg : arg.slice(0, eq));
      if (option === 'end-of-options') {
        operands.push(...cleanArgs.slice(i + 1));
        break;
      }
      if (option === 'exclude') {
        const value = eq < 0 ? cleanArgs[++i] : arg.slice(eq + 1);
        if (value === undefined) throw new Error('git clean --exclude without a pattern');
        excludes.push(value);
      } else if (option === 'force') {
        forces += 1;
      } else if (option === 'no-force') {
        forces = 0;
      }
    } else if (arg.length > 1 && arg.startsWith('-')) {
      for (let k = 1; k < arg.length; k += 1) {
        const c = arg[k];
        if (c === 'd' || c === 'x' || c === 'X') {
          flags.add(c);
        } else if (c === 'f') {
          forces += 1;
        } else if (c === 'e') {
          const value = k + 1 < arg.length ? arg.slice(k + 1) : cleanArgs[++i];
          if (value === undefined) throw new Error('git clean -e without a pattern');
          excludes.push(value);
          break;
        } else if (!DROPPED_CLEAN_SHORTS.has(c)) {
          throw new Error(`unknown git clean option -${c}`);
        }
      }
    } else {
      operands.push(arg);
    }
  }
  return [
    'clean',
    '--dry-run',
    ...(forces >= 2 ? ['-ff'] : []),
    ...(flags.size > 0 ? [`-${[...flags].join('')}`] : []),
    ...excludes.map((pattern) => `--exclude=${pattern}`),
    '--',
    ...operands,
  ];
}

function cleanPaths(dir, cleanArgs) {
  const out = runGit(dir, listingCleanArgs(cleanArgs)).toString('latin1');
  const prefix = runGit(dir, ['rev-parse', '--show-prefix']).toString('utf8').trim();
  const paths = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('Would remove ')) continue;
    // Normalized, so a path that goes up with .. (git names those from a subdirectory) reaches the .omc filter as the path it is.
    const path = posix.normalize(prefix + unquoteGitPath(line.slice('Would remove '.length).replace(/\/$/, '')).replace(/\/$/, ''));
    if (path === '.omc' || path.startsWith('.omc/')) continue;
    paths.push(path);
  }
  return paths;
}

function untrackedPaths(dir) {
  return runGit(dir, ['ls-files', '--others', '--exclude-standard', '-z'])
    .toString('utf8')
    .split('\0')
    .filter((path) => path !== '' && path !== '.omc' && !path.startsWith('.omc/'));
}

function preserveGit({ dir, cleanDir, commonDir, cleanArgs, targetUncertain, options }) {
  const ctx = makeContext(options);
  const status = runGit(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.', ':(exclude).omc']);
  const removable = cleanArgs ? cleanPaths(cleanDir, cleanArgs) : [];
  const listed = cleanArgs ? removable : untrackedPaths(dir);
  if (status.length === 0 && listed.length === 0) {
    return outcome({ dirty: false, reasons: targetUncertain ? ['target-unknown'] : [] });
  }
  if (targetUncertain) ctx.reasons.add('target-unknown');

  const head = tryGit(dir, ['rev-parse', '--verify', '-q', 'HEAD'])?.toString('utf8').trim() || null;
  const branch = tryGit(dir, ['symbolic-ref', '--short', '-q', 'HEAD'])?.toString('utf8').trim() || null;
  let diff = null;
  if (head === null) ctx.reasons.add('no-head');
  else diff = runGit(dir, ['diff', 'HEAD', '--binary']);
  const diffSha256 = diff === null ? null : sha256(diff);

  const entries = inventory(dir, listed, ctx);
  const dedupKey = sha256(
    JSON.stringify({
      head,
      targetUncertain: targetUncertain === true,
      status: status.toString('latin1'),
      diff: diffSha256,
      entries: entries.map((e) => [e.path, e.type, e.size ?? null, e.mtimeMs ?? null, e.sha256 ?? null]),
    }),
  );

  const existing = newestManifest(commonDir);
  if (existing && existing.manifest.dedupKey === dedupKey) {
    return outcome({
      dirty: true,
      path: join(snapshotRoot(commonDir), existing.name),
      stashRef: existing.manifest.stashRef ?? null,
      reasons: existing.manifest.incompleteReasons ?? [],
      deduplicated: true,
    });
  }

  const { name, path } = makeSnapshotDir(commonDir);
  if (diff !== null) writeFileSync(join(path, 'diff.patch'), diff);
  copyEntries(entries, dir, join(path, 'untracked'), ctx);

  let stashRef = null;
  if (head !== null && diff.length > 0) {
    if (ctx.overBudget()) {
      ctx.reasons.add('budget');
    } else {
      try {
        const id = runGit(dir, ['stash', 'create'], SNAPSHOT_IDENTITY).toString('utf8').trim();
        if (id === '') ctx.reasons.add('stash-empty');
        else {
          runGit(dir, ['update-ref', `${REF_PREFIX}${name}`, id]);
          stashRef = `${REF_PREFIX}${name}`;
        }
      } catch {
        ctx.reasons.add('stash-failed');
      }
    }
  }

  const reasons = [...ctx.reasons];
  writeFileSync(
    join(path, 'manifest.json'),
    `${JSON.stringify(
      {
        head,
        branch,
        worktree: dir,
        dedupKey,
        diffSha256,
        stashRef,
        untracked: manifestEntries(entries),
        snapshotComplete: reasons.length === 0,
        incompleteReasons: reasons,
        targetUncertain: targetUncertain === true,
      },
      null,
      2,
    )}\n`,
  );
  return outcome({ dirty: true, path, stashRef, reasons });
}

function preservePlain({ dir, commonDir, targetUncertain, options }) {
  const ctx = makeContext(options);
  if (targetUncertain) ctx.reasons.add('target-unknown');
  const entries = inventory(dir, [''], ctx);
  if (entries.length === 0) return outcome({ dirty: false, reasons: targetUncertain ? ['target-unknown'] : [] });

  const { path } = makeSnapshotDir(commonDir);
  copyEntries(entries, dir, join(path, 'plain'), ctx);
  const reasons = [...ctx.reasons];
  writeFileSync(
    join(path, 'manifest.json'),
    `${JSON.stringify(
      {
        head: null,
        branch: null,
        worktree: dir,
        dedupKey: null,
        diffSha256: null,
        stashRef: null,
        mode: 'plain',
        untracked: manifestEntries(entries),
        snapshotComplete: reasons.length === 0,
        incompleteReasons: reasons,
        targetUncertain: targetUncertain === true,
      },
      null,
      2,
    )}\n`,
  );
  return outcome({ dirty: true, path, reasons });
}

/**
 * Preserves the changes of dir before a command destroys them.
 *
 * options: budgetMs (time for the whole call, default 15000), maxBytes (copies of files, default 100 MB), cleanArgs (the arguments
 * after `git clean` when the command is a clean: its removal list then decides the dirty state too), commonDirOf (the repository
 * the snapshot is stored in, default dir itself), targetUncertain (the directory of the command is not known: the snapshot is
 * incomplete, and a clean tree writes nothing but is still incomplete), workTreeRoot (dir is a work tree of its own, such as a worker
 * directory: when another work tree holds it, dir is copied alone instead of that whole tree; default false).
 *
 * Returns { dirty, path, stashRef, snapshotComplete, incompleteReasons, deduplicated }. path is null when nothing was written.
 */
export function preserveDirtyWorktree(dir, options = {}) {
  const { cleanArgs, commonDirOf, targetUncertain = false, workTreeRoot = false, ...limits } = options;
  const budgetMs = limits.budgetMs ?? DEFAULT_BUDGET_MS;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const home = commonDirOf ?? dir;
  const commonDir = commonDirOfRepository(home);
  if (commonDir === null) {
    return outcome({ dirty: false, reasons: ['no-repository'] });
  }
  prunePreserved(commonDir);
  if (!existsSync(dir)) {
    return outcome({ dirty: false, reasons: targetUncertain ? ['target-unknown'] : [] });
  }
  const shared = { dir, commonDir, cleanArgs, targetUncertain, options: { budgetMs, maxBytes } };
  try {
    // A command run in a subdirectory of a work tree changes the whole tree, so the snapshot is of the top of the tree.
    // With workTreeRoot, a directory that is not the top of its own work tree is a plain copy: the tree around it is not its state.
    const top = topLevelOf(dir);
    const real = realpathSync(dir);
    if (top !== null && (!workTreeRoot || realpathSync(top) === real)) {
      return preserveGit({ ...shared, dir: realpathSync(top), cleanDir: real });
    }
    return preservePlain({ ...shared, dir: real });
  } catch {
    return outcome({ dirty: true, reasons: ['failed'] });
  }
}

/**
 * Records the tips of branches a `git branch -D` is about to delete, without a tree snapshot: <snapshot>/branch-tips.json.
 * Returns the snapshot path, or null when no repository holds the branches.
 */
export function preserveBranchTips(dir, branches, options = {}) {
  const commonDir = commonDirOfRepository(options.commonDirOf ?? dir);
  if (commonDir === null) return null;
  prunePreserved(commonDir);
  const tips = {};
  for (const branch of branches) {
    const sha = tryGit(dir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
    tips[branch] = sha === null ? null : sha.toString('utf8').trim();
  }
  const { path } = makeSnapshotDir(commonDir);
  writeFileSync(join(path, 'branch-tips.json'), `${JSON.stringify(tips, null, 2)}\n`);
  return path;
}

/** The switch: '1' snapshots before a destructive command, 'require' also refuses it when the snapshot is incomplete, anything else is off. */
export function preserveModeFromEnv(value) {
  if (value === '1') return 'on';
  if (value === 'require') return 'require';
  return 'off';
}

/** The byte limit of the copies: a positive integer, else the default of 100 MB. */
export function preserveMaxBytesFromEnv(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : DEFAULT_MAX_BYTES;
}
