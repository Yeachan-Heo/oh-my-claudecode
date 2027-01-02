import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

// Defaults for the Bash tool's shell, so git never waits for a person: no credential prompt, no pager, no editor.
// A variable the user already sets keeps its value. GIT_SEQUENCE_EDITOR=false makes `git rebase -i` fail with an error
// instead of waiting. GIT_EDITOR=true accepts the message git proposes, so `git rebase --continue` finishes without an editor.
// GIT_EDITOR is not set when GIT_EDITOR or core.editor already names an editor: git reads GIT_EDITOR first, so the default would replace it.
// CI, npm_config_yes and the other CI-style variables are not set here: they change how tools behave, not only whether they wait.
// OMC_GIT_NO_PROMPTS=1 adds the credential and passphrase defaults of noPromptDefaults, so git and ssh do not open a password window.
const DEFAULTS = [
  ['GIT_TERMINAL_PROMPT', '0'],
  ['GIT_PAGER', 'cat'],
  ['PAGER', 'cat'],
  ['GIT_EDITOR', 'true'],
  ['GIT_SEQUENCE_EDITOR', 'false'],
];

// True when git finds the named setting in the configuration of the repository at `cwd`, read with the environment the hook would hand to git.
// Without `cwd` git reads the configuration of the process directory.
function gitConfigSet(name, env, cwd) {
  const probe = spawnSync('git', ['config', '--get', name], { cwd, env, encoding: 'utf8', timeout: 5_000 });
  return probe.status === 0 && probe.stdout.trim() !== '';
}

// The credential and passphrase pairs. Their values are fixed, not taken from the host: a container worker receives the same pairs
// (src/team/container-launch.ts), so the list is written here only.
export const NO_PROMPT_PAIRS = Object.freeze([
  ['GIT_TERMINAL_PROMPT', '0'],
  ['GCM_INTERACTIVE', 'never'],
  ['GIT_ASKPASS', ''],
  ['SSH_ASKPASS', ''],
  ['SSH_ASKPASS_REQUIRE', 'force'],
]);

// Credential and passphrase defaults, only when OMC_GIT_NO_PROMPTS is exactly '1'; otherwise the list is empty. A name the process already
// has is left out, even with an empty value. GIT_ASKPASS is left out when the user sets SSH_ASKPASS or core.askPass: git reads GIT_ASKPASS
// first, so an empty value would switch off the program the user chose. SSH_ASKPASS_REQUIRE=force makes ssh use SSH_ASKPASS and not /dev/tty
// (OpenSSH readpass.c); an empty SSH_ASKPASS makes it fail at once instead of waiting for a person.
export function noPromptDefaults(env, cwd) {
  if (env.OMC_GIT_NO_PROMPTS !== '1') return [];
  return NO_PROMPT_PAIRS.filter(([name]) => {
    if (env[name] !== undefined) return false;
    if (name === 'GIT_ASKPASS') return env.SSH_ASKPASS === undefined && !gitConfigSet('core.askPass', env, cwd);
    if (name === 'SSH_ASKPASS_REQUIRE') return env.SSH_ASKPASS === undefined;
    return true;
  });
}

// Appends `export NAME=value` for each default the process does not have. Lines already in the file are not written again,
// so a resumed session that reuses the file does not grow it. Advisory: a write error never stops session start.
// An empty value is written as ''. GIT_TERMINAL_PROMPT is in both DEFAULTS and noPromptDefaults: the Map keeps one line for it.
// `cwd` is the project whose git configuration decides the editor and askpass defaults; without it the process directory is read.
export function ensureNonInteractiveEnv(envFile, env = process.env, cwd) {
  if (!envFile) return;
  try {
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    const present = new Set(current.split('\n'));
    const pairs = [
      ...DEFAULTS
        .filter(([name]) => env[name] === undefined)
        .filter(([name]) => name !== 'GIT_EDITOR' || !gitConfigSet('core.editor', env, cwd)),
      ...noPromptDefaults(env, cwd),
    ];
    const lines = [...new Map(pairs).entries()]
      .map(([name, value]) => `export ${name}=${value === '' ? "''" : value}`)
      .filter((line) => !present.has(line));
    if (lines.length === 0) return;
    // A file that ends without a newline gets one first, so the first export does not join its last line.
    const lead = current !== '' && !current.endsWith('\n') ? '\n' : '';
    appendFileSync(envFile, `${lead}${lines.join('\n')}\n`);
  } catch {
    // The file is optional: without it the Bash tool keeps the prompts it had before.
  }
}
