import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, resolve } from 'path';
import { spawnSync } from 'child_process';

// The block scripts/setup-claude-md.sh writes for a local install, without its .omx/ line.
// `!/.omc/` is anchored: an unanchored `!.omc/` would also re-include a nested `sub/.omc/`.
const BEGIN = '# BEGIN OMC local artifacts';
const BLOCK = [
  BEGIN,
  '!/.omc/',
  '.omc/*',
  '!.omc/skills/',
  '!.omc/skills/**',
  '!.omc/wiki-shared/',
  '!.omc/wiki-shared/**',
  '# END OMC local artifacts',
];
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

/**
 * Keep a project's `.omc` out of git the first time it is created. The work does nothing unless
 * `omcRoot` is a `.omc` that does not exist yet and sits at the top of a git work tree. If a rule
 * already ignores `.omc` (global excludes, .gitignore or info/exclude), nothing is written. The
 * block is written once, and tracked files and the user's own exclude lines are left as they are.
 * A failure, a missing git, or a timeout never stops the hook.
 *
 * Call it before the first write into `omcRoot`.
 */
export function keepOmcOutOfGitOnCreate(omcRoot) {
  try {
    if (basename(omcRoot) !== '.omc' || existsSync(omcRoot)) return;
    const dir = dirname(omcRoot);
    const top = git(dir, ['rev-parse', '--show-toplevel', '--git-path', 'info/exclude']);
    if (top.status !== 0) return;
    const [topDir, excludePath] = top.stdout.split('\n');
    if (!topDir || !excludePath || realpathSync(topDir) !== realpathSync(dir)) return;
    // check-ignore exits 0 when ignored, 1 when not. Anything else leaves the repository as it is.
    if (git(topDir, ['check-ignore', '-q', '--no-index', '--', PROBE]).status !== 1) return;
    const file = resolve(dir, excludePath);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (text.includes(BEGIN)) return;
    mkdirSync(dirname(file), { recursive: true });
    const separator = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    appendFileSync(file, `${separator}${BLOCK.join('\n')}\n`);
  } catch {
    // Best effort: an unwritable exclude file must not stop the hook.
  }
}
