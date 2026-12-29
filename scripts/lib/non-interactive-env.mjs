import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

// Defaults for the Bash tool's shell, so git never waits for a person: no credential prompt, no pager, no editor.
// A variable the user already sets keeps its value. GIT_SEQUENCE_EDITOR=false makes `git rebase -i` fail with an error
// instead of waiting. GIT_EDITOR=true accepts the message git proposes, so `git rebase --continue` finishes without an editor.
// GIT_EDITOR is not set when GIT_EDITOR or core.editor already names an editor: git reads GIT_EDITOR first, so the default would replace it.
// CI, npm_config_yes and the other CI-style variables are not set here: they change how tools behave, not only whether they wait.
const DEFAULTS = [
  ['GIT_TERMINAL_PROMPT', '0'],
  ['GIT_PAGER', 'cat'],
  ['PAGER', 'cat'],
  ['GIT_EDITOR', 'true'],
  ['GIT_SEQUENCE_EDITOR', 'false'],
];

// True when git finds core.editor in its configuration, read with the same environment the hook would hand to git.
function coreEditorSet(env) {
  const probe = spawnSync('git', ['config', '--get', 'core.editor'], { env, encoding: 'utf8', timeout: 5_000 });
  return probe.status === 0 && probe.stdout.trim() !== '';
}

// Appends `export NAME=value` for each default the process does not have. Lines already in the file are not written again,
// so a resumed session that reuses the file does not grow it. Advisory: a write error never stops session start.
export function ensureNonInteractiveEnv(envFile, env = process.env) {
  if (!envFile) return;
  try {
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    const present = new Set(current.split('\n'));
    const lines = DEFAULTS
      .filter(([name]) => env[name] === undefined)
      .filter(([name]) => name !== 'GIT_EDITOR' || !coreEditorSet(env))
      .map(([name, value]) => `export ${name}=${value}`)
      .filter((line) => !present.has(line));
    if (lines.length === 0) return;
    // A file that ends without a newline gets one first, so the first export does not join its last line.
    const lead = current !== '' && !current.endsWith('\n') ? '\n' : '';
    appendFileSync(envFile, `${lead}${lines.join('\n')}\n`);
  } catch {
    // The file is optional: without it the Bash tool keeps the prompts it had before.
  }
}
