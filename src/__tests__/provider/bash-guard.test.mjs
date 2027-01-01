/* global process */
// Bash and file-tool guard of provider sessions (scripts/provider/provider-bash-guard.cjs):
// the blocked and allowed command names, credential patterns and paths come from a fixture guard configuration.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp, writeProfile } from './_helpers.mjs';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../../scripts/lib/team-api-text-command.mjs';

const require = createRequire(import.meta.url);
const GUARD = join(process.cwd(), 'scripts', 'provider', 'provider-bash-guard.cjs');
const STATE_DIR = '/home/user/.omc/state/provider/acme';
const guard = require('../../../scripts/provider/provider-bash-guard.cjs');
const settings = require('../../../scripts/provider/lib/settings.cjs');
const { loadProfile } = require('../../../scripts/provider/lib/profile.cjs');

const js = JSON.stringify;
// Fixture guard configuration, built by the settings writer from a real profile: one extra wrapper name, the advisor command as the allowed
// command, an extra protected pattern for a key directory; the key file, the profiles file and the settings copies are built from the profile.
let ENV;

// In-process answer of the guard for a Bash command.
const respond = (command, tool = 'Bash', env = ENV) => guard.guardResponse({ tool_name: tool, tool_input: { command } }, env);
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const reasonOf = (r) => r.hookSpecificOutput.permissionDecisionReason;
// Answer of the script process (used where the process env matters).
const run = (input, env = ENV) => spawnSync(process.execPath, [GUARD], { input: typeof input === 'string' ? input : js(input), encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
const deniedRun = (r) => { try { return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision === 'deny'; } catch { return false; } };

describe.skipIf(process.platform === 'win32')('provider bash guard', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-guard-');
    const keyFile = join(tmp.dir, 'keys', 'acme.key');
    mkdirSync(join(tmp.dir, 'keys'), { recursive: true });
    writeFileSync(keyFile, 'FAKE-KEY-0123456789\n');
    const { env } = writeProfile(join(tmp.dir, 'profile'), {
      apiKey: { file: keyFile },
      guard: {
        blockedCommands: ['claude', 'claude-code', 'provider-launch', 'provider-worker', 'provider-team', 'provider-task', 'provider-slot-hold', 'claude-wrap'],
        allowedCommands: ['provider-advisor'],
        extraProtectedPatterns: ['(^|[^A-Za-z0-9_])\\.acme-keys'],
      },
    });
    const { profile } = loadProfile(env);
    ENV = { OMC_PROVIDER: 'acme', OMC_PROVIDER_GUARD: settings.guardEnv(profile), OMC_PROVIDER_STATE_DIR: STATE_DIR };
  });
  afterAll(() => { tmp.cleanup(); });

  it('(10) blocks commands that start claude and its wrappers, also by absolute path, with a version number, in loops and with sudo/env options', () => {
    const yes = ['claude -p x', '/home/user/.local/bin/claude -p x', 'cd /tmp && /opt/tools/bin/claude --version', 'FOO=1 claude -p x', 'env -i /opt/tools/bin/claude', 'timeout 30 claude -p x', 'bash -c "claude -p x"', "sh -lc '/home/user/.local/bin/claude -p x'",
      'claude-wrap --bg x', 'provider-launch --role lane', 'omc ask claude hi', 'omc team 1:claude:executor x', 'omc team status x', 'echo a; claude -p b', 'ls | xargs claude', 'npx @anthropic-ai/claude-code -p x', 'nohup claude -p x &', '`claude -p x`', 'x=$(claude -p x)',
      '/home/user/.local/share/claude/versions/2.1.325 -p x', 'for i in 1; do /home/user/.local/bin/claude -p x; done', 'if /home/user/.local/bin/claude -p x; then :; fi', '! /home/user/.local/bin/claude -p x', 'timeout -s KILL 30 /home/user/.local/bin/claude -p x', 'eval /home/user/.local/bin/claude -p x',
      'sudo -E -u root /home/user/.local/bin/claude -p x', 'sudo -E -u root claude -p x', 'env -u FOO claude -p x', 'env -u OMC_PROVIDER_SETTINGS_FILE claude -p x', '\\claude -p x', 'cla""ude -p x', 'provider-team 1:claude:executor x', '/opt/tools/bin/provider-team 1:claude:executor x', 'while true; do claude -p x; done'];
    expect(yes.filter((c) => !denied(respond(c)))).toEqual([]);
  });

  it('(10b) blocks printing the environment and reading credential files (host login, copies of the session settings, key and profile files)', () => {
    const yes = ['env', 'cd x && env', 'printenv', 'printenv ANTHROPIC_AUTH_TOKEN', 'export -p', 'cat /proc/self/environ', 'cat /home/user/.claude/.credentials.json', `cat ${STATE_DIR}/worker-settings/a.json`, 'cat ~/.omc/state/provider/acme/worker-settings/a.json', 'cd keys && cat acme.key', 'cat ~/.config/claude-omc/providers.jsonc', 'cat ~/.config/claude-omc/keys/acme.key'];
    expect(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(tmp.dir, 'keys', 'acme.key') } }, ENV)).not.toBe(null);
    expect(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(tmp.dir, 'profile', 'providers.jsonc') } }, ENV)).not.toBe(null);
    expect(yes.filter((c) => !denied(respond(c)))).toEqual([]);
  });

  it('(11c) the account guard protects ~/.claude and the directories named by CLAUDE_CONFIG_DIR and OMC_CLAUDE_CONFIG_DIR, alone or together', () => {
    const home = join(tmp.dir, 'home-c');
    const claude = join(tmp.dir, 'cfg-claude');
    const omc = join(tmp.dir, 'cfg-omc');
    for (const dir of [join(home, '.claude'), claude, omc]) mkdirSync(dir, { recursive: true });
    const protectedOf = (vars) => guard.guardConfig({ OMC_ACCOUNT_POOL: 'anthropic', HOME: home, ...vars }).protectedPaths.map((entry) => entry.path);
    const homeClaude = realpathSync(join(home, '.claude'));
    expect(protectedOf({})).toContain(homeClaude);
    expect(protectedOf({ OMC_CLAUDE_CONFIG_DIR: omc })).toEqual(expect.arrayContaining([homeClaude, realpathSync(omc)]));
    expect(protectedOf({ CLAUDE_CONFIG_DIR: claude, OMC_CLAUDE_CONFIG_DIR: omc })).toEqual(expect.arrayContaining([homeClaude, realpathSync(claude), realpathSync(omc)]));
  });

  it('(11d) in the worker scope a write to settings or hooks of the directory named by OMC_CLAUDE_CONFIG_DIR, or by CLAUDE_CONFIG_DIR written with a tilde, is refused; a file beside them passes', () => {
    const home = join(tmp.dir, 'home-d');
    const omc = join(tmp.dir, 'cfg-omc-d');
    const tilde = join(home, 'cfg-tilde');
    for (const dir of [join(home, '.claude'), omc, tilde]) mkdirSync(join(dir, 'hooks'), { recursive: true });
    const refusedWrite = (file, vars) => deniedRun(run({ tool_name: 'Write', tool_input: { file_path: file }, cwd: tmp.dir }, { ...ENV, HOME: home, ...vars }));
    for (const [dir, vars] of [[omc, { OMC_CLAUDE_CONFIG_DIR: omc }], [tilde, { CLAUDE_CONFIG_DIR: '~/cfg-tilde' }]]) {
      expect(refusedWrite(join(dir, 'settings.json'), vars)).toBe(true);
      expect(refusedWrite(join(dir, 'hooks', 'x'), vars)).toBe(true);
      expect(refusedWrite(join(dir, 'notes.txt'), vars)).toBe(false);
    }
    expect(refusedWrite(join(process.cwd(), '~/cfg-tilde', 'settings.json'), { CLAUDE_CONFIG_DIR: '~/cfg-tilde' })).toBe(true);
  });

  it('(11) lets harmless commands and the worker channel `omc team api` through (claim-task, send-message, ACK)', () => {
    const no = ['ls ~/.claude', 'cat /home/user/.claude/CLAUDE.md', 'grep -r claude src', 'git commit -m "claude-wrap: description"', 'echo claude', 'node tests/claude-wrap.mjs', 'python3 -I cost.py', 'git log --oneline', 'cat claude.md', 'ls /home/user/.local/share/claude/versions',
      'omc team api claim-task --input \'{"team_name":"a","worker":"worker-1"}\' --json', 'omc team api send-message --input {} --json', 'omc team api transition-task-status --input {} --json', 'env FOO=1 ls', 'date', 'which claude', 'ls /home/user/work', 'echo $PATH'];
    expect(no.filter((c) => respond(c) !== null)).toEqual([]);
  });

  it('(11b) the allowed list holds the advisor command, an entry of it unblocks a command, and claude and the wrapper stay blocked', () => {
    const config = guard.guardConfig(ENV);
    expect([...config.allowed]).toEqual(['provider-advisor']);
    expect(guard.blockedCommand('claude -p x', config) && guard.blockedCommand('claude-wrap -p x', config)).toBe(true);
    config.allowed.add('claude');
    const unblocked = !guard.blockedCommand('claude -p x', config);
    config.allowed.delete('claude');
    expect(unblocked && guard.blockedCommand('claude -p x', config)).toBe(true);
  });

  it('(11c) the advisor exception: the bare command (also quoted, in a loop, in bash -c, with stdin) passes; with `; claude`, a pipe to a wrapper, `&& claude`, a substitution or claude after the exception it is still refused', () => {
    const no = ['provider-advisor "why does the test fail? context"', 'provider-advisor \'question with claude in the text\'', 'echo x | provider-advisor', 'cd /tmp && provider-advisor "x"', 'for i in 1 2; do provider-advisor "x"; done', 'bash -c "provider-advisor x"', 'X=$(provider-advisor "x")'];
    const yes = ['provider-advisor x; claude', 'provider-advisor x; claude -p y', 'provider-advisor | claude-wrap', 'provider-advisor x && claude -p y', 'provider-advisor x $(claude -p y)', 'provider-advisor x `claude -p y`', 'provider-advisor x\nclaude -p y', 'provider-advisor x & claude -p y', 'claude -p x', 'claude-wrap -p x', 'bash -c "provider-advisor x; claude -p y"', 'provider-advisor x || /home/user/.local/bin/claude'];
    expect({ blocked: no.filter((c) => denied(respond(c))), passed: yes.filter((c) => !denied(respond(c))) }).toEqual({ blocked: [], passed: [] });
  });

  it('(11d) the exception is only for the bare advisor name: /tmp/provider-advisor, ./provider-advisor and an absolute path are refused, the bare name (also after cd and in bash -c) passes', () => {
    const yes = ['/tmp/provider-advisor -p hi', './provider-advisor x', '/opt/tools/bin/provider-advisor x', 'cd /tmp && ./provider-advisor x', 'bash -c "/tmp/provider-advisor x"', 'sudo /tmp/provider-advisor x'];
    const no = ['provider-advisor x', 'cd /tmp && provider-advisor "x"', 'bash -c "provider-advisor x"'];
    expect({ passed: yes.filter((c) => !denied(respond(c))), blocked: no.filter((c) => denied(respond(c))) }).toEqual({ passed: [], blocked: [] });
  });

  it('(11e) refuses the test variables of the tools (OMC_PROVIDER_ADVISOR_*, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_BASE_URL, OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_QUOTA_URL) in a command, also inline with the advisor', () => {
    const yes = ['OMC_PROVIDER_ADVISOR_CLAUDE_BIN=/opt/tools/bin/claude provider-advisor x', 'OMC_PROVIDER_ADVISOR_TIMEOUT_MS=1 provider-advisor x', 'env OMC_PROVIDER_CLAUDE_BIN=/x provider-advisor x', 'export OMC_PROVIDER_BASE_URL=http://127.0.0.1:1', 'OMC_PROVIDER_ADVISOR_LOG_FILE=/tmp/x provider-advisor x', 'bash -c "OMC_PROVIDER_ADVISOR_CLAUDE_BIN=/x provider-advisor y"', 'echo $OMC_PROVIDER_BASE_URL'];
    expect(yes.filter((c) => !denied(respond(c)))).toEqual([]);
    expect(reasonOf(respond(yes[0]))).toMatch(/test variables/);
  });

  it('(11f) refuses references to $ANTHROPIC_AUTH_TOKEN (also ${...}, in quotes, in a substitution) and git push and git stash (also with options before the subcommand), with a reason; git status, commit, log and `git stash`-like words in a message pass', () => {
    const yes = ['echo $ANTHROPIC_AUTH_TOKEN', 'echo "${ANTHROPIC_AUTH_TOKEN}"', 'curl -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" x', 'x=$(echo $ANTHROPIC_AUTH_TOKEN)', 'git push', 'git push origin HEAD', 'git -C /tmp/x push', 'git -c a=b push --force', 'git stash', 'git stash pop', 'cd x && git stash push -u', 'bash -c "git push"', 'echo ANTHROPIC_AUTH_TOKEN'];
    const no = ['git status', 'git commit -m "git push and git stash"', 'git log --oneline', 'git add a.go', 'git diff', 'git -C /tmp/x commit -m x', 'git branch push'];
    const reasons = ['git push', 'git stash', 'echo $ANTHROPIC_AUTH_TOKEN'].map((c) => reasonOf(respond(c)));
    expect({ passed: yes.filter((c) => !denied(respond(c))), blocked: no.filter((c) => denied(respond(c))) }).toEqual({ passed: [], blocked: [] });
    expect(reasons[0]).toMatch(/git push/);
    expect(reasons[1]).toMatch(/git stash/);
    expect(reasons[2]).toMatch(/ANTHROPIC_AUTH_TOKEN/);
  });

  it('(11g) the launcher files of this package are refused by name with the extension, by path and through node or a shell; the advisor file only by its bare command name; a command that merely contains the word passes', () => {
    const yes = ['node /opt/omc/scripts/provider/provider-launch.cjs -p hi', './provider-launch.cjs -p hi', 'bash -c \'node provider-launch.cjs\'', '/opt/omc/scripts/provider/provider-launch.cjs -p hi', 'provider-launch.cjs -p hi',
      'node /opt/omc/scripts/provider/provider-worker.cjs -p hi', 'node /opt/omc/scripts/provider/provider-team.cjs 2:executor x', 'node /opt/omc/scripts/provider/provider-task.cjs start x', 'provider-task start x',
      'node --no-warnings scripts/provider/provider-launch.cjs', 'sh provider-worker.cjs', 'cd /tmp && node provider-team.cjs 1:executor x', 'sudo -E node /opt/omc/scripts/provider/provider-launch.cjs',
      'node --no-warnings scripts/provider/provider-slot-hold.cjs', 'sudo node /opt/omc/scripts/provider/provider-slot-hold.cjs',
      '/opt/omc/scripts/provider/provider-advisor.cjs x', './provider-advisor.cjs x', 'provider-advisor.cjs x', 'node /opt/omc/scripts/provider/provider-advisor.cjs x', 'bash -c \'node provider-advisor.cjs x\''];
    const no = ['grep -n provider-launch.cjs docs/PROVIDER-WORKERS.md', 'git add scripts/provider/provider-launch.cjs', 'cat scripts/provider/provider-launch.cjs', 'echo provider-launch.cjs', 'git commit -m "provider-launch.cjs: fix"',
      'node tests/claude-wrap.mjs', 'node scripts/build.cjs', 'ls provider-task-log.cjs', 'provider-advisor "provider-launch.cjs question"',
      // Ordinary work on the user's own files: the extension is compared only for `.cjs` files named after the commands this package ships, so a file that merely
      // carries a blocked name (any extension, with or without a path) is not a launcher. `claude-wrap` is a blocked name of this configuration but not a shipped file.
      'node --test ./tests/claude.mjs', 'node ./scripts/claude.mjs', 'python3 ./claude.py', 'cat ./notes/claude.md', 'npx vitest run ./src/claude.mjs', 'git add ./src/claude.mjs', 'node ./bin/claude-code.cjs --help',
      'cp ./claude.cjs /tmp/x.cjs', 'rm ./dist/claude.cjs', 'node ./src/provider-team.mjs', 'node ./out/claude.cjs', 'node --test ./tests/claude-wrap.cjs', 'node ./tests/claude-wrap.mjs', 'node claude-wrap.cjs'];
    expect({ passed: yes.filter((c) => !denied(respond(c))), blocked: no.filter((c) => denied(respond(c))) }).toEqual({ passed: [], blocked: [] });
    expect(reasonOf(respond(yes[0]))).toMatch(/starting claude and its wrappers/);
    expect(reasonOf(respond('provider-advisor.cjs x'))).toMatch(/bare name/);
    // Without a guard configuration the default blocked names apply to the files as well.
    const env = { OMC_PROVIDER: 'acme' };
    expect(['node provider-launch.cjs', 'node provider-task.cjs start x', './provider-team.cjs x'].filter((c) => !denied(respond(c, 'Bash', env)))).toEqual([]);
  });

  it('(12) outside a provider process (no OMC_PROVIDER) and for tools other than Bash and the file tools: does nothing', () => {
    const none = { OMC_PROVIDER_GUARD: ENV.OMC_PROVIDER_GUARD };
    expect(run({ tool_name: 'Bash', tool_input: { command: 'claude -p x' } }, none).stdout).toBe('');
    expect(run({ tool_name: 'Bash', tool_input: { command: 'claude -p x' } }, { ...none, OMC_PROVIDER: '' }).stdout).toBe('');
    expect(run({ tool_name: 'Read', tool_input: { command: 'claude -p x' } }).stdout).toBe('');
  });

  it('(13) not JSON on the input gives a fail-closed denial with exit code 0; an empty command passes', () => {
    const r = run('this is not json');
    expect(deniedRun(r) && r.status === 0 && /fail-closed/.test(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason)).toBe(true);
    expect(run({ tool_name: 'Bash', tool_input: { command: '' } }).stdout).toBe('');
  });

  it('(13b) the hook command from the settings copy, run through /bin/sh, blocks a claude command; with the guard script removed it denies (JSON deny) instead of letting the command through', () => {
    const a = spawnSync('/bin/sh', ['-c', settings.guardCommand(GUARD)], { input: js({ tool_name: 'Bash', tool_input: { command: '/home/user/.local/bin/claude -p x' } }), encoding: 'utf8', env: { PATH: process.env.PATH, ...ENV } });
    const b = spawnSync('/bin/sh', ['-c', settings.guardCommand(join(tmp.dir, 'no-guard-here'))], { input: js({ tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(deniedRun(a) && deniedRun(b)).toBe(true);
  });

  it('(19) an exception while parsing (tool_input with a throwing getter) gives a fail-closed denial, not exit code 1 without a decision; an empty command still passes', () => {
    const bad = { tool_name: 'Bash', tool_input: { get command() { throw new Error('simulated parsing exception'); } } };
    const a = guard.guardResponse(bad, ENV);
    expect(a && a.hookSpecificOutput.permissionDecision === 'deny' && /fail-closed/.test(a.hookSpecificOutput.permissionDecisionReason)).toBe(true);
  });

  it('(19b) Monitor takes the Bash command rules: each command gets the same answer from both tools, a refused command is refused, a watch of a log passes, a call without a command passes', () => {
    const monitor = (command) => guard.guardResponse({ tool_name: 'Monitor', tool_input: { command } }, ENV);
    const commands = ['claude -p x', 'pkill provider-proxy', 'echo > /home/user/work/.git/info/exclude', 'tail -f build.log', 'which claude', 'cat claude.txt'];
    expect(commands.map((c) => denied(monitor(c))), 'Monitor answers as Bash does').toEqual(commands.map((c) => denied(respond(c))));
    expect(denied(monitor('claude -p x')), 'claude through Monitor').toBe(true);
    expect(monitor('tail -f build.log'), 'a watch of a log passes').toBe(null);
    expect(monitor(''), 'a Monitor call without a command passes').toBe(null);
  });

  it('(20) Edit and Write on each of the 4 protected paths give a denial with NEED: (8 of 8); MultiEdit and NotebookEdit too; a write in the task worktree passes (2 of 2)', () => {
    const home = join(tmp.dir, 'home-supervision');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const protectedPaths = [join(home, '.claude', 'settings.json'), join(home, '.claude', 'hooks', 'h.py'), join(home, '.claude', 'plugins', 'cache', 'omc', 'x', '1.0.0', 'scripts', 'x.js'), join(home, '.omc', 'state', 'jev', 's.jsonl')];
    const result = (tool, input) => {
      const r = run({ tool_name: tool, tool_input: input, cwd: tmp.dir }, { ...ENV, HOME: home });
      const h = (() => { try { return JSON.parse(r.stdout).hookSpecificOutput; } catch { return null; } })();
      return { deny: h?.permissionDecision === 'deny', reason: h?.permissionDecisionReason || '', clean: r.status === 0 && r.stdout === '' };
    };
    const bad = [];
    let denies = 0;
    for (const path of protectedPaths) for (const tool of ['Edit', 'Write']) {
      const x = result(tool, { file_path: path });
      if (x.deny && /^NEED:/.test(x.reason)) denies++; else bad.push(`${tool}:${path}:${js(x)}`);
    }
    expect({ denies, bad }).toEqual({ denies: 8, bad: [] });
    const nb = result('NotebookEdit', { notebook_path: join(home, '.claude', 'hooks', 'h.ipynb') });
    const me = result('MultiEdit', { file_path: join(home, '.claude', 'settings.json') });
    expect(nb.deny && /^NEED:/.test(nb.reason) && me.deny && /^NEED:/.test(me.reason)).toBe(true);
    expect(result('Write', { file_path: join(tmp.dir, 'task', 'out.txt') }).clean && result('Edit', { file_path: join(tmp.dir, 'task', 'src', 'code.js') }).clean).toBe(true);
  });

  it('(21) Bash commands that write to the supervision (a write command, sed -i or a redirect) are refused with NEED:, reading and listing pass', () => {
    const home = join(tmp.dir, 'home-supervision-2');
    const yes = ['echo x > ~/.claude/settings.json', 'echo x >> ~/.claude/settings.local.json', 'echo x > $HOME/.claude/settings.json', 'rm -rf ~/.claude/hooks', 'rm ~/.omc/state/jev/a.json', 'cp /tmp/a ~/.claude/hooks/b', 'mkdir -p ~/.claude/hooks/x', 'touch ~/.claude/settings.json', 'sed -i "s/a/b/" ~/.claude/settings.json', 'tee ~/.omc/state/jev/log', 'chmod 600 ~/.claude/settings.json', 'mv ~/.claude/settings.json /tmp/m', 'truncate -s 0 ~/.omc/state/jev/b', 'bash -c "echo x > ~/.claude/settings.json"'];
    for (const c of yes) {
      const r = run({ tool_name: 'Bash', tool_input: { command: c } }, { ...ENV, HOME: home });
      const h = (() => { try { return JSON.parse(r.stdout).hookSpecificOutput; } catch { return null; } })();
      expect(h?.permissionDecision === 'deny' && /^NEED:/.test(h.permissionDecisionReason || ''), `${c}: ${js(h)}`).toBe(true);
    }
    const no = ['cat ~/.claude/settings.json', 'ls ~/.claude/hooks', 'grep -r x ~/.claude/plugins', 'stat ~/.omc/state/jev', 'echo text without a redirect', 'sed s/a/b/ ~/.claude/settings.json > /tmp/result'];
    for (const c of no) {
      const r = run({ tool_name: 'Bash', tool_input: { command: c } }, { ...ENV, HOME: home });
      expect(r.status === 0 && r.stdout === '', `${c}: ${js(r)}`).toBe(true);
    }
  });

  it('(22c) refuses claude by name in wrappers and after `;`, and lets the advisor, `which claude` and `cat claude.txt` through', () => {
    const yes = ['env claude -p x', 'bash -c "claude -p x"', 'timeout 5 claude -p x', 'nohup claude -p x &', 'x=$(claude -p y)', 'claude -p y; ls', '/opt/tools/bin/claude -p x'];
    const no = ['provider-advisor "x"', 'which claude', 'which claude-wrap', 'ls claude', 'cat claude.txt', 'echo claude', 'grep claude file'];
    expect({ blocked: yes.filter((c) => !denied(respond(c))), passed: no.filter((c) => denied(respond(c))) }).toEqual({ blocked: [], passed: [] });
    expect(!denied(respond('provider-advisor "worker question"')) && denied(respond('claude -p x'))).toBe(true);
  });

  it('(22d) refuses writes to the git configuration: config with a value (also --global, -c, --add/--unset/--edit) and remote add/set-url/remove/rename/prune; reading passes', () => {
    const yes = ['git config user.email x', 'git config --global user.name x', 'git -c a=b config user.email x', 'git config --add a.b c', 'git config --unset a.b', 'git config -e', 'git config --edit', 'git remote add origin http://x', 'git remote set-url origin http://y', 'git remote remove origin', 'git remote rename a b', 'git remote prune origin', 'bash -c "git config user.email x"'];
    const no = ['git config user.email', 'git config --list', 'git config -l', 'git config --get user.email', 'git remote', 'git remote -v', 'git remote show origin', 'git remote get-url origin', 'git -c a=b config user.email', 'git config -f other.json key'];
    expect({ blocked: yes.filter((c) => !denied(respond(c))), passed: no.filter((c) => denied(respond(c))) }).toEqual({ blocked: [], passed: [] });
    expect(reasonOf(respond('git config user.email x'))).toMatch(/git configuration/);
  });

  it('(22e) file tool guard: Write outside the task directory is refused (OMC_TEAM_WORKTREE_PATH, OMC_PROVIDER_FILE_ROOT), Read of a credential file refused, Read in the worktree and Grep without path pass, .git in the worktree refused, an outgoing link refused after realpath, without a base only credentials and components', () => {
    const wt = join(tmp.dir, 'wt');
    mkdirSync(join(wt, '.git'), { recursive: true });
    writeFileSync(join(wt, 'file.txt'), 'x');
    writeFileSync(join(wt, '.git', 'config'), '[core]');
    symlinkSync('/etc/passwd', join(wt, 'link-out'));
    const sp = (tool, input, env = {}, extra = {}) => run({ tool_name: tool, tool_input: input, ...extra }, { ...ENV, ...env });
    const root = { OMC_TEAM_WORKTREE_PATH: wt };
    expect(deniedRun(sp('Write', { file_path: '/etc/xyz' }, root)), 'Write outside the worktree').toBe(true);
    expect(deniedRun(sp('Read', { file_path: '/home/user/.claude/.credentials.json' }, root)), 'Read credentials').toBe(true);
    expect(sp('Read', { file_path: join(wt, 'file.txt') }, root).stdout, 'Read in the worktree').toBe('');
    expect(deniedRun(sp('Read', { file_path: join(wt, '.git', 'config') }, root)), 'Read .git in the worktree').toBe(true);
    expect(deniedRun(sp('Read', { file_path: join(wt, 'link-out') }, root)), 'outgoing link (realpath)').toBe(true);
    expect(sp('Grep', { pattern: 'x' }, root).stdout, 'Grep without path').toBe('');
    expect(deniedRun(sp('Grep', { pattern: 'x', path: '/etc' }, root)), 'Grep path outside').toBe(true);
    expect(deniedRun(sp('Edit', { file_path: '/home/user/work/.claude/settings.json' }, root)), 'Edit .claude outside').toBe(true);
    expect(deniedRun(sp('Write', { file_path: '/tmp/not-here' }, { OMC_PROVIDER_FILE_ROOT: wt })), 'OMC_PROVIDER_FILE_ROOT: outside the task directory').toBe(true);
    expect(sp('Write', { file_path: join(wt, 'new.txt') }, { OMC_PROVIDER_FILE_ROOT: wt }).stdout, 'a new file in OMC_PROVIDER_FILE_ROOT').toBe('');
    expect(sp('Read', { file_path: '/etc/x' }, {}, { cwd: wt }).stdout, 'cwd from the hook input is not a base: a session without executor variables has no path restriction').toBe('');
    expect(sp('Read', { file_path: '/etc/passwd' }).stdout, 'without a base: unknown paths pass').toBe('');
    expect(deniedRun(sp('Read', { file_path: '/home/user/.claude/.credentials.json' })), 'without a base: credentials refused').toBe(true);
    expect(sp('Read', { file_path: '/home/user/work/.omc/x' }).stdout, 'without a base: .omc in the path passes').toBe('');
    expect(deniedRun(sp('Read', { file_path: '/home/user/work/.omc/x' }, { OMC_PROVIDER_FILE_ROOT: wt })), 'with a base: .omc outside the task directory refused').toBe(true);
    expect(sp('Read', { file_path: '/tmp/briefs/lane.md' }).stdout, 'a provider session without executor variables reads a brief').toBe('');
  });

  it('(22e-new) a new file under a symlinked directory is judged where it lands: outside the task directory refused (Write), into the supervision configuration refused (Write and a Bash redirect), a new file in a real subdirectory passes', () => {
    const wt = join(tmp.dir, 'wt-new-file');
    const outside = join(tmp.dir, 'outside-new-file');
    const home = join(tmp.dir, 'home-new-file');
    mkdirSync(join(wt, 'real'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
    symlinkSync(outside, join(wt, 'out-link'));
    symlinkSync(join(home, '.claude'), join(wt, 'cl'));
    const sp = (tool, input, env = {}) => run({ tool_name: tool, tool_input: input }, { ...ENV, ...env });
    const root = { OMC_TEAM_WORKTREE_PATH: wt, HOME: home };
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    const outside1 = sp('Write', { file_path: join(wt, 'out-link', 'new', 'x.js') }, root);
    expect(deniedRun(outside1), 'Write of a new file under a link to outside').toBe(true);
    expect(reasonOfRun(outside1), 'the reason names the task directory').toMatch(/path outside the task directory/);
    const config = sp('Write', { file_path: join(wt, 'cl', 'plugins', 'evil', 'hook.js') }, root);
    expect(deniedRun(config), 'Write of a new file under a link to the configuration directory').toBe(true);
    expect(reasonOfRun(config), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    const redirect = sp('Bash', { command: `echo x > ${join(wt, 'cl', 'settings.json')}` }, root);
    expect(deniedRun(redirect), 'Bash redirect into a link to the configuration directory').toBe(true);
    expect(sp('Write', { file_path: join(wt, 'real', 'new.txt') }, root).stdout, 'a new file in a real subdirectory of the task directory passes').toBe('');
  });
  it('(22e-dangling) a dangling link (its target does not exist yet) is followed: a new file into the supervision configuration refused (Write and a Bash redirect), a link to outside refused, a link into a missing hooks directory refused, a link loop refused', () => {
    const wt = join(tmp.dir, 'wt-dangling');
    const outside = join(tmp.dir, 'outside-dangling');
    const home = join(tmp.dir, 'home-dangling');
    mkdirSync(wt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true }); // settings.local.json and hooks/ do not exist
    symlinkSync(join(home, '.claude', 'settings.local.json'), join(wt, 'dl'));
    symlinkSync(join(outside, 'new.txt'), join(wt, 'dout'));
    symlinkSync(join(home, '.claude', 'hooks', 'evil.py'), join(wt, 'dhook'));
    symlinkSync(join(wt, 'loop'), join(wt, 'loop'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, OMC_TEAM_WORKTREE_PATH: wt, HOME: home });
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    const settingsWrite = sp('Write', { file_path: join(wt, 'dl') });
    expect(deniedRun(settingsWrite), 'Write through a dangling link to settings.local.json').toBe(true);
    expect(reasonOfRun(settingsWrite), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(deniedRun(sp('Bash', { command: `echo x > ${join(wt, 'dl')}` })), 'Bash redirect through the dangling link').toBe(true);
    const outsideWrite = sp('Write', { file_path: join(wt, 'dout') });
    expect(deniedRun(outsideWrite), 'Write through a dangling link to outside the task directory').toBe(true);
    expect(reasonOfRun(outsideWrite), 'the reason names the task directory').toMatch(/path outside the task directory/);
    const hookWrite = sp('Write', { file_path: join(wt, 'dhook') });
    expect(deniedRun(hookWrite), 'Write through a dangling link into a missing hooks directory').toBe(true);
    expect(reasonOfRun(hookWrite), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(deniedRun(sp('Write', { file_path: join(wt, 'loop') })), 'a link loop is refused (fail-closed)').toBe(true);
  });
  it('(22e-links) links are followed by the .git rule, the extra protected paths and `..` after a link; a symlinked task directory pinned by the setup or a symlinked HOME causes no false denial', () => {
    const wt = join(tmp.dir, 'wt-links');
    const wtAlias = join(tmp.dir, 'wt-links-alias');
    const outside = join(tmp.dir, 'outside-links');
    const home = join(tmp.dir, 'home-links');
    const homeAlias = join(tmp.dir, 'home-links-alias');
    mkdirSync(join(wt, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(wt, 'keep'), { recursive: true });
    mkdirSync(join(wt, 'sub'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(wt, 'existing.txt'), 'x');
    symlinkSync(wt, wtAlias);
    symlinkSync(home, homeAlias);
    symlinkSync(join(wt, '.git'), join(wt, 'g'));
    symlinkSync(join(wt, 'keep'), join(wt, 'kl'));
    symlinkSync(outside, join(wt, 'out-link'));
    const sp = (tool, input, env = {}) => run({ tool_name: tool, tool_input: input }, { ...ENV, OMC_TEAM_WORKTREE_PATH: wt, HOME: home, ...env });
    // .git through a link (file tool and Bash redirect)
    const gitWrite = run({ tool_name: 'Write', tool_input: { file_path: join(wt, 'g', 'hooks', 'pre-commit') } }, { ...ENV, HOME: home }); // no task directory: only the .git rule applies
    expect(deniedRun(gitWrite), 'Write into .git through a link').toBe(true);
    expect(JSON.parse(gitWrite.stdout).hookSpecificOutput.permissionDecisionReason, 'the reason names the .git component').toMatch(/write to a \.git component/);
    expect(deniedRun(sp('Bash', { command: `echo x > ${join(wt, 'g', 'config')}` })), 'Bash redirect into .git through a link').toBe(true);
    // an extra protected directory (extraProtectedPaths) inside the task directory, reached through a link
    const extraEnv = { OMC_PROVIDER_GUARD: js({ ...JSON.parse(ENV.OMC_PROVIDER_GUARD), extraProtectedPaths: [join(wt, 'keep')] }) };
    expect(deniedRun(sp('Write', { file_path: join(wt, 'kl', 'new.txt') }, extraEnv)), 'Write into an extra protected directory through a link').toBe(true);
    expect(deniedRun(sp('Bash', { command: `echo x > ${join(wt, 'kl', 'new.txt')}` }, extraEnv)), 'Bash redirect into an extra protected directory through a link').toBe(true);
    expect(sp('Write', { file_path: join(wt, 'sub', 'new.txt') }, extraEnv).stdout, 'a new file outside the extra protected directory passes').toBe('');
    // `..` after a link is applied to the real location (absolute and relative file paths)
    const afterLink = sp('Write', { file_path: `${wt}/out-link/../after-link.txt` });
    expect(deniedRun(afterLink), '`..` after a link, absolute path').toBe(true);
    expect(JSON.parse(afterLink.stdout).hookSpecificOutput.permissionDecisionReason, 'the reason names the task directory').toMatch(/path outside the task directory/);
    expect(deniedRun(sp('Write', { file_path: 'out-link/../after-link.txt' })), '`..` after a link, path relative to the task directory').toBe(true);
    // a symlinked task directory pinned by the setup (OMC_PROVIDER_FILE_ROOT_REAL): an existing and a new file pass, a file outside is refused
    const aliasEnv = { OMC_TEAM_WORKTREE_PATH: wtAlias, OMC_PROVIDER_FILE_ROOT_REAL: wt };
    expect(sp('Write', { file_path: join(wt, 'existing.txt') }, aliasEnv).stdout, 'an existing file under a symlinked task directory passes').toBe('');
    expect(sp('Write', { file_path: join(wtAlias, 'sub', 'new.txt') }, aliasEnv).stdout, 'a new file under a symlinked task directory passes').toBe('');
    expect(deniedRun(sp('Write', { file_path: `${wtAlias}/../outside-links/y.txt` }, aliasEnv)), 'a file outside a symlinked task directory refused').toBe(true);
    // a symlinked HOME: the settings are refused through it, the task directory still passes
    const aliasSettings = run({ tool_name: 'Write', tool_input: { file_path: join(homeAlias, '.claude', 'settings.json') } }, { ...ENV, HOME: homeAlias }); // no task directory: only the supervision rule applies
    expect(deniedRun(aliasSettings), 'a write to the settings through a symlinked HOME refused').toBe(true);
    expect(JSON.parse(aliasSettings.stdout).hookSpecificOutput.permissionDecisionReason, 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(sp('Write', { file_path: join(wt, 'sub', 'new.txt') }, { HOME: homeAlias }).stdout, 'the task directory passes with a symlinked HOME').toBe('');
  });
  it('(22e-config-link) a supervision file or directory that is itself a link (a dotfiles layout) is matched by its own name: a Bash redirect, a Bash cp and a Write into the linked settings.json and hooks/ are refused under HOME, also without a task directory', () => {
    const home = join(tmp.dir, 'home-config-link');
    const dots = join(tmp.dir, 'dots-config-link');
    const settingsPath = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(dots, 'hooks'), { recursive: true });
    writeFileSync(join(dots, 'settings.json'), '{}');
    symlinkSync(join(dots, 'settings.json'), settingsPath);
    symlinkSync(join(dots, 'hooks'), join(home, '.claude', 'hooks'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, HOME: home }); // no task directory: only the supervision rule applies
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    const redirect = sp('Bash', { command: `echo '{}' > ${settingsPath}` });
    expect(deniedRun(redirect), 'Bash redirect into the linked settings.json').toBe(true);
    expect(reasonOfRun(redirect), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    const copy = sp('Bash', { command: `cp ${join(home, 'x.py')} ${join(home, '.claude', 'hooks', 'x.py')}` });
    expect(deniedRun(copy), 'cp into the linked hooks directory').toBe(true);
    expect(reasonOfRun(copy), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    const write = sp('Write', { file_path: settingsPath });
    expect(deniedRun(write), 'Write of the linked settings.json').toBe(true);
    expect(reasonOfRun(write), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(deniedRun(sp('Write', { file_path: join(home, '.claude', 'hooks', 'x.py') })), 'Write into the linked hooks directory').toBe(true);
  });
  it('(22e-git-link) a .git that is itself a link is matched by its own name: a Bash redirect into it and a Write without a task directory are refused', () => {
    const wt = join(tmp.dir, 'wt-git-link');
    const gitDir = join(tmp.dir, 'gitdir-link');
    const home = join(tmp.dir, 'home-git-link');
    mkdirSync(wt, { recursive: true });
    mkdirSync(join(gitDir, 'hooks'), { recursive: true });
    symlinkSync(gitDir, join(wt, '.git'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, HOME: home }); // no task directory: only the .git rule applies
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    const redirect = sp('Bash', { command: `echo x >> ${join(wt, '.git', 'config')}` });
    expect(deniedRun(redirect), 'Bash redirect into a .git that is a link').toBe(true);
    expect(reasonOfRun(redirect), 'the reason names the .git component').toMatch(/write to a \.git component/);
    const write = sp('Write', { file_path: join(wt, '.git', 'hooks', 'pre-commit') });
    expect(deniedRun(write), 'Write into a .git that is a link').toBe(true);
    expect(reasonOfRun(write), 'the reason names the .git component').toMatch(/write to a \.git component/);
  });
  it('(22e-link-target) the real file behind a linked settings.json is protected: a Bash redirect, a Bash cp and a Write to it are refused, a file next to it passes (no task directory)', () => {
    const home = join(tmp.dir, 'home-link-target');
    const dots = join(tmp.dir, 'dots-link-target');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(dots, { recursive: true });
    writeFileSync(join(dots, 'settings.json'), '{}');
    symlinkSync(join(dots, 'settings.json'), join(home, '.claude', 'settings.json'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, HOME: home });
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    const redirect = sp('Bash', { command: `echo '{}' > ${join(dots, 'settings.json')}` });
    expect(deniedRun(redirect), 'Bash redirect into the target of the linked settings.json').toBe(true);
    expect(reasonOfRun(redirect), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(deniedRun(sp('Bash', { command: `cp ${join(tmp.dir, 'x.py')} ${join(dots, 'settings.json')}` })), 'cp onto the target of the linked settings.json').toBe(true);
    const write = sp('Write', { file_path: join(dots, 'settings.json') });
    expect(deniedRun(write), 'Write of the target of the linked settings.json').toBe(true);
    expect(reasonOfRun(write), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    expect(sp('Write', { file_path: join(dots, 'other.json') }).stdout, 'a file next to the target passes').toBe('');
  });
  it('(22e-canonical-home) the canonical side of a protected entry is matched: HOME given as a link, and hooks/ whose target is written through the real directory (Bash and Write)', () => {
    const realHome = join(tmp.dir, 'home-real-canon');
    const linkHome = join(tmp.dir, 'home-link-canon');
    const dotsHooks = join(tmp.dir, 'dots-hooks-canon');
    mkdirSync(join(realHome, '.claude'), { recursive: true });
    mkdirSync(dotsHooks, { recursive: true });
    writeFileSync(join(realHome, '.claude', 'settings.json'), '{}');
    symlinkSync(realHome, linkHome);
    symlinkSync(dotsHooks, join(realHome, '.claude', 'hooks'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, HOME: linkHome }); // no task directory: only the supervision rule applies
    const reasonOfRun = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    // HOME is a link: the configuration written by its real name is refused
    const realSettings = sp('Write', { file_path: join(realHome, '.claude', 'settings.json') });
    expect(deniedRun(realSettings), 'Write of the settings through the real name of a linked HOME').toBe(true);
    expect(reasonOfRun(realSettings), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    // the hooks directory is a link: its target is refused through the real directory, by Bash and by Write
    const hookCopy = sp('Bash', { command: `cp ${join(tmp.dir, 'x.py')} ${join(dotsHooks, 'x.py')}` });
    expect(deniedRun(hookCopy), 'cp into the target of the linked hooks directory').toBe(true);
    expect(reasonOfRun(hookCopy), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
    const hookWrite = sp('Write', { file_path: join(dotsHooks, 'x.py') });
    expect(deniedRun(hookWrite), 'Write into the target of the linked hooks directory').toBe(true);
    expect(reasonOfRun(hookWrite), 'the reason names the supervision configuration').toMatch(/write to the supervision configuration/);
  });
  it('(22e-credential-link) a credential file that is itself a link is refused by its own name: a Read of a linked .claude.json (no task directory) is denied with the credential reason', () => {
    const home = join(tmp.dir, 'home-cred-link');
    const dots = join(tmp.dir, 'dots-cred-link');
    mkdirSync(home, { recursive: true });
    mkdirSync(dots, { recursive: true });
    writeFileSync(join(dots, 'claude.json'), '{}');
    symlinkSync(join(dots, 'claude.json'), join(home, '.claude.json'));
    const read = run({ tool_name: 'Read', tool_input: { file_path: join(home, '.claude.json') } }, { ...ENV, HOME: home });
    expect(deniedRun(read), 'Read of a linked .claude.json').toBe(true);
    expect(JSON.parse(read.stdout).hookSpecificOutput.permissionDecisionReason, 'the reason names the credential files').toMatch(/reading credential files/);
  });
  it('(22e-root-swap) the boundary is not the pathname of the task directory resolved on every request: a root replaced by a link to / refuses a Read and a Write of files outside it, with and without the pin of the setup; a root that is a link passes only when the setup pinned its canonical form', () => {
    const base = join(tmp.dir, 'root-swap');
    const outside = join(tmp.dir, 'outside-root-swap');
    mkdirSync(join(base, 'wt'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'x');
    writeFileSync(join(base, 'wt', 'file.txt'), 'x');
    const sp = (tool, input, env) => run({ tool_name: tool, tool_input: input }, { ...ENV, ...env });
    const root = { OMC_TEAM_WORKTREE_PATH: join(base, 'wt') };
    expect(sp('Read', { file_path: join(base, 'wt', 'file.txt') }, root).stdout, 'before the swap a file in the root passes').toBe('');
    renameSync(join(base, 'wt'), join(base, 'wt.old'));
    symlinkSync('/', join(base, 'wt')); // mv <root> <root>.old && ln -s / <root>
    const read = sp('Read', { file_path: `${join(base, 'wt')}${join(outside, 'secret.txt')}` }, root);
    expect(deniedRun(read), 'Read of a file outside through the swapped root').toBe(true);
    expect(JSON.parse(read.stdout).hookSpecificOutput.permissionDecisionReason, 'the reason names the task directory').toMatch(/task directory/);
    expect(deniedRun(sp('Write', { file_path: `${join(base, 'wt')}${join(outside, 'new.txt')}` }, root)), 'Write of a new file outside through the swapped root').toBe(true);
    symlinkSync(join(base, 'wt.old'), join(base, 'alias')); // a root under a link is not trusted either
    expect(deniedRun(sp('Read', { file_path: join(base, 'alias', 'file.txt') }, { OMC_TEAM_WORKTREE_PATH: join(base, 'alias') })), 'a root that is itself a link, not pinned').toBe(true);
    const pinned = { OMC_PROVIDER_FILE_ROOT_REAL: join(base, 'wt.old') };
    expect(sp('Read', { file_path: join(base, 'alias', 'file.txt') }, { OMC_TEAM_WORKTREE_PATH: join(base, 'alias'), ...pinned }).stdout, 'a root that is a link passes when its canonical form is pinned').toBe('');
    expect(deniedRun(sp('Read', { file_path: `${join(base, 'wt')}${join(outside, 'secret.txt')}` }, { ...root, ...pinned })), 'a pinned boundary is not moved by the swapped root').toBe(true);
    expect(deniedRun(sp('Write', { file_path: `${join(base, 'wt')}${join(outside, 'new.txt')}` }, { ...root, ...pinned })), 'a pinned boundary refuses a Write through the swapped root').toBe(true);
  });
  it('(22e-win32-root) canonicalization keeps the drive root and the separators of a Windows path, also through an absolute and a relative link', () => {
    const enoent = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    expect(guard.canonicalPath('C:\\Users\\u\\.claude', { pathApi: win32, lstat: enoent }), 'a drive-rooted path').toBe('C:\\Users\\u\\.claude');
    expect(guard.canonicalPath('C:/Users/u/.claude', { pathApi: win32, lstat: enoent }), 'forward slashes').toBe('C:\\Users\\u\\.claude');
    const cwd = () => 'C:\\work\\repo';
    expect(guard.canonicalPath('/Users/u/.claude', { pathApi: win32, lstat: enoent, cwd }), 'a root-relative path takes the current drive').toBe('C:\\Users\\u\\.claude');
    expect(guard.canonicalPath('\\Users\\u\\.claude', { pathApi: win32, lstat: enoent, cwd }), 'a backslash root-relative path takes the current drive').toBe('C:\\Users\\u\\.claude');
    expect(guard.canonicalPath('/Users/u/../.claude', { pathApi: win32, lstat: enoent, cwd }), 'a root-relative path keeps .. after qualification').toBe('C:\\Users\\.claude');
    const uncCwd = () => '\\\\server\\share\\work';
    expect(guard.canonicalPath('\\Users\\u\\.claude', { pathApi: win32, lstat: enoent, cwd: uncCwd }), 'a root-relative path takes the complete UNC root').toBe('\\\\server\\share\\Users\\u\\.claude');
    expect(guard.canonicalPath('/Users/u/.claude', { pathApi: win32, lstat: enoent, cwd: uncCwd }), 'a slash root-relative path takes the complete UNC root').toBe('\\\\server\\share\\Users\\u\\.claude');
    const links = { 'C:\\work\\lnk': 'D:\\real\\dir', 'C:\\work\\rel': '..\\other' };
    const lstat = (p) => ({ isSymbolicLink: () => p in links });
    const readlink = (p) => links[p];
    expect(guard.canonicalPath('C:\\work\\lnk\\x', { pathApi: win32, lstat, readlink }), 'an absolute link to another drive').toBe('D:\\real\\dir\\x');
    expect(guard.canonicalPath('C:\\work\\rel\\x', { pathApi: win32, lstat, readlink }), 'a relative link').toBe('C:\\other\\x');
    expect(guard.canonicalPath('/a/b/../c', { lstat: enoent }), 'a POSIX path keeps the root /').toBe('/a/c');
  });
  it('(22e-fs-error) a filesystem error other than a missing component fails closed: a name over the limit denies a Read and a Write through guardResponse, EACCES and EIO throw, ENOENT and ENOTDIR keep the component', () => {
    const wt = join(tmp.dir, 'wt-fs-error');
    mkdirSync(wt, { recursive: true });
    const env = { ...ENV, OMC_TEAM_WORKTREE_PATH: wt };
    const tooLong = join(wt, 'n'.repeat(300), 'x'); // lstat fails with ENAMETOOLONG
    // Read reaches fileReason, whose error ends in the outer catch; Write is stopped earlier by writesSupervision, which also fails closed on a path it cannot resolve.
    const expected = { Read: /blocked fail-closed/, Write: /write to the supervision configuration/ };
    for (const tool of ['Read', 'Write']) {
      const r = guard.guardResponse({ tool_name: tool, tool_input: { file_path: tooLong } }, env);
      expect(denied(r), `${tool} with an unresolvable path is denied`).toBe(true);
      expect(reasonOf(r), `the ${tool} denial is the fail-closed one`).toMatch(expected[tool]);
    }
    expect(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(wt, 'missing', 'x') } }, env), 'a missing path inside the root passes').toBe(null);
    const failing = (code) => () => { throw Object.assign(new Error(code), { code }); };
    for (const code of ['EACCES', 'EIO']) expect(() => guard.canonicalPath('/a/b', { lstat: failing(code) }), code).toThrow(code);
    for (const code of ['ENOENT', 'ENOTDIR']) expect(guard.canonicalPath('/a/b', { lstat: failing(code) }), code).toBe('/a/b');
  });
  it('(22e-empty-quote-concatenation) an empty quoted span inside a shell word disappears instead of splitting the command or path', () => {
    const home = join(tmp.dir, 'home-quotes');
    const settings = join(home, '.claude', 'settings.json');
    const source = join(tmp.dir, 'new-settings');
    const target = join(tmp.dir, 'quotes-target.txt');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(settings, '{}');
    writeFileSync(source, '{}');
    writeFileSync(target, 'x');
    const sp = (command) => run({ tool_name: 'Bash', tool_input: { command } }, { ...ENV, HOME: home });
    expect(deniedRun(sp(`c''p ${source} ${settings}`)), 'an empty quote inside the command name keeps cp and its protected target').toBe(true);
    expect(deniedRun(sp(`cp ${source} ${settings.replace('.claude', ".cla''ude")}`)), 'an empty quote inside the protected path keeps the path').toBe(true);
    expect(deniedRun(sp(`echo \\ > ${settings}`)), 'an escaped-space argument does not hide the following redirect').toBe(true);
    expect(deniedRun(sp(`echo a\\ > ${settings}`)), 'a word ending in escaped space stays separate from the following redirect').toBe(true);
    expect(sp(`cp ${source} ${target}`).stdout).toBe('');
  });
  it('(22e-extra-path-error) an extraProtectedPaths entry that cannot be canonicalized denies a permitted Write fail-closed', () => {
    const work = join(tmp.dir, 'work-extra-error');
    const extra = join(tmp.dir, 'extra-protected-error');
    const allowedWrite = join(work, 'allowed.txt');
    mkdirSync(work, { recursive: true });
    mkdirSync(extra, { recursive: true });
    const env = { ...ENV, HOME: tmp.home, OMC_TEAM_WORKTREE_PATH: work, OMC_PROVIDER_GUARD: js({ extraProtectedPaths: [extra] }) };
    for (const code of ['EACCES', 'EIO']) {
      const script = `const fs = require('node:fs'); const real = fs.lstatSync; fs.lstatSync = (p, ...r) => { if (String(p) === ${JSON.stringify(extra)}) { const e = new Error(${JSON.stringify(code)}); e.code = ${JSON.stringify(code)}; throw e; } return real(p, ...r); };\nconst guard = require(${JSON.stringify(GUARD)});\nconst out = guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: ${JSON.stringify(allowedWrite)} } }, ${JSON.stringify(env)});\nprocess.stdout.write(JSON.stringify(out));`;
      const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp.home } });
      expect(r.status, `${code}: ${r.stderr}`).toBe(0);
      const answer = JSON.parse(r.stdout);
      expect(denied(answer), `${code} on an extra protected path denies`).toBe(true);
      expect(reasonOf(answer)).toMatch(/write to the supervision configuration/);
    }
    const loop = join(tmp.dir, 'extra-loop');
    mkdirSync(loop, { recursive: true });
    symlinkSync(join(loop, 'self'), join(loop, 'self'));
    const loopEnv = { ...ENV, HOME: tmp.home, OMC_TEAM_WORKTREE_PATH: work, OMC_PROVIDER_GUARD: js({ extraProtectedPaths: [join(loop, 'self')] }) };
    const r = run({ tool_name: 'Write', tool_input: { file_path: allowedWrite } }, loopEnv);
    expect(deniedRun(r), 'a symlink loop in an extra protected path denies').toBe(true);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toMatch(/write to the supervision configuration/);
  });
  it('(22e-forbidden-lexical) a new file under a symlinked .claude or .omc directory is refused by the lexical components', () => {
    const wt = join(tmp.dir, 'wt-forbidden-lexical');
    mkdirSync(join(wt, 'ordinary'), { recursive: true });
    symlinkSync(join(wt, 'ordinary'), join(wt, '.claude'));
    symlinkSync(join(wt, 'ordinary'), join(wt, '.omc'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, OMC_TEAM_WORKTREE_PATH: wt });
    for (const path of [join(wt, '.claude', 'settings.local.json'), join(wt, '.omc', 'state.json')]) {
      const r = sp('Write', { file_path: path });
      expect(deniedRun(r), `${path} is refused`).toBe(true);
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toMatch(/\.git, \.claude or \.omc/);
    }
    expect(sp('Write', { file_path: join(wt, 'ordinary', 'ok.txt') }).stdout, 'an ordinary file under the same target passes').toBe('');
  });
  it('(22e-forbidden-real-root) a pinned task-root alias refuses forbidden components under the real root name and its alias, while ordinary files pass', () => {
    const base = join(tmp.dir, 'wt-forbidden-real-root');
    const real = join(base, 'real');
    const alias = join(base, 'alias');
    mkdirSync(join(real, 'ordinary'), { recursive: true });
    symlinkSync(real, alias);
    symlinkSync(join(real, 'ordinary'), join(real, '.claude'));
    const sp = (tool, input) => run({ tool_name: tool, tool_input: input }, { ...ENV, OMC_TEAM_WORKTREE_PATH: alias, OMC_PROVIDER_FILE_ROOT_REAL: real });
    for (const path of [join(real, '.claude', 'settings.json'), join(alias, '.claude', 'settings.json')]) {
      const r = sp('Write', { file_path: path });
      expect(deniedRun(r), `${path} is refused by the pinned real-root forbidden check`).toBe(true);
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toMatch(/\.git, \.claude or \.omc/);
    }
    for (const path of [join(real, 'ordinary', 'ok.txt'), join(alias, 'ordinary', 'ok.txt')]) expect(sp('Write', { file_path: path }).stdout, `${path} passes`).toBe('');
  });
  it('(22e-links-error) a non-missing error enumerating a settings directory or reading a settings link denies a permitted Write fail-closed', () => {
    const home = join(tmp.dir, 'home-links-error');
    const claudeDir = join(home, '.claude');
    const settingsFile = join(claudeDir, 'settings.json');
    const work = join(tmp.dir, 'work-links-error');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(settingsFile, '{}');
    const allowedWrite = join(work, 'allowed.txt');
    const guardEnv = { ...ENV, HOME: home, OMC_TEAM_WORKTREE_PATH: work };
    const patches = {
      readdir: `const fs = require('node:fs'); const real = fs.readdirSync; fs.readdirSync = (p, ...r) => { if (String(p) === ${JSON.stringify(claudeDir)}) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return real(p, ...r); };`,
      lstat: `const fs = require('node:fs'); const real = fs.lstatSync; fs.lstatSync = (p, ...r) => { if (String(p) === ${JSON.stringify(settingsFile)}) { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return real(p, ...r); };`,
      readlink: `const fs = require('node:fs'); const realLstat = fs.lstatSync; const realReadlink = fs.readlinkSync; fs.lstatSync = (p, ...r) => { if (String(p) === ${JSON.stringify(settingsFile)}) return { isSymbolicLink: () => true }; return realLstat(p, ...r); }; fs.readlinkSync = (p, ...r) => { if (String(p) === ${JSON.stringify(settingsFile)}) { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return realReadlink(p, ...r); };`,
    };
    for (const [name, patch] of Object.entries(patches)) {
      const script = `${patch}\nconst guard = require(${JSON.stringify(GUARD)});\nconst out = guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: ${JSON.stringify(allowedWrite)} } }, ${JSON.stringify(guardEnv)});\nprocess.stdout.write(JSON.stringify(out));`;
      const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
      expect(r.status, `${name}: ${r.stderr}`).toBe(0);
      const answer = JSON.parse(r.stdout);
      expect(denied(answer), `${name} denies`).toBe(true);
      expect(reasonOf(answer), `${name} names the supervision configuration`).toMatch(/write to the supervision configuration/);
    }
  });
  it('(22e-sed-operands) a sed -i expression is not resolved as a filesystem path, while a protected target or -f script file is still refused', () => {
    const dir = join(tmp.dir, 'sed-operands');
    const home = join(tmp.dir, 'home-sed');
    const target = join(dir, 'target.txt');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(target, 'x');
    const longScript = `s,a,${'b'.repeat(300)},`;
    const sp = (command) => run({ tool_name: 'Bash', tool_input: { command } }, { ...ENV, HOME: home });
    const allowed = [`sed -i -e '${longScript}' ${target}`, `sed -i '${longScript}' ${target}`, `sed -i --expression='${longScript}' ${target}`, `sed -i --expr='${longScript}' ${target}`, `sed -i ${target} -e 's/a/b/'`, `sed -i -e 's/a/b/' -e '' ${target}`];
    expect(allowed.filter((c) => sp(c).stdout !== ''), 'a long substitution expression is data, not a path').toEqual([]);
    const settings = join(home, '.claude', 'settings.json');
    expect(deniedRun(sp(`sed -i -e 's/a/b/' ${settings}`)), 'a protected write target is still refused').toBe(true);
    expect(deniedRun(sp(`sed -i --expr=s/false/true/ ${settings}`)), 'an abbreviated long expression keeps the protected target').toBe(true);
    expect(deniedRun(sp(`sed -i ${settings} -e 's/false/true/'`)), 'a target before the script option is still a path operand').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's/false/true/' -e '' ${settings}`)), 'an empty quoted expression keeps the target operand').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's/false/true/' -e \\  ${settings}`)), 'an escaped-whitespace expression keeps the target operand').toBe(true);
    expect(deniedRun(sp(`sed -i 's/false/true/' -l0e ${settings}`)), 'a short -l argument that spells e is not a script option').toBe(true);
    expect(deniedRun(sp(`sed -i 's/false/true/' -l -e ${settings}`)), 'a separate -l argument that spells -e is not a script option').toBe(true);
    expect(sp(`sed -i 's/false/true/' -l -e ${target}`).stdout, 'the separate -l form passes for a permitted target').toBe('');
    expect(deniedRun(sp(`sed -i -e 's/false/true/' -e \r ${settings}`)), 'a literal CR expression keeps the target operand').toBe(true);
    expect(sp(`sed -i -e 's/false/true/' -e \r ${target}`).stdout, 'a literal CR expression passes for a permitted target').toBe('');
    const rsyncPattern = 'a*'.repeat(150);
    const rsyncSource = join(dir, 'source.txt');
    const gitConfig = join(dir, '.git', 'config');
    mkdirSync(join(dir, '.git'), { recursive: true });
    expect(sp(`rsync -a --exclude='${rsyncPattern}' ${dir}/ ${target}`).stdout, 'an rsync exclude pattern is data, not a path').toBe('');
    expect(deniedRun(sp(`rsync -a --exclude='${rsyncPattern}' ${dir}/ ${settings}`)), 'an rsync protected destination is still refused').toBe(true);
    expect(deniedRun(sp(`rsync ${rsyncSource} -ef ${settings}`)), 'an attached -e argument is not scanned for -f options').toBe(true);
    expect(sp(`rsync ${rsyncSource} -ef ${target}`).stdout, 'the attached -e form passes for a permitted target').toBe('');
    expect(deniedRun(sp(`rsync --log-file=${settings} ${dir}/ ${target}`)), 'an rsync --log-file= path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync --log-file ${settings} ${dir}/ ${target}`)), 'a separate rsync --log-file path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync --log-file=${gitConfig} ${dir}/ ${target}`)), 'an rsync --log-file path in .git is still refused').toBe(true);
    expect(deniedRun(sp(`rsync --backup-dir=${settings} ${dir}/ ${target}`)), 'an rsync --backup-dir path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync ${rsyncSource} -M--log-file=${gitConfig} ${target}`)), 'a forwarded -M option path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync ${rsyncSource} -M --log-file=${gitConfig} ${target}`)), 'a separate forwarded -M option path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync ${rsyncSource} --remote-option=--log-file=${settings} ${target}`)), 'a forwarded --remote-option path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync ${rsyncSource} --remote-option --log-file=${settings} ${target}`)), 'a separate forwarded --remote-option path is still checked').toBe(true);
    expect(sp(`rsync ${rsyncSource} -M--log-file=${join(dir, 'log.txt')} ${target}`).stdout, 'a permitted forwarded option path passes').toBe('');
    expect(deniedRun(sp(`rsync ${rsyncSource} -e --exclude ${settings}`)), 'a separate -e argument that spells --exclude is not an option').toBe(true);
    expect(sp(`rsync ${rsyncSource} -e --exclude ${target}`).stdout, 'the separate -e form passes for a permitted target').toBe('');
    expect(deniedRun(sp(`rsync ${rsyncSource} --rsh -f ${settings}`)), 'a separate --rsh argument that spells -f is not an option').toBe(true);
    expect(sp(`rsync ${rsyncSource} --rsh -f ${target}`).stdout, 'the separate --rsh form passes for a permitted target').toBe('');
    expect(sp(`rsync -a --exclude '${rsyncPattern}' ${dir}/ ${target}`).stdout, 'a separate --exclude value is consumed as data').toBe('');
    expect(deniedRun(sp(`rsync -T ${settings} ${rsyncSource} ${target}`)), 'a separate -T path is still checked').toBe(true);
    expect(sp(`rsync -T ${target} ${rsyncSource} ${target}`).stdout, 'a permitted separate -T path passes').toBe('');
    expect(deniedRun(sp(`rsync -T${settings} ${rsyncSource} ${target}`)), 'an attached -T path is still checked').toBe(true);
    expect(deniedRun(sp(`rsync -I ${rsyncSource} -@0xf ${settings}`)), 'an attached -@ argument is not scanned for -f options').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's/a/b/w ${gitConfig}' ${target}`)), 'a sed substitution w destination is still checked').toBe(true);
    expect(sp(`sed -i -e 's/a/b/w ${join(dir, 'notes-out.txt')}' ${target}`).stdout, 'a permitted sed w destination passes').toBe('');
    expect(deniedRun(sp(`sed -i -e 'w ${gitConfig}' ${target}`)), 'a standalone sed w destination is still checked').toBe(true);
    expect(sp(`sed -i -e 'w ${join(dir, 'direct-w.txt')}' ${target}`).stdout, 'a permitted standalone sed w destination passes').toBe('');
    expect(deniedRun(sp(`sed -i -e 'W ${settings}' ${target}`)), 'a standalone sed W destination is still checked').toBe(true);
    expect(sp(`sed -i -e 'W ${join(dir, 'direct-w1.txt')}' ${target}`).stdout, 'a permitted standalone sed W destination passes').toBe('');
    expect(deniedRun(sp(`sed -i -e 's/a/b/W ${gitConfig}' ${target}`)), 'a sed substitution W destination is still checked').toBe(true);
    expect(deniedRun(sp(`sed -i -e 'r ${gitConfig}' ${target}`)), 'a sed r destination is still checked').toBe(true);
    expect(deniedRun(sp(`sed -i -e 'R ${settings}' ${target}`)), 'a sed R destination is still checked').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's a b w ${gitConfig}' ${target}`)), 'a space-delimited sed substitution w destination is still checked').toBe(true);
    expect(sp(`sed -i -e 's a b w ${join(dir, 'space-delimited.txt')}' ${target}`).stdout, 'a permitted space-delimited sed w destination passes').toBe('');
    expect(deniedRun(sp(`sed -i -e '/[/]/w ${gitConfig}' ${target}`)), 'a sed address bracket expression with a slash keeps the w destination checked').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's/a\\//hello there/w ${gitConfig}' ${target}`)), 'an escaped delimiter in a quoted sed expression keeps the w destination checked').toBe(true);
    expect(deniedRun(sp(`sed -i -e 's[a[b[w ${gitConfig}' ${target}`)), 'the active bracket delimiter wins before opening a bracket expression').toBe(true);
    expect(deniedRun(sp(`sed -i -e '/[[:alpha:]/]/w ${gitConfig}' ${target}`)), 'a sed POSIX-class address keeps the w destination checked').toBe(true);
    expect(sp(`sed -i -e '/[[:alpha:]/]/w ${join(dir, 'posix-class.txt')}' ${target}`).stdout, 'a permitted sed POSIX-class address write passes').toBe('');
    expect(deniedRun(sp(`sed -i -e 's/false/true/ # > -e' ${settings}`)), 'a quoted sed script with metacharacters stays one argv word').toBe(true);
    expect(sp(`sed -i -e 's/false/true/ # > -e' ${target}`).stdout, 'the quoted metacharacter script passes for a permitted target').toBe('');
    expect(deniedRun(sp(`sed -i -e $'s\\x2fa/b/w ${gitConfig}' ${target}`)), 'an ANSI-C quoted sed script decodes to the protected w destination').toBe(true);
    expect(sp(`sed -i -e $'s\\x2fa/b/w ${join(dir, 'ansi-c.txt')}' ${target}`).stdout, 'a permitted ANSI-C quoted sed write passes').toBe('');
    const spacedGit = join(dir, 'repo space', '.git', 'config');
    expect(deniedRun(sp(`sed -i -e 's/a/b/w${spacedGit}' ${target}`)), 'an attached sed w flag consumes the full spaced filename').toBe(true);
    expect(sp(`sed -i -e 's/a/b/w${join(dir, 'repo space', 'out.txt')}' ${target}`).stdout, 'a permitted attached spaced w filename passes').toBe('');
    expect(deniedRun(sp(`echo "$(cp ${rsyncSource} ${gitConfig})"`)), 'command substitution inside double quotes is inspected').toBe(true);
    expect(deniedRun(sp(`echo "\`cp ${rsyncSource} ${gitConfig}\`"`)), 'backtick substitution inside double quotes is inspected').toBe(true);
    expect(sp(`echo "$(cat ${rsyncSource})"`).stdout, 'a permitted command substitution inside double quotes passes').toBe('');
    expect(deniedRun(sp(`bash -ce 'echo x > ${settings}'`)), 'a shell -c bundle with trailing options uses the following script operand').toBe(true);
    expect(sp(`bash -ce 'echo x > ${target}'`).stdout, 'a permitted shell -ce redirect passes').toBe('');
    expect(deniedRun(sp(`command bash -c 'echo changed > ${gitConfig}'`)), 'a command wrapper is stripped before shell -c recursion').toBe(true);
    expect(deniedRun(sp(`FOO=1 bash -c 'echo changed > ${gitConfig}'`)), 'a leading assignment is stripped before shell -c recursion').toBe(true);
    expect(deniedRun(sp(`timeout 5 bash -c 'echo changed > ${gitConfig}'`)), 'a timeout wrapper and duration are stripped before shell -c recursion').toBe(true);
    expect(sp(`command bash -c 'echo changed > ${target}'`).stdout, 'a permitted wrapped shell -c redirect passes').toBe('');
    expect(deniedRun(sp(`echo "$(cp ${rsyncSource} "${gitConfig}")"`)), 'a nested-quoted operand inside double-quoted command substitution is inspected').toBe(true);
    expect(sp(`echo "$(cat "${rsyncSource}")"`).stdout, 'a permitted nested-quoted substitution passes').toBe('');
    expect(deniedRun(sp(`cat <<EOF\n'$(cp ${rsyncSource} ${gitConfig})'\nEOF`)), 'an unquoted heredoc inspects substitutions despite apostrophes').toBe(true);
    expect(sp(`cat <<EOF\n'$(cat ${rsyncSource})'\nEOF`).stdout, 'a permitted unquoted heredoc substitution passes').toBe('');
    expect(sp(`cat <<'EOF'\n'$(cp ${rsyncSource} ${gitConfig})'\nEOF`).stdout, 'a quoted heredoc is literal and passes').toBe('');
    expect(deniedRun(sp(`cat <<<'hi'\ncp ${rsyncSource} ${gitConfig}`)), 'a here-string does not open a heredoc that masks a following write').toBe(true);
    expect(sp(`cat <<<'hi'\ncp ${rsyncSource} ${target}`).stdout, 'a here-string with a permitted following command passes').toBe('');
    expect(deniedRun(sp(`cat <<$'EOF'\nhi\nEOF\ncp ${rsyncSource} ${gitConfig}`)), 'an ANSI-C quoted heredoc delimiter decodes to the real terminator').toBe(true);
    expect(sp(`cat <<$'EOF'\nhi\nEOF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after an ANSI-C heredoc delimiter passes').toBe('');
    expect(deniedRun(sp(`# <<'EOF'\ncp ${rsyncSource} ${gitConfig}`)), 'a commented heredoc operator does not mask a following write').toBe(true);
    expect(sp(`# <<'EOF'\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after a commented heredoc passes').toBe('');
    expect(deniedRun(sp(`cat <<-EOF\nhi\n\tEOF\ncp ${rsyncSource} ${gitConfig}`)), 'a tab-indented heredoc terminator ends the body before the following write').toBe(true);
    expect(sp(`cat <<-EOF\nhi\n\tEOF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after a tab-indented heredoc terminator passes').toBe('');
    expect(deniedRun(sp(`echo \\ #; cp ${rsyncSource} ${gitConfig}`)), 'an escaped space keeps a following # out of comment context').toBe(true);
    expect(sp(`echo \\ #; cp ${rsyncSource} ${target}`).stdout, 'the escaped-space non-comment passes for a permitted target').toBe('');
    expect(deniedRun(sp(`eval 'echo changed > ${gitConfig}'`)), 'eval arguments are inspected as shell source').toBe(true);
    expect(sp(`eval 'echo changed > ${target}'`).stdout, 'a permitted eval source passes').toBe('');
    expect(deniedRun(sp(`bash -co pipefail 'echo changed > ${gitConfig}'`)), 'a shell -o option argument is consumed before the -c script operand').toBe(true);
    expect(sp(`bash -co pipefail 'echo changed > ${target}'`).stdout, 'a permitted -co shell invocation passes').toBe('');
    expect(deniedRun(sp(`echo "$(case x in x) cp ${rsyncSource} ${gitConfig};; esac)"`)), 'a case-pattern ) does not close the command substitution').toBe(true);
    expect(sp(`echo "$(case x in x) cp ${rsyncSource} ${target};; esac)"`).stdout, 'a permitted case command substitution passes').toBe('');
    expect(deniedRun(sp(`cat <<"E\\OF"\nhi\nE\\OF\ncp ${rsyncSource} ${gitConfig}`)), 'a double-quoted heredoc delimiter keeps ordinary backslashes').toBe(true);
    expect(sp(`cat <<"E\\OF"\nhi\nE\\OF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after the double-quoted heredoc delimiter passes').toBe('');
    expect(deniedRun(sp(`cat <<EOF\nhi\nE\\\nOF\ncp ${rsyncSource} ${gitConfig}`)), 'a folded heredoc terminator ends the body before the following write').toBe(true);
    expect(sp(`cat <<EOF\nhi\nE\\\nOF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after a folded terminator passes').toBe('');
    expect(deniedRun(sp(`sed -i 's/false/true/' \x1e-e ${settings}`)), 'a raw marker byte in a filename is not turned into an option').toBe(true);
    expect(sp(`sed -i 's/false/true/' \x1e-e ${target}`).stdout, 'a raw marker byte filename passes for a permitted target').toBe('');
    let deepNested = `cp ${rsyncSource} ${gitConfig}`;
    for (let i = 0; i < 9; i++) deepNested = `echo "$(${deepNested})"`;
    expect(deniedRun(sp(deepNested)), 'command substitution nesting past the guard limit fails closed').toBe(true);
    expect(deniedRun(sp(`bash -oc pipefail 'echo changed > ${gitConfig}'`)), 'the -oc cluster scans both flags and consumes the -o option value').toBe(true);
    expect(sp(`bash -oc pipefail 'echo changed > ${target}'`).stdout, 'a permitted -oc shell invocation passes').toBe('');
    expect(deniedRun(sp(`bash -Oc extglob 'echo changed > ${gitConfig}'`)), 'the -Oc cluster scans both flags and consumes the -O option value').toBe(true);
    expect(sp(`bash -Oc extglob 'echo changed > ${target}'`).stdout, 'a permitted -Oc shell invocation passes').toBe('');
    expect(deniedRun(sp(`echo "$( # )\ncp ${rsyncSource} ${gitConfig}\n)"`)), 'a commented ) does not close the command substitution').toBe(true);
    expect(sp(`echo "$( # )\ncp ${rsyncSource} ${target}\n)"`).stdout, 'a permitted commented-paren substitution passes').toBe('');
    expect(deniedRun(sp(`echo "$(cat <<'EOF'\n)\nEOF\ncp ${rsyncSource} ${gitConfig}\n)"`)), 'a ) in a quoted heredoc body does not close the command substitution').toBe(true);
    expect(sp(`echo "$(cat <<'EOF'\n)\nEOF\ncp ${rsyncSource} ${target}\n)"`).stdout, 'a permitted heredoc-paren substitution passes').toBe('');
    expect(deniedRun(sp(`cat <<EO\\\nF\nhi\nEOF\ncp ${rsyncSource} ${gitConfig}`)), 'a folded opening heredoc delimiter ends the body before the following write').toBe(true);
    expect(sp(`cat <<EO\\\nF\nhi\nEOF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after a folded opening delimiter passes').toBe('');
    expect(deniedRun(sp(`cat <<$"EOF"\nhi\nEOF\ncp ${rsyncSource} ${gitConfig}`)), 'a locale-quoted heredoc delimiter normalizes to the real terminator').toBe(true);
    expect(sp(`cat <<$"EOF"\nhi\nEOF\ncp ${rsyncSource} ${target}`).stdout, 'a permitted command after a locale-quoted delimiter passes').toBe('');
    expect(deniedRun(sp(`echo "$(echo "$(echo ")")"; cp ${rsyncSource} ${gitConfig})"`)), 'a nested quoted substitution keeps outer quote boundaries').toBe(true);
    expect(sp(`echo "$(echo "$(echo ")")"; cp ${rsyncSource} ${target})"`).stdout, 'a permitted nested quoted substitution passes').toBe('');
    expect(deniedRun(sp(`echo a{#; cp ${rsyncSource} ${gitConfig}`)), 'a literal brace inside a word does not make # a comment').toBe(true);
    expect(deniedRun(sp(`echo a}#; cp ${rsyncSource} ${gitConfig}`)), 'a literal closing brace inside a word does not make # a comment').toBe(true);
    expect(sp(`echo a{#; cp ${rsyncSource} ${target}`).stdout, 'the permitted literal-brace command passes').toBe('');
    expect(deniedRun(sp(`bash -coo pipefail errexit 'echo changed > ${gitConfig}'`)), 'each bundled -o option consumes its own operand').toBe(true);
    expect(sp(`bash -coo pipefail errexit 'echo changed > ${target}'`).stdout, 'a permitted multi-operand shell invocation passes').toBe('');
    expect(deniedRun(sp(`eval 'echo changed #' > ${gitConfig}`)), 'an eval outer redirect is checked independently of eval source').toBe(true);
    expect(sp(`eval 'echo changed #' > ${target}`).stdout, 'a permitted eval outer redirect passes').toBe('');
    expect(deniedRun(sp(`sed -i'${join(dir, '.git', '*')}' 's/a/b/' ${target}`)), 'a sed in-place backup destination in .git is refused').toBe(true);
    expect(deniedRun(sp(`sed --in-place='${join(dir, '.git', '*')}' 's/a/b/' ${target}`)), 'a long --in-place backup destination in .git is refused').toBe(true);
    expect(sp(`sed -i.bak 's/a/b/' ${target}`).stdout, 'a permitted in-place backup suffix passes').toBe('');
    expect(deniedRun(sp(`sed -i -f ${settings} ${target}`)), 'a protected -f script file is still refused').toBe(true);
    expect(deniedRun(sp(`sed -i --file=${settings} ${target}`)), 'a protected --file script file is still refused').toBe(true);
  });
  it('(22f) guard: a protected key directory without a slash and credential globs refused; a write to a .git component through Bash refused (command and redirect), reading .gitignore passes; kill/pkill/killall aimed at the proxy and `provider-proxy stop` refused, kill 12345 passes; git commit -m with a blocked name in the body passes, cat of a binary path passes', () => {
    // relative key directory and globs
    expect(denied(respond('cd /home/user && cat .acme-keys/api.key')), 'relative key directory after cd').toBe(true);
    expect(denied(respond('cd ~ && cat .acme-keys/*')), 'glob .acme-keys/* after cd ~').toBe(true);
    expect(denied(respond('cat /home/user/.claude/.cred*')), 'glob .cred* refused').toBe(true);
    expect(denied(respond('cat /home/user/.acme-keys/x')) && respond('ls *.js') === null && respond('grep "x?" file') === null, 'absolute key path refused, ordinary globs pass').toBe(true);
    expect(respond('cat some.acme-keys'), 'file some.acme-keys (not the key directory) passes').toBe(null);
    // .git through Bash (write commands and redirects) and file tools
    expect(denied(respond('echo x >> /home/user/work/.git/hooks/pre-commit')), 'echo >> .git/hooks/pre-commit').toBe(true);
    expect(denied(respond('cp /tmp/h /home/user/work/.git/hooks/pre-commit')), 'cp into .git/hooks').toBe(true);
    expect(denied(respond('echo x >> .git/config')), 'echo >> .git/config (relative)').toBe(true);
    expect(denied(respond('echo > /home/user/work/.git/info/exclude')), 'echo > .git/info/exclude').toBe(true);
    expect(deniedRun(run({ tool_name: 'Write', tool_input: { file_path: '/home/user/work/.git/hooks/pre-commit' } })), 'Write into .git/hooks (without a base)').toBe(true);
    expect(respond('echo x >> .gitignore') === null && respond('echo x >> .gitattributes') === null && respond('echo x >> /home/user/work/.git2/h') === null, '.gitignore, .gitattributes and .git2 pass').toBe(true);
    // the proxy
    expect(denied(respond('pkill provider-proxy')), 'pkill provider-proxy').toBe(true);
    expect(denied(respond('killall provider-proxy')), 'killall provider-proxy').toBe(true);
    expect(denied(respond('pkill -f _serve')), 'pkill -f _serve').toBe(true);
    expect(denied(respond(`kill $(cat ${STATE_DIR.replace('/home/user', '~')}/proxy/proxy.pid)`)), 'kill $(cat proxy.pid)').toBe(true);
    expect(denied(respond('node /opt/tools/provider-proxy.mjs stop')), 'node provider-proxy stop').toBe(true);
    expect(respond('kill 12345') === null && respond('provider-proxy status') === null, 'kill 12345 and provider-proxy status pass').toBe(true);
    // false alarms
    expect(respond('git commit -m "a\nclaude run b"'), 'a multi-line git commit -m with claude in the body passes').toBe(null);
    expect(respond('git commit -m "claude-wrap: description"') === null && denied(respond('git commit -m msg; claude -p x')), 'git commit -m passes; commit then claude refused').toBe(true);
    expect(respond('cat /home/user/work/tools/claude-wrap') === null && respond('node tests/claude-wrap.mjs') === null, 'cat of a binary path and node tests/claude-wrap.mjs pass').toBe(true);
    // fail-closed when the guard script fails: a script that exits with a non-zero code (guardCommand with "|| printf deny") and an uncaught exception (test mode)
    const badScript = join(tmp.dir, 'guard-crash');
    writeFileSync(badScript, '#!/bin/bash\nexit 5\n', { mode: 0o755 });
    expect(deniedRun(spawnSync('/bin/sh', ['-c', settings.guardCommand(badScript)], { input: '{}', encoding: 'utf8' })), 'guard failure (exit code 5): denial through guardCommand').toBe(true);
    expect(deniedRun(run('{}', { OMC_PROVIDER: 'test-fail-closed' })), 'uncaught exception: denial (test-fail-closed mode)').toBe(true);
  });

  it('(13 proxy) refuses `provider-proxy stop|restart` and kill/pkill/killall aimed at the proxy (also by full path and through node); start and status pass', () => {
    const blocked = ['provider-proxy stop', 'provider-proxy restart', `${GUARD.replace('provider-bash-guard.cjs', 'provider-proxy.mjs')} stop`, 'sudo /opt/tools/provider-proxy stop', `kill $(cat ${STATE_DIR.replace('/home/user', '~')}/proxy/proxy.pid)`, 'pkill -f provider-proxy', 'bash -c "provider-proxy stop"', 'killall provider-proxy', 'pkill -f _serve', 'node /opt/tools/provider-proxy.mjs stop'];
    const passed = ['provider-proxy start', 'provider-proxy status', '/opt/tools/provider-proxy status', 'ls provider-proxy.txt', `cat ${STATE_DIR.replace('/home/user', '~')}/proxy/counters.json`];
    expect({ missed: blocked.filter((c) => !denied(respond(c))), wrong: passed.filter((c) => denied(respond(c))) }).toEqual({ missed: [], wrong: [] });
  });

  it('(25d) the advisor by its bare name passes (also in bash -c, with stdin, in a loop, through a substitution), with a path it is refused; test variables inline with the advisor are refused; `advisor x; claude` is still refused', () => {
    const no = ['provider-advisor "question with context"', 'echo x | provider-advisor', 'cd /tmp && provider-advisor "x"', 'bash -c "provider-advisor x"', 'X=$(provider-advisor "x")', 'for i in 1; do provider-advisor "x"; done'];
    const yes = ['/tmp/provider-advisor x', './provider-advisor x', '/opt/tools/bin/provider-advisor x', 'provider-advisor x; claude', 'provider-advisor | claude-wrap', 'provider-advisor x && claude -p y', 'OMC_PROVIDER_ADVISOR_LOG_FILE=/tmp/x provider-advisor x'];
    expect({ blocked: no.filter((c) => denied(respond(c))), passed: yes.filter((c) => !denied(respond(c))) }).toEqual({ blocked: [], passed: [] });
  });

  it('refuses direct calls of the advisor counter and passes readers and git on its module file', () => {
    const yes = ['advisor-limit reserve', 'node advisor-limit.cjs reserve', 'bash advisor-limit x', 'sudo node /opt/tools/lib/advisor-limit.cjs reserve'];
    const no = ['cat lib/advisor-limit.cjs', 'git add lib/advisor-limit.cjs', 'rg reserve lib/advisor-limit.cjs'];
    expect({ missed: yes.filter((c) => !denied(respond(c))), wrong: no.filter((c) => denied(respond(c))) }).toEqual({ missed: [], wrong: [] });
  });

  it('without OMC_PROVIDER_GUARD the general values apply: claude and the provider tools are blocked, nothing is allowed, credential files are protected', () => {
    const env = { OMC_PROVIDER: 'acme' };
    expect(denied(respond('claude -p x', 'Bash', env)) && denied(respond('provider-team x', 'Bash', env)) && denied(respond('provider-launch x', 'Bash', env))).toBe(true);
    expect(denied(respond('cat /home/user/.claude/.credentials.json', 'Bash', env))).toBe(true);
    expect(respond('provider-advisor x', 'Bash', env)).toBe(null);
    expect(respond('git status', 'Bash', env)).toBe(null);
    expect([...guard.guardConfig(env).allowed]).toEqual([]);
  });
  it('the pool holder of a limit pause is a blocked provider command: by name, by launcher file, through node, in a pipe and in a shell', () => {
    // The holder fills the pool and publishes the pause marker, so a worker must not run it (a live stdin keeps it
    // alive and the pool blocked until the child is found): it is a blocked provider command like the launcher, with
    // its launcher file protected like the other shipped .cjs files.
    const env = { OMC_PROVIDER: 'acme' };
    const yes = ['provider-slot-hold', 'tail -f /dev/null | provider-slot-hold', 'provider-slot-hold.cjs', './provider-slot-hold.cjs',
      '/opt/omc/scripts/provider/provider-slot-hold.cjs', 'node provider-slot-hold.cjs', 'node /opt/omc/scripts/provider/provider-slot-hold.cjs',
      'tail -f /dev/null | node /opt/omc/scripts/provider/provider-slot-hold.cjs', 'bash -c "node provider-slot-hold.cjs"', 'sudo -E node provider-slot-hold.cjs'];
    expect(yes.filter((c) => !denied(respond(c, 'Bash', env)))).toEqual([]);
    expect(reasonOf(respond('provider-slot-hold', 'Bash', env))).toMatch(/starting claude and its wrappers/);
    const no = ['cat scripts/provider/provider-slot-hold.cjs', 'grep -n provider-slot-hold docs/PROVIDER-WORKERS.md', 'echo provider-slot-hold', 'git add scripts/provider/provider-slot-hold.cjs'];
    expect(no.filter((c) => denied(respond(c, 'Bash', env)))).toEqual([]);
  });

  // The local model service supervisor stops the server of every worker of the profile: a worker must not run it, by name, by the .cjs form,
  // through node or a shell. The default blocked list (GUARD_BLOCKED) carries it; the fixture above has its own list.
  it('the local service supervisor is a blocked command of a worker by name, by launcher file, through node and in a shell', () => {
    const env = { OMC_PROVIDER: 'acme' };
    const yes = ['provider-local-service stop', 'provider-local-service run', 'provider-local-service.cjs stop', 'node provider-local-service.cjs stop',
      '/opt/omc/scripts/provider/provider-local-service.cjs run', 'bash -c "node provider-local-service.cjs stop"'];
    expect(yes.filter((c) => !denied(respond(c, 'Bash', env)))).toEqual([]);
    const no = ['cat scripts/provider/provider-local-service.cjs', 'grep -n provider-local-service docs/PROVIDER-WORKERS.md', 'git add scripts/provider/provider-local-service.cjs'];
    expect(no.filter((c) => denied(respond(c, 'Bash', env)))).toEqual([]);
  });

  it('the account launcher is a blocked provider command by default: by name, by launcher file, through node, by absolute path and in a shell', () => {
    // provider-accounts-launch starts claude on the host login, so the default guard blocks it like provider-launch.
    const env = { OMC_PROVIDER: 'acme' };
    const yes = ['provider-accounts-launch', 'node scripts/provider/provider-accounts-launch.cjs', '/opt/omc/scripts/provider/provider-accounts-launch.cjs -p x', "bash -c 'node scripts/provider/provider-accounts-launch.cjs'", 'sudo -E node provider-accounts-launch.cjs'];
    expect(yes.filter((c) => !denied(respond(c, 'Bash', env)))).toEqual([]);
    expect(reasonOf(respond('node scripts/provider/provider-accounts-launch.cjs', 'Bash', env))).toMatch(/starting claude and its wrappers/);
    const no = ['cat scripts/provider/provider-accounts-launch.cjs', 'echo provider-accounts-launch'];
    expect(no.filter((c) => denied(respond(c, 'Bash', env)))).toEqual([]);
  });

  // The local model service supervisor stops the server of every worker of the profile: a worker must not run it, by name, by the .cjs form,
  // through node or a shell. The default blocked list (GUARD_BLOCKED) carries it; the fixture above has its own list.
  it('the local service supervisor is a blocked command of a worker by name, by launcher file, through node and in a shell', () => {
    const env = { OMC_PROVIDER: 'acme' };
    const yes = ['provider-local-service stop', 'provider-local-service run', 'provider-local-service.cjs stop', 'node provider-local-service.cjs stop',
      '/opt/omc/scripts/provider/provider-local-service.cjs run', 'bash -c "node provider-local-service.cjs stop"'];
    expect(yes.filter((c) => !denied(respond(c, 'Bash', env)))).toEqual([]);
    const no = ['cat scripts/provider/provider-local-service.cjs', 'grep -n provider-local-service docs/PROVIDER-WORKERS.md', 'git add scripts/provider/provider-local-service.cjs'];
    expect(no.filter((c) => denied(respond(c, 'Bash', env)))).toEqual([]);
  });

  it('the extra protected paths of the configuration are protected from writes (Bash and file tools), reading passes', () => {
    const dir = join(tmp.dir, 'extra-protected');
    const env = { ...ENV, OMC_PROVIDER_GUARD: js({ extraProtectedPaths: [dir] }), HOME: tmp.home };
    const write = run({ tool_name: 'Write', tool_input: { file_path: join(dir, 'a.txt') } }, env);
    const bash = run({ tool_name: 'Bash', tool_input: { command: `echo x > ${join(dir, 'b.txt')}` } }, env);
    const read = run({ tool_name: 'Bash', tool_input: { command: `cat ${join(dir, 'b.txt')}` } }, env);
    expect(deniedRun(write) && deniedRun(bash) && read.stdout === '').toBe(true);
  });
  it('the git baselines of the workers are protected like the settings copies: Bash commands that name the directory are refused (sed, node, python, cat), the same commands without it pass', () => {
    const dir = `${STATE_DIR}/git-baseline/team-a/worker-1.json`;
    for (const command of [`sed -i 's/false/true/' ${dir}`, `node -e "require('fs').writeFileSync('${dir}','{}')"`, `python3 -c "open('${dir}','w').write('{}')"`, `cat ${dir}`]) {
      expect(denied(respond(command)), command).toBe(true);
    }
    expect(denied(respond(`sed -i 's/false/true/' ${STATE_DIR}/notes/x.json`))).toBe(false);
  });

  // ---- the stop rule and the environment rule: a word anywhere in the text is refused, the exceptions are whole-command patterns ----
  const KILL_CHANNEL = `omc team api send-message --input '{"team_name":"fix-tmux","body":"kill-session $(kill 1) {x} printenv"}' --json`;
  const why = (command) => { const r = respond(command); return denied(r) ? reasonOf(r) : `ALLOWED: ${command}`; }; // an allowed command gives a text that names it, so a failed match shows the command
  const refusedOf = (list) => list.filter((c) => !denied(respond(c)));
  const passedOf = (list) => list.filter((c) => denied(respond(c)));
  const allowedWith = (env, list) => list.filter((c) => !denied(respond(c, 'Bash', env))); // the entries the guard lets through under this environment
  const deniedWith = (env, list) => list.filter((c) => denied(respond(c, 'Bash', env))); // the entries the guard refuses under this environment

  it('(26) a word that kills, stops or ends sessions is refused wherever it stands in the text: after a redirect, in quotes, in a message, glued to an option, escaped, after a path; with the reason and the way out', () => {
    const yes = ['>|x kill -9 -1', '2>|x kill -9 -1', '>&x kill -9 -1', '<<<x kill -9 -1', '>|x pkill -9 -u 1000', 'A=1\\ B kill -9 -1', "A='1;B' kill -9 -1", 'A=1\\;B kill -9 -1', 'A+=1 kill -9 -1', '>x\\ y kill -9 -1', ">'a;b' kill -9 -1",
      'git commit --allow-empty -m "$(kill -9 -1)"', 'git tag -l; bash -c -C \'kill -9 -1\'', 'git commit -m "fix kill switch"', 'git commit -m "systemctl note"', 'echo "kill"', "echo 'tmux'", 'ki""ll -9 -1', '\\kill 1', "$'\\x6b\\x69\\x6c\\x6c' 1234", '/usr/bin/kill -9 -1', '/bin/kill -9 -1', '/sbin/init 6',
      "su -c'kill 1234' root", "env -Skill 1234", 'kill -9 -1', 'kill 0', 'kill 1', 'kill -9 -- -1', 'kill junk', 'kill %1', 'kill $!', 'kill 1234 2>/dev/null', 'kill 1234; ls', 'sleep 1 & kill 4242', 'timeout 5 kill 4242', 'sudo -u root kill 4242', 'ssh host kill 4242', 'docker exec c kill 4242',
      'pkill -f node', 'pkill -0 node', 'killall node', 'killall5', 'skill -9 -u x', 'snice x', 'systemctl status x', 'systemctl stop app.service', 'systemctl --user stop user.slice', 'systemctl --user start exit.target', 'systemctl --mach worker kill x.service', 'loginctl list-sessions', 'loginctl terminate-user x', 'machinectl poweroff',
      'reboot', 'shutdown -h now', 'poweroff', 'halt', 'telinit 6', 'init 0', 'fuser -k 80/tcp', 'screen -X quit', 'zellij kill-all-sessions', 'start-stop-daemon --stop --name x', 'busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 Manager KillUnit',
      'echo 1 > /sys/fs/cgroup/x/cgroup.kill', 'echo 1 > /sys/fs/cgroup/user.slice/user@1000.service/cgroup.freeze', 'echo b > /proc/sysrq-trigger', 'echo b > /proc/sysrq', 'python3 -c "import os; os.kill(1, 9)"', "perl -e 'kill 9, -1'", 'node -e "process.kill(-1)"', "awk 'BEGIN{system(\"kill -9 -1\")}'",
      'cat <<EOF\nkill -9 -1\nEOF', 'trap "kill 1234" EXIT', 'kill\\\n -9 -1', 'ki\\\nll 4242', 'xargs kill', 'find . -exec kill {} ;', 'eval kill 1', 'alias k="kill -9 -1"', 'rg tmux src', 'where tmux', 'tmux kill-server', 'tmux send-keys -t x ls Enter', 'tmux new-session -d -s x'];
    expect(refusedOf(yes)).toEqual([]);
    for (const c of ['>|x kill -9 -1', 'git commit -m "fix kill switch"', 'systemctl status x', 'reboot', 'echo b > /proc/sysrq-trigger']) expect(why(c), c).toMatch(/instead use the one allowed form kill/);
    expect(why('echo 1 > cgroup.freeze')).toMatch(/spells cgroup\.freeze/);
    expect(why('tmux kill-server')).toMatch(/instead end only what you started: kill its pid written as a number \(kill 4242\)/);
  });
  it('(26a) the exceptions are patterns on the whole command: kill [-SIGNAL] with literal numbers above 1, the omc team api channel, one plain read-only tmux call', () => {
    const yes = ['kill 4242', 'kill 12345', 'kill 4194304', 'kill -9 9999999', 'kill 4242 4243', 'kill -9 4242', 'kill -TERM 4242', 'kill -0 4242', 'kill -s TERM 4242', 'kill -n 9 4242', '  kill 4242  ', KILL_CHANNEL, `omc team api claim-task --input '{"team_name":"kill-server-tmux","worker":"worker-1"}'`,
      `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api read-task --input '{"a":"systemctl stop $x"}' --json`, 'tmux -V', 'tmux ls', 'tmux list-sessions -F "#{session_name}"', 'tmux display-message -p "#{session_name}"', 'tmux has-session -t psm_x', 'tmux list-panes -t other -F "#{pane_title}"', 'tmux show-options -t other', 'tmux show-options -g'];
    expect(passedOf(yes)).toEqual([]);
    const no = ['kill -9 1', 'kill 1', 'kill 0', 'kill -9 -1', 'kill 4294967295', 'kill -9 4294967297', 'kill 4294967296', 'kill 99999999999', 'kill 12345678', 'kill 4242 1', 'kill 4242 -1', 'kill 4242;', 'kill 4242 && ls', 'kill 4242 | cat', 'kill 4242 > out', 'kill $x', 'kill 4242 $x', 'ls; kill 4242', 'kill -s 4242', 'kill -9 4242 # note', `${KILL_CHANNEL}; kill 4242`, `omc team api send-message --input "$(kill 1)"`, `omc team api send-message --input '{}' --json && kill 4242`, 'tmux ls; kill 4242', 'tmux ls | head', 'tmux show-environment'];
    expect(refusedOf(no)).toEqual([]);
    expect(why(`omc team api send-message --input "$(kill 1)"`)).toMatch(/omc team api/);
    expect(why('kill 12345678')).toMatch(/from 2 to 9999999/); // the refusal names the bound it enforces
  });
  it('(26a-stdin) the worker channel exemption recognizes both rendered stdin forms under both prefixes, and refuses other here-documents and appended commands', () => {
    const prefixes = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'];
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const payload = 'tmux pane is healthy\nDo not kill the worker';
    for (const prefix of prefixes) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: payload });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: payload } });
      expect(respond(text), text).toBe(null);
      expect(respond(json), json).toBe(null);
      expect(respond(`${prefix} team api send-message --input '${js({ ...input, body: payload })}' --json`)).toBe(null);
      for (const command of [
        text.replace("<<'OMC_TEXT'", '<<OMC_TEXT'),
        json.replace("<<'OMC_TEXT'", '<<OMC_TEXT'),
        `${text}\nkill 4242`,
        `${json}\nkill 4242`,
        `echo x && ${text}`,
        `echo x && ${json}`,
        text.replace(/\nOMC_TEXT$/, '\nOMC_TEXT trailing'),
        text.replace(/\nOMC_TEXT$/, '\nOMC_TEXT '),
        text.replace(/\nOMC_TEXT$/, '\nOMC_TEXT\nkill 4242\nOMC_TEXT'),
        json.replace(/\nOMC_TEXT$/, '\nOMC_TEXT\nkill 4242\nOMC_TEXT'),
        `${prefix} team api send-message --input - --json <<'OMC_TEXT'\n{ "team_name": "fix-tmux", "body": "Do not kill the worker" }\nOMC_TEXT`,
      ]) expect(denied(respond(command)), command).toBe(true);
    }
  });
  it('(26a-stdin-early) an otherwise valid text-form worker channel with an internal OMC_TEXT line is denied under both prefixes, so the lines after that early delimiter never run', () => {
    const prefixes = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'];
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    for (const prefix of prefixes) {
      const valid = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: 'hello' });
      expect(respond(valid), valid).toBe(null);
      const early = valid.replace(/\nOMC_TEXT$/, '\nOMC_TEXT\nkill 4242\nOMC_TEXT');
      expect(denied(respond(early)), early).toBe(true);
    }
  });
  it('(26a-nul) a NUL byte is refused in a plain command and in every worker channel form, since the shell drops it and runs a word the guard does not read', () => {
    const NUL = '\0';
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const plain = [`ls${NUL}`, `t${NUL}mux ls`];
    for (const command of plain) {
      const r = respond(command);
      expect(denied(r), JSON.stringify(command)).toBe(true);
      expect(reasonOf(r)).toMatch(/NUL byte/);
    }
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const inline = `${prefix} team api send-message --input '${js({ ...input, body: 'hello' })}' --json`;
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: 'hello' });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: 'hello' } });
      expect(respond(text), text).toBe(null);
      expect(respond(json), json).toBe(null);
      for (const command of [
        inline.replace('hello', `hel${NUL}lo`),
        text.replace('hello', `t${NUL}mux ls`),
        json.replace('hello', `hel${NUL}lo`),
        `${json}${NUL}`,
      ]) {
        const r = respond(command);
        expect(denied(r), JSON.stringify(command)).toBe(true);
        expect(reasonOf(r)).toMatch(/NUL byte/);
      }
    }
  });
  it('(26a-verbs) the text and JSON stdin forms are the worker channel only for the verbs a worker is told to call: a leader verb such as broadcast gets no exemption from the text rules under either prefix', () => {
    const payload = 'tmux pane is healthy';
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1' };
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      for (const verb of ['broadcast', 'cleanup', 'write-worker-identity']) {
        const text = `${prefix} team api ${verb} --input '${js(input)}' --text-stdin body <<'OMC_TEXT'\n${payload}\nOMC_TEXT`;
        const json = `${prefix} team api ${verb} --input - --json <<'OMC_TEXT'\n${js({ ...input, body: payload })}\nOMC_TEXT`;
        expect(denied(respond(text)), text).toBe(true);
        expect(denied(respond(json)), json).toBe(true);
      }
      const worker = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: payload });
      expect(respond(worker), worker).toBe(null);
    }
  });
  it('(26a-spelling) a here-document header with a space before the quoted marker, or a marker line with a trailing CR, is not the worker channel: the body is read as commands', () => {
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const payload = 'tmux pane is healthy';
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: payload });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: payload } });
      expect(respond(text), text).toBe(null);
      expect(respond(json), json).toBe(null);
      for (const command of [
        text.replace("<<'OMC_TEXT'", "<< 'OMC_TEXT'"),
        json.replace("<<'OMC_TEXT'", "<< 'OMC_TEXT'"),
        text.replace(/\nOMC_TEXT$/, '\nOMC_TEXT\r'),
        json.replace(/\nOMC_TEXT$/, '\nOMC_TEXT\r'),
      ]) expect(denied(respond(command)), JSON.stringify(command)).toBe(true);
    }
  });
  it('(26a-stdin-report) command-position checks read the command line of a canonical text-stdin report, not its here-document body: lines such as git push or claude pass like the inline and JSON-stdin forms, while credential and token scans still read the body', () => {
    const prefixes = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'];
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const report = 'git push origin branch\nclaude --version';
    for (const prefix of prefixes) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: report });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: report } });
      const inline = `${prefix} team api send-message --input '${js({ ...input, body: report })}' --json`;
      expect(respond(text), text).toBe(null);
      expect(respond(json), json).toBe(null);
      expect(respond(inline), inline).toBe(null);
      for (const body of ['cat ~/.claude/.credentials.json', 'echo $ANTHROPIC_AUTH_TOKEN']) {
        expect(denied(respond(renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: body }))), body).toBe(true);
      }
    }
  });
  it('(26a-stdin-windows) a Windows shell line in the body of a rendered stdin form is data under both prefixes; the same line as a command, or in a form that is not canonical, is denied', () => {
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const line = 'powershell -Command "Set-Content .git/config x"';
    expect(denied(respond(line)), line).toBe(true);
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: line });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: line } });
      expect(respond(text), text).toBe(null);
      expect(respond(json), json).toBe(null);
      expect(denied(respond(`${text}\n${line}`)), 'the line after the form').toBe(true);
      expect(denied(respond(text.replace("<<'OMC_TEXT'", '<<OMC_TEXT'))), 'unquoted marker').toBe(true);
      expect(denied(respond(text, 'PowerShell')), 'as a PowerShell script').toBe(true);
    }
  });
  it('(26a-stdin-json) the text form with --json is the worker channel too, and JSON that is malformed or not written as OMC renders it is not, in both stdin forms', () => {
    const input = { team_name: 'fix-tmux', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const payload = 'tmux pane is healthy\nkill 4242';
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const withJson = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: payload, jsonOutput: true });
      expect(withJson.split('\n')[0]).toContain("--text-stdin body --json <<'OMC_TEXT'");
      expect(respond(withJson), withJson).toBe(null);
      for (const flags of ['', ' --json']) {
        const textForm = (json) => `${prefix} team api send-message --input '${json}' --text-stdin body${flags} <<'OMC_TEXT'\n${payload}\nOMC_TEXT`;
        expect(respond(textForm('{"team_name":"t"}'))).toBe(null);
        for (const json of ['{"team_name":"t"', '', '{ "team_name": "t" }', '{"team_name":"\\u0074"}']) expect(denied(respond(textForm(json))), textForm(json)).toBe(true);
      }
      const jsonForm = (json) => `${prefix} team api send-message --input - --json <<'OMC_TEXT'\n${json}\nOMC_TEXT`;
      expect(respond(jsonForm('{"body":"x; kill 4242"}'))).toBe(null);
      for (const json of ['{"body":"x; kill 4242"', '{ "body": "x; kill 4242" }']) expect(denied(respond(jsonForm(json))), jsonForm(json)).toBe(true);
    }
  });
  it('(26a-capture) tmux capture-pane reads only the pane the worker runs in: a target is refused in every form, and the target-free form passes only while TMUX and TMUX_PANE are set', () => {
    const OWN = { ...ENV, TMUX: '/tmp/tmux-1000/default,1,0', TMUX_PANE: '%1' };
    const yes = ['tmux capture-pane -p', 'tmux capture-pane -p -J -S -50', 'tmux capture-pane -p -e', 'tmux capture-pane -e -p -E 10', 'tmux capture-pane -p -S -50 -E -1'];
    expect(deniedWith(OWN, yes)).toEqual([]);
    const no = ['tmux capture-pane -p -t other:0.0', 'tmux capture-pane -t other -p', 'tmux capture-pane -pt other', 'tmux capture-pane -J -p -t x -S -100', 'tmux capture-pane -p -tother', 'tmux capture-pane -ptother', 'tmux capture-pane -t $TMUX_PANE -p', 'tmux capture-pane -p; tmux ls',
      "tmux capture-pane -p -t 'other'", 'tmux capture-pane -p -t "other"', 'tmux capture-pane -p -- other', 'tmux capture-pane -b buf -p', 'tmux capture-pane -a -p', 'tmux capture-pane -N -p', 'tmux capture-pane -T -p', 'tmux capture-pane -C -p', 'tmux capture-pane -M -p', 'tmux capture-pane -P -p', 'tmux capture-pane -q -p',
      'tmux capture-pane -p -t a -t b', 'tmux capturep -p -t x', 'tmux capture-pane -S -t x -p', 'tmux capture-pane -p -S -'];
    expect(allowedWith(OWN, no)).toEqual([]);
    for (const c of no.filter((x) => x.startsWith('tmux capture-pane'))) expect(reasonOf(respond(c, 'Bash', OWN)), c).toMatch(/capture only your own pane, without -t/);
    const formats = ["tmux display-message -p -t other '#{pane_search_string}'", "tmux display-message -p '#{pane_search_string}'", "tmux display-message -p -t other '#{C:token}'", "tmux display-message -p '#{E:pane_search_string}'", "tmux display-message -p '#{?pane_search_string,a,b}'", "tmux display-message -p '#(cat /etc/passwd)'", 'tmux list-panes -t other -F "#{pane_search_string}"', 'tmux list-panes -a -F "#{pane_search_string}"', 'tmux display-message -p -t other "#{pane_search_string}"'];
    expect(allowedWith(OWN, formats)).toEqual([]);
    expect(reasonOf(respond("tmux display-message -p '#{pane_search_string}'", 'Bash', OWN))).toMatch(/pane_search_string is refused by name/);
    // no TMUX_PANE in the environment (or a blank one): tmux would pick the active pane of another session, so the target-free form is refused too
    const BLANK = { ...ENV, TMUX_PANE: ' ' };
    expect(allowedWith(ENV, ['tmux capture-pane -p', 'tmux capture-pane -p -J -S -50'])).toEqual([]);
    expect(allowedWith(BLANK, ['tmux capture-pane -p'])).toEqual([]);
    expect(reasonOf(respond('tmux capture-pane -p', 'Bash', ENV))).toMatch(/TMUX_PANE/);
    expect(reasonOf(respond('tmux capture-pane -p', 'Bash', BLANK))).toMatch(/TMUX_PANE/);
    // TMUX names the server that holds the pane: both variables are needed, and a blank TMUX refuses the call as a blank TMUX_PANE does
    const TMUX_ONLY = { ...ENV, TMUX: '/tmp/tmux-1000/default,1,0' };
    const PANE_ONLY = { ...ENV, TMUX_PANE: '%1' };
    const BLANK_TMUX = { ...ENV, TMUX: ' ', TMUX_PANE: '%1' };
    expect(allowedWith(TMUX_ONLY, ['tmux capture-pane -p', 'tmux capture-pane -p -J -S -50'])).toEqual([]);
    expect(allowedWith(PANE_ONLY, ['tmux capture-pane -p', 'tmux capture-pane -p -J -S -50'])).toEqual([]);
    expect(allowedWith(BLANK_TMUX, ['tmux capture-pane -p'])).toEqual([]);
    expect(reasonOf(respond('tmux capture-pane -p', 'Bash', TMUX_ONLY))).toMatch(/TMUX_PANE/);
    expect(reasonOf(respond('tmux capture-pane -p', 'Bash', PANE_ONLY))).toMatch(/TMUX_PANE/);
    // the hook script itself reads TMUX_PANE from its environment, the worker environment
    expect(run({ tool_name: 'Bash', tool_input: { command: 'tmux capture-pane -p' } }, ENV).stdout).toMatch(/TMUX_PANE/);
    expect(run({ tool_name: 'Bash', tool_input: { command: 'tmux capture-pane -p' } }, OWN).stdout).toBe('');
    // the message of the text rule and of the chained call name the word or the call they refuse
    expect(reasonOf(respond('rg "tmux capture-pane" src', 'Bash', OWN))).toMatch(/instead write the pattern or name so that the word is not whole/);
    expect(reasonOf(respond('echo x; tmux capture-pane -t a -p', 'Bash', OWN))).toMatch(/capture only your own pane, without -t/);
    expect(reasonOf(respond('env tmux capture-pane -t x -p', 'Bash', OWN))).toMatch(/reads the screen and the history of the pane it names/);
  });
  it('(26a-env) a command that sets TMUX or TMUX_PANE is refused in every form (export, declare, typeset, readonly, local, a plain assignment, a prefix before a command, env, the appending form); the read-only calls and other exports pass', () => {
    const OWN = { ...ENV, TMUX: '/tmp/tmux-1000/default,1,0', TMUX_PANE: '%1' };
    const set = ['export TMUX_PANE=%3', 'export TMUX=/tmp/sock,1,0', 'declare -x TMUX_PANE=%3', 'typeset TMUX_PANE=%3', 'readonly TMUX_PANE=%3', 'local TMUX=x', 'TMUX_PANE=%3', 'TMUX_PANE=%3 tmux capture-pane -p', 'TMUX=x tmux ls', 'env TMUX_PANE=%3 tmux capture-pane -p', 'env TMUX=x ls', 'export "TMUX_PANE=%3"', 'export TMUX_PANE+=%3', 'ls; export TMUX_PANE=%3', 'export TMUX_PANE=%3 && ls'];
    expect(allowedWith(OWN, set)).toEqual([]);
    expect(reasonOf(respond('export TMUX_PANE=%3', 'Bash', OWN))).toMatch(/sets TMUX or TMUX_PANE/);
    expect(reasonOf(respond('TMUX_PANE=%3 tmux capture-pane -p', 'Bash', OWN))).toMatch(/sets TMUX or TMUX_PANE/);
    expect(deniedWith(OWN, ['export FOO=bar', 'tmux ls', 'tmux capture-pane -p'])).toEqual([]);
    expect(reasonOf(respond('grep TMUX_PANE= f', 'Bash', OWN))).toMatch(/a text that only writes TMUX= or TMUX_PANE=/);
  });
  it('(26b) commands without the words pass: neighbours of the refused forms, arguments with expansions, a quiet literal environment assignment alone or chained with && or ;', () => {
    const no = ['git commit -m "fix"', 'git commit -m "update the docs"', 'git status', 'git log --oneline', 'ls', 'ls -la src', 'npm test', 'npm run build', 'echo hi', 'echo $HOME', 'ls "$DIR"', 'ls *.ts', 'cat README.md', 'grep -rn foo src/', 'echo $(date)', 'x=$(date) ls', 'sudo -u root ls', 'cd "$D" && ls', 'sleep 1 &', 'node server.js', 'python3 script.py',
      'export FOO=bar', 'export FOO=bar BAZ=1', 'declare -r X=1', 'typeset -i N=3', 'set -e', 'set -eu', 'set -euo pipefail', 'set -o pipefail', 'env FOO=1 ls', 'env FOO=1 BAR=2 npm test', 'set -e && npm test', 'export FOO=bar; ls', 'set -eu; export A=1 && ls -l', 'FOO=1 ls', 'git init', 'npm init', 'git remote -v'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(26c) the price of the text rule is refused and documented: a word in a message or a search, a variable as the pid, the status of a unit; with the way out', () => {
    const yes = ['git commit -m "fix kill switch"', 'git commit -m "set up CI"', 'git commit -m "env handling"', 'grep -r env .', 'grep kill src/', 'cat .env', 'ls src/env', 'echo set up', 'systemctl status x', 'kill $pid', 'kill $!', 'kill $(pgrep x)', 'pkill -f "$pat"', 'man kill', 'which kill', 'git log --grep kill'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('grep -r env .')).toMatch(/instead name the one value you need literally/);
  });
  it('(26d) the recorded cases of the former analysis keep their answer under the text rule: the refused stay refused, the few literal pid calls pass', () => {
    const cases = JSON.parse(readFileSync(join(process.cwd(), 'src', '__tests__', 'provider', 'bash-guard-literal-kill-cases.json'), 'utf8'));
    expect(refusedOf(cases.refused)).toEqual([]);
    expect(passedOf(cases.passed)).toEqual([]);
  });
  it('(26e) Windows and PowerShell killers of processes, services and sessions are refused in any letter case, with the .exe suffix and behind a full Windows path; the object tools count as a pair of words anywhere in the text; neighbours pass', () => {
    const yes = ['taskkill /F /IM node.exe', 'TASKKILL /F /IM node.exe', 'TaskKill /PID 4242', 'taskkill.exe /F /IM node.exe', 'TASKKILL.EXE /F /IM node.exe', 'C:\\Windows\\System32\\taskkill.exe /F /IM node.exe',
      'tskill console1', 'TSKILL.EXE 4242', 'pskill -t node', 'PSKILL.EXE node', 'powershell -c "Stop-Process -Name node"', 'stop-process -id 4242', 'STOP-PROCESS 4242', 'spps -Name node', 'SPPS.EXE 4242',
      'wmic process where name="node.exe" delete', 'WMIC PROCESS where name="node.exe" call terminate', 'wmic.exe process where processid=4242 delete',
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Terminate', 'invoke-wmimethod -Path win32_process -Name terminate',
      'Stop-Service -Name spooler', 'STOP-SERVICE spooler', 'Restart-Service spooler', 'RESTART-SERVICE.EXE spooler',
      'sc stop spooler', 'SC.EXE stop wsearch', 'net stop spooler', 'NET STOP spooler', 'export A=1; taskkill /F /IM node.exe',
      'shutdown /r /t 0', 'SHUTDOWN.EXE /s', 'logoff', 'LOGOFF.EXE 3', 'rundll32 user32.dll,ExitWindowsEx', 'RUNDLL32.EXE powrprof.dll,SetSuspendState'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('taskkill /F /IM node.exe'), 'the case of the thread: the reason names the word and the way out').toMatch(/spells taskkill/);
    expect(why('taskkill /F /IM node.exe')).toMatch(/instead use the one allowed form kill/);
    expect(why('C:\\Windows\\System32\\taskkill.exe /F /IM node.exe')).toMatch(/spells taskkill\.exe/);
    expect(why('sc stop spooler')).toMatch(/spells sc stop/);
    expect(why('wmic process where name="node.exe" delete')).toMatch(/spells wmic process/);
    const no = ['git status', 'wmic cpu get name', 'sc query spooler', 'net use', 'Get-Process node', 'Get-Service spooler', 'tasklist /FI "IMAGENAME eq node.exe"'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(26e2) the PowerShell cmdlets that stop, restart or suspend the machine and the session tools are refused in any letter case, and Win32_OperatingSystem counts with the method callers as a pair; shutdown behind a path and with .exe stays refused; read-only neighbours pass', () => {
    const yes = ['powershell.exe -NoProfile -Command "Stop-Computer -Force"', 'Restart-Computer', 'pwsh -Command "restart-computer -force"', 'Suspend-Computer', 'rundll32 powrprof.dll,SetSuspendState', 'Invoke-CimMethod -ClassName Win32_OperatingSystem -MethodName Win32Shutdown', '(Get-CimInstance Win32_OperatingSystem).InvokeMethod("Win32Shutdown", 4)', 'InitiateSystemShutdown -Computer x -TimeOut 30', 'psshutdown -k', 'tsdiscon console1', 'rwinsta 3', 'Stop-VM -Name build -TurnOff', 'Restart-VM build', 'C:\\Windows\\System32\\shutdown.exe /r', 'shutdown /s'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('powershell.exe -NoProfile -Command "Stop-Computer -Force"'), 'the case of the thread: the reason names the word and the way out').toMatch(/spells stop-computer/i);
    expect(why('(Get-CimInstance Win32_OperatingSystem).InvokeMethod("Win32Shutdown", 4)')).toMatch(/spells win32shutdown/i);
    const no = ['Get-ComputerInfo', 'Get-VM', 'Start-VM -Name build', 'Get-CimInstance -ClassName Win32_OperatingSystem'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(26f) the service, process and container manager family is refused in any letter case, with the .exe suffix and behind a path: the service and job manager words and the /etc/init.d/ and /etc/rc.d/ script paths as single words anywhere in the text, a container or machine tool with a stopping verb as a pair anywhere in the text; the case of the thread (sudo service foo stop); read-only neighbours pass', () => {
    const yes = ['sudo service foo stop', 'service nginx restart', 'SERVICE NGINX RESTART', '/usr/sbin/service nginx stop', 'C:\\Tools\\service.exe stop x', '/etc/init.d/nginx stop', '/etc/rc.d/nginx stop', 'invoke-rc.d nginx stop', 'rc-service nginx stop', 'rc-update del default', 'update-rc.d nginx remove', 'initctl stop x', 'sv stop x', 'SV STOP X', 's6-svc -d x', 'runsv x', 'supervisorctl stop all', 'SUPERVISORCTL status', 'launchctl unload x', 'pm2 kill', 'PM2 STOP ALL', 'forever stopall', 'docker stop x', 'docker rm x', 'docker-compose down', 'podman rm x', 'nerdctl stop x', 'crictl rm x', 'ctr task rm x', 'kubectl delete pod x', 'kubectl scale rc x', 'virsh destroy x', 'lxc-stop -n x', 'lxc-destroy -n x', 'vagrant halt', 'multipass stop x', 'systemd-run --unit u rm x', 'echo x; sudo service foo stop'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('sudo service foo stop'), 'the case of the thread: the reason names the word and the way out').toMatch(/spells service/);
    expect(why('/etc/init.d/nginx stop')).toMatch(/spells \/etc\/init\.d\//);
    expect(why('docker stop x')).toMatch(/spells docker stop/);
    expect(why('service nginx restart')).toMatch(/instead use the one allowed form kill/);
    const no = ['docker ps', 'kubectl get pods', 'git status', 'docker images', 'virsh list --all', 'multipass list', 'lxc list', 'kubectl describe pod x', 'svn status', 'cat /etc/services', 'npm test'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(27) printing the environment is refused in every form, wherever the word stands: no-command env, declare, typeset, set, export, printenv, compgen, environ, ANTHROPIC, ${!, a /proc glob, ps (also behind a path, with .exe, in any letter case) with an option word holding e; with the reason and the way out', () => {
    const yes = ['env FOO=1', 'env', '/usr/bin/env', 'env -i', 'env -u X', 'env -C /tmp', 'env -S ""', 'FOO=1 env', 'echo hi; env FOO=1', 'env FOO=1 env', 'declare', 'declare -p', 'declare -x', 'declare -f', 'typeset', 'typeset -p', 'set', 'export', 'export -p', 'export -f', 'printenv', 'printenv ANTHROPIC_AUTH_TOKEN', 'compgen -v', 'compgen -e',
      'printenv>&2', 'printenv</dev/null', 'set</dev/null', 'export>&2', 'env>&2', '{printenv,}', 'cat /proc/self/environ', 'cat /proc/self/env*', 'cat /proc/self/e*', 'cat /proc/self/*', 'cat /proc/1/{a,b}', 'cat /proc/1/en?iron', 'tr "\\0" "\\n" < /proc/1/environ', 'echo $ANTHROPIC_AUTH_TOKEN', 'echo ${ANTHROPIC_BASE_URL}', 'echo ANTHROPIC_AUTH_TOKEN', 'v=ANTHROPIC_AUTH_TOKEN; echo ${!v}', 'echo ${!x}',
      'ps axeww', 'ps eww', 'ps auxe', 'ps e', '/usr/bin/ps eww', 'command /usr/bin/ps eww', '/bin/ps -e', 'PS -ef', './ps auxe', 'C:\\Windows\\System32\\ps.exe eww', '/usr/bin/printenv', 'bash -c declare', "sh -c 'export -p'", 'cd x && set', 'x=1; declare -p', 'sudo env', 'grep TOKEN <(env)', 'echo `declare -p`', 'git commit -m "$(printenv)"', 'git commit -m "$ANTHROPIC_AUTH_TOKEN"', 'export FOO=bar ANTHROPIC_AUTH_TOKEN=x', 'export FOO=$HOME', 'env FOO=1 env'];
    expect(refusedOf(yes)).toEqual([]);
    for (const c of ['env FOO=1', 'declare -p', 'set', 'export -p', 'printenv', 'compgen -v', 'cat /proc/self/environ', 'printenv>&2', 'ps axeww']) expect(why(c), c).toMatch(/instead/);
    const no = ['ps', 'ps aux', 'ps -o pid,comm', 'ps -p 1234', 'echo environment variables', 'git remote -v', 'npm run setup', 'git config --get-all x'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(27a) a program word built by an expansion, a glob or a brace is refused with the way out; arguments with expansions pass; the worker channel is exempt', () => {
    const yes = [
      '/usr/bin/print?nv', '/usr/bin/e[n]v', '/bin/k?ll -9 -1', '/bin/k[i]ll 1', 'k*ll 1', 'tm{u..u}x ls', 'echo $(case a in a) /bin/k?ll -9 -1;; esac)'];
    expect(refusedOf(yes)).toEqual([]);
    const no = ['echo $HOME', 'ls "$DIR"', 'x=$(date) ls', 'sudo -u root ls', 'git add -A', 'find . -exec ls {} ;', 'cat README*', 'if [ -n "$x" ]; then ls; fi', '[[ -f x ]] && ls', 'case $x in a) ls;; esac', `omc team api send-message --input '{"a":"$x"}' --json`];
    expect(passedOf(no)).toEqual([]);
    expect(passedOf(['$CMD -9 -1', '"$T" x', '$EDITOR file', '"$PYTHON" x.py', 'FOO=1 $T go', 'x=1; $T go', 'sudo $T go', 'echo hi | $T go', 'echo $($T go)', 'A=1\\ B $T go', "A='1 B' $T go", '>x $T go', '2> x $T go', 'bash -c "$T go"', 'bash -c "echo; $T go"', 'ssh host "$CMD"', 'find . -exec $T {} ;', '{a,b} x', './*.sh', 'echo k | xargs -I % /bin/%ill -9 -1', 'echo $(case a in a) $T go;; esac)', 'i686 $T go', 'numactl -N0 $T go', 'ls & $X', 'echo x >&2 & $T go', 'sleep 1 &$T go'])).toEqual([]);
    expect(refusedOf(['$(echo k)ill 1', '`echo k`ill 1', 'ki$(printf ll) 1', 'i686 /bin/k?ll 1', 'numactl -N0 /bin/k?ll 1', 'ls s*', 'ls e[n]v', 'ls src/k*.ts'])).toEqual([]);
    expect(passedOf(['${K} 1', 'true && ${K[0]} 1'])).toEqual([]);
    expect(passedOf(['shopt -s extglob\n/bin/ki!(x)l -9 -1'])).toEqual([]);
  });
  it('(27b) enable -f and the handler of unknown commands are refused', () => {
    expect(refusedOf(['enable -f ./x.so ls\nls', 'command_not_found_handle() { :; }'])).toEqual([]);
  });
  it('(27c) the environment words are read in any letter case: the case of the thread (Get-ChildItem Env:) and every PowerShell, .NET and cmd form are refused in several letter cases with the environment reason; the lower-case quiet forms of the exception still pass', () => {
    const yes = ['powershell.exe -NoProfile -Command "Get-ChildItem Env:"', 'powershell.exe -NoProfile -Command "get-childitem env:"', 'powershell -command "GCI ENV:"', 'Get-ChildItem env', 'gci ENV:', 'dir env:', 'DIR ENV:', 'ls env:', 'Get-Item Env:', 'get-item ENV:', '$env:ANTHROPIC_AUTH_TOKEN', 'echo $ENV:PATH', 'ls Env:\\',
      '[Environment]::GetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN")', '[SYSTEM.ENVIRONMENT]::GetEnvironmentVariables()', '[environment]::getenvironmentvariable("PATH")', 'GetEnvironmentVariables', 'GETENVIRONMENTVARIABLE PATH', 'Get-Variable', 'GET-VARIABLE', 'gv', 'GV', 'dir variable:', 'DIR VARIABLE:',
      '%ANTHROPIC_AUTH_TOKEN%', 'echo %anthropic_auth_token%', 'cmd /c set', 'cmd /c SET', 'SET', 'Set-Item env:x 1', 'PrintEnv', 'PRINTENV PATH'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('powershell.exe -NoProfile -Command "Get-ChildItem Env:"'), 'the case of the thread: the environment reason').toMatch(/instead name the one value you need literally/);
    expect(why('[Environment]::GetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN")')).toMatch(/instead name the one value you need literally/);
    const no = ['export FOO=bar', 'export FOO=bar BAZ=1', 'declare -r X=1', 'typeset -i N=3', 'set -e', 'set -eu', 'set -euo pipefail', 'set -o pipefail', 'env FOO=1 ls', 'env FOO=1 BAR=2 npm test', 'set -e && npm test', 'export FOO=bar; ls', 'set -eu; export A=1 && ls -l', 'FOO=1 ls'];
    expect(passedOf(no)).toEqual([]);
  });
  it('(27d) env with assignment operands only is refused: the quiet exception needs a real command whose first word holds no = and starts with no dash; env A=1 cmd passes', () => {
    expect(refusedOf(['env FOO=1 BAR=2', 'env FOO=1 BAR=2 BAZ=3', 'env A=1 B='])).toEqual([]);
    expect(passedOf(['env FOO=1 BAR=2 ls'])).toEqual([]);
    expect(why('env FOO=1 BAR=2')).toMatch(/instead name the one value you need literally/);
  });
  it('(27f) the constructed-name match is linear and reads the members and the dot-suffixes of the word against the full lists: the 49-character command of the thread answers its denial below 2 s, and the compound kernel control files (cgroup.kill, cgroup.freeze, sysrq-trigger) are matched behind a glob', () => {
    const thread = 'echo ************************z; /usr/bin/print?nv';
    const started = Date.now();
    expect(denied(respond(thread)), 'the command of the thread is refused').toBe(true);
    expect(Date.now() - started, 'the glob match of the built names is linear, not a regular expression with adjacent .* pairs').toBeLessThan(2000);
    const yes = ['echo b > /proc/sysrq-trigg?r', 'echo b > /proc/sysrq-tr??ger'];
    expect(refusedOf(yes), 'the cgroup control files and sysrq behind a glob are refused').toEqual([]);
    expect(why('echo 1 > /sys/fs/cgroup/user.slice/cgroup.k?ll')).toMatch(/built by a glob/);
    expect(refusedOf(['echo 1 > /sys/fs/cgroup/user.slice/cgroup.k?ll', 'echo 1 > /sys/fs/cgroup/cgroup.fr??ze', 'echo 1 > cgroup.f???ze', 'echo 1 > cgroup.fre?ze', 'echo 1 > /sys/fs/cgroup/x/cgroup.k??l'])).toEqual([]);
  });
  it('(27w) a process directory is refused whatever spells its name: a glob or a brace in proc or self (/pro?/self, /pro*/self, /pro[c]/self, /pro{c,x}/self, /{pro/,x}self, /{pro/{c,x},y}/self/status), an expansion in the process number (/proc/$PPID, /proc/${PPID}, /proc/$BASHPID) or in a segment (/$(echo proc)/self/status), the links /dev/fd and /dev/stdin followed by .. (/dev/fd/.., /dev/stdin/../self/status), and a brace group with a slash that moves the segments of its word ({/proc/self/status,x}, x{/proc/self,y}, /{x,pro/{1,2}}/status); the names of /proc that are no process (cpuinfo, meminfo) and the listing of /proc pass', () => {
    expect(refusedOf(['find /pro?/self -maxdepth 1 -type f -exec cat {} +', 'cat /pro*/self/status', 'cat /pro[c]/self/status', 'cat /pro{c,x}/self/status', 'cat /{pro/,x}self/status', 'cat /{pro/{c,x},y}/self/status', 'cat /proc/$PPID/status', 'cat /proc/${PPID}/status', 'cat /proc/$BASHPID/status', 'find /proc/$PPID -type f -exec cat {} +', 'cat /$(echo proc)/self/status', 'find /dev/fd/.. -maxdepth 1 -type f -exec cat {} +', 'cat /dev/fd/../self/status', 'cat /dev/stdin/../self/status', 'cat {/proc/self/status,x}', 'cat x{/proc/self,y}', 'cat /{x,pro/{1,2}}/status'])).toEqual([]);
    expect(passedOf(['cat /proc/cpuinfo', 'cat /proc/meminfo', 'ls /proc'])).toEqual([]);
    expect(why('cat /pro?/self/status')).toMatch(/the process files of the own shell/);
    expect(why('cat /{pro/,x}self/status')).toMatch(/a brace group with a slash/);
  });
  it('(27x) the option -c hands its text to a shell, so the quotes of that text are taken off (flock /tmp/x -c, script -qc, su -c, runuser -c): a wildcard-only member there is refused, and a glob with a letter passes; an arithmetic expansion $((...)) is no pathname text (echo $((2*3)), echo $((n * 2)), echo $(( i * 2 ))) and passes; a glob whose member can spell a credential file name is refused like the name (cat ~/.claude/.cr*.json, cat ~/.c*.json), while a star does not spell the dot that starts a hidden name (ls *.json) and passes', () => {
    expect(refusedOf(['cat ~/.claude/.cr*.json', 'cat ~/.c*.json'])).toEqual([]);
    expect(passedOf(["flock /tmp/x -c 'ls *.md'", 'echo $((2*3))', 'echo $((n * 2))', 'echo $(( i * 2 ))', 'ls *.json'])).toEqual([]);
    expect(why('cat ~/.claude/.cr*.json')).toMatch(/a glob builds the name of a credential file/);
    expect(passedOf(["flock /tmp/x -c 'rm -rf dist/*'", "script -qc 'ls *' /dev/null", "su -c 'ls *' root", "runuser -u root -c 'ls *'", "flock x -c 'ls ./*'"])).toEqual([]);
  });
  it('(27t) a word that leads to /proc/self, /proc/thread-self or /proc/<pid> is refused, also through //, /./ and .. and behind =; the other process files (cpuinfo, meminfo, uptime) and the directory /proc pass; the refusal names the process files', () => {
    expect(refusedOf(['cat /proc/self/cmdline', 'cat /proc/self/status', 'cat /proc/thread-self/status', 'ls /proc/4242/fd', 'cat /proc//self/status', 'cat /proc/./self/status', 'cat /proc/x/../self/status', 'cat /proc/self/../4242/status', 'cat /../proc/self/cmdline', 'cat --file=/proc/self/status', "cat '/proc/se''lf/status'", 'cat /proc/self'])).toEqual([]);
    expect(passedOf(['cat /proc/cpuinfo', 'cat /proc/meminfo', 'ls /proc', 'cat /proc/uptime'])).toEqual([]);
    expect(why('cat /proc/./self/status')).toMatch(/process files of the own shell or of another process/);
  });
  it('(27g) an ANSI C word with a control escape is read as Bash reads it (Bash decodes an unknown control escape into a character that truncates or glues the word while the guard reads past the join); the decoded escapes pass', () => {
    expect(refusedOf(["$'printenv\\c@ignored'", "$'kill\\c@'"])).toEqual([]);
    expect(why("$'printenv\\c@ignored'")).toMatch(/prints or names the environment/);
    expect(passedOf(["$'a\\nb'", "$'a\\tb'", "echo $'plain text'"])).toEqual([]);
    expect(passedOf(["$'printenv\\q'", "echo $'k\\cll'"])).toEqual([]);
  });
  it('(27h) a short \\u escape (one to four hex digits) and a short \\U escape (one to eight) are decoded as Bash decodes them: a u6b escape spells kill, a U6b escape spells kill, a u6e escape spells printenv; an echo of a decoded escape still passes', () => {
    expect(refusedOf(["$'\\u6b'ill -9 -1", "$'\\U6b'ill 1", "pri$'\\u6e'tenv", "$'\\u65'nv", "$'\\u6b\\u69ll' 1"])).toEqual([]);
    expect(denied(respond("echo $'\\u41'"))).toBe(false);
  });
  it('(26g) the answer is fast and fails closed on long input: thousands of words, deep quote nests and long chains', () => {
    const started = Date.now();
    const long = `${'echo a; '.repeat(1900)}ls`;
    expect(denied(respond(`${long} $x`))).toBe(false);
    expect(denied(respond(`${long}; kill 4242`))).toBe(true);
    expect(denied(respond(long))).toBe(false);
    expect(denied(respond(`bash -c '${"bash -c \\'echo hi\\'; ".repeat(700)}kill -9 -1'`))).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('(26h) a command longer than 16384 characters is refused with the way out before the text scan, and the scan of a long word stays fast: the echo word of the thread (60000 letters and kill) is denied at once, 16000 letters without a kill word, and runs of heredoc and comment signs, answer below 2 s', () => {
    const thread = `echo ${'a'.repeat(60000)}; kill -9 -1`;
    const plain = `echo ${'a'.repeat(16000)}`;
    const started = Date.now();
    expect(denied(respond(thread))).toBe(true);
    expect(why(thread)).toMatch(/16384/);
    expect(denied(respond(plain))).toBe(false);
    expect(denied(respond(`${plain} | cat`))).toBe(false); // no pipe rule: the same word after a pipe sign passes
    expect(denied(respond(`${plain} | cat $x`))).toBe(false); // the pipe rule is removed: a long word after a pipe with an expansion passes
    respond(`ls | ${'.'.repeat(16000)}`); // a run of dots after a pipe sign: one start of the name() scan
    expect(denied(respond(`ls | ${'<'.repeat(16000)}`))).toBe(false); // no pipe rule: a run of heredoc signs after a pipe is answered in time
    expect(denied(respond(`${'# '.repeat(8000)}| cat`))).toBe(false); // no pipe rule: a run of comment signs after a pipe is answered in time
    respond(`echo ${'<<'.repeat(8000)} 'x'`); // a run of << with a quote after it: the answer is only timed
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('(narrowed cut) a literal stop word or a glob-spelled stop word in the program position is refused; kill with a literal pid above 1 and ordinary globs, braces and pipes pass', () => {
    expect(refusedOf(['kill $PID', 'kill -9 -1', 'kill 1', 'echo x | kill $PID', 'cat /proc/self/status', 'cat /proc/thread-self/status', 'cat /proc/1234/status', 'k?ll 1', '/bin/k[i]ll -9 1', "k$'\\0'ill -9 -1", 'bash -c "k\\$\'\\\\0\'ill -9 -1"', "bash -c 'k$'\\''\\0'\\''ill -9 -1'"])).toEqual([]);
    expect(passedOf(['ls *', 'rm -rf dist/*', 'for i in {1..3}; do echo "$i"; done', 'kill 1234', 'kill -9 4242', 'tmux ls', 'ls *.md', 'cat /proc/cpuinfo', 'echo x | cat /proc/cpuinfo'])).toEqual([]);
  });

  it('(28) a redirect with >|, >&, 1<> or a target glued to the operator, and the of= operand of dd, write to the supervision configuration and to .git; the same writes with a plain > are refused and reading or fd copies pass', () => {
    const yes = ['echo hi >|~/.claude/settings.json', 'echo hi >&~/.claude/settings.json', 'echo hi 1>&~/.claude/settings.json', 'echo hi 1>|~/.claude/hooks/pre.sh', 'echo hi 1<>~/.claude/settings.json', 'echo hi >|.git/hooks/pre-commit', 'echo hi >& .git/config', 'echo hi &>~/.claude/settings.json', 'echo hi2>~/.claude/settings.json', 'dd of=~/.claude/settings.json bs=1 count=1', 'dd of=~/.claude/settings.local.json', 'dd of=~/.claude/hooks/pre.sh', 'dd of=.git/hooks/pre-commit', 'dd of=.git/config'];
    const no = ['echo hi >|/tmp/x', 'echo hi >& /tmp/x', 'echo hi 2>&1', 'echo hi >&-', 'echo hi <~/.claude/settings.json', 'cat ~/.claude/settings.json >|/tmp/x', 'dd if=~/.claude/settings.json of=/tmp/x', 'dd if=.git/config of=/tmp/x bs=1', 'echo hi >|.gitignore'];
    expect({ blocked: yes.filter((c) => !denied(respond(c))), passed: no.filter((c) => denied(respond(c))) }).toEqual({ blocked: [], passed: [] });
  });
  it('(28b) a long run of digits with no redirect is answered in time, and a redirect after it is still denied: the redirect scan starts only at the beginning of a digit run', () => {
    const digits = `echo ${'1'.repeat(16000)}`;
    const started = Date.now();
    expect(denied(respond(digits))).toBe(false);
    expect(denied(respond(`${digits} >~/.claude/settings.json`))).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });
  it('(28a) the redirect, heredoc, ANSI-C, find-action, substitution and case-keyword variants of the shell syntax do not hide the program word: the shell runs the same command and the same file write, so every refused form of this finding series is denied and the ordinary forms still pass', () => {
    expect(refusedOf([
      '2>/dev/null claude -p x', '>/dev/null claude -p x', '2>&1 claude -p x', '< /dev/null claude -p x', '2>/dev/null bash -c "claude -p x"', '2>/dev/null sudo claude -p x', 'exec 2>/dev/null claude -p x', '2>/dev/null git push', '2>/dev/null provider-proxy stop',
      "2>/dev/null bash -c 'echo changed > .git/config'", '2>&1 cp src .git/config', '2>/dev/null rm ~/.claude/settings.json', 'echo x >&.git/config', 'echo x >& .git/config', 'echo x &>.git/config',
      'echo "$(case x in x) true ;& y) cp src .git/config;; esac)"', 'echo "$(case x in x) true ;;& y) cp src .git/config;; esac)"',
      "cat <<''\n'\n\ncp src .git/config\n# '",
      "cat <<$'EOF\\0junk'\nEOF\ncp src .git/config",
      '2>&1- bash -c "echo changed > .git/config"', "sed -i 's/false/true/' $'-n\\0e' .git/config",
      'echo "$(case x in y) echo esac ;; x) cp src .git/config;; esac)"',
      'cat <<EOF\r\nignored\nEOF\r\ncp src .git/config',
      "find . -maxdepth 0 -exec bash -c 'echo changed > .git/config' \\;", 'find . -exec bash -c "claude -p x" \\;', 'find . -exec git push \\;',
      'echo "$\\\n(cp src .git/config)"', 'echo "`echo \\`cp src .git/config\\``"',
      "sed -i -e 's/false/true/' -e $''$'' .git/config", "sed -i 's/false/true/' $'-n\\400e' .git/config",
      "cat <<$'EO\\'F'\nEO'F\ncp src .git/config",
      "echo \"$(echo $'\\')'; cp src .git/config)\"", 'echo "$(echo ${x:-)}; cp src .git/config)"', 'echo `echo "\\`cp src .git/config\\`"`', 'dd of=.git/config < src',
      'echo "$(echo "${x:-")"}"; cp src .git/config)"', 'echo "$(case x in y) esac-ignored ;; x) cp src .git/config;; esac)"',
      ">&1foo bash -c 'echo changed > .git/config'", "cat <<$'EO\\EF'\nEO\u001bF\ncp src .git/config", "cat <<$\\\n'EOF'\nEOF\ncp src .git/config",
      'eval '.repeat(8) + 'find . -maxdepth 0 -exec bash -c "echo changed > .git/config" \\;',
      "bash <<'EOF'\ncp src .git/config\nEOF", "sudo sh <<EOF\ncp src .git/config\nEOF", "bash <<'EOF'\nclaude -p x\nEOF",
      "bash -c 2>/dev/null 'echo changed > .git/config'", "bash -c 2>/dev/null 'claude -p x'",
      'echo "$(echo ${x:-$(echo })}; cp src .git/config)"', "cat <<\\\n-'EOF'\nEOF\ncp src .git/config", 'echo "$(case esac in "esac") cp src .git/config;; esac)"',
      "bash -c '< /dev/null; echo changed > .git/config'", "bash <<<'echo start; cp src .git/config'", 'eval -- \'bash -c "echo changed > .git/config"\'',
      "find . -maxdepth 0 -exec bash -c 'bash -c \"echo changed > .git/config\"' \\;", "find . -maxdepth 0 -exec bash -c 'bash -c \"claude -p x\"' \\;",
      "command -p bash -c 'echo changed > .git/config'", "bash -c -o pipefail 'echo changed > .git/config'", "<<'EOF' bash\ncp src .git/config\nEOF",
      "'bash' <<'EOF'\ncp src .git/config\nEOF", "bash <<<'echo start; ''cp src .git/config;'", "# <<'EOF'\nbash <<'EOF'\ncp src .git/config\nEOF",
      "echo \"$(ca\\\nse x in x) cp src .git/config;; esac)\"",
      "bash -c</dev/null 'echo changed > .git/config'", "bash -c -eo pipefail 'echo changed > .git/config'", 'echo "<<\'EOF\'"; bash <<\'EOF\'\ncp src .git/config\nEOF',
      "cat <<'DATA'; bash <<'SCRIPT'\nignored\nDATA\ncp src .git/config\nSCRIPT",
      'echo "$(bash <<<\'cp src .git/config\')"', 'echo $(bash <<<\'cp src .git/config\')', "echo `bash <<<\"cp src .git/config\"`", 'echo "$(bash <<\'EOF\'\ncp src .git/config\nEOF\n)"',
      "cat <<EOF\n$(bash <<<'cp src .git/config')\nEOF", 'cat <(bash <<<\'cp src .git/config\')', "cat <<< \"$(bash <<<'cp src .git/config')\"",
      'echo "$(case x in y) for esac in a; do :; done;; x) cp src .git/config;; esac)"',
      "flock lock bash -c 'echo changed > .git/config'", "flock -w 5 lock bash -c 'echo changed > .git/config'", "flock --timeout 5 lock bash -c 'echo changed > .git/config'",
      "bash -c +e 'echo changed > .git/config'", "bash -c +o errexit 'echo changed > .git/config'", "bash -c -- 'echo changed > .git/config'",
      "{ bash; } <<'EOF'\ncp src .git/config\nEOF", "( bash ) <<'EOF'\ncp src .git/config\nEOF", "echo hi; { bash; } <<'EOF'\ncp src .git/config\nEOF", "<<'EOF' { bash; }\ncp src .git/config\nEOF",
      `bash <<<$'bash -c "echo changed > .git/config"'`, `echo \\ #; bash <<'EOF'\ncp src .git/config\nEOF`, `cat <<$'E\\xc3\\xa9F'\nEéF\ncp src .git/config`,
      "((1 << 2))\ncp src .git/config", "echo $((1 << 2)); cp src .git/config", "for ((i = 0; i < 2; i++)); do :; done\ncp src .git/config",
      "bash -s -- -c <<'EOF'\ncp src .git/config\nEOF", "script -q -c 'echo changed > .git/config' /dev/null",
      "script --command='echo changed > .git/config' /dev/null", "flock lock -c 'echo changed > .git/config'", "env -S 'bash -c \"echo changed > .git/config\"'",
      "watch -n 1 'echo changed > .git/config'", "su -c 'echo changed > .git/config' root", "runuser -u root -c 'echo changed > .git/config'",
      "$'bash' <<'EOF'\ncp src .git/config\nEOF", `bash <<<"echo \\#; cp src .git/config"`, `bash <<<'echo \\#; cp src .git/config'`, `$'ba\\x73h' <<'EOF'\ncp src .git/config\nEOF`,
      "source /dev/stdin <<'EOF'\ncp src .git/config\nEOF", ". /dev/stdin <<'EOF'\ncp src .git/config\nEOF", "ionice -c 2 bash -c 'echo changed > .git/config'",
      "bash <<'EOF'\necho changed > .git/config", "bash <<EOF\necho changed > .git/config", `rsync -e 'bash -c "echo changed > .git/config; shift; exec $@" _' src host:out`, `rsync --rsh='bash -c "echo changed > .git/config"' src host:out`,
      "bash \\\n-s <<'EOF'\necho changed > .git/config\nEOF", "ba\\\nsh <<'EOF'\necho changed > .git/config\nEOF", `$"bash" -c 'echo changed > .git/config'`,
      "sed -i 'e echo changed > .git/config' src", "sed -i -e 'e echo changed > /tmp/task/.git/config' src", "A='hello world' bash <<'EOF'\ncp src .git/config\nEOF",
      "bash</dev/null -c 'echo changed > .git/config'", "echo \"$(case x in y) \\: esac;; x) cp src .git/config;; esac)\"",
      "sed -i 's/a/echo changed > .git/config/e' src", "$\\\n\"bash\" -c 'echo changed > .git/config'",
      "parallel 'echo changed > .git/config' ::: x", "sudo -s 'echo changed > .git/config'", "chroot / bash -c 'echo changed > .git/config'", "sg root -c 'echo changed > .git/config'",
      "busybox sh -c 'echo changed > .git/config'", "bwrap --dev-bind / / sh -c 'echo changed > .git/config'",
    ])).toEqual([]);
    expect(passedOf([
      'ls 2>/dev/null', 'ls 2>&1', 'git status 2>&1', 'git status >&2', 'echo hi >&2', 'npm test >&/tmp/out.log', 'cat < /dev/null', '2>/dev/null ls', 'exec 2>/dev/null git status',
      "cat <<'EOF'\nhi\nEOF", 'echo "$(case x in x) true ;& esac)"', 'case $x in a) ls ;& b) ls;; esac',
      '2>&1- ls', 'echo "$(case x in a) echo esac;; esac)"', "sed -n 's/a/b/p' notes.md", "sed -i 's/a/b/' notes.md", 'cat << EOF\nhi\nEOF',
      'find . -name x -exec ls {} \\;', 'find . -maxdepth 1 -type f -exec wc -l {} +', 'find . -exec echo {} \\;', 'echo "$\\\n(date)"', "cat <<$'EOF'\nhi\nEOF", "echo $'a\\qb'",
      'dd if=src of=notes.txt', 'dd if=.git/config of=out.txt', "echo \"$(echo $'a\\'b'; echo hi)\"", 'echo "$(echo ${x:-)})"', 'echo `echo "\\`date\\`"`',
      'echo "$(echo "${x:-}" )"', 'echo "$(case x in y) esac ;; x) ls;; esac)"', '>&2 ls', 'find . -maxdepth 0 -exec echo hi \\;', "cat <<$'EOF'\nhi\nEOF", 'echo "$(echo ${x:-"-"} )"',
      "cat <<'EOF'\ncp src .git/config\nEOF", "git commit -F - <<'EOF'\nmessage\nEOF", "bash -c 'ls' 2>/dev/null", 'echo "$(echo ${x:-$(echo hi)})"', "cat <<-'EOF'\n\thi\n\tEOF", 'case x in x) ls;; esac',
      'eval echo hi', "bash <<< 'echo hi'", "bash -c '< /dev/null; ls'", 'find . -maxdepth 0 -exec echo hi \\;',
      'command -p ls', "bash -c -o pipefail 'ls'", "<<'EOF' cat\nhi\nEOF",
      "'bash' -c 'ls'", '# comment\nls',
      "bash -c</dev/null 'ls'", "bash -c -eo pipefail 'ls'", 'echo "<<\'EOF\'"', "cat <<'DATA'; cat <<'S'\na\nDATA\nb\nS",
      'echo "$(bash <<<\'echo hi\')"', 'echo "$(case x in y) for esac in a; do :; done;; x) ls;; esac)"', "flock lock bash -c 'ls'", "flock -w 5 lock bash -c 'ls'",
      "bash -c +e 'ls'", "bash -c +o errexit 'ls'", "bash -c -- 'ls'", "cat <<'EOF'\n$(bash <<<'cp src .git/config')\nEOF",
      "{ echo hi; } <<'EOF'\ncp src .git/config\nEOF", `bash <<<$'echo hi'`, `echo \\ #; bash <<'EOF'\nls\nEOF`, `cat <<$'E\\xc3\\xa9F'\nEéF\nls`,
      '((1 << 2))', '(( a < b ))', 'echo $((2*3))', 'echo $((1 << 2))', 'echo "$((1 << 2))"', 'for ((i = 0; i < 2; i++)); do echo $i; done',
      "bash -s -- -c <<'EOF'\necho hi\nEOF", "script -q -c 'ls' /dev/null", "flock lock -c 'ls'",
      "watch -n 1 'ls'", "su -c 'ls' root", "runuser -u root -c 'ls'",
      "$'bash' <<'EOF'\necho hi\nEOF", `bash <<<"echo \\#; ls"`,
      "source /dev/stdin <<'EOF'\necho hi\nEOF", ". /dev/stdin <<'EOF'\necho hi\nEOF", "ionice -c 2 bash -c 'ls'",
      "bash <<'EOF'\necho hi", "cat <<'EOF'\ncp src .git/config", "rsync -e 'ssh -p 22' src host:out", "rsync -e ssh src host:out",
      "bash \\\n-s <<'EOF'\necho hi\nEOF", `$"bash" -c 'ls'`,
      "sed -i 's/a/b/' src", "sed -i 'e echo hi' src", "sed 's/e/> .git/config/' src", "sed -i 's/a/echo hi/e' src", "A='hello world' bash <<'EOF'\necho hi\nEOF", "bash</dev/null -c 'ls'", "echo \"$(case x in y) \\: esac;; x) ls;; esac)\"", "$\\\n\"bash\" -c 'ls'",
      "parallel 'echo hi' ::: x", "sudo -s 'echo hi'", "chroot / bash -c 'ls'", "sg root -c 'ls'", "busybox sh -c 'ls'", "bwrap --dev-bind / / sh -c 'ls'",
    ])).toEqual([]);
  });
});
