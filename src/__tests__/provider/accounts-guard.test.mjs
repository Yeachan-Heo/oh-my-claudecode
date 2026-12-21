/* global process */
// Bash and file-tool guard of an account session (OMC_ACCOUNT_POOL, no OMC_PROVIDER): only the credential rules apply.
// The configuration comes from OMC_ACCOUNTS_GUARD; the executor rules (launch, stop, git, paths, supervision) do not.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp } from './_helpers.mjs';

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
    const keyFile = join(tmp.dir, 'keys', 'main.token');
    mkdirSync(join(tmp.dir, 'keys'), { recursive: true });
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

  it('refuses reading the token files, the profile file, the accounts directory and the environment of processes', () => {
    const keyFile = join(tmp.dir, 'keys', 'main.token');
    const yes = [
      'env', 'printenv', 'printenv ANTHROPIC_CUSTOM_HEADERS', 'echo $ANTHROPIC_CUSTOM_HEADERS', 'export -p', 'cat /proc/self/environ',
      `cat ${keyFile}`, 'cd keys && cat main.token', `cat ${join(accountsDir, 'state.json')}`, `cat ${join(accountsDir, 'settings', 'session-1.json')}`,
      `cat ${join(tmp.dir, 'profile', 'providers.jsonc')}`, 'cat ~/.claude/.credentials.json', 'cat ~/.omc/state/provider/acme/accounts/state.json', 'cat $HOME/.omc/state/provider/acme/accounts/state.json',
    ];
    expect(yes.filter((c) => !denied(bash(c)))).toEqual([]);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: keyFile } }, ENV))).toBe(true);
    expect(denied(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(accountsDir, 'journal.jsonl') } }, ENV))).toBe(true);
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

  it('the denial of the credential scope is addressed to the user, not to a lead', () => {
    const r = bash('printenv');
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput.permissionDecisionReason).not.toMatch(/\blead\b/);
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
