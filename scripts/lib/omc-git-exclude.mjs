import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, resolve } from 'path';
import { execFileSync } from 'child_process';

// The block scripts/setup-claude-md.sh writes for a local install, without its .omx/ line.
const BEGIN = '# BEGIN OMC local artifacts';
const BLOCK = [BEGIN, '!.omc/', '.omc/*', '!.omc/skills/', '!.omc/skills/**', '# END OMC local artifacts'];

/**
 * Keep a project's `.omc` out of git the first time it is created. The work does nothing unless
 * `omcRoot` is a `.omc` that does not exist yet and sits at the top of a git work tree, so a later
 * hook run costs one existence check and no git process. The block is written once, and tracked
 * files and the user's own exclude lines are left as they are. A failure never stops the hook.
 *
 * Call it before the first write into `omcRoot`.
 */
export function keepOmcOutOfGitOnCreate(omcRoot) {
  try {
    if (basename(omcRoot) !== '.omc' || existsSync(omcRoot)) return;
    const dir = dirname(omcRoot);
    const [top, excludePath] = execFileSync(
      'git',
      ['-C', dir, 'rev-parse', '--show-toplevel', '--git-path', 'info/exclude'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).split('\n');
    if (realpathSync(top) !== realpathSync(dir)) return;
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
