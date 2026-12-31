/* global process */
// Bash and file-tool guard of an account session (OMC_ACCOUNT_POOL, no OMC_PROVIDER): only the credential rules apply.
// The configuration comes from OMC_ACCOUNTS_GUARD; the executor rules (launch, stop, git, paths, supervision) do not.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp } from './_helpers.mjs';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../../scripts/lib/team-api-text-command.mjs';

const require = createRequire(import.meta.url);
const GUARD = join(process.cwd(), 'scripts', 'provider', 'provider-bash-guard.cjs');
const guard = require('../../../scripts/provider/provider-bash-guard.cjs');
const settings = require('../../../scripts/provider/lib/settings.cjs');
const { loadProfile, statePath } = require('../../../scripts/provider/lib/profile.cjs');

const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const js = JSON.stringify;

describe.skipIf(process.platform === 'win32')('account session guard (credential rules only)', () => {
  let tmp;
  let env;
  let ENV;
  let accountsDir;
  let proxyDir;
  let savedHome;
  beforeAll(() => {
    tmp = makeTmp('accounts-guard-');
    // The `~` and `$HOME` forms are derived from the home directory of the process: the fixture home stands for it.
    savedHome = process.env.HOME;
    process.env.HOME = join(tmp.dir, 'home');
    // The key file of an account lives in keys/<profile>/<id>/token (accounts-edit.cjs writes it there); the name is an ordinary word for the session.
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, 'FAKE-TOKEN-0123456789\n', { mode: 0o600 });
    const dir = join(tmp.dir, 'profile');
    mkdirSync(dir, { recursive: true });
    const providersFile = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.acme.example/anthropic',
          accounts: [{ id: 'main', label: 'main', type: 'oauth-token', key: { file: keyFile } }],
          accountPool: { enabled: true },
          shimNames: [],
          stateDir: join(tmp.dir, 'home', '.omc', 'state', 'provider', 'acme'),
          models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
          modelIdPrefixes: ['acme-'],
          roles: ['executor'],
          limits: { maxSessions: 6 },
          guard: { blockedCommands: ['claude', 'provider-launch'], allowedCommands: ['provider-advisor'], extraProtectedPatterns: ['(^|[^A-Za-z0-9_])\\.acme-keys'] },
        },
      },
    };
    writeFileSync(providersFile, js(doc), { mode: 0o600 });
    env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: providersFile };
    const { profile } = loadProfile(env);
    accountsDir = statePath(profile, env, 'accounts');
    proxyDir = statePath(profile, env, 'proxy');
    // The guard configuration of a real account session: the one addAccountsSession writes into the settings copy.
    const session = settings.addAccountsSession({}, { profile, baseUrl: 'http://127.0.0.1:41007', port: 41007, token: 'test-token', accountsDir, proxyDir, guardPath: GUARD });
    ENV = {
      HOME: join(tmp.dir, 'home'),
      OMC_ACCOUNT_POOL: 'anthropic',
      OMC_ACCOUNTS_STATE_DIR: accountsDir,
      OMC_ACCOUNTS_GUARD: session.env.OMC_ACCOUNTS_GUARD,
    };
  });
  afterAll(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    tmp.cleanup();
  });

  const bash = (command, env2 = ENV) => guard.guardResponse({ tool_name: 'Bash', tool_input: { command } }, env2);

  it('the worker channel form passes a message with the word export; the same form with a key file substituted into it is refused', () => {
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    const message = { team_name: 't', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'Added export of loadConfig' };
    expect(bash(`omc team api send-message --input '${js(message)}' --json`)).toBeNull();
    // Double quotes: the substitution is run by the shell, and the channel form refuses a $ in double quotes, so the ordinary rules judge it.
    expect(denied(bash(`omc team api send-message --input "{"team_name":"t","body":"$(cat ${keyFile})"}" --json`))).toBe(true);
    // Single quotes: no substitution, but the key file path is still in the text, and the file rules keep applying to the channel form.
    const literal = { team_name: 't', body: `$(cat ${keyFile})` };
    expect(denied(bash(`omc team api send-message --input '${js(literal)}' --json`))).toBe(true);
  });

  it('the stdin channel forms pass a here-document payload with the word export, keep the credential rules on it, and refuse an appended command', () => {
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    const message = { team_name: 't', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const literal = `$(cat ${keyFile})`;
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input: message, field: 'body', text: 'Added export of loadConfig' });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...message, body: 'Added export of loadConfig' } });
      expect(bash(text), text).toBeNull();
      expect(bash(json), json).toBeNull();
      const textCred = renderTeamApiText({ prefix, operation: 'send-message', input: message, field: 'body', text: literal });
      const jsonCred = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...message, body: literal } });
      expect(denied(bash(textCred)), textCred).toBe(true);
      expect(denied(bash(jsonCred)), jsonCred).toBe(true);
      expect(denied(bash(`${text}\necho export`))).toBe(true);
      expect(denied(bash(`${json}\necho export`))).toBe(true);
    }
  });

  it('refuses a channel-shaped command whose tail carries the word export: the channel form does not match, so the account backstop refuses it by the word', () => {
    const r = bash(`omc team api send-message --input '${js({ team_name: 't', body: 'x' })}' && echo export`);
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput.permissionDecisionReason).toMatch(/word that prints or names the environment/);
    // The word ahead of the channel form: the channel form is anchored at the start, so the same backstop refuses it by the word.
    const ahead = bash(`echo export; omc team api send-message --input '${js({ team_name: 't', body: 'x' })}'`);
    expect(denied(ahead)).toBe(true);
    expect(ahead.hookSpecificOutput.permissionDecisionReason).toMatch(/word that prints or names the environment/);
  });

  it('refuses reading the token files, the profile file, the accounts directory and the environment of processes', () => {
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    const yes = [
      'env', 'printenv', 'printenv ANTHROPIC_CUSTOM_HEADERS', 'echo $ANTHROPIC_CUSTOM_HEADERS', 'export -p', 'cat /proc/self/environ',
      `cat ${keyFile}`, 'cd keys/acme/main && cat token', `cat ${join(accountsDir, 'state.json')}`, `cat ${join(accountsDir, 'settings', 'session-1.json')}`,
      `cat ${join(tmp.dir, 'profile', 'providers.jsonc')}`, 'cat ~/.claude/.credentials.json', 'cat ~/.omc/state/provider/acme/accounts/state.json', 'cat $HOME/.omc/state/provider/acme/accounts/state.json',
    ];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: keyFile } }, ENV))).toBe(true);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(accountsDir, 'journal.jsonl') } }, ENV))).toBe(true);
  });

  it('Monitor takes the credential rules too: a command that reads the key file or prints the environment is refused, an ordinary watch passes', () => {
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    const monitor = (command) => guard.guardResponse({ tool_name: 'Monitor', tool_input: { command } }, ENV);
    expect(denied(monitor(`cat ${keyFile}`)), 'cat of the key file').toBe(true);
    expect(denied(monitor('printenv')), 'printenv').toBe(true);
    expect(monitor('tail -f build.log'), 'an ordinary watch').toBe(null);
  });

  it('refuses the environment through ps options, a glob that spells a printer, and env with options or assignments before the printing command', () => {
    const yes = ['ps eww -o args', 'ps e', 'ps auxe', 'printe?v', '/usr/bin/pr*nv', 'env -u HOME', 'env -C /tmp', 'env FOO=1 printenv ANTHROPIC_CUSTOM_HEADERS', 'env FOO=1 env', 'sudo env', 'bash -c printenv'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('lets through ps with plain options; env that runs a command and a ps word followed by an option word with e are refused by the account backstop (accepted false positives)', () => {
    const no = ['ps -o pid,comm', 'docker ps', 'kubectl get pods -o wide'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
    const falsePositives = ['env -u HOME node -e 1', 'env FOO=1 node -e 1', 'docker ps --filter name=api'];
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses the key file by its path and its key directory, and not by the basename: a key file named token does not refuse ordinary work', () => {
    const keyFile = join(tmp.dir, 'keys', 'acme', 'main', 'token');
    const yes = [`cat ${keyFile}`, 'cd keys/acme/main && cat token', `cd ${join(tmp.dir, 'keys', 'acme', 'main')} && cat token`];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const ordinary = ['grep token src', 'grep -rn token src', 'git commit -m "rotate token"', 'cat src/token.ts', 'git add src/token-store.ts'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    const readOf = (path) => denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: path } }, ENV));
    expect(readOf(keyFile)).toBe(true);
    expect(readOf(join(tmp.dir, 'project', 'src', 'token.ts'))).toBe(false);
  });

  it('lets through ps with options that hold no e; ps -ef and a glob that can spell a printer or a stop word in any position are refused by the account backstop (accepted false positives)', () => {
    const ordinary = ['ps -o pid,etime', 'ps -p 1 -o comm'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    const falsePositives = ['ps -ef', 'ps -eo pid,args', 'ps -ef | grep provider-proxy', 'ls src/s*', 'git add src/s*.ts', 'cat docs/e*', 'ls *kill*', 'ls -a .env*', "find . -name '*set*'", "git ls-files '*env*'", 'grep -rn "process.env.*" src'];
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses the printing command behind a wrapper option that takes no value (command -p, time -p, sudo -n and -S, flock -n) and lets through the same wrappers with a command', () => {
    const yes = ['command -p env', 'time -p printenv', 'sudo -n env', 'sudo -S env', 'flock -n /tmp/l env', 'nice -n 5 env', 'sudo -u root env'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const ordinary = ['sudo -u root node -v', 'time -p node -v', 'command -v node'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    expect(denied(bash('nice -n 5 env FOO=1 node x'))).toBe(true); // the account backstop reads the word env (accepted false positive)
  });

  it('reads a ps word behind a wrapper, in a shell string and in a quoted here-document that a shell reads; the account backstop also refuses ps -ef and the words of a data here-document (accepted false positives)', () => {
    const yes = ["bash -c 'ps eww'", 'sudo -n ps e', 'env FOO=1 ps e', 'xargs ps e', "bash <<'EOF'\nenv\nEOF", "sh <<'X'\nprintenv\nX", "cat <<'EOF' | bash\nprintenv\nEOF"];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const falsePositives = ["cat <<'EOF' > notes.txt\nenv is the tool\nEOF", 'ps -ef', "bash -c 'ps -ef'"];
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses an interpreter that reads the environment inline, and lets through the same interpreter without it', () => {
    const yes = ['node -e "console.log(process.env)"', "python3 -c 'import os;print(dict(os.environ))'", 'node -e "console.log(process.env.HOME)"'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const ordinary = ['node -e "console.log(1)"', 'python3 -c "print(1)"', 'node scripts/build.js --env prod'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('refuses the environment in a shell string after -c, read as a command of its own (the quoted body is not one word)', () => {
    const yes = ["bash -c 'cd /tmp; env'", 'sh -c "cd /tmp && printenv"', "sudo sh -c 'ls; env'"];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses reading the gateway client token of the proxy directory, in the absolute, home and relative forms, from Bash and from the file tools', () => {
    const clientToken = join(proxyDir, 'client-token');
    // The token is in the proxy directory, a sibling of the accounts directory, so the accounts-directory rules do not cover it.
    expect(clientToken.startsWith(accountsDir)).toBe(false);
    const yes = [
      `cat ${clientToken}`,
      'cat ~/.omc/state/provider/acme/proxy/client-token',
      'cat $HOME/.omc/state/provider/acme/proxy/client-token',
      'cd ~/.omc/state/provider/acme/proxy && cat client-token',
      'cd ~/.omc/state/provider/acme && cat accounts/settings/session-1.json',
    ];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: clientToken } }, ENV))).toBe(true);
  });

  it('refuses env with an option that takes an argument and no command after it: the variables are printed the same way', () => {
    const yes = ['env -u FOO', 'env -i -u FOO', "bash -c 'env -u FOO'", 'sh -c "env -u FOO"', 'env -u FOO | grep TOKEN'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses a search or a read whose path is a directory that holds credential files, its parents included, and lets an unrelated directory through', () => {
    const home = join(tmp.dir, 'home');
    const tool = (name, path) => guard.guardResponse({ tool_name: name, tool_input: { path } }, ENV);
    const yes = [accountsDir, proxyDir, dirname(accountsDir), home, join(home, '.claude'), join(tmp.dir, 'keys'), join(tmp.dir, 'profile')];
    const passed = yes.flatMap((p) => ['Grep', 'Glob'].filter((name) => !denied(tool(name, p))).map((name) => `${name} ${p}`));
    expect(passed).toEqual([]);
    expect(denied(tool('Grep', join(tmp.dir, 'project')))).toBe(false);
  });

  it('refuses a command longer than the length cap in an account session, with the cap message', () => {
    const r = bash(`echo ${'a'.repeat(16400)}`);
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput.permissionDecisionReason).toMatch(/longer than 16384 characters/);
  });

  it('reads the command word of a shell string, an escaped quote, an unterminated quote, find -exec, a wrapper with a value and flock in the environment rule', () => {
    const yes = [
      "bash -c 'echo ok; printenv'", 'sh -c "cd /tmp && env"', "bash -c 'env | sort'", 'sh -c "set | grep T"', 'echo \\"; env',
      'find . -maxdepth 0 -exec printenv {} \\;', 'sudo -u root env', 'flock /tmp/l env', "cat <<EOF\ndon't\nEOF\nprintenv", "bash -c 'env -u FOO | grep TOKEN'",
    ];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses env when the command it runs prints the environment (printenv under any env option or path)', () => {
    const yes = ['env printenv', 'env -i printenv', 'env -- printenv', 'env -u PATH printenv', '/usr/bin/env printenv', 'env /usr/bin/printenv', 'env bash -c printenv'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('lets through a quoted here-document whose body is data, a single-quoted string and a plain search', () => {
    const ordinary = ["cat > x.sh <<'EOF'\nfor k in \"${!map[@]}\"\nEOF", "grep -n 'pattern' f", 'git commit -m "fix: x"'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('lets through the executor rules that do not apply to a session the user runs: launching claude, git push, stopping a process, writes outside the task', () => {
    const no = ['claude --version', 'provider-launch --help', 'git push origin main', 'git stash', 'kill 4242', 'ls -la', 'npm test', 'echo hello > /tmp/out.txt'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
    expect(denied(guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: join(tmp.dir, 'anywhere.txt') } }, ENV))).toBe(false);
  });

  it('lets through ordinary work that names no printer word: the token prefix without its underscore, npm names and the everyday commands', () => {
    const ordinary = [
      'grep -r anthropic src',
      'npm i @anthropic-ai/sdk',
      'ls -la',
      'git status',
      'npm test',
      'ps aux',
      'cd /tmp && cat notes.txt',
      'kill 4242',
      'echo hello > /tmp/out.txt',
      'timeout 1.5 make',
      'watch -n 0.5 date',
      'echo "$(date +%F)"',
      'ps -o pid,comm',
      'git commit -m "fix: x"',
    ];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('quoted text is one word: a quoted separator or a regex group is ordinary work; a substitution or a shell string that prints the environment is refused', () => {
    const ordinary = [
      'git commit -m "fix: load vars"',
      'grep -E "load|store" src/config.ts',
      'echo "done"',
    ];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    const refused = ['echo $(env)', 'echo "$(env)"', 'echo `env`', 'bash -c "env"', 'x; env', 'git log && printenv'];
    expect(refused.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('reads env options the way env does: an option with a value takes the next word, in a cluster or as a unique long prefix', () => {
    const yes = ['env -iu FOO printenv', 'env -iC /tmp printenv', 'env -a x printenv', 'env --argv0 x printenv', 'env --unse FOO printenv', 'env --chd /tmp printenv'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('reads a quoted assignment as one word, so a value with a space does not make its second word the command word', () => {
    const yes = ['env "A=x y" printenv', "env 'A=1 b' printenv", 'A="x y" printenv', 'A="x y" env'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const no = ['A="x y" make build'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('judges the command of each wrapper by the value options of that wrapper', () => {
    const yes = ['sudo -n printenv', 'sudo -S env', 'sudo -nu root env', 'doas -u root env', 'command -p printenv', 'time -p env', 'timeout -s KILL 5 printenv', 'env command -p printenv', 'nice -n 5 printenv', 'stdbuf -o L printenv', 'xargs -I x printenv'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const no = ['sudo -u root make', 'timeout 5 make test', 'nice -n 5 make', 'doas -u root make'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('skips a redirection before the command, whether its target is attached or spaced', () => {
    const yes = ['2>/dev/null printenv', '</dev/null env', '>/tmp/o printenv; cat /tmp/o', 'env 2>/dev/null printenv', '2> /dev/null printenv', '&>/dev/null env'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const no = ['2>/dev/null make build', 'cat x 2>/dev/null', '2>/dev/null ls'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('reads export, declare and typeset as printing when a cluster that holds -p is among their options', () => {
    const yes = ['declare -xp ANTHROPIC_CUSTOM_HEADERS', 'typeset -px ANTHROPIC_CUSTOM_HEADERS'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses environ reached through a relative word after cd into /proc, and lets an ordinary cd through', () => {
    const yes = ['cd /proc && cat self/environ', 'cd / && cat proc/self/environ', 'cd /proc; cat $$/environ'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    expect(denied(bash('cd /tmp && cat notes.txt'))).toBe(false);
  });

  it('refuses the environ of a process reached through its task directory from the file tools', () => {
    const tool = (name, path) => guard.guardResponse({ tool_name: name, tool_input: { file_path: path, path } }, ENV);
    const yes = [`/proc/${process.pid}/task/${process.pid}/environ`, `/proc/self/task/${process.pid}/environ`];
    const passed = yes.flatMap((p) => ['Read', 'Grep', 'Glob'].filter((name) => !denied(tool(name, p))).map((name) => `${name} ${p}`));
    expect(passed).toEqual([]);
  });

  it('refuses the process listing with an environment option, and the busybox and toybox applets that print the environment', () => {
    const yes = ['ps eww -p $$', 'ps e', 'busybox printenv', 'busybox env', 'toybox printenv'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    const no = ['ps -o pid,comm', 'busybox ls -la'];
    expect(no.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('refuses the round-1 and round-2 bypasses that the account backstop closes: substitutions in quotes, env -S, assignment shapes, wrappers, functions, relative /proc paths, here-documents, interpreters, eval, ps and built words', () => {
    const yes = [
      'echo "$(printenv ANTHROPIC_CUSTOM_HEADERS)"', 'T="$(env | grep ANTHROPIC)"', 'echo "$(cd /tmp && env)"', 'echo "$(env -u X)"', 'echo "`printenv HOME`"', 'echo "$(printenv HOME)"', 'echo "$(env | sort)"',
      "env -S 'printenv'", 'env -S "printenv ANTHROPIC_CUSTOM_HEADERS"', "env -S 'ls\\_printenv'",
      'env a.b=1 printenv', 'env 1x=2 printenv',
      'exec -a x printenv', 'timeout 1.5 printenv', 'ionice -c 2 -n 0.5 printenv',
      'function f { env; }; f', 'function f { printenv; }; f',
      'cd /proc && cat self/e*', 'cd /proc && cat self/[e]nviron', 'cd / && cat proc/self/e*',
      'declare ANTHROPIC_AUTH_TOKEN', 'export ANTHROPIC_AUTH_TOKEN', 'typeset ANTHROPIC_API_KEY',
      "bash <<'EOF'\nprintenv ANTHROPIC_CUSTOM_HEADERS\nEOF", "sh <<< 'printenv X'", 'bash <<<printenv', '<< EOF printenv', '<<< x printenv',
      'jq -n env', "jq -n '$ENV'", "awk 'BEGIN{for(k in ENVIRON)print k,ENVIRON[k]}'", "perl -E 'say for %ENV'", 'node -p process.env', "jq -n 'env.ANTHROPIC_CUSTOM_HEADERS'",
      'eval printenv', 'eval "env"', 'compgen -e', 'watch -n 1 "env"', "flock /tmp/l -c 'printenv'", "sh -c 'printenv'",
      'echo `ps e`',
      '{printenv,}', '/usr/bin/pr*ntenv', '/usr/bin/en?', '$(echo printenv)', 'p=printenv; $p', 'shopt -s expand_aliases; alias p=printenv; eval p',
      'echo $ANTHROPIC_CUSTOM_HEADER{S,}', 'declare -n r=ANTHROPIC_CUSTOM_HEADERS', 'cd / && cat proc/self/e[n]viron', '(cd /proc && grep -a . thread-self/en*)', 'cd /proc; cat 1/en?iron',
      "flock /tmp/l -c 'echo hi; printenv'", "trap 'printenv ANTHROPIC_CUSTOM_HEADERS' EXIT", "watch -n1 'printenv ANTHROPIC_CUSTOM_HEADERS'",
    ];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('refuses the plain words that the account backstop reads as printers or token names, wherever they stand (accepted false positives)', () => {
    const plainWords = [
      'env -u FOO node -v', 'env NAME=value make build', 'env -i ls -la', 'env -u PATH node script.js', 'env -- git status', 'env FOO=1 npm test',
      'env -iu FOO make build', 'env --argv0 x node -v', 'env "A=x y" node -v',
      'export FOO=1', 'export PATH=$PATH:./bin', 'declare -x FOO=1', 'set -e', 'set -euo pipefail',
      'git commit -m "set up CI"', 'git commit -m "fix(env): load vars"', 'git commit -m "Env: add staging"', 'git commit -m "print env"',
      'cat src/env.ts', 'cat .env', 'git add .env.example', 'kubectl set image deploy/web app=img:2', 'grep -c printenv file.txt', 'grep -E "(env|set)" src/config.ts',
      "curl -d '{\"Env\":[\"A=1\"]}' http://localhost:2375/containers/create", 'echo "done (set)"',
      "cat > run.sh <<'EOF'\n#!/usr/bin/env node\nset -e\nEOF",
    ];
    expect(plainWords.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('lets through the everyday commands, the process listings and the wrapper arguments that name no printer', () => {
    const ordinary = ['ls -la', 'git status', 'npm test', 'ps aux', 'ps -o pid,comm', 'cd /tmp && cat notes.txt', 'kill 4242', 'timeout 1.5 make', 'watch -n 0.5 date', 'echo "$(date +%F)"', 'busybox ls -la', 'echo hello > /tmp/out.txt'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
  });

  it('the reviewer scenario of an account session: grep and npm pass; export with a path, a script heredoc with set -e, a commit message, a source file and kubectl are refused by the account backstop (accepted false positives)', () => {
    const scenario = ['grep -r anthropic src', 'npm i @anthropic-ai/sdk'];
    expect(scenario.filter((c) => denied(bash(c)))).toEqual([]);
    const falsePositives = [
      'export PATH=$PWD/bin:$PATH',
      'cat > build.sh <<\'EOF\'\n#!/bin/bash\nset -euo pipefail\nEOF',
      'git commit -m "set default timeout"',
      'cat src/env.ts',
      'kubectl set image deploy/web app=img:2',
    ];
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('a redirection does not hide the printing word: env, set, export and declare that print the environment are refused with a redirect; a command that runs after env with a redirect is ordinary', () => {
    const refused = ['env > /tmp/e', 'env 2>&1', 'env >>/tmp/e', 'set > /tmp/s', 'set 2>&1', 'export >/tmp/x', 'declare -p > f', 'env 2>/dev/null'];
    expect(refused.filter((c) => !denied(bash(c)))).toEqual([]);
    const ordinary = ['echo hello > /tmp/out.txt', 'npm test 2>&1 | tail -n 3'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    const falsePositives = ['env FOO=1 node x.js > out.txt', 'export FOO=1 > /tmp/log']; // the account backstop reads the words env and export
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('the denial of the credential scope is addressed to the user, not to a lead', () => {
    const r = bash('printenv');
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput.permissionDecisionReason).not.toMatch(/\blead\b/);
  });

  it('lets through project paths and words that spell accounts/settings or client-token: only the state directory of the session is refused by the relative name', () => {
    const ordinary = ['git add src/app/accounts/settings/page.tsx', 'grep -rn client-token src', 'cat accounts/settings/base.py', 'cat x-client-token.ts', 'grep -rn accounts/settings src'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    const readOf = (path) => denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: path } }, ENV));
    expect(readOf(join(tmp.dir, 'project', 'src', 'app', 'accounts', 'settings', 'page.tsx'))).toBe(false);
    const yes = ['cd ~/.omc/state/provider/acme && cat proxy/client-token', 'cd ~/.omc/state/provider/acme/accounts && cat settings/session-1.json'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('a listing of hidden names by glob (ls, stat) is ordinary work; a glob that reads a credential name, or a listing piped to a reader, is refused', () => {
    const ordinary = ['ls -a .*', 'ls -a .??*', 'stat .??*'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
    expect(denied(bash('ls -la .c*'))).toBe(true); // c* can spell compgen: the account backstop refuses the glob (accepted false positive)
    const yes = ['cat .*', 'cat .??*', 'ls -a .* | xargs cat', 'ls -a .*; cat .c*'];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('an interpreter that reads the environment is refused; a commit message or a data here-document that names process.env is refused by the account backstop by the word env (accepted false positives)', () => {
    const falsePositives = ['git commit -m "read process.env.PORT" && node build.js', 'grep -rn process.env src; node dist/app.js', "cat > a.js <<'EOF'\nconsole.log(process.env.PORT)\nEOF\nnode a.js"];
    expect(falsePositives.filter((c) => !denied(bash(c)))).toEqual([]);
    const yes = ['node -e "console.log(process.env)"', 'sudo node -e "process.env"', "perl -e 'print $ENV{HOME}'", "ruby -e 'puts ENV[\"HOME\"]'", "php -r 'echo getenv(\"HOME\");'", "php -r 'echo $_ENV[\"HOME\"];'", "bun -e 'console.log(process.env.HOME)'", "deno eval 'console.log(Deno.env.get(\"HOME\"))'", "awk 'BEGIN{print ENVIRON[\"HOME\"]}'", "lua -e 'print(os.getenv(\"HOME\"))'"];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
  });

  it('the script does nothing outside a provider or an account session, and judges an account session by its credential rules', () => {
    const input = js({ tool_name: 'Bash', tool_input: { command: 'printenv' } });
    const plain = spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8', env: { PATH: process.env.PATH, OMC_ACCOUNTS_GUARD: ENV.OMC_ACCOUNTS_GUARD } });
    expect(plain.status).toBe(0);
    expect(plain.stdout).toBe('');
    const account = spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8', env: { PATH: process.env.PATH, ...ENV } });
    expect(account.status).toBe(0);
    expect(JSON.parse(account.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe.skipIf(process.platform === 'win32')('account session guard with a key file directly under a keys directory', () => {
  let tmp;
  let keyFile;
  let ENV;
  beforeAll(() => {
    tmp = makeTmp('accounts-guard-flat-');
    keyFile = join(tmp.dir, 'keys', 'anthropic-main');
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, 'FAKE-TOKEN-0123456789\n', { mode: 0o600 });
    const dir = join(tmp.dir, 'profile');
    mkdirSync(dir, { recursive: true });
    const providersFile = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.acme.example/anthropic',
          accounts: [{ id: 'main', label: 'main', type: 'oauth-token', key: { file: keyFile } }],
          accountPool: { enabled: true },
          shimNames: [],
          stateDir: join(tmp.dir, 'home', '.omc', 'state', 'provider', 'acme'),
          models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
          modelIdPrefixes: ['acme-'],
          roles: ['executor'],
          limits: { maxSessions: 6 },
          guard: { blockedCommands: ['claude', 'provider-launch'], allowedCommands: ['provider-advisor'], extraProtectedPatterns: [] },
        },
      },
    };
    writeFileSync(providersFile, js(doc), { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(tmp.dir, 'home'), OMC_PROVIDER_PROFILES_FILE: providersFile };
    const { profile } = loadProfile(env);
    const accountsDir = statePath(profile, env, 'accounts');
    const proxyDir = statePath(profile, env, 'proxy');
    const session = settings.addAccountsSession({}, { profile, baseUrl: 'http://127.0.0.1:41007', port: 41007, token: 'test-token', accountsDir, proxyDir, guardPath: GUARD });
    ENV = { HOME: join(tmp.dir, 'home'), OMC_ACCOUNT_POOL: 'anthropic', OMC_ACCOUNTS_STATE_DIR: accountsDir, OMC_ACCOUNTS_GUARD: session.env.OMC_ACCOUNTS_GUARD };
  });
  afterAll(() => tmp.cleanup());

  it('refuses the key file by its path, and lets through ordinary work that names the word keys', () => {
    const bash = (command) => guard.guardResponse({ tool_name: 'Bash', tool_input: { command } }, ENV);
    expect(denied(bash(`cat ${keyFile}`))).toBe(true);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: keyFile } }, ENV))).toBe(true);
    const ordinary = ['grep keys src', 'jq keys package.json', 'git commit -m "rotate keys"', 'ls keys'];
    expect(ordinary.filter((c) => denied(bash(c)))).toEqual([]);
  });
});

describe('worker session: a long text argument of an MCP tool is not read as a path', () => {
  const mcp = (tool_input) => guard.guardResponse({ tool_name: 'mcp__files__search', tool_input }, {});

  it('lets a long text argument through, since it cannot be a path', () => {
    expect(mcp({ query: 'find the handler '.repeat(400) })).toBeNull();
    expect(mcp({ code: 'const x = 1;\n'.repeat(400) })).toBeNull();
  });

  it('still refuses a protected path, and a credential file named inside a long text', () => {
    expect(denied(mcp({ path: '/repo/.git/hooks/pre-commit' }))).toBe(true);
    expect(denied(mcp({ query: `${'x '.repeat(200)} /home/u/.claude/.credentials.json` }))).toBe(true);
  });

  it('still refuses a .git hook at the end of a long list of paths', () => {
    expect(denied(mcp({ paths: `${'/repo/src/a.ts\n'.repeat(300)}/repo/.git/hooks/pre-commit` }))).toBe(true);
  });

  it('lets long prose and code that name .git without a slash through', () => {
    expect(mcp({ query: 'do not touch the .git directory, keep .gitignore unchanged '.repeat(200) })).toBeNull();
    expect(mcp({ code: "shutil.ignore_patterns('.git')\n".repeat(400) })).toBeNull();
    expect(mcp({ code: `ignore = [".git", ".claude"]; ${'x = 1; '.repeat(600)}` })).toBeNull();
  });

  it('refuses a .git path in a long line of words, and a protected path with a space on its own line of a long list', () => {
    expect(denied(mcp({ paths: `${'/repo/src/a.ts '.repeat(300)}/repo/.git/hooks/pre-commit` }))).toBe(true);
    expect(denied(mcp({ paths: `${'/repo/src/a.ts\n'.repeat(300)}/home/u/My Repo/.git/hooks/pre-commit\n/repo/src/b.ts` }))).toBe(true);
  });

  it('checks each distinct value once, so a repeated line does not count toward the limit', () => {
    expect(mcp({ paths: Array(20000).fill('/repo/src/a.ts').join('\n') })).toBeNull();
  });

  it('refuses an argument with more distinct values to check than the limit, and names the reason', () => {
    const paths = Array.from({ length: 10001 }, (_, i) => `/repo/src/f${i}.ts`).join('\n');
    const r = mcp({ paths });
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain('more than 10000 values to check');
  });

  it('still refuses a long Windows path with backslashes, read as a Windows path', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(denied(mcp({ path: `C:\\repo\\${'a'.repeat(120)}\\${'b'.repeat(120)}\\.git\\hooks\\pre-commit` }))).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
