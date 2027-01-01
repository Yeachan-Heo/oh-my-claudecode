/* global process */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'fs';
import { basename, dirname, resolve } from 'path';
import { spawnSync } from 'child_process';

// The block scripts/setup-claude-md.sh writes for a local install, without its .omx/ line.
// `!/.omc/` is anchored: an unanchored `!.omc/` would also re-include a nested `sub/.omc/`.
const BEGIN = '# BEGIN OMC local artifacts';
const END = '# END OMC local artifacts';
const RULES = [
  '!/.omc/',
  '.omc/*',
  '!.omc/skills/',
  '!.omc/skills/**',
  '!.omc/wiki-shared/',
  '!.omc/wiki-shared/**',
];
const BLOCK = [BEGIN, ...RULES, END];
// A path under .omc. Nothing is tracked there, so only ignore rules decide the answer.
const PROBE = '.omc/omc-exclude-probe';
const GIT_TIMEOUT_MS = 5000;

function git(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
}

/** The exclude file of the repository whose work tree top is `dir`. Null when `dir` is not that top or git cannot tell. */
function excludeOf(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel', '--git-path', 'info/exclude']);
  if (top.status !== 0) return null;
  const [topDir, excludePath] = top.stdout.split('\n');
  if (!topDir || !excludePath || realpathSync(topDir) !== realpathSync(dir)) return null;
  return { topDir, file: resolve(dir, excludePath) };
}

function readExclude(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

// The whole file is replaced in one rename, so a failure leaves the old exclude file in place.
function writeWhole(file, text) {
  const tmp = `${file}.omc-tmp.${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/**
 * Adds the rules of this version that the OMC block lacks, before its end marker (or at the end of a block without one), as
 * scripts/setup-claude-md.sh does. The user's own lines and the rest of the file are kept. A block that is complete, or a file
 * without a block, is not written.
 */
function completeBlock(file, text) {
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const begin = lines.indexOf(BEGIN);
  if (begin === -1) return;
  const end = lines.indexOf(END, begin + 1);
  const stop = end === -1 ? lines.length : end;
  const present = new Set(lines.slice(begin + 1, stop));
  const missing = RULES.filter(rule => !present.has(rule));
  if (missing.length === 0) return;
  const out = [...lines.slice(0, stop), ...missing, ...(end === -1 ? [END] : []), ...lines.slice(stop)];
  writeWhole(file, `${out.join('\n')}\n`);
}

/**
 * Keep a project's `.omc` out of git the first time it is created. The work does nothing unless
 * `omcRoot` is a `.omc` that does not exist yet and sits at the top of a git work tree. If a rule
 * already ignores `.omc` (global excludes, .gitignore or info/exclude), nothing is written. The
 * block is written once, and tracked files and the user's own exclude lines are left as they are.
 * A block written by an older version is completed with the rules it lacks. A failure, a missing git,
 * or a timeout never stops the hook.
 *
 * Call it before the first write into `omcRoot`.
 */
export function keepOmcOutOfGitOnCreate(omcRoot) {
  try {
    if (basename(omcRoot) !== '.omc' || existsSync(omcRoot)) return;
    const repo = excludeOf(dirname(omcRoot));
    if (repo === null) return;
    const text = readExclude(repo.file);
    if (text.includes(BEGIN)) {
      completeBlock(repo.file, text);
      return;
    }
    // check-ignore exits 0 when ignored, 1 when not. Anything else leaves the repository as it is.
    if (git(repo.topDir, ['check-ignore', '-q', '--no-index', '--', PROBE]).status !== 1) return;
    const separator = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    mkdirSync(dirname(repo.file), { recursive: true });
    appendFileSync(repo.file, `${separator}${BLOCK.join('\n')}\n`);
  } catch {
    // Best effort: an unwritable exclude file must not stop the hook.
  }
}

/**
 * Completes the OMC block of the repository's exclude file for a `.omc` that already exists, such as a block an older version
 * wrote. The user's own rules are left as they are, and nothing is written when there is no block. A failure is not reported
 * here: the caller checks the result with git check-ignore.
 */
export function completeOmcGitExclude(omcRoot) {
  try {
    if (basename(omcRoot) !== '.omc') return;
    const repo = excludeOf(dirname(omcRoot));
    if (repo === null) return;
    completeBlock(repo.file, readExclude(repo.file));
  } catch {
    // Best effort: the caller reports what git ignores.
  }
}
