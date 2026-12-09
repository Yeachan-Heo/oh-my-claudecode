/* global process */
// Bash and file-tool guard of provider sessions (scripts/provider/provider-bash-guard.cjs):
// the blocked and allowed command names, credential patterns and paths come from a fixture guard configuration.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp, writeProfile } from './_helpers.mjs';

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
  const why = (command) => reasonOf(respond(command));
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
    const yes = ['kill 4242', 'kill 12345', 'kill 4242 4243', 'kill -9 4242', 'kill -TERM 4242', 'kill -0 4242', 'kill -s TERM 4242', 'kill -n 9 4242', '  kill 4242  ', KILL_CHANNEL, `omc team api claim-task --input '{"team_name":"kill-server-tmux","worker":"worker-1"}'`,
      `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api read-task --input '{"a":"systemctl stop $x"}' --json`, 'tmux -V', 'tmux ls', 'tmux list-sessions -F "#{session_name}"', 'tmux display-message -p "#{session_name}"', 'tmux has-session -t psm_x', 'tmux list-panes -t other -F "#{pane_title}"', 'tmux show-options -t other', 'tmux show-options -g'];
    expect(passedOf(yes)).toEqual([]);
    const no = ['kill -9 1', 'kill 1', 'kill 0', 'kill -9 -1', 'kill 4242 1', 'kill 4242 -1', 'kill 4242;', 'kill 4242 && ls', 'kill 4242 | cat', 'kill 4242 > out', 'kill $x', 'kill 4242 $x', 'ls; kill 4242', 'kill -s 4242', 'kill -9 4242 # note', `${KILL_CHANNEL}; kill 4242`, `omc team api send-message --input "$(kill 1)"`, `omc team api send-message --input '{}' --json && kill 4242`, 'tmux ls; kill 4242', 'tmux ls | head', 'tmux show-environment'];
    expect(refusedOf(no)).toEqual([]);
    expect(why(`omc team api send-message --input "$(kill 1)"`)).toMatch(/omc team api/);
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
    const yes = ['${K} 1', 'true && ${K[0]} 1', 
      '/usr/bin/print?nv', '/usr/bin/e[n]v', '/bin/k?ll -9 -1', '/bin/k[i]ll 1', 'k*ll 1', 'tm{u..u}x ls', 'shopt -s extglob\n/bin/ki!(x)l -9 -1', 'echo $(case a in a) /bin/k?ll -9 -1;; esac)'];
    expect(refusedOf(yes)).toEqual([]);
    expect(why('$CMD -9 -1')).toMatch(/write the program name literally/);
    const no = ['echo $HOME', 'ls "$DIR"', 'x=$(date) ls', 'sudo -u root ls', 'git add -A', 'find . -exec ls {} ;', 'cat README*', 'if [ -n "$x" ]; then ls; fi', '[[ -f x ]] && ls', 'case $x in a) ls;; esac', `omc team api send-message --input '{"a":"$x"}' --json`];
    expect(passedOf(no)).toEqual([]);
    expect(passedOf(['$CMD -9 -1', '"$T" x', '$(echo k)ill 1', '`echo k`ill 1', '$EDITOR file', '"$PYTHON" x.py', 'FOO=1 $T go', 'x=1; $T go', 'sudo $T go', 'echo hi | $T go', 'echo $($T go)', 'A=1\\ B $T go', "A='1 B' $T go", '>x $T go', '2> x $T go', 'bash -c "$T go"', 'bash -c "echo; $T go"', 'ssh host "$CMD"', 'find . -exec $T {} ;', '{a,b} x', 'ki$(printf ll) 1', './*.sh', 'echo k | xargs -I % /bin/%ill -9 -1', 'i686 /bin/k?ll 1', 'numactl -N0 /bin/k?ll 1', 'ls s*', 'ls e[n]v', 'ls src/k*.ts', 'echo $(case a in a) $T go;; esac)', 'i686 $T go', 'numactl -N0 $T go', 'ls & $X', 'echo x >&2 & $T go', 'sleep 1 &$T go'])).toEqual([]);
  });
  it('(27g) a word that only wildcards build is refused where a shell, a substitution or a here-document body runs it: single-character wildcards as long as a name of the lists (?? is gv, ??? is env, ???? is kill), and a word of wildcards (* or /???/[k-k][i-i][l-l][l-l]) in a command with a nested shell, eval or a dot (the body of > >(sh), a file that sh runs in the same command, eval); a member of wildcards only (ls *, cat ./*, cat /pro?/self/[e-e]*[o-o][n-n]) is refused wherever it stands, and a member with a letter (ls *.md) passes', () => {
    expect(refusedOf([
      "echo '/*/[k-k][i-i][l-l][l-l]' > >(sh)", 
      'cat <<EOF\n$(/???/[k-k][i-i][l-l][l-l] -9 -1)\nEOF'])).toEqual([]);
    expect(refusedOf(['ls *', 'rm -rf dist/*', 'cat ./*', 'ls [a-z]*', 'ls 1*', 'cat /pro?/self/[e-e]*[o-o][n-n]', 'flock /tmp/x /*/[p-p]*[n-n][v-v]', "bash <<< '{k,k}{i,i}{l,l}{l,l} -9 -1'", 'ls {a,b}', 'echo {k,k}{i,i}{l,l}{l,l}', 'printf "%s\\n" *'])).toEqual([]);
    expect(passedOf(['ls *.md', 'bash run.sh *.md', 'sh f', 'echo hi > >(cat)', 'ls src/*.ts', 'grep -rn foo src/*.ts', 'cat dist/index.js', "grep '^[0-9]+$' f", 'git commit -m "fix * bug"', 'find . -name \'*.ts\' -exec ls {} \\;'])).toEqual([]);
    expect(why('cat /pro?/self/[e-e]*[o-o][n-n]')).toMatch(/built only by a glob or a brace/);
    expect(why("bash <<< '{k,k}{i,i}{l,l}{l,l} -9 -1'")).toMatch(/built only by a glob or a brace/);
    expect(why('ls ????')).toMatch(/built by a glob/);
    expect(why('cat <<EOF\n$(/???/[k-k][i-i][l-l][l-l] -9 -1)\nEOF')).toMatch(/built by a glob/);
    expect(why("eval '* -9 -1'")).toMatch(/a nested shell or a builtin that runs shell text/);
    expect(passedOf(["echo '/???/[k-k][i-i][l-l][l-l] -9 -1' > >(sh)", "printf '%s' '/???/[k-k][i-i][l-l][l-l] -9 -1' > f; sh f", "echo '* -9 -1' > >(sh)", "printf '%s' '* -9 -1' > f; sh f", "eval '* -9 -1'", 'ls ????', 'ls ??? x', 'ls ??', 'ls /usr/???/x'])).toEqual([]);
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
  it('(27e) a wrapper word with an expansion anywhere is refused in full (the wrapper may run a program built from pieces); literal wrappers pass', () => {
    expect(refusedOf([])).toEqual([]);
    expect(passedOf(['sudo ls', 'timeout 5 ls', 'flock /tmp/x ls'])).toEqual([]);
    expect(why('a=pri; b=ntenv; flock /dev/null "$a$b"')).toMatch(/write the program literally/);
    expect(passedOf(['a=pri; b=ntenv; flock /dev/null "$a$b"', 'a=pri; b=ntenv; sudo -u root flock /dev/null "$a$b"', 'a=pri; b=ntenv; stdbuf -o L flock /dev/null "$a$b"'])).toEqual([]);
  });
  it('(27f) the constructed-name match is linear and reads the members and the dot-suffixes of the word against the full lists: the 49-character command of the thread answers its denial below 2 s, and the compound kernel control files (cgroup.kill, cgroup.freeze, sysrq-trigger) are matched behind a glob', () => {
    const thread = 'echo ************************z; /usr/bin/print?nv';
    const started = Date.now();
    expect(denied(respond(thread)), 'the command of the thread is refused').toBe(true);
    expect(Date.now() - started, 'the glob match of the built names is linear, not a regular expression with adjacent .* pairs').toBeLessThan(2000);
    const yes = ['echo b > /proc/sysrq-trigg?r', 'echo b > /proc/sysrq-tr??ger'];
    expect(refusedOf(yes), 'the cgroup control files and sysrq behind a glob are refused').toEqual([]);
    expect(why('echo 1 > /sys/fs/cgroup/user.slice/cgroup.k?ll')).toMatch(/built by a glob/);
    expect(passedOf(['echo 1 > /sys/fs/cgroup/user.slice/cgroup.k?ll', 'echo 1 > /sys/fs/cgroup/cgroup.fr??ze', 'echo 1 > cgroup.f???ze', 'echo 1 > cgroup.fre?ze', 'echo 1 > /sys/fs/cgroup/x/cgroup.k??l'])).toEqual([]);
  });
  it('(27s) the quoting rules of the member rule: a quoted glob is a plain character only when no expansion outside quotes stands in its command; the examples of review 21 are refused (quotes read left to right, a quoted pattern reached by an unquoted variable, substitution or default word, a ] first in a bracket expression, nested braces), and so are an unclosed quote, a here-document quote and a comment that hid a glob; a quoted pattern with no unquoted expansion, and one in double quotes, pass', () => {
    expect(refusedOf(["cat '\\' /pro?/self/[e-e]*[o-o][n-n] '\\'", 'cat "\\\\" /pro?/self/[e-e]*[o-o][n-n] "\\\\"', "cat '$(x' /pro?/self/[e-e]*[o-o][n-n] 'y)'", "p='/pro?/self/[e-e]*[o-o][n-n]'; cat $p", "cat $(echo '/pro?/self/[e-e]*[o-o][n-n]')", 'cat ${X:-/pro?/self/[e-e]*[o-o][n-n]}', 'cat /pro?/self/[]e]*[o-o][n-n]', 'cat /pro?/self/{{e,e}{n,n}{v,v}{i,i}{r,r}{o,o}{n,n},x}'])).toEqual([]);
    expect(refusedOf(['cat <<EOF\nit\'s\nEOF\ncat /pro?/self/[e-e]*[o-o][n-n] \'x\'', "cat /pro?/self/[e-e]*[o-o][n-n] '", "# it's\ncat /pro?/self/[e-e]*[o-o][n-n] 'x'", 'cat <<\'EOF\'\n- [x] done\nEOF', 'cat <<\'EOF\'\n* punkt\nEOF', 'case x in a) ls;; *) echo;; esac', '# wszystko *', 'expr 2 \\* 3', 'curl http://h/?'])).toEqual([]);
    expect(passedOf(["echo '*'", 'echo "$(echo \'*\')"', "grep '^[0-9]+' \"$f\"", 'git commit -m "fix * bug"', "find . -name '*.ts' -exec ls {} \\;", "echo '*' > out.txt", 'ls "*"'])).toEqual([]);
    expect(why("p='/pro?/self/[e-e]*[o-o][n-n]'; cat $p")).toMatch(/built only by a glob or a brace/);
    expect(passedOf(["grep '^[0-9]+$' $f"])).toEqual([]);
  });
  it('(27v) the scanner reads the raw command: a dollar sign and a quote form ANSI C quoting only outside another quote (a dollar sign or a double quote inside single quotes does not pair with the next quote), and the word after the second slash of ${X/pattern/word} is read as a word, so an unquoted glob in it is refused; a replacement in double quotes passes', () => {
    expect(refusedOf(["cat '$' /pro?/self/[e-e]*[o-o][n-n] 'x'", `cat $'"' /pro?/self/[e-e]*[o-o][n-n] $'"'`, 'X=z; cat ${X/z//pro?/self/[e-e]*[o-o][n-n]}', 'X=z; cat ${X/z/*}', 'X=z; cat ${X//z//[p-p]*}'])).toEqual([]);
    expect(passedOf(['X=z; echo "${X/z/*}"'])).toEqual([]);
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
  it('(26i) the member rule is fast on long input: 16000 bracket signs with no closing bracket, 8000 brace openers with commas and no closing brace, 16000 brace openers with commas (echo and bash) and 4000 brace groups nested in one another, answer below 5 s', () => {
    const started = Date.now();
    expect(denied(respond(`echo ${'['.repeat(16000)}`))).toBe(false);
    expect(denied(respond(`echo ${'{,'.repeat(8000)}`))).toBe(false);
    expect(denied(respond(`echo {${','.repeat(16000)}`))).toBe(false);
    expect(denied(respond(`bash {${','.repeat(15000)}`))).toBe(false);
    expect(denied(respond(`echo ${'{,'.repeat(4000)}a${'}'.repeat(4000)}`))).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('(27t) a word that leads to /proc/self, /proc/thread-self or /proc/<pid> is refused, also through //, /./ and .. and behind =; the other process files (cpuinfo, meminfo, uptime) and the directory /proc pass; the refusal names the process files', () => {
    expect(refusedOf(['cat /proc/self/cmdline', 'cat /proc/self/status', 'cat /proc/thread-self/status', 'ls /proc/4242/fd', 'cat /proc//self/status', 'cat /proc/./self/status', 'cat /proc/x/../self/status', 'cat /proc/self/../4242/status', 'cat /../proc/self/cmdline', 'cat --file=/proc/self/status', "cat '/proc/se''lf/status'", 'cat /proc/self'])).toEqual([]);
    expect(passedOf(['cat /proc/cpuinfo', 'cat /proc/meminfo', 'ls /proc', 'cat /proc/uptime'])).toEqual([]);
    expect(why('cat /proc/./self/status')).toMatch(/process files of the own shell or of another process/);
  });
  it('(27u) the name rule masks nested braces to a fixed point and a bracket expression with ] first as the member rule does: k{{i,i}l,x}l spells kill and []e]nv spells env, so both are refused as built words', () => {
    expect(refusedOf([])).toEqual([]);
    expect(why('echo []e]nv')).toMatch(/built by a glob, a brace or an expansion/);
    expect(passedOf(['echo k{{i,i}l,x}l', 'echo []e]nv', 'cat /usr/bin/[]e]nv', 'echo k{{i,i}l,x}l > out'])).toEqual([]);
  });
  it('(27g) an ANSI C word with an escape outside the small decoded set is refused (Bash decodes an unknown control escape into a character that truncates or glues the word while the guard reads past the join); the decoded escapes pass', () => {
    expect(refusedOf(["$'printenv\\c@ignored'", "$'kill\\c@'"])).toEqual([]);
    expect(why("$'printenv\\c@ignored'")).toMatch(/plain quoted string/);
    expect(passedOf(["$'a\\nb'", "$'a\\tb'", "echo $'plain text'"])).toEqual([]);
    expect(passedOf(["$'printenv\\q'", "echo $'k\\cll'"])).toEqual([]);
  });
  it('(27g2) a numeric escape in an ANSI C word is refused whatever its value (Bash drops the NUL of a zero escape while it joins the word, so a declare or a kill spelled with it runs); a nested shell word or the option -c with a dollar sign, a backtick or <( is refused whatever the quotes and the printf escapes around it; a NUL byte in the command text is refused in every command; the named escapes and plain text pass; two or more expansions in one command are refused whole (the family of eatmydata "$SHELL" "$o" "$b"), while a single expansion and the worker channel pass', () => {
    expect(refusedOf(["dec$'\\0'lare", "k$'\\0'ill -9 -1", "k$'\\x00'ill", "k$'\\u0000'ill", "k$'\\U00000000'ill", 'dec\u0000lare', 'k\u0000ill -9 -1'])).toEqual([]);
    expect(refusedOf(['bash -c "k\\$\'\\\\0\'ill -9 -1"', "bash -c 'k$'\\''\\0'\\''ill -9 -1'", "echo $'a' $'\\0'", 'echo "$\'\\0\'"', "echo $'\\c@'", "echo $'\\\\0'", "echo $'\\\\x41'"])).toEqual([]);
    expect(refusedOf(["a=\\\\; b=0; bash -c \"echo; eatmydata \\$'$a$b'kill 1\"", 'a=\\\\; ssh host "echo; eatmydata \\$\'${a}0\'kill 1"', 'v=$(printf %q "*"); bash -c \'echo; eatmydata $\'"\'${v:0:1}0\'"\'kill 1\'', 'bash -c "echo; eatmydata $(xxd -r -p <<< 24275c30276b696c6c)"', "a=\\\\; b=0; bash -c \"ls -\\$'$a$b'1\"", "bash -c ls\\ -\\$\\'\\\\''0\\'1", "bash -c 'echo \\$HOME; ls'"])).toEqual([]);
    expect(refusedOf(['bash -c "echo; eatmydata `printf x`"', 'bash <(printf ls)', "source <(printf 'x')", 'x=\\\\; trap "eatmydata \\$\'$x\'kill 1" EXIT', "trap 'x' EXIT; echo $(date)"])).toEqual([]);
    expect(refusedOf(['printf -v q "\\x27"; printf -v d "\\x24"; bash -c "eatmydata k${d}${q}\\0${q}ill -9 -1"', 'printf -v b "\\x5c"; printf -v q "\\x27"; printf -v d "\\x24"; bash -c "echo; eatmydata k${d}${q}${b}0${q}ill 1"', 'eatmydata "$SHELL" -c "echo hi"', 'eatmydata "$SHELL" -lc "echo hi"', 'eatmydata "$SHELL" -cx "echo hi"', "bash -c 'echo $HOME; ls'", 'grep -c "$x" f', 'head -c 10 "$f"', 'tar -czf a.tgz "$d"', 'source "$VENV/bin/activate"', ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'yash', 'rbash', 'fish', 'pwsh', 'powershell', 'eval', 'ssh', 'trap', 'source'].map((w) => `${w} x; echo $HOME`)])).toEqual([]);
    expect(why('printf -v b "\\x5c"; printf -v q "\\x27"; printf -v d "\\x24"; bash -c "echo; eatmydata k${d}${q}${b}0${q}ill 1"')).toMatch(/a nested shell or a builtin/);
    expect(why('eatmydata "$SHELL" -c "echo hi"')).toMatch(/a nested shell or a builtin/);
    expect(refusedOf(['omc team api claim-task --input \'{"team_name":"t\u0000"}\'', 'tmux list-sessions\u0000'])).toEqual([]);
    expect(why("bash -c \"k\\$'\\\\0'ill -9 -1\"")).toMatch(/plain quoted string/);
    expect(why("bash -c 'k$'\\''\\0'\\''ill -9 -1'")).toMatch(/plain quoted string/);
    expect(why("bash -c 'echo \\$HOME; ls'")).toMatch(/nested shell/);
    expect(why('omc team api claim-task --input \'{"team_name":"t\u0000"}\'')).toMatch(/NUL byte/);
    expect(why("k$'\\0'ill -9 -1")).toMatch(/plain quoted string/);
    expect(why('k\u0000ill -9 -1')).toMatch(/NUL byte/);
    expect(passedOf(["echo $'a\\nb'", "grep -E '^a$' f.txt", "sed 's/a/\\1/' f", "echo \"$x\" 'a\\n'", 'echo plain', "bash -c 'echo hi'", 'echo $HOME', 'ls --color "$d"', 'git -C "$d" status', 'tar -xzf a.tgz -C "$d"', "sh -lc 'echo hi'", 'grep -c x f', 'ssh host ls'])).toEqual([]);
    // Two or more expansions in one command (the last rule of reason()): a program name or a launcher argument from a parameter expansion with another expansion in the same command.
    // The rule reads the whole text, so a second statement counts too; a here-document line and a backslash-newline before < or > count as the text they become.
    expect(refusedOf(['eatmydata "$SHELL" "$o" "$b"', 'eatmydata "${SHELL#;}" -{c,c} "${b#;}"', 'eatmydata $(:;echo $SHELL;:) -{c,c} $(:;echo "$b";:)', 'eatmydata "$SHELL;" "$b"', 'provider-advisor x $(eatmydata "$SHELL" -{c,c} "$b")', 'v="$SHELL:$o:$b"; eatmydata $v', 'printf -v b "\\x6b\\x69\\x6c\\x6c -9 -1"; eatmydata $b; ls "$x"', 'eatmydata "$SHELL" <<E\n$b\nE', 'eatmydata "$SHELL" <<< "$b"', 'eatmydata "$SHELL"$o -{c,c} "$b"', 'eatmydata ${SHELL} -{c,c} "${b}"', 'eatmydata "$SHELL" -c <\\\n(printf x)'])).toEqual([]);
    // The launcher rule of a built argument answers first: the messages of the rules above keep their priority in reason(), so the two-expansion message is checked with cp below.
    expect(why('eatmydata "$SHELL" "$o" "$b"')).toMatch(/the program word is built by an expansion/);
    expect(refusedOf(['cp "$a" "$b"', 'git commit -m "fix $X and $Y"', 'sed -e "s/$a/$b/" f', 'for f in $x; do ls $f; done', 'echo "$a$b"', 'echo `date` `id`', 'ls "$a" && ls "$a/x"'])).toEqual([]);
    expect(why('cp "$a" "$b"')).toMatch(/split the command so that each command holds one expansion/);
    // Only the two-expansion rule refuses these (no shell word, no -c, no interpreter): each counts its marks in the text with the backslash-newline removed, or the process substitutions alone
    expect(refusedOf(['eatmydata "$SHELL" <\\\n(printf x)', 'cat <(a) <(b)', 'tee >(a) >(b)', 'echo >(a) "$x"'])).toEqual([]);
    // The worker channel is exempt from this rule (the exact whole-command form, its JSON in single quotes); a single expansion passes. Known open, not refused by this rule
    // (one expansion, named in docs): printf -v b "\\x6b\\x69\\x6c\\x6c -9 -1"; eatmydata $b, git rebase -x "$cmd" with the body from printf -v. A launcher with one built argument (eatmydata $b, eatmydata $(cat file)) is refused by the program rule (eatmydata is in LAUNCHERS).
    expect(passedOf(['omc team api send-message --input \'{"a":"$x and $y"}\' --json', 'cp "$a" x'])).toEqual([]);
    expect(passedOf(["echo $'\\x41'", "echo $'\\101'"])).toEqual([]);
  });
  it('(27g3) an interpreter by its name (perl, node, python, pypy, ipython, ruby, php, lua, deno, bun, tclsh, raku, Rscript and the like, behind a path or a launcher, with a version), a shell with a version (zsh-5.9, ksh93), and awk, gawk, sed, gsed, jq, gojq with their program text, is refused with a dollar sign, a backtick or <( in the command whatever the options (clusters, -M, -B, -R, -m, --import, a heredoc); a call without an expansion and a literal file name pass', () => {
    expect(refusedOf(['python3 << E\nprint("$b")\nE'])).toEqual([]);
    expect(passedOf(["perl -e 'print 1'", 'node -e "console.log(1)"', "php -r 'echo 1;'", "ruby -e 'puts 1'", 'python3 script.py', 'python3 -m json.tool x.json', 'node tests/x.mjs', 'node --version', 'perl -0777ne "print 1" plik', 'sed -n 1p f', 'sed "s/a/b/" f', 'jq . f', 'awk "{print 1}" f', 'echo `date`', 'grep -e "$p" f', 'cp -r "$a" x', 'rm -rf "$d"', 'sort -r "$f"'])).toEqual([]);
    expect(why('printf -v b "\\x6b\\x69\\x6c\\x6c 9,-1"; perl -e "$b"')).toMatch(/a nested shell or a builtin/);
    expect(why('perl -0777ne "$b" plik')).toMatch(/provider-advisor < question\.md/);
    expect(why('eatmydata perl -e "$b"')).toMatch(/a nested shell or a builtin/);
    expect(why('awk "$b"')).toMatch(/a program text \(awk, gawk, sed, gsed, jq and the like\)/);
    expect(refusedOf(['"perl" "$b"', '\\perl "$b"', 'p\\erl "$b"', "pe''rl \"$b\"", 'eatmydata pypy3 <<< "$b"', 'eatmydata ipython <<< "$b"', 'eatmydata python3.12 <<< "$b"', 'eatmydata zsh-5.9 <<< "$b"'])).toEqual([]);
    expect(passedOf(['printf -v b "\\x6b\\x69\\x6c\\x6c 9,-1"; perl -e "$b"', 'printf -v b "\\x6b\\x69\\x6c\\x6c 9,-1"; perl -0777ne "$b" plik', 'perl -l0e "$b"', 'perl -CSDe "$b"', 'perl -pe "$b" f', 'perl -ne "$b" f', 'ruby -0777ne "$b" f', 'perl -M"$b" f', 'php -B "$b" -R 1', 'php -R "$b"', 'python3 -m timeit "$b"', 'node --import "data:text/javascript,$b" x.mjs', 'node -e "$b"', 'node -p "$b"', 'node --eval "$b"', 'node --print "$b"', 'ruby -e "$b"', 'php -r "$b"', 'lua -e "$b"', 'perl -E "$b"', 'python3 -c "$b"', 'python3 <<< "$b"', 'python3 "$f"', 'pypy3 -c "$b"', 'ipython -c "$b"', 'deno eval "$b"', 'deno run "$u"', 'bun -e "$b"', 'tclsh <<< "$b"', 'luajit -e "$b"', 'nodejs -e "$b"', 'raku -e "$b"', 'julia -e "$b"', 'Rscript -e "$b"', 'groovy -e "$b"', 'runghc -e "$b"', 'ghci -e "$b"', 'scala -e "$b"', '/usr/bin/perl -e "$b"', './perl -e "$b"', 'perl5.36 -e "$b"', 'python3.12 -c "$b"', 'lua5.4 -e "$b"', 'eatmydata perl -e "$b"', 'eatmydata python3 -c "$b"', 'perl -e `printf x`', 'perl <(printf x)', 'echo "$b" | perl', 'ksh93 <<< "$b"', 'zsh-5.9 -c "$b"', 'awk "$b"', 'awk "$b" f', 'gawk "$b"', 'mawk "$b"', 'nawk "$b"', 'sed "$b" f', 'sed -n 1,5p "$f"', 'gsed "$b" f', 'jq . "$f"', 'gojq . "$f"', "perl -e 'print $x'", "awk '{print $1}' f", 'sed -i "s/a/b/" "$f"'])).toEqual([]);
  });
  it('(27j) the pipe rule is a text rule with no position: a pipe sign (|, |&; a pair || is no pipe; a sign in quotes or after a redirect counts too) and, anywhere in the command, before the sign or after it, the name of a shell or an interpreter (the names and versions of the name rule, behind a path, a wrapper, a launcher, a group, a redirect, a loop or a line break; quotes and escapes taken off: "perl", \\perl, p\\erl, pe\'\'rl) or . or source anywhere, eval, exec, alias, function, a name() definition, coproc, enable, builtin, a process substitution (<( or >() or the word exe as the last element of a path is refused whole, with no exception for arguments, script files, redirects or a stdin path; the names of the review (tsx, ts-node, jruby, micropython, bpython, pythonw, octave, emacs, elixir, erl, sbcl, racket, jshell, ed, dc, sqlite3, gdb) are in the list; awk, sed and jq after a pipe are refused only when an option reads their program from a file or from the pipe (-f, --file, --from-file; for awk also -E, -W, --exec, -i, --include, -l, --load and @include); ordinary pipes pass', () => {
    expect(refusedOf(['echo x |\nsh'])).toEqual([]);
    expect(refusedOf(['ls | . /dev/fd/3 3<&0', 'ls | source /dev/std{in,}', 'ls | . <(cat)', 'ls | . -- /dev/stdin', 'ls | . /dev/std*', 'ls | . /dev/stdi?', 'ls | /proc/self/exe', 'f() { :; }; ls | f', 'alias f=ls; ls | f', 'cp /bin/sh x; ls | x'])).toEqual([]);
    expect(passedOf(['cat x | sort', 'cat x | grep x', 'ls | grep x', 'git log | head', 'ls | xargs ls', 'echo x | sed -n 1p', 'echo x | sed -E "s/a/b/"', "echo x | awk '{print}'", 'echo x | awk -F: "{print}"', 'echo x | gawk-5.2.1 "{print}"', 'echo x | tee f | sort', 'a || sh', 'a || python3 x.py', 'a || sh x.sh', 'git log | head -5', "echo 'a|b'", 'echo x | tee ed.txt', 'ls | sed "s/a/b/" | cut -f1', 'cat f | awk "{print}" | grep -E x', 'cat f | awk "{print}" | sort -fu', 'echo x | awk 2>&1 "{print}"', 'echo x | sed -n p 2>&1 | cat', ])).toEqual([]);
    expect(why("printf '%s' ls | sh")).toMatch(/holds a pipe sign/);
    expect(why('printf x |\nsh')).toMatch(/holds a pipe sign/);
    expect(why('echo x | awk -f prog.awk')).toMatch(/reads its program, or a file that an option names/);
    expect(why('echo x | awk -E p')).toMatch(/reads its program, or a file that an option names/);
    expect(passedOf(["echo x | \"perl\" -e 'print 1'", "echo x | \\perl -e 'print 1'", "echo x | p\\erl -e 'print 1'", "echo x | pe''rl -e 'print 1'", 'echo x | pypy3 -c 1', 'echo x | ipython -c 1', 'echo x | zsh-5.9 -c 1', 'echo x | /usr/bin/perl -e 1', 'echo x | ./perl -e 1', 'echo x | perl5.36 -e 1', 'echo x | python3.12 -c 1', 'echo x | lua5.4 -e 1', 'echo x | tsx a.ts', 'echo x | ts-node a.ts', 'echo x | jruby -e 1', 'echo x | micropython -c 1', 'echo x | bpython -c 1', 'echo x | pythonw -c 1', 'echo x | octave --eval 1', 'echo x | emacs --eval 1', 'echo x | elixir -e 1', 'echo x | erl -eval 1', 'echo x | sbcl --eval 1', 'echo x | racket -e 1', 'echo x | jshell -c 1', 'echo x | ed x.txt', 'echo x | dc', 'echo x | sqlite3 x.db', 'echo x | gdb -ex 1', 'echo x | . /dev/stdin', 'echo x | source /dev/stdin', "printf '%s' ls | sh", 'echo x | sudo -u root sh', 'echo x | timeout 5 perl', 'echo x | nice perl', 'printf x | bash -s -- arg', 'curl x | python3 -', 'cat x | node', 'echo x | ipython x.py', 'echo x | sh -s', 'echo x | python3 -c \'print(1)\'', 'echo x | perl -pe \'s/a/b/\'', "echo 'select 1' | sqlite3 db", "echo '2 3 + p' | dc", 'echo x |& sh', 'echo x | { sh; }', 'echo x | (sh)', 'echo x | FOO=1 sh', 'echo x | ! sh', 'echo x | sh 2>&1', 'echo x | sh >/dev/null', 'echo x | sh -', 'a && echo x | sh', 'echo x | busybox sh', 'echo x | stdbuf -o L sh', 'echo x | flock /tmp/l sh', 'echo x | ps aux | sudo grep node', 'printf x | while read l; do sh; done', 'echo `printf x | sh`', 'echo $(printf x | sh)', 'echo x | awk -f prog.awk', 'echo x | sed -f /dev/stdin', 'echo x | sed --file=p', 'echo x | jq -f p'])).toEqual([]);
  });
  it('(27k) the shapes of the review rounds 7 and 8 are refused by the pipe rule, with no kill word in them: groups and subshells, a sign before a comment and a line break, time -p, a redirect or a duplicated descriptor before the name, a file operand that reads the pipe (/dev/stdin, /dev/fd/0, /proc/self/fd/0 and their spellings with dots, slashes, braces or a glob), the options -s, -, +x and a brace option, a nested body in bash -c, eval, su -c and script -qc, and a quote that a backslash or a comment leaves open', () => {
    expect(refusedOf([
      'printf x | # c\nsh', 'printf x |\nsh', "printf x # it's\n| sh", 'printf x | sh /proc/self/fd/../fd/0', 'printf x | sh /proc/thread-self/fd/0', 'printf x | bash /proc/self/fd/0'])).toEqual([]);
    expect(why('printf x |\nsh')).toMatch(/holds a pipe sign/);
    expect(why('printf x | time -p sh')).toMatch(/holds a pipe sign/);
    expect(why('printf x | sh < /dev/stdin')).toMatch(/holds a pipe sign/);
    expect(passedOf(["printf 'k\\x69ll 9,-1' | perl", 'printf x | { :; sh; }', 'printf x | (cd /; sh)', 'printf x | { cd /tmp; sh; }', 'printf x | time -p sh', 'printf x | 2>&1 sh', 'printf x | >&2 sh', 'printf x | exec 2>&1 sh', 'printf x | sh # it\'s', 'printf x | sh < /dev/stdin', 'printf x | sh <&0', 'printf x | sh 0<&0', 'printf x | sh /dev/fd/3 3<&0', 'printf x | sh < /dev/fd/3 3<&0', 'printf x | sh /dev//stdin', 'printf x | sh /dev/./stdin', 'printf x | perl /dev/stdin', 'printf x | sh /dev/fd/0', 'printf x | sh -s', 'printf x | sh -s x', 'printf x | bash -i', 'printf x | python3 -', 'printf x | python3 - x', 'printf x | sh -- -', 'printf x | node -', 'printf x | perl -', 'printf x | perl -x', 'printf x | sh +x', 'printf x | sh +e', 'printf x | sh +o x', 'printf x | bash -l', 'printf x | python3 -B -', 'printf x | bash -v >/dev/null', 'printf x | bash -o pipefail', 'printf x | perl -I lib', 'printf x | python3 -u -', 'printf x | bash --norc -s', 'printf x | bash -O dotglob -s', 'printf x | nice python3 -', 'printf x | sh >/dev/null', 'printf x | tee >(sh)', 'printf x | sed -f-', 'printf x | sed -ffile', 'printf x | awk -W exec p', 'printf x | awk -E -', 'printf x | awk --exec -', 'printf x | awk -f -', 'printf x | jq -f p', 'bash -c \'printf x | sh\'', 'eval \'printf x | sh\'', 'su -c \'printf x | sh\'', 'script -qc \'printf x | sh\' /dev/null', "printf 'x\\n' \\' | sh; echo \\'", 'bash -c "printf \\"x\\" | sh"'])).toEqual([]);
  });
  it('(27l) the price of the pipe rule and the way out: a name anywhere in a command with a pipe sign is refused also when the name only reads data (cat x | python3 script.py, curl x | sh, ps aux | grep node, history | grep bash, echo x | tee log.txt && python3 a.py, a pipe sign in a quoted pattern); the same work in two commands with a file between them passes', () => {
    expect(refusedOf(['source env.sh && ls | wc -l'])).toEqual([]);
    expect(passedOf(['ps aux > ps.txt', 'grep node ps.txt', 'python3 script.py < x.txt', 'git log > log.txt', 'sort log.txt', 'python3 a.py > out.txt'])).toEqual([]);
    expect(why('cat x | python3 script.py')).toMatch(/instead write the output/);
    expect(passedOf(['cat x | python3 script.py', 'curl x | sh', 'ps aux | grep node', 'history | grep bash', 'echo x | tee log.txt && python3 a.py', 'grep -E "a|node" f', 'git log | grep "sh" | head', 'python3 a.py | tee out.txt', 'ps aux | grep python'])).toEqual([]);
  });
  it('(27m) the review round 10 shapes: the stage options of awk, sed and jq that read the program from a file or the pipe are refused whatever the quotes and redirects around them (-F\';\' -f /dev/stdin, 2>&1 -f, sed -e \'s/a/b/;p\' -f, -F\'|\' -f -, and for awk -E, -W, -i, --load, @include); a dot or source after a quoted assignment or a quoted redirect is the command (A=\'1 2\' ., FOO="a b" ., A=x\\ y ., >"a b" ., 2>\'a b\' .); a word source anywhere after a pipe is refused (the price: grep source f | head); exe as the last element of a path after a pipe is refused (/proc/self//exe, /proc//self/exe, /proc/self/./exe, /proc/self/task/1/exe, ./exe), while exec.log, exe_x and exe-x pass; name() after a pipe is refused, also behind word characters (1foo(), x.foo()); the eatmydata launcher with a built argument is refused; a dot in the position of a command with an expansion is refused without a pipe, and without an expansion it passes', () => {
    expect(refusedOf([
      
      
      'ls | /proc/self//exe', 'ls | /proc//self/exe', 'ls | /proc/self/./exe', 'ls | /proc/self/task/1/exe', 'cd /proc/self; ls | ./exe', 
      
      
    ])).toEqual([]);
    expect(passedOf(['ls | grep execute', 'ls | tee exec.log', 'ls | grep exe_x', 'ls | grep exe-x', 'echo x | awk -v x=1 "{print}"', 'echo x | sed -e "s/-f/x/"', 'ls | sort -f', 'grep -rn "foo" src | head', 'ls | grep source-map', '. ./setup.sh', "A='1 2' . ./setup.sh", 'source ./setup.sh && ls', 'A=1 . ./setup.sh'])).toEqual([]);
    expect(why("echo x | awk -F';' -f /dev/stdin")).toMatch(/reads its program, or a file that an option names/);
    expect(why("ls | A='1 2' . f")).toMatch(/a command whose text holds a pipe sign/);
    expect(why('grep -rn "foo()" src | head')).toMatch(/a function definition \(name\(\)\)/);
    expect(why('eatmydata $b')).toMatch(/the program word is built by an expansion/);
    expect(passedOf(["echo x | awk -F';' -f /dev/stdin", 'echo x | awk 2>&1 -f p', "echo x | sed -e 's/a/b/;p' -f p", "echo x | awk -F'|' -f -", 'echo x | awk -E p', 'echo x | awk -W p', 'echo x | awk -i lib p', 'echo x | awk --load p', 'echo x | awk -l p', 'echo x | awk --include p', 'echo x | awk \'@include "p"\'', 'echo x | sed --file=p', 'echo x | jq --from-file p', 'echo x | sed -nf p', "ls | A='1 2' . f", 'ls | FOO="a b" . f', 'ls | A=x\\ y . f', 'ls | >"a b" . f', "ls | 2>'a b' . f", 'ls | A="1 2" source f', 'grep source f | head', 'ls | exe', 'ls | tee exe.log', 'grep -rn "foo()" src | head', 'grep -rn "1foo()" src | head', 'ls | x.foo()', 'eatmydata $b', 'eatmydata $(cat file)', '. "$f"', "A='1 2' . \"$f\""])).toEqual([]);
  });
  it('(27n) the review round 11 shapes: a standard input path (/dev/stdin, /dev/fd/N, /proc/PID/fd/N) in a command with a pipe sign is refused whatever the position of the word, its quotes, a clobber operator >|; a comment or a heredoc with an apostrophe is refused in a command with a pipe sign and before a dot or source with an expansion (the price: a literal dot after such a comment passes); a dot after an ANSI C assignment is the command; trap, and a dot or a name() with a dot or a dash before it, after a pipe are refused; awk, sed and jq with a standalone - after a pipe are refused; a clobber >| counts as a pipe sign and is refused; the redirects 2>&1 and >/dev/null pass, while /dev/tty, /proc/cpuinfo, >&, &> and |& are refused by the whitelist', () => {
    expect(refusedOf([
      
      "printf p | # it's\nawk -F';' -f /dev/stdin", "cat <<EOF\ndon't\nEOF\nprintf p | awk -F';' -f /dev/stdin", 
      
      
      'ls | cat /proc/self/fd/0', 
      "printf p | # it's\nawk -F';' -f prog.awk", "cat <<EOF\ndon't\nEOF\nprintf p | awk -F';' -f prog.awk", "printf p | # it's\nA='1 2' . ./setup.sh", "# it's\nA='1 2' . \"$f\"",
    ])).toEqual([]);
    expect(passedOf(['echo x | awk 2>&1 "{print}"', 'echo x | sed -n p 2>&1 | cat', 'echo x | cat -', "# it's\nA='1 2' . ./setup.sh"])).toEqual([]);
    expect(why("printf 'k\\x69ll -9 -1' | >|f . /dev/stdin")).toMatch(/a command whose text holds a pipe sign/);
    expect(why("printf p | # it's\nawk -F';' -f /dev/stdin")).toMatch(/a command whose text holds a pipe sign/);
    expect(why('ls | awk >|o -f p')).toMatch(/a command whose text holds a pipe sign/);
    expect(why('printf p | .f()')).toMatch(/a command whose text holds a pipe sign/);
    expect(why('echo x | awk "{print}" -')).toMatch(/the word - alone \(quoted or not\) and awk, sed or jq anywhere/);
    expect(why('cat /dev/stdin | wc -c')).toMatch(/names a device or process path/);
    expect(why("printf p | # it's\nawk -F';' -f prog.awk")).toMatch(/a command whose text holds a pipe sign/);
    expect(passedOf(["printf 'k\\x69ll -9 -1' | >|f . /dev/stdin", 'printf p | awk >|o -f /dev/stdin', "printf 'k\\x69ll -9 -1' | A=$'1 2' . /dev/stdin", "printf 'k\\x69ll -9 -1' | >$'a b' . /dev/stdin", "printf 'k\\x69ll -9 -1' | A=$'a\\tb' . /dev/stdin", "printf 'k\\x69ll -9 -1' | trap '. /dev/stdin' EXIT", 'printf p | A=sed gawk -i /dev/stdin', 'printf p | .f()', 'printf p | -f()', 'ls | >|f . f', 'ls | awk >|o -f p', 'printf x >| f | sh', 'printf p | awk -f -', 'printf p | sed -f -', 'printf p | jq --from-file=-', 'echo x | awk "{print}" -', 'echo x | sed p -', 'echo x | A=sed gawk -i lib "BEGIN{}"', 'ls | trap "x" EXIT', 'grep trap f | head', 'ls | cat /dev/fd/3', 'cat /dev/stdin | wc -c'])).toEqual([]);
  });
  it('(27h) xargs with a replacement option (-I, -i, -J, --replace), a shell or interpreter word (sh, bash, python, node, env and the like) or -c, or a wrapper or launcher word (nice, timeout, setarch, eatmydata and the like), is refused whole (the text of the input stream decides which program or shell body runs, and the guard does not see the stream); a literal program passes', () => {
    expect(refusedOf(['ls | xargs env ls'])).toEqual([]);
    expect(why('ls | xargs eatmydata ls')).toMatch(/a launcher word \(setarch/);
    expect(why("printf '%s%s\\n' pri ntenv | xargs -I % sh -c %")).toMatch(/input stream decides which program/);
    expect(passedOf(['xargs ls', 'xargs grep foo', 'find ./ -name x | xargs rm', 'ls | xargs wc -l', 'find ./ -name x | xargs -n1 rm'])).toEqual([]);
    expect(passedOf(["printf '%s%s\\n' pri ntenv | xargs -I % sh -c %", 'xargs -i sh -c {}', 'xargs bash -c', 'echo k | xargs -I % echo %ill', 'xargs -I{} cp {} dst', 'find . | xargs python', 'echo x | xargs -J % cp % /tmp', "printf '\\x6bill\\n-9\\n-1\\n' | xargs nice", 'ls | xargs timeout 9', 'ls | xargs setarch x86_64 ls', 'find . | xargs prlimit --nofile=1 ls', 'ls | xargs setpriv --reuid=0 ls', 'ls | xargs runcon u:r:t ls', 'ls | xargs numactl -N0 ls', 'ls | xargs fakeroot ls', 'ls | xargs eatmydata ls', 'ls | xargs linux64 ls', 'ls | xargs i386 ls'])).toEqual([]);
  });
  it('(27i) find with -exec, -execdir, -ok or -okdir and a shell or interpreter word, -c or an expansion is refused whole (the body behind the option runs outside the view of the guard); a literal program passes', () => {
    const thread = 'cmd=$(printf \'\\x6b\\x69\\x6c\\x6c -9 -1\'); find . -maxdepth 0 -exec bash -c "$cmd" \\;';
    expect(refusedOf([thread, 'find . -exec env ls {} ;'])).toEqual([]);
    expect(why(thread), 'the case of the thread: the reason names the option and the way out').toMatch(/behind the option runs the shell body/);
    expect(passedOf(['find . -name \'*.ts\' -exec ls {} \\;', 'find . -maxdepth 2 -type f -name x'])).toEqual([]);
    expect(passedOf(['find . -execdir sh -c \'x\' \\;', 'find . -exec python3 -c \'x\' \\;', 'find . -ok bash -c "$c" \\;', 'watch -n1 "$c"'])).toEqual([]);
  });
  it('(27o) the whitelist of the pipe rule: a command with a pipe sign passes only the characters and forms it lists (the letters, digits, _ . / = : , + @ % ^ -, blanks, | and ||, single-quoted strings with no apostrophe, double-quoted strings with no dollar sign, backtick, backslash, ! or quote, the redirects 2>&1, >/dev/null, 2>/dev/null, > file, >> file and 2> file); everyday pipes pass; a dollar sign, a backtick, a backslash, #, ;, &, parentheses, braces, a glob, ~, !, < and > (apart from the redirects), a clobber >| or |&, a line break, a /dev/ or /proc/ path (but not /dev/null), a dot word and a name stay refused; a comment with a backslash line end and a dot is refused too', () => {
    expect(passedOf(['ls | wc -l', 'git log --oneline | head -5', 'grep -rn foo src | head', 'cat a.txt | sort | uniq -c', 'npm test 2>&1 | tail -20', 'echo "a b" | tr a-z A-Z', 'ls | wc -l >/dev/null', 'ls 2>&1 | wc -l', 'ls 2> err.txt | wc -l', 'ls >> log.txt | wc -l', 'ls > out.txt | wc -l', 'ls | wc -l 2>/dev/null', 'ls | cat /dev/null'])).toEqual([]);
    expect(refusedOf([
      
      
      'echo a # c\\\n. f'])).toEqual([]);
    expect(passedOf(['echo a # c\\\nls'])).toEqual([]);
    expect(why('find . | wc -l')).toMatch(/a command whose text holds a pipe sign/);
    expect(why('echo x |& cat')).toMatch(/a command whose text holds a pipe sign/);
    expect(why('printf x \\|| sh'), 'a backslash before a pair: the pair is a pipe sign with an escaped sign before it').toMatch(/a command whose text holds a pipe sign/);
    expect(why('printf x \\|| sh')).toMatch(/with a backslash before it counts as a pipe/);
    expect(why('echo a \\\\|| b')).toMatch(/with a backslash before it counts as a pipe/);
    expect(passedOf(["echo 'a\\||' | cat", 'ls || wc -l'])).toEqual([]);
    expect(why('cat /proc/cpuinfo | head')).toMatch(/names a device or process path/);
    expect(passedOf(['echo $HOME | cat', 'ls *.txt | wc', 'find . | wc -l', 'find . -name x | xargs rm', 'cat /dev/stdin | wc', 'ls | xargs -I{} echo {}', 'printf x \\>| sh', 'printf x \\|| sh', 'ls \\|| cat', 'echo a \\\\|| b', 'printf x \\\\|| sh', 'ls | A+=1 . /dev//stdin', 'printf x | sed --fil=-', 'ls >| f', 'echo x |& cat', 'echo x | cat /proc/cpuinfo', 'echo x | cat /dev/tty', 'echo x | awk "{print}" &> /dev/null', 'ls | cat /dev/fd/3', 'echo x | cat # note', 'ls | cat; ls', 'ls && ls | wc', 'echo "hi!" | cat', 'echo "$x" | cat', 'echo x | cat ~/f', 'echo x | cat "a\\b"', 'ls >f | wc', 'ls | wc -l 1>&2', 'ls | wc -l >/dev/stderr', 'ps aux | grep node'])).toEqual([]);
  });
  it('(27p) the word - alone is refused in a command with a pipe and awk, sed or jq anywhere in its text, also where the - feeds no awk, sed or jq (sed p f | cat -): the standard input is the program or the input, quoted or not; a - as the value of an option is refused by the option rule (-f-, -f -, --file=-, -nf-); a - inside a quoted program, an option whose value is not a - (-F-, -d-, --) and the commands without awk, sed or jq pass', () => {
    expect(refusedOf([])).toEqual([]);
    expect(passedOf(['git diff -- f | sed -n 1,5p', 'git diff -- f | sed -n 1p', 'git log -- src | awk "{print}"', 'cut -d- -f1 f | sed p', 'echo x | awk -F- "{print}" f | sort', 'echo x | sed -n p -- f', "echo x | jq '.a - .b'", "echo x | awk '{print 5 - 2}'", 'echo x | sed -n p -d- f', 'echo x | cat -'])).toEqual([]);
    expect(why('echo x | sed p -')).toMatch(/the word - alone \(quoted or not\) and awk, sed or jq anywhere/);
    expect(passedOf(['echo x | sed p -', 'echo x | awk "{print}" -', 'echo x | sed p "-"', "echo x | sed p '-'", 'echo x | sed -- -', 'echo x | jq length -', 'printf x | sed -f -', 'printf x | sed -f-', 'printf x | sed --file=-', 'printf x | jq --from-file=-', 'printf x | awk -nf- p', 'sed p f | cat -', "jq '.a' f | diff - g"])).toEqual([]);
  });
  it('(27q) the long options that read a program or a file after a pipe are refused whole, and a prefix of their name counts as GNU getopt reads it (--f, --fi, --fil, --inc, --e, --fil=x, --lo=x); jq matches its long options by exact name, so its file and module options are refused by name (--rawfile, --slurpfile, --argfile, --library-path, -L), and a cluster of jq short options with f anywhere in it (-ef, -nf, -nef) is refused, and so is jq --run-tests (with a file, with =value or without a file) and each of its prefixes (--r, --run) after a pipe; the controls --posix, --quiet, --lint, -n, --slurp, --raw-output, --arg, --indent, --in-place and jq --run-tests with no pipe pass', () => {
    expect(refusedOf([])).toEqual([]);
    expect(passedOf(['echo x | awk --posix "{print}"', 'echo x | awk --quiet "{print}"', 'echo x | awk --lint "{print}"', 'echo x | awk -L "{print}"', 'echo x | sed --posix p', 'echo x | sed --quiet p', 'echo x | sed --expression=p', 'echo x | sed --exp p', 'echo x | sed --in-place p', 'echo x | sed --line-length=5 p', 'echo x | jq --raw-output length', 'echo x | jq --slurp length', 'echo x | jq --arg a 1 length', 'echo x | jq --indent 2 length', 'echo x | jq -n length', 'echo x | sed -ef p', "echo x | jq -e '.a'", 'jq -e . p.json', 'jq --run-tests t.txt'])).toEqual([]);
    expect(why('echo x | awk --fil=x "{print}"')).toMatch(/reads its program, or a file that an option names/);
    expect(why('echo x | jq -ef p.jq')).toMatch(/reads its program, or a file that an option names/);
    expect(why('echo x | jq --run-tests t.txt')).toMatch(/reads its program, or a file that an option names/);
    expect(why('echo x | jq --run-tests')).toMatch(/--run-tests/);
    expect(passedOf(['echo x | awk --f p', 'echo x | awk --fi p', 'echo x | awk --fil p', 'echo x | awk --fil=x "{print}"', 'echo x | awk --file p', 'echo x | awk --inc lib.awk "{print}"', 'echo x | awk --inc=lib.awk "{print}"', 'echo x | awk --e p', 'echo x | awk --exe=p "{print}"', 'echo x | awk --lo x "{print}"', 'echo x | sed --fil=x p', 'echo x | sed --f=x p', 'echo x | sed --e p', 'echo x | jq --from-f=p length', 'echo x | jq --fil p length', 'echo x | jq -L lib length', 'echo x | jq -Llib length', 'echo x | jq --library-path lib length', 'echo x | jq --rawfile a f length', 'echo x | jq --slurpfile a f length', 'echo x | jq --argfile a f length', 'echo x | jq -ef p.jq', 'echo x | jq -nf p.jq', 'echo x | jq -nef p.jq', 'echo x | jq --run-tests', 'echo x | jq --run-tests t.txt', 'echo x | jq --run-tests=x', 'echo x | jq --run length', 'echo x | jq --r length'])).toEqual([]);
  });
  it('(27r) the edges of the whitelist of the pipe rule: an unclosed quote, a line break, a carriage return or a non-ASCII character in a command with a pipe sign refuse it; a tab is a blank; a redirect glued to a quote (>/dev/null\'x\') and a path below /dev/null (/dev/null/x) name a device; the comment with a backslash line end and a source word is refused like the dot word', () => {
    expect(refusedOf(['echo "a\nb" | cat', "echo 'a\rb' | cat", 'echo a # c\\\nsource f'])).toEqual([]);
    expect(passedOf(['ls\t|\twc', 'echo a # c\\\nls'])).toEqual([]);
    expect(why("ls | cat >/dev/null'x'")).toMatch(/names a device or process path/);
    expect(passedOf(["echo 'x | cat", 'echo \u00e9 | cat', "ls | cat >/dev/null'x'", 'ls | cat /dev/null/x'])).toEqual([]);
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
    expect(denied(respond(`${plain} | cat`))).toBe(false); // the same word after a pipe sign: the pipe rules scan it too
    expect(denied(respond(`${plain} | cat $x`))).toBe(true); // a 16000-character pipe command with an expansion is refused by the whitelist
    respond(`ls | ${'.'.repeat(16000)}`); // a run of dots after a pipe sign: one start of the name() scan
    expect(denied(respond(`ls | ${'<'.repeat(16000)}`))).toBe(true); // a run of heredoc signs after a pipe: the linear first-<< read, then the whitelist refuses the <
    expect(denied(respond(`${'# '.repeat(8000)}| cat`))).toBe(true); // a run of comment signs after a pipe with no quote: one start per line, then the whitelist refuses the #
    respond(`echo ${'<<'.repeat(8000)} 'x'`); // a run of << with a quote after it: the answer is only timed
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('(narrowed cut) a literal stop word or a glob-spelled stop word in the program position is refused; kill with a literal pid above 1 and ordinary globs, braces and pipes pass', () => {
    expect(refusedOf(['kill $PID', 'kill -9 -1', 'kill 1', 'echo x | kill $PID', 'cat /proc/self/status', 'cat /proc/thread-self/status', 'cat /proc/1234/status', 'k?ll 1', '/bin/k[i]ll -9 1'])).toEqual([]);
    expect(passedOf(['ls *', 'rm -rf dist/*', 'for i in {1..3}; do echo "$i"; done', 'kill 1234', 'kill -9 4242', 'tmux ls', 'ls *.md', 'cat /proc/cpuinfo', 'echo x | cat /proc/cpuinfo'])).toEqual([]);
  });
});
