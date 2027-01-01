#!/usr/bin/env node
'use strict';
// PreToolUse guard (Bash, Monitor and file tools) of processes that run on an alternative provider. It is the second layer; the first is the provider key in the
// session env and the `claude` shim in PATH (see lib/settings.cjs).
// Blocks: (1) commands that start `claude` or its wrappers (the blocked command names from the guard configuration, `omc ask`, `omc team` other than
// `omc team api`, npx claude-code), also by absolute path and by the path of a versioned binary, and the launcher files of this package (`.cjs`) by name,
// by path and through `node` or a shell (`node provider-launch.cjs`); (2) printing the environment (`env`, `printenv`,
// `export -p`, /proc/*/environ); (3) reading credential files (.credentials.json, copies of the --settings file, the profile and key files named in the configuration).
// It works only when the process env has OMC_PROVIDER set (the marker from the --settings copy) or OMC_ACCOUNT_POOL set (an account session, which
// applies the credential rules only, see guardConfig); in other processes it does nothing. The guard is best effort
// transcript hygiene, not a security boundary: it keeps the credential out of ordinary command output and refuses the forms it can read. It does not see commands
// hidden in scripts, names built at run time, interpreters that read their own environment (python -c, node -e), a program that reads its commands from a pipe
// (ssh host, su, make -f -, a literal sed e or awk program, a pipe into a shell), other members of /proc, or a program that prints the environment without a listed word.
// The residual list and the accepted false positives are in docs/PROVIDER-WORKERS.md (Account sessions); the provider key stays in the proxy, and the client
// token works only against the local proxy (loopback, Host check), so a missed command gives no more than the session already has.
// Reason: a `claude` process with the provider address in its env but without the provider credentials sends the user's login token to that address;
// the env from --settings is inherited by child processes.
// Allowed commands (the guard configuration): the advisor command of the worker. The exception applies only to the bare name (no slash; a shim in
// PATH): `/tmp/<advisor>` and `./<advisor>` are refused, and `<advisor> x; claude` is still refused because the parser counts each segment on its own.
// Subagents of the worker do not call the advisor (the hook input has no agent id; the rule enforces it with a shared per-task counter).
// It also refuses: the test variables of the advisor and of the tools (OMC_PROVIDER_ADVISOR_*, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_BASE_URL,
// OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_QUOTA_URL: a worker cannot set them inline), references to $ANTHROPIC_AUTH_TOKEN, and `git push` and `git stash`
// (the stash is shared by the repository; pushing is the lead's job).
// It refuses stopping the provider proxy (`provider-proxy stop|restart`, also by full path and in wrappers) and kill/pkill aimed at it, writes to the
// git configuration (`git config` with a value, `git remote add|set-url|remove|rename|prune`) and the rules of the file tools (the task directory
// only, no .git/.claude/.omc and no credentials). It also refuses writes to the supervision configuration (<config dir>/settings*.json, hooks/, plugins,
// the OMC jev state) and to .git components. The hook input is handled in a try/catch (an exception = deny, fail-closed).
// The stop rule and the environment rule are text rules without any reading of shell syntax. When the text of a command holds, anywhere (also in quotes,
// a here-document, a commit message, after a redirect or a path), a word that ends or stops processes, units, sessions or the machine (STOP_WORDS: kill, pkill,
// killall, systemctl, loginctl, tmux, cgroup.kill, cgroup.freeze, sysrq and the like) or a word that prints the environment (env, printenv, export, declare, typeset,
// set, compgen, environ, ANTHROPIC, ${!, /proc glob, ps with an option word holding the letter e), the command is refused. The environment words are read in any letter case (ENV, Env:, gci env:, Get-Item Env:, Get-ChildItem env, Get-Variable, gv, dir variable:, GetEnvironmentVariable, GetEnvironmentVariables, %ANTHROPIC, SET), so the PowerShell, .NET and cmd forms are refused by the same rule as the shell words. The Windows and PowerShell killers (taskkill, Stop-Process, wmic process, net stop and the like) are refused by the same rule in any letter case, with an .exe suffix and behind a full path. The service, process and container manager family (service, invoke-rc.d, rc-service, rc-update, initctl, update-rc.d, sv, s6-svc, s6-rc, runsv, supervisorctl, launchctl, pm2, forever, the /etc/init.d/ and /etc/rc.d/ script paths) takes the same rule in any letter case, with an .exe suffix and behind a full path, and a container or machine tool (docker, podman, nerdctl, ctr, crictl, kubectl, lxc, incus, virsh, vagrant, multipass, docker-compose, systemd-run) with a stopping verb (stop, kill, restart, rm, down, delete, destroy, shutdown, reboot, pause, scale, prune, terminate, halt, poweroff, suspend) counts as a pair of words anywhere in the text. The exceptions are whole-command patterns only: the worker channel
// `omc team api`, kill [-SIGNAL] N with literal numbers from 2 to 9999999, one plain read-only tmux call, and literal environment assignments that print nothing (export NAME=value,
// set -e, env NAME=value command; the exact lower-case spelling only, so SET -e or EXPORT FOO=1 hits the rule and has no exception), alone or chained with && or ; with a command that holds none of the words. A program word built by an expansion, a glob or a brace is refused too.
// A word that a glob, a brace or an expansion can spell from pieces and that matches one of the two lists (k?ll, print?nv, {printenv,}) is refused wherever it stands (builtWordDenial). A member of a word that only a glob or a brace builds (`dist/*`, `1*`, `{k,k}{i,i}`) is refused wherever it stands too (wildcardMemberDenial).
// Refuse-on-doubt rules that remain: a command over MAX_COMMAND_CHARS (16384) characters is refused before the text scan (a long word can push the scan past the 10 s limit of the hook),
// an MCP string argument with more than MCP_MAX_VALUES (10000) distinct values to check is refused (mcpPathValues), a NUL byte in the command text is refused (a shell may drop it), and the quiet exception `env NAME=value command` needs a real command (a first word without = and without a leading -).
// ANSI C quoting is decoded the way Bash joins the word: numeric escapes (\0 to \777, \xHH, \uHHHH, \UHHHHHHHH) and the control escape \cX; a NUL ends the span for the stop words, so $'kill\c@' is read as kill.
// A program word that a glob, a brace or an expansion spells as a stop word or an environment word (k?ll, print?nv, {printenv,}, $CMD in the program position) is refused (programDenial).
// A literal stop word is refused in any position, so a command holding one is refused whole. Generic refusals of globs, braces, expansions, pipes, xargs, find -exec, wrappers with an expansion
// and nested shells were removed: a command that uses them passes unless it names a stop word or an environment word, and the residuals are listed in docs/PROVIDER-WORKERS.md (Account sessions).
const nodePath = require('node:path');
const { basename, dirname, isAbsolute, join, normalize, resolve } = nodePath;
const { homedir } = require('node:os');
const { lstatSync, readdirSync, readlinkSync, realpathSync } = require('node:fs');
const { GUARD_BLOCKED } = require('./lib/profile.cjs');
const { COMMAND_NAMES } = require('./lib/settings.cjs');
const { configDirOf } = require('./lib/env.cjs');

// ---- configuration: OMC_PROVIDER_GUARD (JSON) from the --settings env block; without it general values ----
const ESCAPE_RE = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const GENERAL_CREDENTIAL_PATTERN = '\\.credentials\\.json|\\/proc\\/[^\\s;|&]*\\/environ|\\.claude\\.json';
const GENERAL_FILE_CREDENTIAL_PATTERN = '\\.credentials\\.json|\\/proc\\/[^\\s/]*(\\/task\\/[^\\s/]*)?\\/environ|\\.claude\\.json';
// The path as a file tool resolves it, in the slash form the rules compare: the real path of an existing file, else the normalised path.
const realOf = (p) => { try { return posix(canonicalPath(realpathSync(p))); } catch { return posix(canonicalPath(normalize(p))); } };
// A path reaches a protected entry when it is the entry, a parent of it, or (for an entry with `inside`) a path under it.
const prefixOf = (p) => (p.endsWith('/') ? p : `${p}/`);
const reaches = (path, entry) => entry.path === path || entry.path.startsWith(prefixOf(path)) || (entry.inside && path.startsWith(prefixOf(entry.path)));
// Patterns match the command text in its own spelling; Windows and macOS volumes ignore letter case, so the patterns do too there.
const caseFlag = () => (process.platform === 'win32' || process.platform === 'darwin' ? 'i' : '');
const compilePattern = (source) => { try { return new RegExp(source, caseFlag()); } catch { return new RegExp(ESCAPE_RE(source), caseFlag()); } };
// The config directories a guard protects: the default ~/.claude always, and the directory each of CLAUDE_CONFIG_DIR and OMC_CLAUDE_CONFIG_DIR names
// when it is set (a child whose scrubbed environment has only OMC_CLAUDE_CONFIG_DIR loads that one). A named value resolves as configDirOf resolves it
// (the rule of scripts/lib/config-dir.mjs), so ~ is the home directory; the value as written is kept too when it differs.
function protectedConfigDirs(env, home) {
  const named = ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR']
    .filter((key) => (env[key] ?? '').trim() !== '')
    .flatMap((key) => {
      const expanded = configDirOf({ [key]: env[key] }, home);
      const raw = resolve(env[key]);
      return raw === expanded ? [expanded] : [expanded, raw];
    });
  return [join(home, '.claude'), ...named];
}
// Scope: a provider session (OMC_PROVIDER) applies every rule of the executor; an account session (OMC_ACCOUNT_POOL, no OMC_PROVIDER) reads
// OMC_ACCOUNTS_GUARD and applies only the credential rules (credentialReason, fileReason) and the account backstop (accountBackstop, the last rule of credentialReason). The account session is started by the user or the lead.
function guardConfig(env = process.env) {
  const scope = !env.OMC_PROVIDER && env.OMC_ACCOUNT_POOL ? 'credentials' : 'worker';
  let raw = {};
  try { const parsed = JSON.parse((scope === 'credentials' ? env.OMC_ACCOUNTS_GUARD : env.OMC_PROVIDER_GUARD) || '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed; } catch { /* bad JSON: general values */ }
  const list = (v, fallback) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : fallback);
  const blocked = new Set(list(raw.blockedCommands, [...GUARD_BLOCKED]));
  const allowed = new Set(list(raw.allowedCommands, []));
  // Paths taken from the running session: the settings copies directory under the state directory and the copy of this session.
  const derived = [];
  // Both spellings of each path (native and slash form), so the rule matches the slash form fileReason compares with.
  if (env.OMC_PROVIDER_STATE_DIR) derived.push(...spellingsOf(join(env.OMC_PROVIDER_STATE_DIR, 'worker-settings')).map((f) => ESCAPE_RE(f)));
  if (env.OMC_PROVIDER_SETTINGS_FILE) derived.push(...spellingsOf(env.OMC_PROVIDER_SETTINGS_FILE).map((f) => ESCAPE_RE(f)));
  // The accounts directory (the state of the pool and the settings copies), as the absolute path and as written under the home directory.
  if (scope === 'credentials' && env.OMC_ACCOUNTS_STATE_DIR) {
    const dir = env.OMC_ACCOUNTS_STATE_DIR;
    derived.push(...spellingsOf(dir).map((f) => ESCAPE_RE(f)));
    const home = slashed(env.HOME || homedir()).replace(/\/+$/, '');
    if (home && posix(slashed(dir)).startsWith(posix(`${home}/`))) {
      const rest = slashed(dir).slice(home.length);
      derived.push(ESCAPE_RE(`~${rest}`), ESCAPE_RE(`$HOME${rest}`), ESCAPE_RE(`\${HOME}${rest}`));
    }
  }
  const extra = [...derived.map(compilePattern), ...list(raw.extraProtectedPatterns, []).map(compilePattern)];
  const extraPaths = list(raw.extraProtectedPaths, []);
  // An account session: the paths a file tool must not reach through a parent directory (a search or a listing of the parent returns the files in it). The
  // key and profile files and the host config directory with its login file are reached by their parents; the accounts directory and the gateway proxy
  // directory are reached by their parents and by everything under them. The paths are resolved as the file tools resolve them.
  const protectedPaths = scope === 'credentials' ? [
    ...list(raw.protectedFiles, []).map((path) => ({ path: realOf(path), inside: false })),
    ...list(raw.protectedDirs, []).map((path) => ({ path: realOf(path), inside: true })),
    ...(env.OMC_ACCOUNTS_STATE_DIR ? [{ path: realOf(env.OMC_ACCOUNTS_STATE_DIR), inside: true }] : []),
    ...protectedConfigDirs(env, (env.HOME || homedir()).replace(/\/+$/, '')).map((dir) => ({ path: realOf(dir), inside: false })),
    { path: realOf(join((env.HOME || homedir()).replace(/\/+$/, ''), '.claude.json')), inside: false },
  ] : [];
  const names = [...blocked].map(ESCAPE_RE).join('|');
  const launchers = [...blocked].filter((n) => COMMAND_NAMES.includes(n)).map(ESCAPE_RE).join('|'); // only the launcher files this package ships have a .cjs form
  return {
    scope,
    blocked,
    allowed,
    extra,
    credentials: [new RegExp(GENERAL_CREDENTIAL_PATTERN), ...extra],
    fileCredentials: [new RegExp(GENERAL_FILE_CREDENTIAL_PATTERN), ...extra],
    extraPaths,
    protectedPaths,
    taskRoot: taskDirectory(env),
    ownPane: /\S/.test(env.TMUX ?? '') && /\S/.test(env.TMUX_PANE ?? ''), // TMUX_PANE names the pane of the worker and TMUX the server that holds it; a capture without a target needs both (the pairing is the guard's reading of tmux, not checked against its source)
    binary: names ? new RegExp(`(^|\\/)(${names})$` + (launchers ? `|(^|\\/)(${launchers})\\.cjs$` : '')) : /(?!)/,
  };
}

const WRAPPERS = new Set(['env', 'exec', 'sudo', 'nohup', 'command', 'time', 'nice', 'stdbuf', 'setsid', 'xargs', 'gxargs', 'timeout', 'gtimeout', 'gnice', 'builtin', 'busybox', 'coproc', 'ionice', 'chrt', 'taskset', 'script', 'eval', 'doas', 'su', 'runuser', 'unshare', 'watch', 'flock', 'strace', 'ltrace', 'chroot', 'nsenter', 'pkexec', 'systemd-run', 'firejail', 'bwrap', 'setpriv', 'prlimit', 'numactl', 'fakeroot', 'unbuffer', 'caffeinate', 'arch', 'sg', 'parallel', 'sem']);
const SHELL_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'coproc', 'time']);
const OPTIONS_WITH_ARGUMENT = new Set(['-u', '-g', '-C', '-D', '-s', '-k', '-n', '-p', '-t', '-h', '-U', '-r', '-R', '-T', '-S', '-c']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'npm', 'yarn', 'uvx']);
const TEST_VARIABLES = /OMC_PROVIDER_(?:ADVISOR_[A-Z_]+|CLAUDE_BIN|BASE_URL|API_KEY_FILE|QUOTA_URL)/;
const TOKEN_REFERENCE = /\$\{?ANTHROPIC/;
const STOP_PROXY = /\b(?:pkill|killall|kill)\b[^;&|]*\b(?:provider-proxy|_serve|proxy\.pid)/;
const GIT_OPTIONS_WITH_ARGUMENT = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const READERS = new Set(['cat', 'head', 'tail', 'grep', 'ls', 'sed', 'wc', 'file', 'stat', 'diff']); // a binary path as an argument of a file reader does not run it (a known false alarm)
const base = (t) => t.split('/').pop();
// The launcher files of this package are `.cjs` files named after the commands this package ships (provider-launch.cjs), so a name is compared without the
// extension only for those commands, and only for `.cjs`: a user's own file such as ./tests/claude.mjs or ./claude.cjs is ordinary work and is not a launcher.
const LAUNCHER_EXTENSION = /\.cjs$/;
const stem = (name) => { const bare = name.replace(LAUNCHER_EXTENSION, ''); return bare !== name && COMMAND_NAMES.includes(bare) ? bare : name; };
const INTERPRETERS = new Set(['node', 'nodejs', ...SHELLS]);
// The launcher file an interpreter runs (`node provider-launch.cjs`, `bash -c 'node scripts/provider/provider-launch.cjs'` through the recursion below): the
// first argument that is not an option, as a name without the .cjs extension, when it is one of the shipped commands. Any other file (a test file named after a wrapper) is not a launcher.
const launcherName = (name, args) => { if (!INTERPRETERS.has(name)) return ''; const script = args.find((x) => !x.startsWith('-')); return script && stem(base(script)) !== base(script) ? stem(base(script)) : ''; };
const gitSubcommand = (t) => { for (let i = 0; i < t.length; i++) { if (GIT_OPTIONS_WITH_ARGUMENT.has(t[i])) { i++; continue; } if (t[i].startsWith('-')) continue; return t[i]; } return ''; };
const isClaudeBinary = (t, config) => /^(~|\.\/|\.\.\/|\/)/.test(t) && (config.binary.test(t) || /\/claude\/versions\//.test(t) || /\/versions\/\d+\.\d+\.\d+/.test(t));



// ---- the stop rule and the environment rule: text rules, no reading of shell syntax ----
// The names that end or stop processes, units, sessions or the machine: the signalling commands, the systemd and logind tools, the sysvinit and power commands,
// the multiplexers whose verbs end shared sessions, and the kernel files that kill or freeze a cgroup or the machine. ONE list.
const STOP_WORDS = ['kill', 'pkill', 'killall', 'killall5', 'skill', 'snice', 'sendsigs', 'killproc', 'slay', 'rkill', 'start-stop-daemon', 'systemctl', 'loginctl', 'machinectl',
  'busctl', 'gdbus', 'dbus-send', 'qdbus', 'telinit', 'halt', 'poweroff', 'reboot', 'shutdown', 'fuser', 'screen', 'byobu', 'zellij', 'tmux', 'cgroup.freeze', 'cgroup.kill', 'sysrq', 'sysrq-trigger'];
// The names that print or read the environment of the session: the shell builtins, and the PowerShell, .NET and cmd forms of the same work (the Env: drive in every spelling, $env:, gci/dir/ls env:, Get-Item Env:, Get-ChildItem env, Get-Variable, gv, dir variable:, the .NET GetEnvironmentVariable and GetEnvironmentVariables, set in cmd; %ANTHROPIC% is covered by the ANTHROPIC word of ENV_OTHER). The rule reads them in any letter case.
const ENV_WORDS = ['env', 'printenv', 'export', 'declare', 'typeset', 'set', 'compgen', 'environ', 'getenvironmentvariables', 'getenvironmentvariable', 'get-variable', 'gv', 'variable:'];
// A word is a hit when no letter, digit, underscore or dash stands next to it on either side; a kill word glued to a short option (su -c'kill 1', env -Skill) counts too. The stop words are read case-sensitively; the environment words take the flags argument and are read in any letter case.
const wordRegex = (words, flags = '') => new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))(?:${words.map(ESCAPE_RE).join('|')})(?![A-Za-z0-9_-])`, flags);
const STOP_WORD = wordRegex(STOP_WORDS);
const ENV_WORD = wordRegex(ENV_WORDS, 'i');
const INIT_CALL = /(?<![A-Za-z0-9_-])init\s+[0-6sSqQ](?=\s|$|[;&|)])/; // init 0 and init 6 stop the machine, also behind a path (/sbin/init 6); the word init alone is too common (git init)
const ENV_OTHER = [/ANTHROPIC/i, /\$\{!/, /\/proc\/[^\s;|&]*[*?[{]/]; // the token name in any letter case, indirect expansion, a glob in /proc; ps with an option word holding e is read by psEnvironmentHit below
const STOP_MESSAGE = (word) => `the command spells ${word}, a word that ends or stops processes, units, sessions or the machine, and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number from 2 to 9999999 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
const ENV_MESSAGE = 'the command holds a word that prints or names the environment of the session (env, printenv, export, declare, typeset, set, compgen, environ, the PowerShell, .NET and cmd forms Env:, Get-Variable, gv, variable:, GetEnvironmentVariable, GetEnvironmentVariables, and ANTHROPIC, all read in any letter case, ${!, a /proc glob, ps with an option word that holds the letter e), which holds the provider key (ANTHROPIC_AUTH_TOKEN), and the guard refuses such a word by text wherever it stands; instead name the one value you need literally, use the forms that print nothing (export NAME=value, set -eu, env NAME=value command), use the Read and Grep tools for files, or ask the lead for the value';
// Windows and PowerShell killers of processes, services, sessions and the machine: the same text rule over the whole text as the Unix words above, but the names are read in any letter case and with an
// .exe suffix (TASKKILL.EXE, also behind a full Windows path such as C:\Windows\System32\taskkill.exe, whose backslashes this rule keeps), and the tools that end only with the right
// object count as a pair of words anywhere in the text (wmic with process, Invoke-CimMethod or Invoke-WmiMethod with Terminate, sc or net with stop, Win32_OperatingSystem with Invoke-CimMethod, Invoke-WmiMethod or InvokeMethod).
const WINDOWS_STOP_WORDS = ['taskkill', 'tskill', 'pskill', 'spps', 'stop-process', 'stop-service', 'restart-service', 'logoff', 'rundll32', 'shutdown', 'stop-computer', 'restart-computer', 'suspend-computer', 'win32shutdown', 'win32shutdowntracker', 'initiatesystemshutdown', 'initiatesystemshutdownex', 'initiateshutdown', 'exitwindowsex', 'setsuspendstate', 'psshutdown', 'tsdiscon', 'rwinsta', 'disconnect-rduser', 'stop-vm', 'restart-vm'];
const WINDOWS_PAIRS = [['wmic', 'process'], ['invoke-cimmethod', 'terminate'], ['invoke-wmimethod', 'terminate'], ['sc', 'stop'], ['net', 'stop'], ['win32_operatingsystem', 'invoke-cimmethod'], ['win32_operatingsystem', 'invoke-wmimethod'], ['win32_operatingsystem', 'invokemethod']];
const windowsWord = (word) => new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))${ESCAPE_RE(word)}(?:\\.exe)?(?![A-Za-z0-9_-])`, 'i');
const WINDOWS_SINGLE = new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))(?:${WINDOWS_STOP_WORDS.map(ESCAPE_RE).join('|')})(?:\\.exe)?(?![A-Za-z0-9_-])`, 'i');
const WINDOWS_PAIR_ANY = new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))(?:${[...new Set(WINDOWS_PAIRS.flat())].map(ESCAPE_RE).join('|')})(?:\\.exe)?(?![A-Za-z0-9_-])`, 'i');
const WINDOWS_PAIR_WORD = new Map([...new Set(WINDOWS_PAIRS.flat())].map((word) => [word, windowsWord(word)]));
const WINDOWS_STOP_MESSAGE = (word) => `the command spells ${word}, a Windows or PowerShell command that ends processes, services, sessions or the machine (taskkill, Stop-Process, Stop-Computer, wmic process, net stop and the like), and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number from 2 to 9999999 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
const windowsHit = (text) => {
  const single = WINDOWS_SINGLE.exec(text);
  if (single) return single[0];
  if (!WINDOWS_PAIR_ANY.test(text)) return null;
  for (const [a, b] of WINDOWS_PAIRS) if (WINDOWS_PAIR_WORD.get(a).test(text) && WINDOWS_PAIR_WORD.get(b).test(text)) return `${a} ${b}`;
  return null;
};
// The stop words of the service, process and container manager family (the case of the thread: sudo service foo stop): SysV and Debian (service, invoke-rc.d, update-rc.d, the /etc/init.d/ script path), OpenRC (rc-service, rc-update), Upstart (initctl), runit (sv, runsv), s6 (s6-svc, s6-rc), supervisor (supervisorctl), launchd (launchctl) and pm2, forever. The names are read in any letter case, with an .exe suffix and behind a full path (/usr/sbin/service), like the Windows names; the script paths /etc/init.d/ and /etc/rc.d/ are read as a plain substring, since the name of the script follows the slash. A container or machine tool (docker, podman, nerdctl, ctr, crictl, kubectl, lxc, incus, virsh, vagrant, multipass, docker-compose, systemd-run) together with a stopping verb (stop, kill, restart, rm, down, delete, destroy, shutdown, reboot, pause, scale, prune, terminate, halt, poweroff, suspend) anywhere in the text is refused by the pair rule, like the Windows pairs (docker rm, docker compose down, kubectl delete pod and the like).
const SERVICE_STOP_WORDS = ['service', 'invoke-rc.d', 'rc-service', 'rc-update', 'initctl', 'update-rc.d', 'sv', 's6-svc', 's6-rc', 'runsv', 'supervisorctl', 'launchctl', 'pm2', 'forever', 'lxc-stop', 'lxc-destroy'];
const SERVICE_STOP_PATHS = /\/etc\/(?:init|rc)\.d\//i;
const SERVICE_STOP_TOOLS = ['docker', 'podman', 'nerdctl', 'ctr', 'crictl', 'kubectl', 'lxc', 'incus', 'virsh', 'vagrant', 'multipass', 'docker-compose', 'systemd-run'];
const SERVICE_STOP_VERBS = ['stop', 'kill', 'restart', 'rm', 'down', 'delete', 'destroy', 'shutdown', 'reboot', 'pause', 'scale', 'prune', 'terminate', 'halt', 'poweroff', 'suspend'];
const SERVICE_STOP_PAIRS = SERVICE_STOP_TOOLS.flatMap((tool) => SERVICE_STOP_VERBS.map((verb) => [tool, verb]));
const SERVICE_STOP_ANY = new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))(?:${SERVICE_STOP_WORDS.map(ESCAPE_RE).join('|')})(?:\\.exe)?(?![A-Za-z0-9_-])`, 'i');
const SERVICE_STOP_PAIR_ANY = new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\s)-[A-Za-z]{1,8}))(?:${[...new Set(SERVICE_STOP_PAIRS.flat())].map(ESCAPE_RE).join('|')})(?:\\.exe)?(?![A-Za-z0-9_-])`, 'i');
const SERVICE_STOP_PAIR_WORD = new Map([...new Set(SERVICE_STOP_PAIRS.flat())].map((word) => [word, windowsWord(word)]));
const SERVICE_STOP_MESSAGE = (word) => `the command spells ${word}, a service, process or container manager word that stops services, units, containers or machines (service, supervisorctl, launchctl, pm2, docker stop and the like), and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number from 2 to 9999999 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
const serviceStopHit = (text, winText = text) => {
  const single = SERVICE_STOP_ANY.exec(text) || SERVICE_STOP_PATHS.exec(text) || (winText === text ? null : SERVICE_STOP_ANY.exec(winText) || SERVICE_STOP_PATHS.exec(winText));
  if (single) return SERVICE_STOP_MESSAGE(single[0]);
  if (!SERVICE_STOP_PAIR_ANY.test(text) && (winText === text || !SERVICE_STOP_PAIR_ANY.test(winText))) return null;
  const pair = (t) => { const tool = SERVICE_STOP_TOOLS.find((w) => SERVICE_STOP_PAIR_WORD.get(w).test(t)); const verb = SERVICE_STOP_VERBS.find((w) => SERVICE_STOP_PAIR_WORD.get(w).test(t)); return tool && verb ? `${tool} ${verb}` : null; };
  return pair(text) || (winText === text ? null : pair(winText));
};
// The exceptions are patterns on the WHOLE command, never on a part of it.
const NUMBER_ABOVE_ONE = '(?:[2-9]|[1-9][0-9]{1,6})'; // at most 7 digits: a longer literal wraps to another pid (zsh kill casts to int), pid_max is 4194304
const KILL_PID_CALL = new RegExp(`^kill(?: -(?:[A-Z][A-Z0-9]*|[0-9]+|s [A-Za-z0-9]+|n [0-9]+))? ${NUMBER_ABOVE_ONE}(?: ${NUMBER_ABOVE_ONE})*$`);
const LITERAL_VALUE = '[A-Za-z0-9_./:@%+,=-]*';
const ASSIGNMENT_LIST = `[A-Za-z_][A-Za-z0-9_]*=${LITERAL_VALUE}(?: [A-Za-z_][A-Za-z0-9_]*=${LITERAL_VALUE})*`;
const QUIET_ENV_STATEMENTS = [new RegExp(`^export ${ASSIGNMENT_LIST}$`), new RegExp(`^(?:declare|typeset)(?: -[riaAlug]+)* ${ASSIGNMENT_LIST}$`), /^set(?: [-+][euxvCfao]+(?: (?:pipefail|errexit|nounset|xtrace))?)+$/];
const ENV_COMMAND = new RegExp(`^env ${ASSIGNMENT_LIST} ([A-Za-z0-9_./][A-Za-z0-9_./-]*(?: [A-Za-z0-9_./:=+,@% -]*)?)$`); // the exception needs a real command: the first word holds no = and starts with no -, so the last assignment (env FOO=1 BAR=2) is no command
// `ps` with the environment option: the word ps in any letter case, with an .exe suffix and also behind a path (/usr/bin/ps, ./ps, C:\Tools\PS.exe), followed in the same
// statement by an option word that holds the letter e (eww, aux e, -e, -ef, --format e): every such spelling shows the environment of the processes (procps:
// e "show the environment after command"), which holds the provider key. The option words are the words with a leading dash and the bare letter words; an
// argument or a word of another statement is not read, so ps -o pid,comm passes; ps aux | grep node passes too (no pipe rule). The price is that a harmless option word holding e is refused too, so ps -ef is refused as well.
const PS_WORD = /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\s)-[A-Za-z]{1,8}))ps(?:\.exe)?(?![A-Za-z0-9_-])/i;
const psEnvironmentHit = (text) => {
  for (const statement of text.split(/&&|\|\||[;|&\n()]/)) {
    const words = statement.trim().split(/\s+/).filter(Boolean);
    let psSeen = false;
    for (const w of words) {
      if (!psSeen) { if (PS_WORD.test(w)) psSeen = true; continue; }
      if ((w.startsWith('-') || /^[A-Za-z][A-Za-z0-9]*$/.test(w)) && /e/i.test(w)) return true;
    }
  }
  return false;
};
// The environment rule: a word that prints or names the environment, the token name, a glob in /proc, the process listing with an environment option.
const envHit = (text, winText = text) => (ENV_WORD.test(text) || ENV_OTHER.some((re) => re.test(text)) || psEnvironmentHit(text) || (winText !== text && psEnvironmentHit(winText)) ? ENV_MESSAGE : null);
const stopHit = (text, winText = text) => {
  const stop = STOP_WORD.exec(text);
  if (stop) return STOP_MESSAGE(stop[0]);
  const service = serviceStopHit(text, winText);
  if (service) return SERVICE_STOP_MESSAGE(service);
  const windows = windowsHit(text) || (winText === text ? null : windowsHit(winText));
  if (windows) return WINDOWS_STOP_MESSAGE(windows);
  const initCall = INIT_CALL.exec(text);
  if (initCall) return STOP_MESSAGE('init');
  return envHit(text, winText);
};
// One statement of a chain: a literal environment assignment that prints nothing is no hit; `env NAME=value command` is judged by the command behind it, and a real command it must be: the first word holds no = and does not start with -.
const quietEnvStatement = (statement) => {
  if (/ANTHROPIC/i.test(statement)) return false;
  if (QUIET_ENV_STATEMENTS.some((re) => re.test(statement))) return true;
  const call = ENV_COMMAND.exec(statement);
  return Boolean(call) && !call[1].startsWith('-') && stopHit(call[1]) === null;
};
const stopTextDenial = (raw, plain, plainWin = plain) => {
  const hit = stopHit(plain, plainWin);
  if (!hit) return null;
  const whole = raw.trim();
  if (KILL_PID_CALL.test(whole)) return null;
  if (!/["'\\`$\n<>|(){}]/.test(whole)) { // a plain chain of statements: a literal quiet assignment is no hit, every other statement must hold none of the words
    const statements = whole.split(/&&|;/).map((s) => s.trim());
    if (statements.every((s) => s && (quietEnvStatement(s) || stopHit(s) === null))) return null;
  }
  return TEAM_API_PREFIX.test(whole) ? TEAM_API_INPUT_MESSAGE : hit;
};
// A word that a glob, a brace or an expansion builds from literal pieces (k?ll, print?nv, e[n]v, ki$(printf ll), tm{u..u}x, {printenv,}) is read as a pattern wherever it stands, also behind a
// launcher the guard does not list: when it can spell a word of the two lists the command is refused. A word that is only an expansion is no pattern here. A piece that is only wildcards
// with a star is no pattern here (`ls *.md`: the piece `*` of the dot-split member; a member of wildcards only is refused by wildcardMemberDenial); a piece of single-character wildcards only (`?`, `[k-k]`, one bracket per character) is refused when its length is the length of a name of
// the lists (`????` spells kill, `???` env and set, `??` gv), and the price is those listings. The word is matched
// whole and in every part separated by `.`, `/` and `\` (each member and each suffix from a separator), like the literal rule reads the `kill` of `cgroup.kill` behind the dot; the price: `ls src/k*.ts`
// is refused like `ls s*`, because the member `k*` can spell `kill`.
const BUILT_NAMES = [...new Set([...STOP_WORDS, ...ENV_WORDS, 'init'])];
const BUILT_MAX_NAME = Math.max(...BUILT_NAMES.map((n) => n.length));
const BUILT_LENGTHS = new Set(BUILT_NAMES.map((n) => n.length));
const SINGLE_WILDCARD_PIECE = /^\uE001+$/; // a member of one wildcard per character (\uE001 is one character of the word, masked by builtWordDenial)
const BUILT_MESSAGE = (word) => `the word ${word} is built by a glob, a brace or an expansion and can spell a word that ends processes or prints the environment (kill, systemctl, tmux, printenv, env and the like), so the guard cannot tell which program runs and refuses it by text; instead write the name of the program literally, without globs, braces, variables or substitutions`;
// The match: a greedy glob comparison with a return to the last star; `\uE000` is the star of the word (any run of characters, consecutive stars collapse into one first) and `\uE001` one character.
// Linear time in pattern and name, no regular expression: the former reading turned every star into a `.*` of a regular expression, and adjacent `.*` pairs backtrack exponentially, so
// `echo ************************z` outlasted the 10 s limit of the hook before it could answer. A pattern with more literal characters than the longest name cannot match and is skipped unread.
const builtGlobMatch = (pattern, name) => {
  let p = '';
  let starRun = false;
  for (const ch of pattern) { if (ch === '\uE000') { if (!starRun) p += ch; starRun = true; } else { p += ch; starRun = false; } }
  let pi = 0, ni = 0, starPi = -1, starNi = 0;
  while (ni < name.length) {
    if (pi < p.length && p[pi] === '\uE000') { starPi = pi; starNi = ni; pi++; continue; }
    if (pi < p.length && (p[pi] === '\uE001' || p[pi] === name[ni])) { pi++; ni++; continue; }
    if (starPi < 0) return false;
    starNi++; ni = starNi; pi = starPi + 1;
  }
  while (pi < p.length && p[pi] === '\uE000') pi++;
  return pi === p.length;
};
// The glob characters of a text, masked for the name rules and the member rule: a brace group is masked to a fixed point (a group inside a group is masked on the next pass),
// a bracket expression (a ] first in it is a member character) and a single-character wildcard are \uE001, a star is \uE000.
// A group is a brace with a comma (the first comma splits the body) or a range (..) in its body. The two alternatives are split at the first comma and at the range, so the match is linear
// (a single regular expression with two runs of the body and a backtrack per split took quadratic time on a brace with thousands of commas and no closing brace).
const BRACE_GROUP = /\{(?:[^{}\s,]*,[^{}\s]*|[^{}\s]*\.\.[^{}\s]*)\}/g;
const CLASS_OR_QUESTION = /\[(?:[!^]?\][^\]\s]*|[^\]\s]+)\]|\?/g;
const maskGlobs = (text) => {
  let braces = text;
  let prev;
  do { prev = braces; braces = braces.replace(BRACE_GROUP, '\uE000'); } while (braces !== prev);
  return braces.replace(CLASS_OR_QUESTION, '\uE001').replace(/\*/g, '\uE000');
};
// The expansions of a word: a substitution, a backtick pair, a parameter expansion and a simple variable; each can spell any text, so each is a star.
const EXPANSION_SPAN = /\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|`[^`]*`|\$\{[^}]*\}|\$[A-Za-z_0-9@*#?!$-]+/g;
const builtWordDenial = (plain, nest = 0) => {
  const masked = maskGlobs(plain.replace(EXPANSION_SPAN, '\uE000'));
  for (const word of masked.split(/[\s;&|()<>{}]+/)) {
    if (!/[\uE000\uE001]/.test(word)) continue;
    const members = word.split(/[./\\]/);
    const pieces = [word, ...members];
    for (let k = 1; k < members.length; k++) pieces.push(members.slice(k).join('.')); // each suffix from a separator (cgroup.k?ll -> cgroup.k?ll, k?ll; /sys/fs/cgroup/cgroup.fr??ze -> cgroup.fr??ze, fr??ze), like the literal rule reads the kill behind any separator
    for (const piece of pieces) {
      let literals = 0;
      for (const ch of piece) if (ch !== '\uE000' && ch !== '\uE001' && ch !== '.' && ch !== '/' && ch !== '\\') literals++;
      if (literals === 0) { // a piece that is only wildcards is no pattern, unless it is one member of single-character wildcards of the length of a name (??? spells env)
        if (SINGLE_WILDCARD_PIECE.test(piece) && BUILT_LENGTHS.has(piece.length)) return BUILT_MESSAGE(word.replace(/\uE000/g, '*').replace(/\uE001/g, '?'));
        continue;
      }
      if (literals > BUILT_MAX_NAME) continue; // more literals than the longest name cannot match
      if (BUILT_NAMES.some((n) => builtGlobMatch(piece, n))) return BUILT_MESSAGE(word.replace(/[\uE000\uE001]/g, '*'));
    }
  }
  if (nest > 4) return null;
  for (const m of plain.matchAll(/\$\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)|`([^`]*)`/g)) { const inner = builtWordDenial(m[1] ?? m[2], nest + 1); if (inner) return inner; } // the words inside a substitution are read on their own too
  return null;
};
// The process files of the own shell and of any other process (/proc/self, /proc/thread-self, /proc/<pid>) hold its environment, its command line and its files, and no name rule
// cuts them to the files the guard allows. The path is read as the kernel reads it: // and /./ are removed and .. goes up, so /proc//self, /proc/./self and /proc/x/../self are refused too.
// A segment that a glob, a brace or an expansion can spell counts as every name it can spell: a star for any text, a masked character for one character, so /pro?/self, /pro{c,x}/self and
// /proc/$PPID are refused (the member rule passes a member with letters, and ENV_OTHER reads only a literal /proc/ before a glob). A word must start with a slash: a word that starts with an
// expansion or a group is relative to a directory the guard does not know, and so is a relative word after cd. /dev/fd and /dev/stdin, /dev/stdout, /dev/stderr are links to /proc/self/fd, so a .. after
// them climbs into the process directory (/dev/fd/.. is /proc/self). A brace group that holds a slash moves the segments of its word: groupPathDenial refuses it.
const PROC_MESSAGE = 'a word leads to the process files of the own shell or of another process (/proc/self, /proc/thread-self, /proc/<pid>, also written with .., // or /./, or with a glob, a brace or an expansion that spells one of those names, and /dev/fd/.. or /dev/stdin/.. which lead to /proc/self), and those files hold the environment, the command line and the files of that process, which the guard cannot cut to the names it allows; instead ask the lead for the value you need';
const LINK_DIRS = ['fd', 'stdin', 'stdout', 'stderr'];
const spelledSegment = (segment) => maskGlobs(segment.replace(EXPANSION_SPAN, '\uE000'));
// A member that can name a process directory: self, thread-self, or a pid (digits only; a masked character can be a digit).
const mayBeProcessMember = (member) => builtGlobMatch(member, 'self') || builtGlobMatch(member, 'thread-self') || (member.length > 0 && [...member].every((ch) => ch === '\uE000' || ch === '\uE001' || /\d/.test(ch)));
const procProcessDenial = (plain) => {
  const masked = maskGlobs(plain);
  // the first text keeps the bodies of the substitutions as words; the second reads each substitution and expansion as a star, so /$(echo proc)/self/status is read whole
  for (const text of [masked, masked.replace(EXPANSION_SPAN, '\uE000')]) {
    for (const piece of text.split(/[\s;&|()<>`=:]+/)) {
      if (!piece.startsWith('/')) continue;
      const named = piece.split('/').filter((s) => s !== '' && s !== '.').map(spelledSegment);
      if (builtGlobMatch(named[0] ?? '', 'dev') && LINK_DIRS.some((d) => builtGlobMatch(named[1] ?? '', d)) && named.slice(2).includes('..')) return PROC_MESSAGE;
      const segments = [];
      for (const s of named) {
        if (s === '..') segments.pop();
        else segments.push(s);
      }
      if (segments[1] !== undefined && builtGlobMatch(segments[0], 'proc') && mayBeProcessMember(segments[1])) return PROC_MESSAGE;
    }
  }
  return null;
};
const GROUP_PATH_MESSAGE = 'a brace group with a slash in one of its alternatives builds a path whose segments the guard cannot count (/{pro/,x}self, /{a/..,b}/proc/self), so the path may name a process directory (/proc/self, /proc/<pid>); instead write each path literally, without a brace group that holds a slash';
// A brace group with a slash in an alternative moves the segments of a path, so the group is refused in a word that starts with a slash, or where an alternative starts with one. The groups are read
// inside out (an inner group is masked, then the outer one is read); a group with a slash in a relative word (cp {src/a.ts,src/b.ts} out/) passes.
const groupPathDenial = (plain) => {
  for (const token of plain.split(/[\s;&|()<>`]+/)) {
    if (!token.includes('{') || !token.includes('/')) continue; // the refusal needs a slash inside a group, which lies in the token; a token without one is not unfolded (26i: 4000 nested groups)
    let text = token;
    for (;;) {
      const groups = [...text.matchAll(BRACE_GROUP)];
      if (groups.length === 0) break;
      for (const [group] of groups) {
        const body = group.slice(1, -1);
        if (body.includes('/') && (token.startsWith('/') || body.split(',').some((alt) => alt.startsWith('/')))) return GROUP_PATH_MESSAGE;
      }
      text = text.replace(BRACE_GROUP, '\uE000');
    }
  }
  return null;
};
// The credential file names that a glob can spell (the names of GENERAL_CREDENTIAL_PATTERN): a member with a glob that matches one of them is refused like the name, with the same glob
// match as the name lists (cat ~/.claude/.cr*.json reads .credentials.json). The shell does not let a star match the dot that starts a hidden name, so *.json does not spell .claude.json;
// a masked character may be a bracket with a dot, so it may start the name. A brace group that spells the dot of a name is not read here (residue in docs).
const CREDENTIAL_FILE_NAMES = ['.credentials.json', '.claude.json'];
const CREDENTIAL_GLOB_MESSAGE = 'a glob builds the name of a credential file (.credentials.json, .claude.json) in a member of a path (~/.claude/.cr*.json, ~/.c*.json), and the glob can read the login of the host, so the guard refuses it; instead name the file literally, or ask the lead for the value you need';
// A listing (ls, stat) names the files a glob matches and prints no contents, so a glob that spells a credential name is ordinary work in such a statement.
// Not when the text pipes or substitutes into another command (ls .c* | xargs cat reads the names), which is then judged as a whole.
const LISTING_PROGRAMS = new Set(['ls', 'stat']);
const credentialGlobDenial = (plain) => {
  const listing = !/[|`]|\$\(|\bxargs\b/.test(plain);
  for (const statement of plain.split(/&&|\|\||[;&\n()]/)) {
    if (listing && LISTING_PROGRAMS.has(base(statement.trim().split(/\s+/)[0] ?? ''))) continue;
    for (const word of maskGlobs(statement).split(/[\s;&|()<>{}`=]+/)) {
      if (!/[\uE000\uE001]/.test(word)) continue;
      for (const member of word.split(/[/\\]/)) {
        if (CREDENTIAL_FILE_NAMES.some((name) => (!name.startsWith('.') || member.startsWith('.') || member.startsWith('\uE001')) && builtGlobMatch(member, name))) return CREDENTIAL_GLOB_MESSAGE;
      }
    }
  }
  return null;
};

// ANSI C quoting ($'...') decodes the escapes before the shell sees them, so a command name can hide there ($'\x6b\x69\x6c\x6c' is kill): the span is decoded in the text the word rule reads.
const ANSI_C_SPAN = /\$'((?:[^'\\]|\\[\s\S])*)'/g; // every escape is read, also a backslash before a line terminator, so a span always runs to its closing quote
const ANSI_C_ESCAPE = /\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|c([\s\S])|([\s\S]))/g;
// The numeric escapes (\0, \101, \x41, \u41, \u0041, \U6b, \U00000041; \u and \U take one to four and one to eight hex digits, as Bash reads them) are decoded to the character they name, and a NUL is dropped: Bash drops it while it joins the word (k$'\0'ill runs kill).
// A control escape (\cX) and a value above U+10FFFF stay as written; the residuals are named in docs/HOOKS.md.
const ANSI_C_NAMED = { n: '\n', t: '\t', r: '\r', e: '\x1b', E: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v' };
const decodeAnsiCBody = (body) => body.replace(ANSI_C_ESCAPE, (whole, oct, hex, u4, u8, cc, e) => { // the characters the process receives for the body of one $'...' span; a NUL stays as a NUL char
  // A numeric escape names one byte, so a value above 255 wraps ($'\400' is the NUL byte, as Bash writes it), and a backslash before a backslash, an apostrophe,
  // a double quote or a question mark is that character (\' is '): the two rules the delimiter and the flags of a word depend on.
  const code = oct !== undefined ? (parseInt(oct, 8) & 0xff) : hex !== undefined ? (parseInt(hex, 16) & 0xff) : u4 !== undefined ? parseInt(u4, 16) : u8 !== undefined ? parseInt(u8, 16) : cc !== undefined ? cc.charCodeAt(0) & 0x1f : -1;
  if (code >= 0) return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  if (e === '\\' || e === "'" || e === '"' || e === '?') return e;
  return e in ANSI_C_NAMED ? ANSI_C_NAMED[e] : `\\${e}`;
});
// Bash writes the numeric escapes of an ANSI-C word as bytes: in a UTF-8 locale $'E\xc3\xa9F' names the bytes E C3 A9 F, the bytes of the delimiter line EéF.
// Decode the word to bytes, end it at the first NUL and read the result as UTF-8. Bytes that are not UTF-8 are ambiguous and throw (the guard denies fail-closed).
const decodeAnsiCUtf8 = (body) => {
  const bytes = [];
  const pushText = (text) => { for (const byte of Buffer.from(text, 'utf8')) bytes.push(byte); };
  let last = 0;
  for (const match of body.matchAll(ANSI_C_ESCAPE)) {
    pushText(body.slice(last, match.index));
    last = match.index + match[0].length;
    const [whole, oct, hex, u4, u8, cc, e] = match;
    if (oct !== undefined) bytes.push(parseInt(oct, 8) & 0xff);
    else if (hex !== undefined) bytes.push(parseInt(hex, 16) & 0xff);
    else if (u4 !== undefined || u8 !== undefined) {
      const code = parseInt(u4 ?? u8, 16);
      pushText(code <= 0x10ffff ? String.fromCodePoint(code) : whole);
    } else if (cc !== undefined) bytes.push(cc.charCodeAt(0) & 0x1f);
    else if (e === '\\' || e === "'" || e === '"' || e === '?') bytes.push(e.charCodeAt(0));
    else if (e in ANSI_C_NAMED) pushText(ANSI_C_NAMED[e]);
    else pushText(`\\${e}`);
  }
  pushText(body.slice(last));
  const nul = bytes.indexOf(0);
  const buffer = Buffer.from(nul >= 0 ? bytes.slice(0, nul) : bytes);
  const text = buffer.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buffer)) throw new Error('ambiguous ANSI-C word (the decoded bytes are not UTF-8)');
  return text;
};
// The worker channel of the team mode, as OMC renders it to a worker (src/team/worker-bootstrap.ts, src/team/runtime-v2.ts): the whole instruction is `omc` or `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs`,
// `team api`, one verb of the closed list of the verbs a worker is told to call, `--input` with ONE word (in single quotes, or in double quotes without $ and backtick, a backslash only before " or \) and
// optionally `--json`, and nothing else; or the two rendered stdin forms whose payload is a quoted here-document of the marker OMC_TEXT (src/cli/commands/team.ts, scripts/lib/team-api-text-command.mjs).
// Only that instruction is exempt from the kill text rule and the tmux rule; every other rule reads it. The verb list is the same as WORKER_TEAM_API_VERBS in
// src/hooks/bridge.ts and templates/hooks/pre-tool-use.mjs; a verb outside it (broadcast, a leader verb) is read as any other command.
const TEAM_API_VERBS = ['claim-task', 'transition-task-status', 'mailbox-list', 'mailbox-mark-delivered', 'read-task', 'release-task-claim', 'renew-task-claim', 'send-message', 'write-task-checkpoint'];
const TEAM_API_PREFIX_PATTERN = '(?:omc|node "\\$CLAUDE_PLUGIN_ROOT"/bridge/cli\\.cjs) team api';
const TEAM_API_CHANNEL = new RegExp(`^${TEAM_API_PREFIX_PATTERN} (?:${TEAM_API_VERBS.join('|')}) --input (?:'[^']*'|"(?:[^"\\\\$\`]|\\\\["\\\\])*")(?: --json)?$`);
const TEAM_API_STDIN_MARKER = 'OMC_TEXT';
const TEAM_API_STDIN_HEREDOC = ` <<'${TEAM_API_STDIN_MARKER}'`;
const TEAM_API_STDIN_TEXT_HEAD = new RegExp(`^${TEAM_API_PREFIX_PATTERN} (?:${TEAM_API_VERBS.join('|')}) --input '([^']*)' --text-stdin [a-z_]+(?: --json)?$`);
const TEAM_API_STDIN_JSON_HEAD = new RegExp(`^${TEAM_API_PREFIX_PATTERN} (?:${TEAM_API_VERBS.join('|')}) --input - --json$`);
// The same canonical spelling as scripts/lib/team-api-text-command.mjs: the header ends with exactly ` <<'OMC_TEXT'` (no space inside the quotes), the marker is the whole last line
// (a trailing space or CR is not the marker), no line of the body equals the marker, and the text form takes JSON that re-serializes to the exact text OMC renders.
// The JSON form takes a body that is exactly one canonical JSON value. Anything else (`<< 'OMC_TEXT'` with a space, an unquoted delimiter, a second command, trailing text on the
// marker line) is read as any other command. A NUL byte never reaches this function: reason() refuses it first.
function teamApiStdinHead(raw) {
  const lines = raw.split('\n');
  if (lines.length < 3 || lines[lines.length - 1] !== TEAM_API_STDIN_MARKER) return null;
  const first = lines[0];
  if (!first.endsWith(TEAM_API_STDIN_HEREDOC)) return null;
  const head = first.slice(0, -TEAM_API_STDIN_HEREDOC.length);
  const text = TEAM_API_STDIN_TEXT_HEAD.exec(head);
  const json = text ? null : TEAM_API_STDIN_JSON_HEAD.exec(head);
  if (!text && !json) return null;
  const bodyLines = lines.slice(1, -1);
  if (bodyLines.includes(TEAM_API_STDIN_MARKER)) return null;
  try {
    if (text) return JSON.stringify(JSON.parse(text[1])).replace(/'/g, '\\u0027') === text[1] ? head : null;
    const body = bodyLines.join('\n');
    return JSON.stringify(JSON.parse(body)) === body ? head : null;
  } catch {
    return null;
  }
}
const isTeamApiChannel = (raw) => TEAM_API_CHANNEL.test(raw.trim()) || teamApiStdinHead(raw) !== null;
// An instruction that starts like the worker channel but is not exactly its form: the refusal of the built program name gets the advice that fits `omc team api` (it takes the JSON as the --input word only, not as a file).
const TEAM_API_PREFIX = /^(?:omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api(?![\w-])/;
const TEAM_API_INPUT_MESSAGE = `this instruction starts like the worker channel (omc team api) but is not exactly its form, so the guard reads it as any other command and refuses a word that an expansion or a glob builds ($, backtick, * ? [ {, ~ inside the word); omc team api takes the JSON only as the word behind --input, not as a file; instead put the JSON in single quotes (omc team api <verb> --input '{"team_name":"t",...}' [--json], one verb of: ${TEAM_API_VERBS.join(', ')}) and run no other command in the same instruction; the JSON in double quotes passes only without $ and backtick`;
const QUOTED_ESC = '\uE1FF'; // escapes whitespace and shell metacharacters inside a quoted or escaped span
const EMPTY_QUOTE = '\x1e'; // an empty quoted argument: kept as a word so argv positions stay aligned
const QUOTED_META = /[;&|(){}`$<>]/;
// `case` and `esac` are reserved words only where a command starts, and the keywords before a command keep that position: `echo esac` and `cat > esac` pass `esac`
// as an argument, and popping the case there would let the `)` of the next pattern close the substitution (case x in y) echo esac ;; x) cp src .git/config;; esac).
// `for` and `select` keep no command position after them: the word that follows is the loop variable (`for esac in ...`), so it is no reserved word
// (the reserved-word position of scripts/lib/shell-parse.mjs leaves `for` out for the same reason).
const CASE_KEYWORDS = new Set(['case', 'in', 'esac', 'if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', 'time', 'coproc', '!', '{', '}']);
// The end of a `${...}` parameter expansion: its word may hold `)` and `}` as data (${x:-)}, ${x:-$(a)}), so the matching `}` is found with the quoted spans and the
// escapes of the word skipped, and no substitution boundary is read inside it.
function parameterExpansionEnd(source, openBrace) {
  let brackets = 0;
  for (let k = openBrace; k < source.length; k++) {
    const e = source[k];
    if (e === '\\') { k++; continue; }
    if (e === '$' && source[k + 1] === '(') { k = commandSubEnd(source, k + 1); continue; } // a nested command holds its own } and )
    if (e === '$' && source[k + 1] === '{') { k = parameterExpansionEnd(source, k + 1); continue; }
    if (e === "'") { let m = k + 1; while (m < source.length && source[m] !== "'") m++; k = m; continue; }
    if (e === '"') { let m = k + 1; while (m < source.length) { if (source[m] === '\\') { m += 2; continue; } if (source[m] === '"') break; m++; } k = m; continue; }
    if (e === '{') brackets++;
    else if (e === '}') { brackets--; if (brackets === 0) return k; }
  }
  return source.length;
}
function commandSubEnd(source, open) {
  if (source[open + 1] === '(') return arithmeticEnd(source, open); // $((...)) is an arithmetic expansion, not a command list
  let level = 0;
  let quote = null;
  let word = '';
  let inWord = false;
  let cmdPos = true; // the next word starts a command
  let redirectTarget = false; // the next word is the target of a `<` or `>`: no reserved word
  const cases = []; // a case pattern's closing ) does not close the command substitution
  const heredocs = [];
  const flushWord = () => {
    if (!word) return;
    const c = cases[cases.length - 1];
    const target = redirectTarget;
    redirectTarget = false;
    if (target) { word = ''; cmdPos = false; return; }
    if (word === 'case' && cmdPos) { cases.push({ phase: 'subject' }); cmdPos = true; word = ''; return; }
    if (c && c.phase === 'subject') { // the subject of the case is consumed before any keyword test: case esac in ... has the subject esac
      if (word === 'in') c.phase = 'pattern';
      else cmdPos = false;
      word = '';
      return;
    }
    if (c && word === 'esac' && cmdPos) cases.pop();
    cmdPos = cmdPos && CASE_KEYWORDS.has(word);
    word = '';
  };
  for (let j = open; j < source.length; j++) {
    const d = source[j];
    if (quote) {
      if (quote === '"' && d === '\\') { j++; continue; }
      if (quote === '"' && d === '$' && source[j + 1] === '{') { j = parameterExpansionEnd(source, j + 1); continue; }
      if (quote === '"' && d === '$' && source[j + 1] === '(') {
        const close = commandSubEnd(source, j + 1);
        if (close >= source.length) return source.length;
        j = close;
        continue;
      }
      if (quote === '"' && d === '`') {
        let k = j + 1;
        while (k < source.length) { if (source[k] === '\\') { k += 2; continue; } if (source[k] === '`') break; k++; }
        if (k >= source.length) return source.length;
        j = k;
        continue;
      }
      if (d === quote) quote = null;
      continue;
    }
    if (d === '(' && source[j + 1] === '(') { // ((...)) is an arithmetic command: its << and >> are shifts, not heredocs
      flushWord();
      const end = arithmeticEnd(source, j);
      if (end >= source.length) return source.length;
      j = end;
      inWord = false;
      cmdPos = true;
      continue;
    }
    if (d === '\n') {
      flushWord();
      inWord = false;
      cmdPos = true;
      let bodyStart = j + 1;
      while (heredocs.length) {
        const h = heredocs.shift();
        const scan = scanHeredoc(source, bodyStart, h);
        if (!scan.found) return source.length;
        j = scan.lineEnd;
        bodyStart = scan.nextStart;
      }
      continue;
    }
    if (d === '\\') { if (source[j + 1] !== '\n') { inWord = true; word = ''; cmdPos = false; } j++; continue; } // a continuation joins the halves of a word (ca<newline>se is case); an escaped character starts an ordinary word, not a reserved keyword
    if (/[A-Za-z0-9_]/.test(d)) { word += d; inWord = true; continue; }
    if (d === ' ' || d === '\t' || d === '\r') { flushWord(); inWord = false; continue; }
    // a word is a reserved word only when it ends at a blank, a newline or an operator: the prefix of `esac-ignored` is no keyword, so a word that continues is dropped
    if (/[ \t\n;&|()<>]/.test(d)) flushWord(); else { word = ''; cmdPos = false; }
    // `$'...'` is its own quoting: an escaped apostrophe (\') continues the span, so the single quotes of ANSI-C are not the ordinary ones here. An unquoted
    // single quote inside the span would otherwise close the quote state and let a literal `)` end the substitution (echo "$(echo $'\')'; cp src .git/config)").
    if (d === '$' && source[j + 1] === "'") {
      let k = j + 2;
      while (k < source.length) { if (source[k] === '\\') { k += 2; continue; } if (source[k] === "'") break; k++; }
      j = k < source.length ? k : source.length - 1;
      inWord = true;
      continue;
    }
    // The word of a parameter expansion holds `)` and `}` as data (${x:-)}): its end is the matching `}`, so a substitution boundary is not read there.
    if (d === '$' && source[j + 1] === '{') {
      j = parameterExpansionEnd(source, j + 1);
      inWord = true;
      continue;
    }
    if (d === "'" || d === '"') { quote = d; inWord = true; continue; }
    if (!inWord && d === '#') { const nl = source.indexOf('\n', j); if (nl < 0) return source.length; j = nl - 1; continue; }
    if (d === '<' && source[j + 1] === '<' && source[j + 2] === '<') { j += 2; inWord = false; continue; }
    if (d === '<' && source[j + 1] === '<') {
      const wordInfo = readHeredocWord(source, j + 2);
      if (wordInfo.present) heredocs.push({ delim: wordInfo.delim, stripTabs: wordInfo.stripTabs, expand: !wordInfo.quoted });
      j = wordInfo.end - 1;
      inWord = false;
      continue;
    }
    // The three terminators of a case body reopen the pattern list: `;;`, `;&` (fall through to the next body) and `;;&` (continue matching). After each one the `)` of the
    // next pattern belongs to the case, not to the substitution: without the reset it closed the substitution and the body ran outside the analysis.
    if (d === ';' && (source[j + 1] === ';' || source[j + 1] === '&')) { const c = cases[cases.length - 1]; if (c) c.phase = 'pattern'; j++; inWord = false; cmdPos = true; continue; }
    if (d === '(') { level++; inWord = false; cmdPos = true; continue; }
    if (d === ')') {
      const c = cases[cases.length - 1];
      if (c && c.phase === 'pattern') { c.phase = 'body'; inWord = false; cmdPos = true; continue; }
      level--;
      if (level === 0) return j;
      inWord = false;
      cmdPos = true;
      continue;
    }
    if (/[;&|]/.test(d)) cmdPos = true;
    if (d === '<' || d === '>') { cmdPos = true; redirectTarget = true; }
    inWord = !/[;&|()<>]/.test(d);
  }
  return source.length;
}
// The end of a (( )) arithmetic command or $(( )) arithmetic expansion at its first '(': nested parentheses, substitutions and backticks are skipped, so
// the << and >> shifts of the expression are no here-document redirection.
function arithmeticEnd(source, start) {
  let depth = 0;
  let quote = null;
  for (let j = start; j < source.length; j++) {
    const d = source[j];
    if (quote) {
      if (quote === '"' && d === '\\') { j++; continue; }
      if (d === quote) quote = null;
      continue;
    }
    if (d === '\\') { j++; continue; }
    if (d === "'" || d === '"') { quote = d; continue; }
    if (d === '$' && source[j + 1] === '(') { const close = commandSubEnd(source, j + 1); if (close >= source.length) return source.length; j = close; continue; }
    if (d === '`') { let k = j + 1; while (k < source.length) { if (source[k] === '\\') { k += 2; continue; } if (source[k] === '`') break; k++; } if (k >= source.length) return source.length; j = k; continue; }
    if (d === '(') depth++;
    else if (d === ')') { depth--; if (depth === 0) return j; }
  }
  return source.length;
}
function scanHeredoc(source, bodyStart, h) {
  let p = bodyStart;
  let logicalStart = p;
  let logical = '';
  while (p <= source.length) {
    const q = source.indexOf('\n', p);
    const lineEnd = q < 0 ? source.length : q;
    const line = source.slice(p, lineEnd);
    if (h.expand) {
      let bs = 0;
      while (bs < line.length && line[line.length - 1 - bs] === '\\') bs++;
      if (bs % 2 === 1 && q >= 0) { logical += line.slice(0, -1); p = q + 1; continue; }
    }
    logical += line;
    if ((h.stripTabs ? logical.replace(/^\t+/, '') : logical) === h.delim) return { found: true, bodyEnd: logicalStart, lineEnd, nextStart: lineEnd < source.length ? lineEnd + 1 : source.length };
    if (q < 0) break;
    logical = '';
    logicalStart = lineEnd + 1;
    p = logicalStart;
  }
  return { found: false, bodyEnd: source.length, lineEnd: source.length, nextStart: source.length };
}
function readHeredocWord(source, start) {
  let j = start;
  let stripTabs = false;
  while (source[j] === '\\' && source[j + 1] === '\n') j += 2; // the operator itself may be split by a continuation: <<<newline>- reads <<-
  if (source[j] === '-') { stripTabs = true; j++; }
  while (source[j] === '\\' && source[j + 1] === '\n') j += 2;
  while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++;
  const wordStart = j; // the end of the word: an empty quoted delimiter (`<<''`) is a delimiter, a missing word is none
  let delim = '';
  let quoted = false;
  const readDouble = () => {
    while (j < source.length && source[j] !== '"') {
      if (source[j] === '\\' && j + 1 < source.length) {
        const next = source[j + 1];
        if (next === '\n') { j += 2; continue; }
        if ('$`"\\'.includes(next)) delim += next;
        else { delim += '\\'; delim += next; }
        j += 2; continue;
      }
      delim += source[j]; j++;
    }
    if (j < source.length) j++;
  };
  while (j < source.length && !/[ \t\n;&|<>()]/.test(source[j])) {
    const c = source[j];
    if (c === '$') {
      // a line continuation between the dollar and its quote is removed before the quoting starts (<<$<newline>'EOF' opens the quoted heredoc EOF)
      let n = j + 1;
      while (source[n] === '\\' && source[n + 1] === '\n') n += 2;
      if (source[n] === "'") {
        quoted = true;
        let k = n + 1;
        while (k < source.length) {
          if (source[k] === '\\') { k += 2; continue; }
          if (source[k] === "'") break;
          k++;
        }
        const inner = source.slice(n + 1, k < source.length ? k : source.length);
        // Bash ends the word at the first decoded NUL, so the delimiter is the text before it: <<$'EOF\0junk' opens a heredoc that ends on EOF.
        delim += decodeAnsiCUtf8(inner);
        j = k < source.length ? k + 1 : source.length;
        continue;
      }
      if (source[n] === '"') { quoted = true; j = n + 1; readDouble(); continue; }
    }
    if (c === "'" || c === '"') {
      quoted = true;
      const qch = c;
      j++;
      if (qch === '"') readDouble();
      else {
        while (j < source.length && source[j] !== "'") { delim += source[j]; j++; }
        if (j < source.length) j++;
      }
      continue;
    }
    if (c === '\\' && j + 1 < source.length) {
      const next = source[j + 1];
      if (next === '\n') { j += 2; continue; } // line continuation joins the word and does not quote it
      quoted = true;
      delim += next;
      j += 2;
      continue;
    }
    delim += c; j++;
  }
  return { delim, quoted, stripTabs, present: j > wordStart, end: j };
}
function doubleQuoteEnd(source, start) {
  let end = start + 1;
  while (end < source.length) {
    const c = source[end];
    if (c === '\\') { end += 2; continue; }
    if (c === '$' && source[end + 1] === '(') { const close = commandSubEnd(source, end + 1); end = close < source.length ? close + 1 : source.length; continue; }
    if (c === '`') {
      let j = end + 1;
      while (j < source.length) { if (source[j] === '\\') { j += 2; continue; } if (source[j] === '`') break; j++; }
      end = j < source.length ? j + 1 : source.length;
      continue;
    }
    if (c === '"') break;
    end++;
  }
  return end;
}
const protectQuoted = (span) => {
  let out = '';
  for (const ch of span) out += (/\s/.test(ch) || ch === QUOTED_ESC || ch === EMPTY_QUOTE || ch === '\x1f' || QUOTED_META.test(ch)) ? `${QUOTED_ESC}${ch.codePointAt(0).toString(16)},` : ch;
  return out;
};
const escapeMarkers = (text) => String(text).replace(/[\uE1FF\x1e\x1f]/g, (ch) => `${QUOTED_ESC}${ch.codePointAt(0).toString(16)},`);
const restoreQuoted = (word) => {
  let out = '';
  for (let i = 0; i < word.length;) {
    if (word[i] === QUOTED_ESC) {
      const end = word.indexOf(',', i + 1);
      if (end > i + 1) { out += String.fromCodePoint(parseInt(word.slice(i + 1, end), 16)); i = end + 1; continue; }
    }
    if (word[i] === EMPTY_QUOTE) { i++; continue; }
    out += word[i++];
  }
  return out;
};
const WORD_DELIMITER = /[\s;&|`(){}<>\n]/;
const standaloneEmptyQuote = (start, end, whole) => {
  let left = start - 1;
  while (left >= 0) {
    if (whole[left] === "'" || whole[left] === '"') { left--; continue; }
    if (whole[left] === '$' && (whole[left + 1] === "'" || whole[left + 1] === '"')) { left--; continue; } // the $ of the span before it: $''$'' is one empty word
    break;
  }
  let right = end;
  while (right < whole.length && (whole[right] === "'" || whole[right] === '"')) right++;
  return (left < 0 || WORD_DELIMITER.test(whole[left])) && (right >= whole.length || WORD_DELIMITER.test(whole[right]));
};
// ---- tmux: a text rule, no reading of shell syntax ----
// The text the shell hands to the programs (no quotes, no backslashes, no line continuations, ANSI C decoded), in any letter case: when it holds `tmux` (or one of the verbs kill-server, kill-session and
// kill-window, which a program name that an expansion builds can run) the command is refused unless the whole
// command (trimmed, as it stands) is one of the calls below. Nothing else is read for tmux: a program, a wrapper, a variable, a heredoc or a comment that spells tmux is refused; the price is that
// rg tmux, git log --grep tmux, man tmux and echo tmux are refused too (the message names the way out: another spelling of the pattern, the file tools or the user).
// The calls are plain words (no ; | & < > $ backtick ( ) { } \ newline * ? [ ~ and no # outside a format) and only the commands that change no state and run no shell, in tmux 3.5a:
// list-sessions, list-windows, list-panes, list-clients, has-session, capture-pane -p with no target (prints the pane the worker runs in, writes no buffer; only while TMUX and TMUX_PANE are set), display-message -p (prints), show-options. show-environment is not among them: it prints the
// environment of the server, the variables the guard refuses for env and printenv.
// A format is one word in single or double quotes whose # forms are #X (one letter) and #{name} where name is a variable of the tmux format table (a prefix session_, window_, pane_, client_ or server_; tmux looks any other name up in the environment of the server, http_proxy included): no #(, no modifier (E: T: s/ ?), no ; (tmux ends a command at an argument that ends in ;),
// and none of $, backtick and backslash (the shell expands them inside double quotes).
// capture-pane is the one call that reads the screen and the history of a pane, so it takes no target: without -t tmux captures the pane named by TMUX_PANE, the pane of the worker, and without TMUX_PANE, or without TMUX that names the server, it would capture the active pane of another session, so the call passes only while config.ownPane holds (TMUX and TMUX_PANE both set and not blank). Any target (-t, -pt, a glued -t name, in any place among the options) is refused with TMUX_CAPTURE_MESSAGE, and a command that sets TMUX or TMUX_PANE is refused with TMUX_ASSIGNMENT_MESSAGE, because the setting points the next capture at another pane.
// The other calls with a target (list-*, has-session, display-message -p, show-options) print names, ids, paths, titles, flags and option values; the variables of the format table that the guard allows give no screen or history text, and pane_search_string (the text searched for in copy mode) is refused by name.
// A target is a name of [A-Za-z0-9_.:%@-], also in double quotes, or a session id in single quotes ('$1').
const TMUX_TARGET = `(?:[A-Za-z0-9_.:%@-]+|"[A-Za-z0-9_.:%@-]+"|'\\$[0-9]+')`;
const TMUX_FORMAT_BODY = '(?:[A-Za-z0-9 _.:,=/@%+-]|#[A-Za-z]|#\\{(?!pane_search_string\\})(?:session|window|pane|client|server)_[a-z_]+\\})*';
const TMUX_FORMAT = `(?:'${TMUX_FORMAT_BODY}'|"${TMUX_FORMAT_BODY}")`;
const TMUX_CAPTURE_OPTIONS = '(?: -J| -e| -[SE] -?[0-9]+)*'; // capture-pane takes its options in any order, -p among them, and no target
const TMUX_CALLS = [
  `ls(?: -F ${TMUX_FORMAT})?`,
  `list-sessions(?: -F ${TMUX_FORMAT})?`,
  `list-windows(?: -a| -t ${TMUX_TARGET}| -F ${TMUX_FORMAT})*`,
  `list-panes(?: -a| -s| -t ${TMUX_TARGET}| -F ${TMUX_FORMAT})*`,
  `list-clients(?: -t ${TMUX_TARGET}| -F ${TMUX_FORMAT})*`,
  `has-session -t ${TMUX_TARGET}`,
  `display-message -p(?: -t ${TMUX_TARGET}| -F ${TMUX_FORMAT})*(?: ${TMUX_FORMAT})?`,
  'show-options(?: -[gqsvw]+| -t [A-Za-z0-9_.:%@-]+)*(?: [A-Za-z@][A-Za-z0-9_@-]*)?',
].map((call) => new RegExp(`^tmux ${call}$`));
TMUX_CALLS.push(/^tmux -V$/);
const TMUX_CAPTURE_CALL = new RegExp(`^tmux capture-pane${TMUX_CAPTURE_OPTIONS} -p${TMUX_CAPTURE_OPTIONS}$`); // the call without a target: passed only while config.ownPane holds
// The messages: one per family of refusals, each with the reason and what to do instead.
const TMUX_ALLOWED = 'tmux ls | list-sessions | list-windows | list-panes | list-clients [-a|-s] [-t target] [-F format], tmux has-session -t target, tmux capture-pane -p [-J] [-e] [-S n] [-E n] (own pane, no target, TMUX and TMUX_PANE set), tmux display-message -p [-t target] [format], tmux show-options [-g] [-t target] [name] and tmux -V (a format is one word in quotes with #X and #{name} only)';
const TMUX_KILL_MESSAGE = 'a command whose text holds kill-server, kill-session or kill-window is refused: these verbs end the tmux server or sessions of other agents and of the user, also when a shell builds the program name, and the guard cannot tell your own session from a foreign one; instead end only what you started: kill its pid written as a number (kill 4242), or ask the lead to end the session';
const TMUX_SEND_MESSAGE = 'tmux send-keys types text into the shell of a pane, so it runs any command there unchecked, also in the pane of the lead or of another worker; instead run the command in your own shell, or report to the lead what has to be typed into a pane';
const TMUX_ENVIRONMENT_MESSAGE = 'tmux show-environment prints the environment of the tmux server, the same variables the guard refuses for env and printenv (the session env holds the provider key); instead read one option with tmux show-options [-g] name, or ask the lead for the value you need';
const TMUX_CAPTURE_MESSAGE = 'tmux capture-pane reads the screen and the history of the pane it names, so a target (-t, -pt, a glued -t name, in any place among the options) reads the output of another pane, of the lead or of another agent, with its tokens and private output: you may capture only your own pane, without -t, as tmux capture-pane -p [-J] [-e] [-S n] [-E n] alone (no other flag, no pipe, no chain); instead capture your own pane in that form, or ask the lead for the output of another pane';
const TMUX_CAPTURE_NO_PANE_MESSAGE = 'tmux capture-pane without a target reads the pane that TMUX_PANE names on the server that TMUX names, the pane the worker runs in, and this process has no TMUX or no TMUX_PANE (or a blank one), so tmux would read the active pane of another session, of the lead or of the user; instead ask the lead for the output you need';
const TMUX_ASSIGNMENT_MESSAGE = 'a command that sets TMUX or TMUX_PANE (export, declare, typeset, readonly, local, a plain assignment, a prefix before a command, or env TMUX_PANE=...) points tmux at another server or another pane, so a later capture or call would read it; the guard refuses every such setting, and also a text that only writes TMUX= or TMUX_PANE= (a search such as grep TMUX_PANE= f), because it cannot tell the two apart; instead run the tmux call without setting these variables (the worker environment already holds them), search with the Grep tool, or ask the lead';
const TMUX_ASSIGNMENT = /(?<![A-Za-z0-9_])TMUX(?:_PANE)?\+?=/i; // the names in any letter case, also the appending form
const TMUX_FORMAT_MESSAGE = 'a tmux format may name only variables of the tmux format table (#{session_name}, #{window_index}, #{pane_id}, #{client_name}, #{server_pid}): tmux looks every other name up in the environment of the server, which holds proxy credentials and keys, and a modifier or #( would run or rewrite text; instead use a format name with one of the prefixes session_, window_, pane_, client_ or server_ (pane_search_string is refused by name: it is the text searched for in the history of a pane), or ask the lead for the value';
const TMUX_CALL_MESSAGE = `a tmux call is passed only as one plain read-only call: ${TMUX_ALLOWED}; other subcommands (new-session, split-window, run-shell, set-option, attach), wrappers, a socket (-L, -S), pipes, redirects and variables can start shells or change and end sessions of others, and the guard does not read shell syntax around tmux; instead use one of the listed calls alone, run the work in your own shell, or ask the lead`;
const TMUX_TEXT_MESSAGE = `a command whose text holds tmux is refused unless it is one plain read-only tmux call: the guard does not read shell syntax, so it cannot tell a search for the word (rg, grep, git log --grep, man, which, echo, cat, a file name such as tmux-session.ts) from a call that a variable, wrapper, path, heredoc or script builds; instead write the pattern or name so that the word is not whole (rg 't[m]ux', src/team/tm[u]x-session.ts), use the file tools (Read, Grep, Glob), use one listed call alone (${TMUX_ALLOWED}), or ask the user`;
const plainTmuxCall = (command, config) => {
  const call = String(command).replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  return TMUX_CALLS.some((re) => re.test(call)) || (config.ownPane && TMUX_CAPTURE_CALL.test(call));
};
const tmuxRuleDenial = (command, config) => {
  const text = decodeAnsiC(String(command).replace(/\\\n/g, '')).replace(/["'\\]/g, '');
  if (!/tmux|kill-(?:server|session|window)/i.test(text)) return null;
  const call = String(command).replace(/^[ \t\n]+|[ \t\n]+$/g, ''); // blanks and newlines at the edges only: a carriage return or another control character is part of the last word
  if (plainTmuxCall(call, config)) return null;
  if (TMUX_CAPTURE_CALL.test(call)) return TMUX_CAPTURE_NO_PANE_MESSAGE; // the call without a target that plainTmuxCall refused: TMUX or TMUX_PANE is unset or blank
  if (/kill-(?:server|session|window)/i.test(text)) return TMUX_KILL_MESSAGE;
  if (/^\s*tmux\s+send(?:-keys|-prefix)?(?![\w-])/i.test(text)) return TMUX_SEND_MESSAGE;
  if (TMUX_ASSIGNMENT.test(text)) return TMUX_ASSIGNMENT_MESSAGE;
  if (/^\s*tmux\s+(?:show-environment|showenv)(?![\w-])/i.test(text)) return TMUX_ENVIRONMENT_MESSAGE;
  if (/(?:^|[;&|({\n])\s*(?:(?:env|command|exec|nohup|sudo|time|nice|timeout)\s+)*tmux\s+capture-pane(?![\w-])/i.test(text)) return TMUX_CAPTURE_MESSAGE; // a wrapper word before tmux does not change the call
  if (/^\s*tmux(?![\w-])/i.test(text) && /#[{(]/.test(call) && /^tmux (?:ls|list-(?:sessions|windows|panes|clients)|display-message|has-session|capture-pane|show-options)(?![\w-])/.test(call)) return TMUX_FORMAT_MESSAGE;
  return /^\s*tmux(?![\w-])/i.test(text) ? TMUX_CALL_MESSAGE : TMUX_TEXT_MESSAGE;
};

// Bash drops a NUL from the word it joins, so the text the word rules read has none: k$'\0'ill is kill. A NUL ends a $'...' span in another reading (the word is cut there), which
// decodeAnsiCCut keeps for the stop words: $'kill\c@' runs kill, and $'printenv\0ignored' runs printenv.
const decodeAnsiC = (text) => text.replace(ANSI_C_SPAN, (_, span) => decodeAnsiCBody(span)).replace(/\u0000/g, '');
const decodeAnsiCCut = (text) => text.replace(ANSI_C_SPAN, (_, span) => decodeAnsiCBody(span).replace(/\u0000[\s\S]*$/, ''));

// A command longer than MAX_COMMAND_CHARS is refused before any text scan: the word rules read every position of the text, and a long word (echo followed by
// 60000 letters and kill -9 -1) can push the scan past the 10 s limit of the hook, so the denial would arrive too late and the command would run. The way out
// is the Write tool: save the script in a file and run it with a short command.
const MAX_COMMAND_CHARS = 16384;
const COMMAND_TOO_LONG_MESSAGE = 'the command is longer than 16384 characters, and the guard reads every command as text before it answers, so a command this long can outlast the 10 s limit of the hook and run unchecked; instead save the script in a file with the Write tool and run it with a short command (bash script.sh)';
// A NUL byte in the command text (a JSON \u0000 in the input) is refused: the shell drops a NUL from the text it reads, so the word that runs differs from the word the guard reads.
const NUL_MESSAGE = 'the command holds a NUL byte, which a shell drops from the text it reads (a NUL between dec and lare runs declare), so the word that runs is not the word the guard reads; instead remove the byte and write the text as a plain quoted string';
// The program words of a text: the first word of each statement after its assignments, shell words, wrappers and options. A glob, a brace or an expansion that can spell
// a name of the lists is refused only in the program position (k?ll 1, {k,k}{i,i} 1, ki$x 1); an argument (ls s*, rm -rf dist/*) is not read. A wrapper option with an argument
// (flock /x k?ll) leaves the program unread: a residual named in docs/HOOKS.md.
const programWords = (text) => {
  const out = [];
  for (const statement of text.split(/&&|\|\||[;&|\n()]/)) {
    const t = statement.trim().split(/\s+/).filter(Boolean);
    const i = t.findIndex((w) => !(/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || SHELL_WORDS.has(w) || WRAPPERS.has(base(w)) || w.startsWith('-') || /^\d+[smhd]?$/.test(w)));
    if (i >= 0) out.push(t[i]);
  }
  return out;
};
// The alternatives of the brace lists of a word ({a,b}c{d,e}); null past the cap, so the word is refused whole.
const braceAlternatives = (word, cap = 256) => {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!m) return [word];
  const out = [];
  for (const alt of m[1].split(',')) {
    const rest = braceAlternatives(word.slice(0, m.index) + alt + word.slice(m.index + m[0].length), cap);
    if (rest === null) return null;
    out.push(...rest);
    if (out.length > cap) return null;
  }
  return out;
};
const programDenial = (text) => {
  const words = programWords(text);
  for (const word of words) {
    if (!word.includes('{')) continue;
    const alts = braceAlternatives(word);
    if (alts === null || alts.some((alt) => alt !== word && BUILT_NAMES.includes(alt))) return BUILT_MESSAGE(word);
  }
  return builtWordDenial(words.join(' '));
};
// The credential rules of an account session: credential files and key files of the profile, globs that build a credential name, the environment of
// processes. The executor rules (launch, stop, git, paths, supervision) do not apply to a session that the user or the lead runs.
const CREDENTIAL_MESSAGE = 'reading credential files and the environment of a process (the login of the host, copies of the session settings, provider key and profile files, /proc/*/environ); instead ask the user for the value you need';
// The environment rule of an account session. A command that prints the environment is refused where it is run: env with no command after its options and
// assignments or with a command that prints, printenv, export or declare with -p or no name, set with no argument, and the PowerShell forms (Get-Variable, GetEnvironmentVariable, Env:).
// A token variable is refused by its reference ($ANTHROPIC_CUSTOM_HEADERS, ${ANTHROPIC_AUTH_TOKEN}, %ANTHROPIC_API_KEY%), and an indirect expansion ${!x} and a glob in /proc
// by their text. The command word is read at its position (the first word of a statement that is no assignment, shell word, shell, wrapper, option or duration),
// so a word in a message or an argument is no hit for this reader. The account backstop (accountBackstop) reads the words of the whole command and does refuse such a word
// (git commit -m "set up CI", kubectl set image); grep -r anthropic is allowed because the token name needs its underscore.
const CREDENTIAL_ENV_MESSAGE = 'the command prints the environment of the session (env with no command or with a printing command, printenv, export or declare with -p or no name, set with no argument, Env:, ps with an option word that holds e) or names a token variable (ANTHROPIC_CUSTOM_HEADERS, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY); instead name the one value you need, use the forms that print nothing (export NAME=value, set -eu, env NAME=value command), or read a file with the Read and Grep tools';
const CREDENTIAL_ENV_TEXT = [/\$\{?ANTHROPIC_(?:CUSTOM_HEADERS|AUTH_TOKEN|API_KEY)|%ANTHROPIC_(?:CUSTOM_HEADERS|AUTH_TOKEN|API_KEY)|\$env:ANTHROPIC_/i, /\/proc\/[^\s;|&]*[*?[{]/];
const CREDENTIAL_ENV_PRINTERS = new Set(['env', 'printenv', 'export', 'declare', 'typeset', 'set', 'get-variable', 'getenvironmentvariable', 'getenvironmentvariables']);
const isAssignment = (w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
// The printing forms: env prints when no command follows its options and assignments (envOptions reads its options as env does, the value of -u and -C is no command; -S takes
// the command line itself), and when the command it runs prints (env printenv, env -i printenv, env -- printenv); export, declare and typeset print with -p or with
// no name; set prints with no argument.
// The options of `env --help`: the short ones that take a value (-a, -u, -C, -S), the short flags, and the long ones with their kind of value
// (required: the next word unless `=`; optional: only with `=`). A long option may be given by any unique prefix, as getopt reads it.
const ENV_SHORT_VALUE = new Set(['a', 'u', 'C', 'S']);
const ENV_SHORT_FLAG = new Set(['i', '0', 'v']);
const ENV_LONG = new Map([['argv0', 'required'], ['unset', 'required'], ['chdir', 'required'], ['split-string', 'required'], ['block-signal', 'optional'], ['default-signal', 'optional'], ['ignore-signal', 'optional'], ['ignore-environment', 'none'], ['null', 'none'], ['debug', 'none'], ['list-signal-handling', 'none'], ['help', 'none'], ['version', 'none']]);
// Reads env's options the way its getopt does. Returns `end`, the index of the command word (-1 when none follows), `split`, the value of -S, and `unknown`
// when an option is not one of env's, so the command cannot be located and the statement is refused.
const envOptions = (args) => {
  let split;
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    if (w === '--') return { end: k + 1 < args.length ? k + 1 : -1, split };
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w.slice(2) : w.slice(2, eq);
      const found = ENV_LONG.has(name) ? [name] : [...ENV_LONG.keys()].filter((long) => long.startsWith(name));
      if (found.length !== 1) return { unknown: true };
      let value = eq < 0 ? undefined : w.slice(eq + 1);
      if (eq < 0 && ENV_LONG.get(found[0]) === 'required') { k += 1; value = args[k]; if (value === undefined) return { unknown: true }; }
      if (found[0] === 'split-string') split = value;
      continue;
    }
    if (w.startsWith('-') && w !== '-') {
      for (let j = 1; j < w.length; j += 1) {
        const c = w[j];
        if (ENV_SHORT_VALUE.has(c)) {
          let value = w.slice(j + 1);
          if (value === '') { k += 1; value = args[k]; if (value === undefined) return { unknown: true }; }
          if (c === 'S') split = value;
          break;
        }
        if (!ENV_SHORT_FLAG.has(c)) return { unknown: true };
      }
      continue;
    }
    if (w === '-' || w.includes('=')) continue; // GNU env reads any argument that holds = as an assignment (a.b=1 and 1x=2 included), not only a shell identifier
    return { end: k, split };
  }
  return { end: -1, split };
};
const printsEnvironment = (name, args) => {
  if (name === 'env') {
    const o = envOptions(args);
    if (o.unknown) return true; // an option env does not know: the command cannot be located, so the statement is refused
    const splitHit = o.split !== undefined && credentialEnvHit(o.split, o.split) !== null;
    if (o.end < 0) return o.split === undefined || splitHit;
    return splitHit || statementPrints(args.slice(o.end)); // a command follows: env prints when that command prints
  }
  if (name === 'export' || name === 'declare' || name === 'typeset') return args.every((w) => w.startsWith('-')) || args.some((w) => /^-[A-Za-z]*p/.test(w));
  if (name === 'set') return args.length === 0;
  return true;
};
// The options that take the next word as their value (sudo -u USER, sudo -g GROUP, xargs -I STR, nice -n N): that word is no command word.
// Each wrapper has its own value options (the lists of its --help and man page): the word after such an option is its value, not the command word. A short
// cluster takes the value of the first letter that takes one (`sudo -nu root env`: n is a flag, u takes root). env is read by envOptions instead.
const NO_VALUE_OPTIONS = new Set();
const WRAPPER_VALUE_OPTIONS = new Map([
  ['sudo', new Set(['-C', '-D', '-g', '-h', '-p', '-R', '-r', '-t', '-T', '-u', '-U', '--close-from', '--chdir', '--group', '--host', '--prompt', '--chroot', '--role', '--type', '--command-timeout', '--user', '--other-user'])],
  ['command', NO_VALUE_OPTIONS],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['timeout', new Set(['-s', '-k', '--signal', '--kill-after'])],
  ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['xargs', new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--arg-file'])],
  ['doas', new Set(['-u', '-C'])],
  ['exec', new Set(['-a'])],
  ['ionice', new Set(['-c', '-n', '-p', '-P', '-u'])],
  ['su', new Set(['-c', '-s', '-g', '-G'])],
  ['script', new Set(['-c', '--command'])],
  ['flock', new Set(['-w', '--timeout', '-E', '--conflict-exit-code'])],
  ['watch', new Set(['-n', '--interval'])],
  ['strace', new Set(['-o', '-e', '-p', '-s', '-u', '-E'])],
  ['ltrace', new Set(['-o', '-e', '-p', '-s', '-u', '-E'])],
]);
// The wrappers of the account rule: the list above and the busybox and toybox applets, whose first word is the applet (busybox printenv, busybox env).
const CREDENTIAL_WRAPPERS = new Set([...WRAPPERS, 'busybox', 'toybox']);
// A redirection word: 2>/dev/null, >>x, <x, &>x (the target attached). The operator alone (2>, >, <) is followed by its target word.
const REDIRECTION = /^(?:\d*|&)(?:>>?|<)/;
const REDIRECTION_OPERATOR = /^(?:\d*|&)(?:>>?|<)$/;
// How many words after the option word `w` are its value: a long option takes its value after `=` or as the next word; a short cluster takes the value of its
// first letter that takes one (the rest of the cluster, or the next word when the cluster ends there).
const optionValueWords = (w, valueOptions) => {
  if (w.startsWith('--')) return !w.includes('=') && valueOptions.has(w) ? 1 : 0;
  for (let j = 1; j < w.length; j += 1) if (valueOptions.has(`-${w[j]}`)) return j === w.length - 1 ? 1 : 0;
  return 0;
};
// The command word of a statement: the first word that is no assignment, shell word, number, option (with its value) or wrapper. flock takes a lock file
// before its command, so the word after flock is skipped too.
const commandWordAt = (words) => {
  let lockFile = false;
  let valueOptions = NO_VALUE_OPTIONS; // the value options of the last wrapper
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (isAssignment(w) || SHELL_WORDS.has(w) || SHELLS.has(base(w)) || /^\d+[smhd]?$/.test(w)) continue;
    if (REDIRECTION.test(w)) { if (REDIRECTION_OPERATOR.test(w)) i += 1; continue; } // the target of a redirection is no command word
    if (w.startsWith('-')) { i += optionValueWords(w, valueOptions); continue; }
    const name = base(w);
    if (CREDENTIAL_WRAPPERS.has(name) && name !== 'env') { valueOptions = WRAPPER_VALUE_OPTIONS.get(name) ?? NO_VALUE_OPTIONS; if (name === 'flock') lockFile = true; continue; }
    if (lockFile) { lockFile = false; continue; }
    return i;
  }
  return -1;
};
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// Words of a statement without its redirections: a word that starts with a redirection (2>f, >>f, &>f, 2>&1) is dropped, and a bare operator (>, 2>>,
// >&, <<, <<<) takes the next word with it as its target. A redirection does not change the command that runs, so `env > f` prints the environment like `env`.
const REDIRECTION_WORD = /^(?:\d*|&)[<>]/;
const REDIRECTION_ALONE = /^(?:\d*|&)[<>]+&?$/;
const withoutRedirections = (words) => {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    if (REDIRECTION_ALONE.test(words[i])) { i += 1; continue; }
    if (!REDIRECTION_WORD.test(words[i])) out.push(words[i]);
  }
  return out;
};
// A statement prints the environment when its command word is a printer; find prints when the command of its -exec prints.
const statementPrints = (statement) => {
  const words = withoutRedirections(statement);
  const at = commandWordAt(words);
  if (at < 0) return false;
  const name = base(words[at]).toLowerCase();
  if (name === 'find') return words.some((w, k) => FIND_EXEC.has(w) && statementPrints(words.slice(k + 1)));
  return CREDENTIAL_ENV_PRINTERS.has(name) && printsEnvironment(name, words.slice(at + 1));
};
// A here-document with a quoted delimiter holds no expansion: its body is removed before the text is read as commands or as expansions. A body that a shell
// reads (bash <<'EOF', cat <<'EOF' | sh) is read again as a shell body (quotedHeredocBodies), so its commands are judged.
const QUOTED_HEREDOC = /<<-?\s*(['"])(\w+)\1[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g;
const withoutQuotedHeredocs = (quoted) => quoted.replace(QUOTED_HEREDOC, '');
const SHELL_LINE = /(?:^|[\s;&|(/])(?:bash|sh|zsh|dash|ksh|eval|source)(?=[\s;&|)]|$)/;
const quotedHeredocBodies = (quoted) => {
  const bodies = [];
  for (const m of quoted.matchAll(QUOTED_HEREDOC)) {
    const lineStart = quoted.lastIndexOf('\n', m.index) + 1;
    const lineEnd = quoted.indexOf('\n', m.index);
    if (!SHELL_LINE.test(quoted.slice(lineStart, lineEnd < 0 ? quoted.length : lineEnd))) continue;
    bodies.push(m[0].slice(m[0].indexOf('\n') + 1, m[0].length - m[2].length - 1));
  }
  return bodies;
};
// The text the shell takes literally: a single-quoted string holds no expansion either.
const literalText = (quoted) => withoutQuotedHeredocs(quoted).replace(/'[^']*'/g, "''");
// The text outside every quoted string: a message, an argument in quotes, a here-document body.
const unquotedText = (quoted) => literalText(quoted).replace(/"[^"]*"/g, '""');
// The statements of a command text for the environment rule, read with the quotes: a quoted string is one word and its separators ( ) | & ; and newline
// do not split it, so `git commit -m "fix(env): x"` is one statement whose command is git. A command substitution inside double quotes ($(...) and backticks)
// and a backtick outside them still split, because they run commands. A backslash escapes the next character outside single quotes. The quotes and
// backslashes are dropped from the returned statements; `open` tells whether a quote is still open at the end of the text.
const commandStatements = (quoted) => {
  const out = [];
  let words = [];
  let cur = '';
  let inWord = false;
  let quote = null;
  let substitutions = 0; // open $( ... ) inside double quotes: each ) closes one
  const endWord = () => { if (inWord) words.push(cur); cur = ''; inWord = false; };
  const endStatement = () => { endWord(); out.push(words); words = []; };
  for (let i = 0; i < quoted.length; i += 1) {
    const c = quoted[i];
    if (c === '\\' && quote !== "'") { cur += quoted[i + 1] ?? ''; inWord = true; i += 1; continue; }
    if (quote === "'") { if (c === "'") quote = null; else cur += c; continue; }
    if (quote === '"') {
      if (c === '"') { quote = null; continue; }
      if (c === '$' && quoted[i + 1] === '(') { endStatement(); substitutions += 1; i += 1; continue; }
      if (c === '`' || (c === ')' && substitutions > 0)) { if (c === ')') substitutions -= 1; endStatement(); continue; }
      cur += c;
      inWord = true; // after a substitution the word is new: its text must still count as a word
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (/[()|&;\n`]/.test(c)) { endStatement(); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    cur += c;
    inWord = true;
  }
  endStatement();
  return { statements: out, open: quote !== null };
};
// The bodies of shell strings: a quoted argument that follows -c (bash -c '...', sudo sh -c "...", su -c '...') or eval is a command text of its own.
const SHELL_BODY_COMMANDS = new Set([...SHELLS, 'su', 'sudo', 'xargs', 'script', 'eval', 'env']);
const shellBodies = (quoted) => {
  const bodies = [];
  const re = /'([^']*)'|"((?:[^"\\]|\\.)*)"/g;
  for (let m = re.exec(quoted); m !== null; m = re.exec(quoted)) {
    const before = quoted.slice(0, m.index);
    if (!/(?:^|\s)(?:-[A-Za-z]*c|eval)\s*$/.test(before)) continue;
    const segment = before.split(/[;&|()\n`]/).pop();
    if (!segment.trim().split(/\s+/).some((w) => SHELL_BODY_COMMANDS.has(base(w)))) continue;
    bodies.push(m[1] ?? m[2]);
  }
  return bodies;
};
const ENV_NESTING_MESSAGE = 'command nesting deeper than the analysis limit of the guard (five nested command bodies); simplify the invocation';
// The environment rule of the credential scope: `plain` is the text with the quotes removed (the token references and the /proc globs are read there, as the
// shell expands them), `quoted` is the text with the quotes (the statements and the shell bodies are read there).
const credentialEnvHit = (plain, quoted, depth = 0) => {
  if (depth > 4) return ENV_NESTING_MESSAGE; // fail-closed
  if (CREDENTIAL_ENV_TEXT.some((re) => re.test(plain))) return CREDENTIAL_ENV_MESSAGE;
  if (/\$\{!/.test(literalText(quoted)) || /(?<![\w./-])env:/i.test(unquotedText(quoted))) return CREDENTIAL_ENV_MESSAGE;
  const first = commandStatements(withoutQuotedHeredocs(quoted));
  // An unterminated quote: the rest of the text is judged unquoted as well, so a quote cannot hide a command (fail-closed).
  const statements = first.open ? [...first.statements, ...commandStatements(withoutQuotedHeredocs(quoted).replace(/["']/g, '')).statements] : first.statements;
  if (statements.some(statementPrints)) return CREDENTIAL_ENV_MESSAGE;
  for (const body of [...shellBodies(quoted), ...quotedHeredocBodies(quoted)]) {
    const inner = credentialEnvHit(body.replace(/["'\\]/g, ''), body, depth + 1);
    if (inner !== null) return inner;
  }
  return null;
};
// The text that reads the environment of the process of an interpreter (process.env, os.environ, ENVIRON, getenv), and the programs that run such text.
const ENV_READER = /process\.env|Deno\.env|Bun\.env|os\.environ|\bENVIRON\b|\bgetenv\s*\(|\bENV\[|System\.getenv|\$ENV\{|\$_ENV\b/i;
// An interpreter that reads the environment is judged per statement, read with its quotes: a quoted string is one word (a commit message or a printed
// string does not split it), a quoted here-document is data, and only a statement whose program word is an interpreter and that names the environment counts.
const interpreterReadsEnv = (quoted) => commandStatements(withoutQuotedHeredocs(quoted)).statements.some((words) => {
  const statement = words.join(' ');
  return ENV_READER.test(statement) && programWords(statement).some((w) => INTERPRETER_PROGRAM.test(base(w)));
});
const INTERPRETER_PROGRAM = /^(?:node|nodejs|bun|deno|perl|ruby|php|lua|awk|gawk|mawk|pwsh|powershell|python[\d.]*)$/i;
// The account backstop: a check of the words of the whole command, run after the precise reader; a denylist of words, best effort, not a boundary. It refuses a command when a word of it names an environment
// printer or eval (in quotes, a substitution, a here-document, an env -S string, a command string of watch, flock -c or sh -c: the whole text is read), when a word holds the
// token name ANTHROPIC_, when ps shows the environment (an option word that holds e, also after a backtick), when a glob, a brace or an expansion can spell a printer, a
// token or a process environ file (builtWordDenial, the rule of the worker scope), or when the command word is built by a glob, a brace or an expansion. The words are read in
// two forms: the text with the quotes and backslashes removed, and the text where the escapes of env -S that end a word (\_ \t \n \f \r \v) are spaces. A plain word that
// names a printer is refused too (grep -c printenv, git commit -m "set up CI"): an accepted false positive. A here-document with a quoted delimiter is data, so its
// body is not read as a command word (its words are still read).
const ACCOUNT_BACKSTOP_MESSAGE = 'the command could print the gateway credential in an account session: it holds a word that prints or names the environment (env, printenv, export, declare, typeset, set, compgen, environ, eval, a credential variable ANTHROPIC_, ps with an option word that holds e), or a glob, a brace or an expansion that builds such a word or a command word, and the guard refuses such a command by its words without reading the shell syntax; instead name the one value you need, or read a file with the Read and Grep tools';
const EVAL_WORD = wordRegex(['eval'], 'i');
const TOKEN_NAME_WORD = /ANTHROPIC_/i;
const BUILT_COMMAND_WORD = /[*?]|\[[^\]\s]*\]|\{[^}\s]*\}|\$|`/;
function accountBackstop(joined) {
  const unquoted = decodeAnsiC(joined).replace(/["']/g, '');
  const forms = [unquoted.replace(/\\/g, ''), unquoted.replace(/\\[_tnfrv]/g, ' ').replace(/\\/g, '')];
  for (const text of forms) {
    if (ENV_WORD.test(text) || EVAL_WORD.test(text) || TOKEN_NAME_WORD.test(text) || psEnvironmentHit(text.replace(/`/g, ';')) || builtWordDenial(text)) return ACCOUNT_BACKSTOP_MESSAGE;
  }
  const commands = decodeAnsiC(withoutQuotedHeredocs(joined)).replace(/["'\\]/g, '');
  return programWords(commands).some((w) => BUILT_COMMAND_WORD.test(w)) ? ACCOUNT_BACKSTOP_MESSAGE : null;
}
function credentialReason(raw, config, channel = false) {
  const joined = raw.replace(/\\\n/g, '');
  const plain = decodeAnsiC(joined).replace(/["'\\]/g, '');
  if (config.credentials.some((re) => re.test(plain))) return CREDENTIAL_MESSAGE;
  if (/[*?[]/.test(plain) && /(^|[^A-Za-z0-9_])\.cred/.test(plain)) return 'glob on credential files (the patterns * ? [ cover key and login files)';
  if (credentialGlobDenial(plain)) return CREDENTIAL_GLOB_MESSAGE;
  // A word that ends in environ reads a process environment through a relative path (cd /proc && cat self/environ), which procProcessDenial does not read.
  if (plain.split(/[\s;&|()<>`=]+/).some((w) => /(?:^|\/)environ$/.test(w))) return CREDENTIAL_MESSAGE;
  if (psEnvironmentHit(plain)) return CREDENTIAL_ENV_MESSAGE; // ps with an option that shows the environment (ps eww, ps e), as in the worker scope
  if (interpreterReadsEnv(decodeAnsiC(joined))) return CREDENTIAL_ENV_MESSAGE; // an interpreter that reads the environment (node -e, python3 -c) is env by another name
  // A glob or a brace in the program position spells a built name (programDenial); the account backstop reads the words of the whole command after the precise reader.
  return programDenial(plain) || procProcessDenial(plain) || groupPathDenial(plain) || credentialEnvHit(plain, decodeAnsiC(joined)) || (channel ? null : accountBackstop(joined));
}

// Returns the reason of a denial (text) or null.
function reason(command, config = guardConfig(), depth = 0) {
  const raw = String(command);
  if (raw.length > MAX_COMMAND_CHARS) return COMMAND_TOO_LONG_MESSAGE; // the length rule first: a long command must not outlast the 10 s limit of the hook
  if (raw.includes('\u0000')) return NUL_MESSAGE; // before the channel exemption too: a NUL byte is refused in every command
  // The exact form of the worker channel is exempt from the word backstop only; the credential file and variable rules still apply to it.
  if (config.scope === 'credentials') return credentialReason(raw, config, depth === 0 && isTeamApiChannel(raw));
  if (depth > 4) return 'command nesting deeper than the analysis limit of the guard (five nested command bodies); simplify the invocation'; // fail-closed
  const stdinHead = depth === 0 ? teamApiStdinHead(raw) : null;
  const channel = depth === 0 && (stdinHead !== null || TEAM_API_CHANNEL.test(raw.trim()) || plainTmuxCall(raw, config)); // the worker channel and one plain read-only tmux call are exempt from the text rules
  if (depth === 0 && !channel) { const t = tmuxRuleDenial(raw, config); if (t) return t; }
  if (!channel) { // a heredoc fed to a shell is a script, and so is the -c operand of a shell or the command of a find action, with its quoting kept
    for (const body of shellHeredocBodies(raw)) { const w = reason(body, config, depth + 1); if (w) return w; }
    for (const script of shellScriptOperands(raw)) { const w = reason(script, config, depth + 1); if (w) return w; }
    for (const script of sedCommandTexts(raw)) { const w = reason(script, config, depth + 1); if (w) return w; }
    for (const action of findActionTexts(raw)) { const w = reason(action, config, depth + 1); if (w) return w; }
  }
  const joined = raw.replace(/\\\n/g, ''); // a backslash before a newline is removed with the newline (kill \<newline>-9 -1 runs kill -9 -1)
  const plain = decodeAnsiC(joined).replace(/["'\\]/g, ''); // cla""ude, \claude, 'claude': the words the programs receive
  const plainWin = decodeAnsiC(joined).replace(/["']/g, ''); // the same words with the backslashes kept: in a Windows path (C:\Windows\System32\taskkill.exe) the program name stays whole
  // User patterns (and the derived ones) are matched in the native spelling and in the slash spelling of the command text.
  const slashWin = slashed(plainWin);
  if (config.credentials.some((re) => re.test(plain)) || (process.platform === 'win32' && config.extra.some((re) => re.test(plainWin) || re.test(slashWin)))) return 'reading credential files and the environment of a process (the login of the host, copies of the session settings, provider key and profile files, /proc/*/environ); instead ask the lead for the value you need';
  // Globs (* ? [) in a word with .cred: `cat /home/u/.claude/.cred*` reads credentials although the patterns above need the full name; denial fail-closed.
  if (/[*?[]/.test(plain) && /(^|[^A-Za-z0-9_])\.cred/.test(plain)) return 'glob on credential files (the patterns * ? [ cover key and login files)';
  if (credentialGlobDenial(plain)) return CREDENTIAL_GLOB_MESSAGE; // a glob whose member can spell a credential file name (.cr*.json spells .credentials.json)
  if (TEST_VARIABLES.test(plain)) return 'test variables of the provider tools (OMC_PROVIDER_ADVISOR_*, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_BASE_URL, OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_QUOTA_URL) are set only by the lead, not by the worker';
  if (TOKEN_REFERENCE.test(plain)) return 'a reference to $ANTHROPIC_AUTH_TOKEN (the session token does not go into commands or the transcript)';
  if (STOP_PROXY.test(plain)) return 'stopping the provider proxy with kill/pkill; the lead or the user stops the proxy';
  if (!channel) {
    const cut = decodeAnsiCCut(joined).replace(/["'\\]/g, ''); // the word as Bash runs it when a NUL ends a $'...' span
    if (cut !== plain) { const cutHit = stopHit(cut); if (cutHit) return cutHit; }
    // The text as an inner shell reads it: a nested body is quoted once by the outer text (\$ and \\ inside double quotes, the '\'' idiom inside single quotes), so
    // bash -c "k\$'\\0'ill -9 -1" and bash -c 'k$'\''\0'\''ill' run kill after the NUL is dropped. The stop and environment words are read on that text too.
    const inner = joined.replace(/\\([$\\"`])/g, '$1').replace(/'\\''/g, "'");
    if (inner !== joined) {
      const innerPlain = decodeAnsiC(inner).replace(/["'\\]/g, '');
      const innerHit = stopHit(innerPlain); if (innerHit) return innerHit;
      if (ENV_WORD.test(innerPlain)) return ENV_MESSAGE;
    }
    const stop = stopTextDenial(raw, plain, plainWin); if (stop) return stop;
    const proc = procProcessDenial(plain) || groupPathDenial(plain); if (proc) return proc; // the process files of /proc/self, /proc/thread-self and /proc/<pid>, by name, also through a brace group with a slash
    if (/(?<![\w.-])enable\s+(?:[^;&|\n]*\s)?-[A-Za-z]*f|command_not_found_handle/.test(plain)) return 'enable -f loads a builtin from a library and command_not_found_handle runs code for every unknown command; the guard cannot read that code, so it refuses it; instead call the program by its path';
    const program = programDenial(plain); if (program) return program; const anywhere = builtWordDenial(plain); if (anywhere) return anywhere; // a glob or a brace that spells a stop or environment word is refused in any position: echo 1 > /sys/fs/cgroup/cgroup.k?ll writes cgroup.kill // a program word that a glob, a brace or an expansion spells as kill, tmux, env or the like
  }
  // Only the rule that finds `claude` at the start of a statement reads the text without the message of git commit/tag (-m/-F/-C): a message line that starts with a blocked name is no command.
  // Every rule above reads the whole text, message included. In a canonical stdin form the here-document body is data, so the command-position checks read only the validated command head.
  const positionJoined = stdinHead === null ? joined : stdinHead.replace(/\\\n/g, '');
  const positionPlain = stdinHead === null ? plain : decodeAnsiC(positionJoined).replace(/["'\\]/g, '');
  const gitCommitTag = /\bgit\b[^;&|\n]*\b(?:commit|tag)\b/.test(positionPlain);
  const commandText = gitCommitTag ? decodeAnsiC(positionJoined.replace(/(-m|--message|-F|--file|-C|--reuse-message|--reedit-message)(\s+(?:"[^"]*"|'[^']*'|[^\s;&|()`"\\]+))?/g, '$1')).replace(/["'\\]/g, '') : positionPlain;
  const segments = normalizeRedirects(commandText).split(/&&|\|\||\$\(|<<<|[;|&\n(){}`]/);
  for (const segment of segments) {
    const t = segment.trim().split(/\s+/).filter(Boolean);
    for (let n = 0; n < 16 && t.length; n++) {
      const p = t[0];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(p) || SHELL_WORDS.has(p)) { t.shift(); continue; }
      if (/^\d+$/.test(p) && t[1] !== undefined && REDIRECT_WORD.test(t[1])) { t.shift(); continue; } // the fd number of a redirect (writeCheckText keeps `2>` as `2` and `>`)
      if (REDIRECT_WORD.test(p)) { t.shift(); if (!redirectTargetAttached(p) && t.length) t.shift(); continue; }
      if (WRAPPERS.has(base(p))) {
        t.shift();
        while (t.length && (/^-/.test(t[0]) || /^\d+[smhd]?$/.test(t[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) { const o = t.shift(); if (OPTIONS_WITH_ARGUMENT.has(o) && t.length) t.shift(); }
        continue;
      }
      break;
    }
    if (!t.length) continue;
    const name = base(t[0]);
    const bareName = stem(name);
    const launcher = launcherName(name, t.slice(1));
    if (config.allowed.has(t[0])) continue;
    if (config.allowed.has(name) || config.allowed.has(bareName)) return `${bareName} may be called only by its bare name (no path)`;
    if (launcher && config.allowed.has(launcher)) return `${launcher} may be called only by its bare name (no path)`;
    // Only direct calls of the advisor counter and the top-model slot queue are refused: the bare name or a path as the first token (after wrappers) and an
    // interpreter (node, bash) that gets it as the first script argument. Readers and git (cat, rg, git add/diff on the module file) pass: that is work in the repo.
    const firstArgument = t[1] ? base(String(t[1])) : '';
    if (name === 'advisor-limit' || name === 'advisor-limit.cjs' || ((name === 'node' || name === 'bash') && (firstArgument === 'advisor-limit' || firstArgument === 'advisor-limit.cjs'))) return 'the consultation counter and the top-model slot queue (advisor-limit) are changed only by the advisor command while the limit is enabled (OMC_PROVIDER_ADVISOR_LIMIT=1); the lead raises limits with the OMC_PROVIDER_ADVISOR_LIMIT_* parameters, the remaining number is shown by the ADVISOR-LIMIT line in the advisor answer'; // a hard limit in code, not in the hands of the worker
    if (name === 'git') { const sub = gitSubcommand(t.slice(1)); if (sub === 'push') return 'git push (pushing is done by the lead or by a sync job, not by the worker)'; if (sub === 'stash') return 'git stash (the stash is shared by the repository and its worktrees; use a work-in-progress commit)'; if (sub === 'config' || sub === 'remote') { const w = gitWriteReason(t.slice(1)); if (w) return w; } }
    if (((name === 'provider-proxy' || name === 'provider-proxy.mjs') && (t[1] === 'stop' || t[1] === 'restart')) || (name === 'node' && /provider-proxy/.test(t[1] ?? '') && (t[2] === 'stop' || t[2] === 'restart'))) return 'stopping the provider proxy (request limit of the provider); the lead or the user stops and restarts it';
    if (config.blocked.has(name) || config.blocked.has(bareName) || (launcher && config.blocked.has(launcher)) || isClaudeBinary(t[0], config)) return 'starting claude and its wrappers';
    if (name === 'omc') {
      const rest = t.slice(1).map(base);
      if (rest[0] === 'team' && rest[1] !== 'api') return 'starting claude and its wrappers (omc team; exception: omc team api)';
      if (rest.includes('ask')) return 'starting claude and its wrappers (omc ask)';
    }
    const args = t.slice(1);
    if (PACKAGE_RUNNERS.has(name) && args.some((x) => /claude-code|anthropic-ai\/claude/.test(x))) return 'starting claude and its wrappers (claude-code through a package manager)';
    for (const x of args) if (!READERS.has(name) && isClaudeBinary(x, config)) return 'starting claude and its wrappers (a binary path in the command)'; // arguments of a file reader are not checked for a binary
  }
  return null;
}

const blockedCommand = (command, config) => reason(command, config) !== null;

// A redirect writes to its target instead of passing the words on, and a file-descriptor copy (2>&1, <&-) writes no file at all: both are skipped with their target
// where the program word of a segment is looked for, so `2>/dev/null bash -c '...'` reads the nested shell and `2>&1 claude` reads claude. The copy is dropped before
// the split at `&`, whose target number would otherwise lead the next segment (2>&1 claude -p x leaves `1 claude -p x`), and the both-streams forms `&>word` and
// `>&word` are written as the plain output redirect, so their target is read as a redirect target (writeCheckText separates `<`, `>`, `>>` from the words around them).
const REDIRECT_WORD = /^\d*(?:<<<|<<|<>|<|>>|>)/;
const redirectTargetAttached = (word) => { const m = REDIRECT_WORD.exec(word); return Boolean(m) && word.length > m[0].length; };
const normalizeRedirects = (text) => String(text)
  .replace(/(?:(?<!\d)\d+)?\s*[<>]\s*&\s*(?:\d+-?|-)(?![\w.-])/g, ' ') // the fd number is read from the start of its digit run only, so a long run of digits is linear
  .replace(/&>>/g, '>>')
  .replace(/&>/g, '>')
  .replace(/>\s*&/g, '>');

const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// The command words of the find actions (-exec, -execdir, -ok, -okdir); an action ends at its `;` or `+` word, and find runs the command, so the words are read as a
// command of their own (find . -exec bash -c 'echo changed > .git/config' \; writes the configuration through the nested shell).
// A word written back as one shell word: a plain word stays as it is, any other is quoted so that a re-parse reads it as the same argument.
const quoteWord = (word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);
const findActionCommands = (words) => {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (!FIND_ACTIONS.has(words[i])) continue;
    const action = [];
    let j = i + 1;
    for (; j < words.length && words[j] !== ';' && words[j] !== '\\;' && words[j] !== '+'; j++) action.push(words[j]);
    // every word keeps its own argv boundary in the join: a script operand that holds spaces or quotes stays one operand of the nested shell
    if (action.length) out.push(action.map(quoteWord).join(' '));
    i = j;
  }
  return out;
};

// The argument list without its redirections, their descriptors and their targets: a redirection of the shell call itself is no operand, so the script behind -c is
// still the next argument (bash -c 2>/dev/null 'script').
const withoutRedirects = (words) => {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (/^\d+$/.test(words[i]) && words[i + 1] !== undefined && REDIRECT_WORD.test(words[i + 1])) continue;
    if (REDIRECT_WORD.test(words[i])) { if (!redirectTargetAttached(words[i])) i++; continue; } // a quoted operand never reaches this test: its `<` is a marker, not a redirect
    out.push(words[i]);
  }
  return out;
};
// The wrappers whose command follows positional operands, and the options that consume the next word as their value (the same counts as
// GIT_WRAPPERS in scripts/lib/shell-wrappers.mjs): flock and script take a lock or output operand, timeout and chrt a duration or priority,
// taskset a CPU mask. Without the operand skip `flock lock bash -c script` names `lock` instead of the shell.
const WRAPPER_SPECS = {
  timeout: { skip: 1, val: new Set(['-s', '--signal', '-k', '--kill-after']) },
  gtimeout: { skip: 1, val: new Set(['-s', '--signal', '-k', '--kill-after']) },
  chrt: { skip: 1, val: new Set(['-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline']) },
  taskset: { skip: 1, val: new Set() },
  flock: { skip: 1, val: new Set(['-E', '--conflict-exit-code', '-w', '--timeout']) },
  script: { skip: 1, val: new Set(['-E', '--echo', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-T', '--log-timing']) },
  chroot: { skip: 1, val: new Set(['--userspec', '--groups']) },
  sg: { skip: 1, val: new Set() },
  nsenter: { skip: 0, val: new Set(['-t', '--target', '-S', '--setuid', '-G', '--setgid', '-w', '--wd', '--root']) },
  pkexec: { skip: 0, val: new Set(['--user']) },
  'systemd-run': { skip: 0, val: new Set(['-u', '--unit', '-p', '--property', '--description', '--slice', '--working-directory', '--setenv', '--uid', '--gid', '--nice', '--on-calendar', '--timer-property', '--service-type']) },
  bwrap: { skip: 0, val: new Set(['--bind', '--dev-bind', '--ro-bind', '--tmpfs', '--proc', '--dev', '--chdir', '--setenv', '--uid', '--gid', '--unshare-user-try']) },
  setpriv: { skip: 0, val: new Set(['--reuid', '--regid', '--clear-groups', '--inh-caps', '--ambient-caps', '--bounding-set', '--selinux-label', '--apparmor-profile']) },
  prlimit: { skip: 0, val: new Set(['--pid', '--output']) },
  numactl: { skip: 0, val: new Set(['--membind', '--cpunodebind', '--physcpubind', '--preferred', '--interleave']) },
};
// The options of a wrapper whose value is a command text (GIT_WRAPPERS in scripts/lib/shell-wrappers.mjs): script -c runs the text through a shell, and the
// command string is judged as a command, not hidden as an option value.
const WRAPPER_TEXT_OPTIONS = {
  env: { short: 'S', long: ['--split-string'] },
  flock: { short: 'c', long: ['--command'] },
  script: { short: 'c', long: ['--command'] },
  su: { short: 'c', long: ['--command'] },
  runuser: { short: 'c', long: ['--command'] },
  sg: { short: 'c', long: ['--command'] },
};
const WRAPPER_JOINED = new Set(['watch', 'sg', 'parallel', 'sem']); // the words after the options are one shell text (GIT_WRAPPERS.watch.joined)
const BWRAP_BIND_OPTIONS = new Set(['--bind', '--dev-bind', '--ro-bind']);
// The program word of a statement, after its assignments, shell words, wrappers and their options (the same skip as the scans below: a wrapper option may take its
// operand, so `timeout 5 bash -c ...`, `flock lock bash -c ...` and `sudo -u root bash -c ...` name the shell, not the duration, the lock file or the user).
const programWordInfo = (words) => {
  const texts = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || SHELL_WORDS.has(w)) continue;
    if (WRAPPERS.has(base(w))) {
      const wrapper = base(w);
      const spec = WRAPPER_SPECS[wrapper];
      const textSpec = WRAPPER_TEXT_OPTIONS[wrapper];
      let shellText = false;
      let positional = spec ? spec.skip : 0;
      i++;
      while (i < words.length) {
        const option = words[i];
        const eq = option.indexOf('=');
        const optName = eq > 0 ? option.slice(0, eq) : option;
        if (textSpec) {
          if (eq > 0 && textSpec.long.includes(optName)) { texts.push(option.slice(eq + 1)); i++; continue; }
          if (textSpec.long.includes(option)) { if (i + 1 < words.length) texts.push(words[i + 1]); i += 2; continue; }
          if (textSpec.short && option.startsWith('-') && !option.startsWith('--')) {
            const cluster = option.slice(1);
            const at = cluster.indexOf(textSpec.short);
            if (at >= 0 && !(wrapper === 'script' && cluster.slice(0, at).includes('t'))) {
              const attached = cluster.slice(at + 1);
              if (attached) texts.push(attached);
              else if (i + 1 < words.length) { texts.push(words[i + 1]); i++; }
              i++;
              continue;
            }
          }
        }
        if (/^-/.test(option)) {
          i++;
          // sudo -s/-i/--login/--shell makes the remaining words a shell text (sudo -s 'echo changed > .git/config'); it is a flag, not an option value
          if (wrapper === 'sudo' && (/^-[A-Za-z]*[is][A-Za-z]*$/.test(option) || option === '--login' || option === '--shell')) { shellText = true; continue; }
          // the options of command, builtin and time are flags, whatever the same letter means to another wrapper (command -p bash -c 'script')
          const takesValue = eq <= 0 && (OPTIONS_WITH_ARGUMENT.has(option) || (spec && spec.val.has(option)));
          if (takesValue && i < words.length && wrapper !== 'command' && wrapper !== 'builtin' && wrapper !== 'time') {
            i++;
            if (wrapper === 'bwrap' && BWRAP_BIND_OPTIONS.has(option) && i < words.length) i++; // these bwrap options take source and destination
          }
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(option)) { i++; continue; }
        if (spec) {
          if (positional > 0) { positional--; i++; continue; }
          break;
        }
        if (/^\d+[smhd]?$/.test(option)) { i++; continue; }
        break;
      }
      if (shellText || WRAPPER_JOINED.has(wrapper)) {
        if (i < words.length) texts.push(words.slice(i).join(' '));
        return { name: '', index: -1, texts };
      }
      i--;
      continue;
    }
    return { name: base(w), index: i, texts };
  }
  return { name: '', index: -1, texts };
};
const programWord = (words) => programWordInfo(words).name;
// A shell option before the -- terminator asks for a command string (-c); after -- the words are positional parameters (`bash -s -- -c` reads stdin).
const shellHasCommandOption = (words) => {
  const info = programWordInfo(words);
  if (!SHELLS.has(info.name) || info.index < 0) return false;
  for (let i = info.index + 1; i < words.length; i++) {
    const w = words[i];
    if (w === '--') return false;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) return true;
    if (w === '-' || w === '+') continue;
    if (/^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(w) || /^--(?:rcfile|init-file)$/.test(w)) i++;
  }
  return false;
};
// The segments of the scan text: the operators that start a new command (a substitution, a pipe, a case arm) end one.
const SCAN_SEGMENTS = /&&|\|\||\$\(|<<<|[;|&\n(){}`]/;
// The script operands of the shells in a command, with their quoting kept: a shell with -c runs its operand as a script, and the operand may itself be a shell chain. The
// operands are read from writeCheckText(), where the quoting of a word is a marker, so a quoted `<` is no redirect and a quoted script stays one operand.
const shellScriptOperands = (command) => {
  let text;
  try { text = normalizeRedirects(writeCheckText(command)); } catch { return []; }
  const out = [];
  for (const segment of text.split(SCAN_SEGMENTS)) {
    // an option word may carry its redirect (bash -c</dev/null script): the two parts are read apart
    const words = withoutRedirects(segment.trim().split(/\s+/).filter(Boolean).flatMap((w) => {
      const m = /^(-[A-Za-z]+)(\d*(?:<<<|<<|<>|<|>>|>).*)$/.exec(w);
      return m ? [m[1], m[2]] : [w];
    }));
    const plain = words.map(restoreQuoted);
    const info = programWordInfo(plain);
    out.push(...info.texts);
    if (info.name === 'rsync' && info.index >= 0) out.push(...rsyncRemoteShellOperands(plain.slice(info.index + 1)));
    if (!SHELLS.has(info.name) || info.index < 0) continue;
    let k = -1;
    for (let at = info.index + 1; at < plain.length; at++) {
      const w = plain[at];
      if (w === '--') break; // the words after -- are positional parameters, not shell options (`bash -s -- -c`)
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) { k = at; break; }
      if (w === '-' || w === '+') continue;
      if (/^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(w) || /^--(?:rcfile|init-file)$/.test(w)) at++; // an option takes its own operand; the operand is no -c option
    }
    if (k < 0) continue;
    // each -o or -O flag of the option word takes its own operand before the script (bash -co pipefail 'script')
    let index = k + 1;
    for (const ch of plain[k].slice(1)) if (ch === 'o' || ch === 'O') index++;
    while (index < plain.length) {
      const word = plain[index];
      if (word === '--') { index++; break; } // end of the shell options: the next word is the script also when it starts with - or +
      if (!/^[+-]/.test(word)) break; // a + option turns a shell flag off (bash -c +e 'script')
      index++;
      if (/^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(word) || /^--(?:rcfile|init-file)$/.test(word)) index++; // an option of the shell that follows -c takes its own operand (bash -c -o pipefail 'script', -eo too)
    }
    if (index < plain.length) out.push(plain[index]);
  }
  return out;
};
// The commands of the find actions in a command, as quoted text: the same protected words as above, so a nested shell of the action keeps its script operand.
const findActionTexts = (command) => {
  let text;
  try { text = normalizeRedirects(writeCheckText(command)); } catch { return []; }
  const out = [];
  for (const segment of text.split(SCAN_SEGMENTS)) {
    const words = withoutRedirects(segment.trim().split(/\s+/).filter(Boolean)).map(restoreQuoted);
    if (programWord(words) !== 'find') continue;
    out.push(...findActionCommands(words));
  }
  return out;
};
// GNU sed's e command runs a shell command; its literal source is judged as a nested command.
const sedCommandTexts = (command) => {
  let text;
  try { text = normalizeRedirects(writeCheckText(command)); } catch { return []; }
  const out = [];
  for (const segment of text.split(SCAN_SEGMENTS)) {
    const words = withoutRedirects(segment.trim().split(/\s+/).filter(Boolean).flatMap((w) => {
      const m = /^(-[A-Za-z]+)(\d*(?:<<<|<<|<>|<|>>|>).*)$/.exec(w);
      return m ? [m[1], m[2]] : [w];
    }));
    const plain = words.map(restoreQuoted);
    const info = programWordInfo(plain);
    if (info.name !== 'sed' || info.index < 0) continue;
    out.push(...sedExpressionCommands(plain.slice(info.index + 1)));
  }
  return out;
};
// The body and end of a backtick substitution starting at its opening backtick; the body has Bash's one-level unescaping of \\, \` and \$.
function backtickSpan(source, start) {
  let end = start + 1;
  while (end < source.length) {
    if (source[end] === '\\') { end += 2; continue; }
    if (source[end] === '`') break;
    end++;
  }
  const closed = end < source.length;
  return { body: source.slice(start + 1, closed ? end : source.length).replace(/\\([\\`$])/g, '$1'), end: closed ? end : source.length };
}
// The body and end of a $( ) substitution at `dollar`, with backslash-newline removed before the opening parenthesis; null when the dollar starts no substitution.
function commandSubSpan(source, dollar) {
  let open = dollar + 1;
  while (source[open] === '\\' && source[open + 1] === '\n') open += 2;
  if (source[open] !== '(') return null;
  const close = commandSubEnd(source, open);
  return { body: source.slice(open + 1, close < source.length ? close : source.length), end: close };
}
// A heredoc or a here-string written for a shell is a script: `bash <<'EOF' ... EOF` and `bash <<<'echo hi'` run the text as stdin, so the text is scanned as a
// command of its own. The heredocs are found with the reader of the text scanner; the statement before the operator is read to its program word (wrappers and redirects
// skipped) to know whether a shell receives the text (cat <<EOF prints it, no script). Command substitutions and backticks run inside double quotes and inside the
// body of an unquoted heredoc, whatever command receives the text, so their command lists and fed sources are scanned recursively.
function shellHeredocBodies(command, depth = 0) {
  if (depth > 8) throw new Error('command substitution nesting limit reached');
  const source = String(command);
  const bodies = [];
  const collect = (text) => { if (text) for (const body of shellHeredocBodies(text, depth + 1)) bodies.push(body); };
  // The substitutions of an expandable span: a double-quoted word (`quote` is `"`) or the body of an unquoted here-document (no quote). Returns the index of the closing quote, or the end.
  const scanExpansion = (text, start, quote) => {
    for (let p = start; p < text.length; p++) {
      const c = text[p];
      if (c === '\\') { p++; continue; }
      if (c === '`') { const span = backtickSpan(text, p); collect(span.body); p = span.end; continue; }
      if (c === '$') {
        let open = p + 1;
        while (text[open] === '\\' && text[open + 1] === '\n') open += 2;
        if (text[open] === '(' && text[open + 1] === '(') {
          const end = arithmeticEnd(text, open);
          scanExpansion(text.slice(open + 2, end < text.length ? end - 1 : text.length), 0, null);
          p = end < text.length ? end : text.length;
          continue;
        }
        const span = commandSubSpan(text, p); if (span) { collect(span.body); p = span.end; continue; }
      }
      if (quote && c === quote) return p;
    }
    return text.length;
  };
  // The inner list of a group that ends the statement: its redirection feeds every command of the group (`{ bash; } <<'EOF'`).
  const lastGroupInner = (text) => {
    let depth = 0;
    let start = -1;
    let quote = null;
    for (let k = 0; k < text.length; k++) {
      const c = text[k];
      if (quote) {
        if (quote === '"' && c === '\\') { k++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '\\') { k++; continue; }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '$' && text[k + 1] === '(') { const close = commandSubEnd(text, k + 1); if (close >= text.length) return null; k = close; continue; }
      if ((c === '<' || c === '>') && text[k + 1] === '(') { const close = commandSubEnd(text, k + 1); if (close >= text.length) return null; k = close; continue; }
      if (c === '{' || c === '(') { if (depth === 0) start = k; depth++; continue; }
      if (c === '}' || c === ')') {
        if (depth === 0) continue;
        depth--;
        if (depth === 0 && !text.slice(k + 1).trim()) return text.slice(start + 1, k);
      }
    }
    return null;
  };
  // A shell without -c reads its script from standard input; source and its . alias do too when their file is standard input (`source /dev/stdin <<EOF`).
  const readsStdinScript = (words) => {
    const info = programWordInfo(words);
    if (SHELLS.has(info.name)) return !shellHasCommandOption(words);
    if (info.name !== 'source' && info.name !== '.') return false;
    return words.slice(info.index + 1).some((w) => w === '/dev/stdin' || w === '/dev/fd/0' || w === '/proc/self/fd/0');
  };
  const withoutContinuations = (text) => String(text).replace(/\\\r?\n/g, '');
  // A receiver is read through the same quote masking as the command scan, so whitespace inside an assignment or quoted word does not split it.
  const protectedReceiver = (text) => {
    try { return writeCheckText(withoutContinuations(text)); } catch { return withoutContinuations(text); }
  };
  const receiverWords = (segment) => withoutRedirects(segment.trim().split(/[\s(){}]+/).filter(Boolean)).map(restoreQuoted);
  const commandsReadScript = (inner) => {
    for (const segment of protectedReceiver(inner).split(/[\n;&|{}()]+/)) {
      if (readsStdinScript(receiverWords(segment))) return true;
    }
    return false;
  };
  const stripTrailingRedirects = (text) => {
    let trimmed = text.trim();
    for (;;) {
      const match = /(?:^|\s)\d*(?:<<<|<<|<>|<|>>|>|>&|<&|&>>|&>)\s*(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;&|<>()]+)?$/.exec(trimmed);
      if (!match) return trimmed;
      trimmed = trimmed.slice(0, match.index).trimEnd();
    }
  };
  const readsScript = (list) => {
    const text = withoutContinuations(list);
    const trimmed = text.trim();
    const receiver = stripTrailingRedirects(trimmed);
    if (/[})]$/.test(receiver)) {
      const inner = lastGroupInner(receiver);
      if (inner !== null) return { words: [inner.trim() || 'true'], shell: commandsReadScript(inner) };
    }
    if (/(?:^|\s)(?:fi|done|esac)$/.test(receiver)) return { words: [receiver], shell: commandsReadScript(receiver) };
    const words = receiverWords(protectedReceiver(trimmed).split(/[\n;&|]/).pop());
    return { words, shell: readsStdinScript(words) };
  };
  // the receiver is the command of the statement, before the operator or, when the redirect leads the statement (<<'EOF' bash), behind its delimiter word
  const receives = (before, after) => {
    const head = readsScript(before);
    return programWord(head.words) ? head.shell : readsScript(after).shell;
  };
  const precededByEscape = (text, index) => {
    let backslashes = 0;
    for (let k = index - 1; k >= 0 && text[k] === '\\'; k--) backslashes++;
    return backslashes % 2 === 1;
  };
  let lineStart = 0;
  let heredocs = []; // the heredocs opened on the current line: their bodies follow the newline, in that order
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (ch === "'") { // a single-quoted span is data: no operator, comment or substitution starts inside it
      for (i++; i < source.length && source[i] !== "'"; i++);
      continue;
    }
    if (ch === '"') { // a double-quoted span hides the operators and comments, but its $( ) and ` ` run
      i = scanExpansion(source, i + 1, '"');
      continue;
    }
    if (ch === '#' && (i === lineStart || (/[ \t;&|()]/.test(source[i - 1]) && !precededByEscape(source, i - 1)))) { // a comment runs to the end of the line; an escaped blank is part of the word, not a boundary (`echo \\ #`)
      const nl = source.indexOf('\n', i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === '\n') {
      let bodyStart = i + 1;
      let lineEnd = i;
      for (const open of heredocs) {
        const scan = scanHeredoc(source, bodyStart, open.heredoc);
        const body = source.slice(bodyStart, scan.found ? scan.bodyEnd : source.length); // Bash warns on a missing delimiter but still executes the lines it read as the body
        if (open.shell) bodies.push(body);
        if (open.heredoc.expand) scanExpansion(body, 0); // $( ) and ` ` in an unquoted here-document run even when the text goes to cat
        if (!scan.found) { lineEnd = source.length; break; }
        bodyStart = scan.nextStart;
        lineEnd = scan.lineEnd;
      }
      heredocs = [];
      lineStart = lineEnd + 1;
      i = lineEnd;
      continue;
    }
    if (ch === '`') { const span = backtickSpan(source, i); collect(span.body); i = span.end; continue; }
    if (ch === '$') {
      let open = i + 1;
      while (source[open] === '\\' && source[open + 1] === '\n') open += 2;
      if (source[open] === '(' && source[open + 1] === '(') {
        const end = arithmeticEnd(source, open);
        scanExpansion(source.slice(open + 2, end < source.length ? end - 1 : source.length), 0, null);
        i = end < source.length ? end : source.length;
        continue;
      }
      const span = commandSubSpan(source, i); if (span) { collect(span.body); i = span.end; continue; }
    }
    if (ch === '(' && source[i + 1] === '(') { // an arithmetic command: its << and >> are shifts, not heredocs
      const end = arithmeticEnd(source, i);
      scanExpansion(source.slice(i + 2, end < source.length ? end - 1 : source.length), 0, null);
      i = end < source.length ? end : source.length;
      continue;
    }
    if ((ch === '<' || ch === '>') && source[i + 1] === '(') { // a process substitution runs its command list
      const close = commandSubEnd(source, i + 1);
      collect(source.slice(i + 2, close < source.length ? close : source.length));
      i = close;
      continue;
    }
    if (ch !== '<' || source[i + 1] !== '<') continue;
    if (source[i + 2] === '<') { // a here-string is literal text: its word (quoted or bare) is the script the shell reads
      let j = i + 3;
      while (source[j] === ' ' || source[j] === '\t') j++;
      const operandStart = j;
      // the operand is the concatenation of its quoted spans and bare characters (<<<'a''b' is the word ab)
      let word = '';
      for (let k = j; k < source.length; k++) {
        const c = source[k];
        if (c === '$') {
          let n = k + 1;
          while (source[n] === '\\' && source[n + 1] === '\n') n += 2;
          if (source[n] === "'") {
            let m = n + 1;
            while (m < source.length) { if (source[m] === '\\') { m += 2; continue; } if (source[m] === "'") break; m++; }
            word += decodeAnsiCUtf8(source.slice(n + 1, m < source.length ? m : source.length));
            k = m < source.length ? m : source.length;
            j = m < source.length ? m + 1 : source.length;
            continue;
          }
          if (source[n] === '"') { k = n - 1; continue; } // $"" is a double-quoted word: parse the quote on the next turn
        }
        if (c === "'") { k++; while (k < source.length && source[k] !== "'") { word += source[k]; k++; } j = Math.min(k + 1, source.length); continue; }
        if (c === '"') {
          k++;
          while (k < source.length && source[k] !== '"') {
            if (source[k] === '\\' && k + 1 < source.length) {
              const next = source[k + 1];
              if (next === '\n') { k += 2; continue; }
              word += '$`"\\'.includes(next) ? next : `\\${next}`; // in double quotes a backslash escapes only $ ` " \ (and the newline), so `echo \#` keeps its backslash
              k += 2;
              continue;
            }
            word += source[k];
            k++;
          }
          j = Math.min(k + 1, source.length);
          continue;
        }
        if (c === '\\' && k + 1 < source.length) { word += source[k + 1]; k++; j = k + 1; continue; }
        if (/[ \t\n;&|<>()]/.test(c)) { j = k; break; }
        word += c;
        j = k + 1;
      }
      if (word && receives(source.slice(lineStart, i), source.slice(j))) bodies.push(word);
      collect(source.slice(operandStart, j)); // substitutions in the word run before the here-string reaches its receiver
      i = j - 1;
      continue;
    }
    const wordInfo = readHeredocWord(source, i + 2);
    if (!wordInfo.present) continue;
    const newline = source.indexOf('\n', wordInfo.end);
    heredocs.push({
      heredoc: { delim: wordInfo.delim, stripTabs: wordInfo.stripTabs, expand: !wordInfo.quoted },
      shell: receives(source.slice(lineStart, i), source.slice(wordInfo.end, newline < 0 ? source.length : newline)),
    });
    i = wordInfo.end - 1;
  }
  return bodies;
}

// Protected supervision configuration of the worker: host settings (<config dir>/settings*.json), hooks (<config dir>/hooks/), plugins
// (<config dir>/plugins, includes the OMC plugin directory) and the OMC jev state. A process stopped by the guard could switch the supervision off
// with a write; reading these files is not blocked (except the credential files above). Expands ~, $HOME and ${HOME}; `home` can be given (tests).
const WRITE_COMMANDS = new Set(['tee', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'truncate', 'install', 'dd', 'rsync', 'ln', 'chmod', 'chown', 'chattr', 'patch', 'shred', 'unlink']);
// The real location of a path: every existing component is resolved through its symlinks, `..` is applied to the real location, and a missing component stays as written.
// A link is followed also when its target does not exist yet (a dangling link): a new file through it is judged where it lands. Only ENOENT and ENOTDIR from lstat
// mean a missing component; another error, or more than MAX_LINK_HOPS links, throws (the callers deny). The path is not normalized with join or resolve first:
// that would collapse `..` before the link is followed.
const MAX_LINK_HOPS = 40;
// `deps` is for tests only: the path module (a Windows probe on another platform), lstat, readlink and the working directory.
function canonicalPath(path, { pathApi = nodePath, lstat = lstatSync, readlink = readlinkSync, cwd = process.cwd } = {}) {
  const separators = pathApi.sep === '\\' ? /[\\/]+/ : /\/+/; // a backslash is an ordinary character of a name on POSIX
  const currentDir = cwd();
  const qualify = (p) => {
    if (pathApi.sep !== '\\' || !pathApi.isAbsolute(p)) return p;
    const root = pathApi.parse(p).root;
    if (/^[A-Za-z]:/.test(root) || root.startsWith('\\\\') || root.startsWith('//')) return p;
    const cwdRoot = pathApi.parse(currentDir).root; // a root-relative path resolves against the complete current root (drive or UNC share)
    return cwdRoot ? `${cwdRoot}${p}` : p;
  };
  const absolute = pathApi.isAbsolute(path) ? qualify(path) : `${currentDir}/${path}`;
  let current = pathApi.parse(absolute).root; // the platform root is kept: `/`, or `C:\` on Windows
  const pending = absolute.slice(current.length).split(separators).filter(Boolean);
  let hops = 0;
  while (pending.length) {
    const part = pending.shift();
    if (part === '.') continue;
    if (part === '..') { current = pathApi.dirname(current); continue; }
    const next = pathApi.join(current, part);
    let stat;
    try { stat = lstat(next); } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      current = next; // a missing component: kept as written
      continue;
    }
    if (!stat.isSymbolicLink()) { current = next; continue; }
    if (++hops > MAX_LINK_HOPS) throw new Error(`too many symbolic links in ${path}`);
    const link = qualify(readlink(next));
    if (pathApi.isAbsolute(link)) current = pathApi.parse(link).root; // a relative target is resolved from the directory of the link, which is `current`
    pending.unshift(...(pathApi.isAbsolute(link) ? link.slice(current.length) : link).split(separators).filter(Boolean));
  }
  return current;
}
// The two forms of a path that the rules compare: the lexical one (~ and $HOME expanded, `..` collapsed as written) and the real one (links followed).
// A protected file or directory that is itself a link (a dotfiles layout) is matched by its own name in the lexical form and by its target in the real form.
// On Windows the rules below split and prefix paths on "/"; a backslash is a separator there and an ordinary character elsewhere.
// On Windows a backslash also ends the ~ of a path (~\.omc), so the home form is expanded there too.
const tildeOf = () => (process.platform === 'win32' ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/);
// Windows and macOS volumes are case-insensitive by default: there every comparison of components and boundaries (writesGit, hasForbidden, isSettingsName, writesSupervision, underDirectory) is done in lower case; Linux keeps the spelling.
const posix = (p) => {
  const s = process.platform === 'win32' ? String(p).replace(/\\/g, '/') : p;
  return process.platform === 'win32' || process.platform === 'darwin' ? String(s).toLowerCase() : s;
};
const formsOf = (path) => [posix(resolve(path)), posix(canonicalPath(path))];
// The slash spelling of a Windows path (letters keep their case); other platforms keep the path as it is.
const slashed = (p) => (process.platform === 'win32' ? String(p).replace(/\\/g, '/') : p);
// The two forms of a path as written, without case folding: the patterns built from them match the command text.
const spellingsOf = (path) => [slashed(resolve(path)), slashed(canonicalPath(path))];
const pathForms = (path, home) => formsOf(String(path).replace(tildeOf(), home).replace(/\$\{?HOME\}?/g, home));
const isSettingsName = (name) => name.startsWith('settings') && name.endsWith('.json');
// A settings file of a config directory that is itself a link (a dotfiles layout): the real file it points to is protected too, whatever its directory.
// A missing config directory has no settings files; any other read error throws (the caller denies).
function linkedSettingsTargets(configDirs) {
  return configDirs.flatMap((dir) => {
    let names;
    try { names = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []; throw error; }
    return names.filter(isSettingsName).filter((name) => lstatSync(join(dir, name)).isSymbolicLink()).map((name) => posix(canonicalPath(join(dir, name))));
  });
}
function writesSupervision(path, home = homedir()) {
  try {
    const forms = pathForms(path, home);
    const configDirs = protectedConfigDirs(process.env, home).map((dir) => resolve(dir));
    const dirs = configDirs.flatMap(formsOf);
    if (forms.some((p) => isSettingsName(basename(p)) && dirs.includes(dirname(p)))) return true;
    const linkedTargets = linkedSettingsTargets(configDirs);
    if (forms.some((p) => linkedTargets.includes(p))) return true;
    const protectedDirs = [...configDirs.flatMap((dir) => [join(dir, 'hooks'), join(dir, 'plugins')]), join(homedir(), '.omc', 'state', 'jev')].flatMap(formsOf);
    return forms.some((p) => protectedDirs.some((dir) => p === dir || p.startsWith(`${dir}/`)));
  } catch { return true; } // an unparsable path or a link that cannot be followed: denial (fail-closed)
}
// A write to a .git component through Bash (echo >> .git/hooks/pre-commit, cp into .git/config, echo > .git/info/exclude): the blocks of .git/.claude/.omc
// in the file-tool rule cover only file tools, and a hook written by the worker would run at the lead's next commit. A `.git` component in the path (after
// expanding ~ and $HOME) is a denial; the file names .gitignore and .gitattributes (allowed in work) pass.
function writesGit(path, home = homedir()) {
  try { return pathForms(path, home).some((p) => p.split('/').includes('.git')); } catch { return true; } // an unparsable path or a link that cannot be followed: denial (fail-closed)
}
// Directories added by the guard configuration (extraProtectedPaths) are protected like the supervision configuration.
function inExtraPaths(path, config, home = homedir()) {
  if (!config.extraPaths.length) return false;
  try {
    const forms = pathForms(path, home);
    const dirs = config.extraPaths.flatMap((dir) => formsOf(String(dir).replace(tildeOf(), home)));
    return forms.some((p) => dirs.some((d) => p === d || p.startsWith(`${d}/`)));
  } catch { return true; } // an unparsable path or a link that cannot be followed: denial (fail-closed)
}
// The path operands of sed: the -f script file and the target files; the -e expression and the script text (the first non-option when no -e/-f
// is given) are not filesystem paths, so a long substitution script is not passed to the fail-closed path resolver.
const SED_LONG_OPTIONS = ['binary', 'debug', 'expression', 'file', 'follow-symlinks', 'help', 'in-place', 'line-length', 'null-data', 'posix', 'quiet', 'regexp-extended', 'sandbox', 'separate', 'silent', 'unbuffered', 'version', 'zero-terminated'];
// Write destinations inside a sed script: `w FILE` / `W FILE` commands and the `w FILE` / `W FILE` substitution flag.
function sedExpressionParts(script) {
  const text = String(script);
  const targets = [];
  const commands = [];
  let i = 0;
  const space = (c) => c === ' ' || c === '\t';
  const skipSpaces = () => { while (i < text.length && space(text[i])) i++; };
  const readFilename = () => {
    skipSpaces();
    const start = i;
    while (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== ';') i++;
    const name = text.slice(start, i).trim();
    if (name) targets.push(name);
  };
  const skipToDelimiter = (delim, bracket = false) => {
    let inBracket = false;
    let bracketClass = null;
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') { i += 2; continue; }
      if (!inBracket && c === delim) { i++; return true; } // the active delimiter wins before a bracket-expression opener
      if (bracket) {
        if (!inBracket && c === '[') {
          inBracket = true;
          i++;
          if (text[i] === '^') i++;
          if (text[i] === ']') i++; // a leading ] is literal in a bracket expression
          continue;
        }
        if (inBracket) {
          if (!bracketClass && c === '[' && (text[i + 1] === ':' || text[i + 1] === '=' || text[i + 1] === '.')) { bracketClass = text[i + 1]; i += 2; continue; }
          if (bracketClass) {
            if (c === bracketClass && text[i + 1] === ']') { bracketClass = null; i += 2; continue; }
            i++;
            continue;
          }
          if (c === ']') { inBracket = false; i++; continue; }
          i++;
          continue;
        }
      }
      i++;
    }
    return false;
  };
  const skipAddress = () => {
    const c = text[i];
    if (c === '/') { i++; return skipToDelimiter('/', true); }
    if (c === '\\') { const delim = text[i + 1]; if (!delim) return false; i += 2; return skipToDelimiter(delim, true); }
    if (c === '$' || /[0-9]/.test(c)) {
      while (i < text.length && (text[i] === '$' || /[0-9]/.test(text[i]))) i++;
      if (text[i] === '~') { i++; while (i < text.length && /[0-9]/.test(text[i])) i++; }
      return true;
    }
    return false;
  };
  while (i < text.length) {
    while (i < text.length && (space(text[i]) || text[i] === ';' || text[i] === '\n' || text[i] === '\r')) i++;
    if (i >= text.length) break;
    skipSpaces();
    if (skipAddress()) {
      skipSpaces();
      if (text[i] === ',') { i++; skipSpaces(); skipAddress(); skipSpaces(); }
    }
    if (text[i] === '!') { i++; skipSpaces(); }
    if (i >= text.length) break;
    const cmd = text[i];
    if (cmd === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (cmd === 'w' || cmd === 'W') { i++; readFilename(); continue; }
    if (cmd === 's') {
      const delim = text[i + 1];
      if (!delim || delim === '\\' || delim === '\n' || delim === '\r') { i++; continue; }
      i += 2;
      if (!skipToDelimiter(delim, true)) break;
      const replacementStart = i;
      if (!skipToDelimiter(delim)) break;
      const replacement = text.slice(replacementStart, i - 1);
      const flagsStart = i;
      while (i < text.length && !space(text[i]) && text[i] !== ';' && text[i] !== '\n' && text[i] !== '\r' && text[i] !== 'w' && text[i] !== 'W') i++;
      const flags = text.slice(flagsStart, i);
      if (flags.includes('e') && replacement.trim()) commands.push(replacement.trim()); // GNU sed s///e runs the pattern space, here the literal replacement text
      if (text[i] === 'w' || text[i] === 'W') { i++; readFilename(); } // the filename extends to the end of the command, including spaces
      continue;
    }
    if (cmd === 'y') {
      const delim = text[i + 1];
      if (!delim || delim === '\\' || delim === '\n' || delim === '\r') { i++; continue; }
      i += 2;
      if (!skipToDelimiter(delim) || !skipToDelimiter(delim)) break;
      continue;
    }
    if (cmd === 'a' || cmd === 'i' || cmd === 'c') { i++; while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++; continue; }
    if (cmd === 'e') { // GNU sed runs the rest of the line as a shell command
      i++;
      const start = i;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      const command = text.slice(start, i).trim();
      if (command) commands.push(command);
      continue;
    }
    if (cmd === 'r' || cmd === 'R') { i++; readFilename(); continue; }
    if (cmd === 'b' || cmd === 't' || cmd === 'T' || cmd === ':') { i++; while (i < text.length && text[i] !== ';' && text[i] !== '\n' && text[i] !== '\r') i++; continue; }
    i++;
  }
  return { targets, commands };
}
const sedExpressionWriteTargets = (script) => sedExpressionParts(script).targets;
function sedParsedArgs(args) {
  const positionals = [];
  const filePaths = [];
  const scripts = [];
  let hasScriptOption = false;
  let afterOptions = false;
  let inPlaceSuffix = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterOptions && arg === '--') { afterOptions = true; continue; }
    if (!afterOptions && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const raw = arg.slice(2, eq < 0 ? undefined : eq);
      const matches = SED_LONG_OPTIONS.filter((option) => option.startsWith(raw));
      const option = raw && matches.length === 1 ? matches[0] : raw; // GNU getopt_long accepts a unique abbreviation
      if (option === 'expression') { hasScriptOption = true; if (eq >= 0) scripts.push(arg.slice(eq + 1)); else if (i + 1 < args.length) scripts.push(args[++i]); continue; }
      if (option === 'file') { hasScriptOption = true; if (eq >= 0) filePaths.push(arg.slice(eq + 1)); else if (i + 1 < args.length) filePaths.push(args[++i]); continue; }
      if (option === 'in-place') { inPlaceSuffix = eq >= 0 ? arg.slice(eq + 1) : ''; continue; }
      if (option === 'line-length' && eq < 0 && i + 1 < args.length) i++;
      continue;
    }
    if (!afterOptions && arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'e') { hasScriptOption = true; if (j + 1 < arg.length) scripts.push(arg.slice(j + 1)); else if (i + 1 < args.length) scripts.push(args[++i]); break; }
        if (ch === 'f') { hasScriptOption = true; if (j + 1 < arg.length) filePaths.push(arg.slice(j + 1)); else if (i + 1 < args.length) filePaths.push(args[++i]); break; }
        if (ch === 'l') { if (j + 1 === arg.length && i + 1 < args.length) i++; break; }
        if (ch === 'i') { inPlaceSuffix = arg.slice(j + 1); break; } // an optional suffix attached to -i is not an option
      }
      continue;
    }
    positionals.push(arg);
  }
  // With any -e/-f option the positional operands are files (GNU sed permutes options); otherwise the first positional is the script.
  const targets = hasScriptOption ? positionals : positionals.slice(1);
  if (!hasScriptOption && positionals.length) scripts.push(positionals[0]);
  const scriptTargets = scripts.flatMap(sedExpressionWriteTargets);
  const backupTargets = inPlaceSuffix ? targets.map((target) => (inPlaceSuffix.includes('*') ? inPlaceSuffix.split('*').join(target) : `${target}${inPlaceSuffix}`)) : [];
  return { scripts, paths: [...filePaths, ...targets, ...scriptTargets, ...backupTargets] };
}
const sedPathOperands = (args) => sedParsedArgs(args).paths;
const sedExpressionCommands = (args) => sedParsedArgs(args).scripts.flatMap((script) => sedExpressionParts(script).commands);
// Convert a Bash command to the text the heuristic scans: quoted whitespace stays in its word, empty quoted spans disappear
// unless they are the whole word, escaped whitespace stays in its word, and unquoted redirect operators are separated from words.
function doubleQuotedText(content, depth) {
  if (depth >= 8) throw new Error('command substitution nesting limit reached');
  let out = '';
  for (let k = 0; k < content.length; k++) {
    const c = content[k];
    if (c === '\\') {
      const next = content[k + 1];
      if (next === undefined) { out += protectQuoted('\\'); continue; }
      if (next === '\n') { k++; continue; }
      if ('$`"\\'.includes(next)) { out += protectQuoted(next); k++; continue; }
      out += protectQuoted('\\') + protectQuoted(next); // a backslash before an ordinary character stays literal inside double quotes
      k++;
      continue;
    }
    if (c === '$') {
      // the dollar and the parenthesis of a substitution may be separated by line continuations, which Bash removes ($\<newline>( runs the substitution)
      let open = k + 1;
      while (content[open] === '\\' && content[open + 1] === '\n') open += 2;
      if (content[open] === '(' && content[open + 1] === '(') {
        const end = arithmeticEnd(content, open);
        const inner = content.slice(open + 2, end < content.length ? end - 1 : content.length);
        out += doubleQuotedText(inner, depth + 1);
        k = end < content.length ? end : content.length - 1;
        continue;
      }
      if (content[open] === '(') {
        const j = commandSubEnd(content, open);
        const body = content.slice(open + 1, j < content.length ? j : content.length);
        out += ` ; ${writeCheckText(body, depth + 1)} ; `;
        k = j < content.length ? j : content.length - 1;
        continue;
      }
    }
    if (c === '`') {
      let j = k + 1;
      for (; j < content.length; j++) { if (content[j] === '\\') { j++; continue; } if (content[j] === '`') break; }
      // Bash removes one backslash before a backslash, a dollar or a backtick of the body before it runs it (\` inside backticks starts a nested substitution)
      const body = content.slice(k + 1, j < content.length ? j : content.length).replace(/\\([\\`$])/g, '$1');
      out += ` ; ${writeCheckText(body, depth + 1)} ; `;
      k = j < content.length ? j : content.length - 1;
      continue;
    }
    out += protectQuoted(c);
  }
  return out;
}
function writeCheckText(command, depth = 0) {
  const source = String(command);
  let out = '';
  let inWord = false;
  const heredocs = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\n') {
      out += '\n';
      let bodyStart = i + 1;
      while (heredocs.length) {
        const h = heredocs.shift();
        const scan = scanHeredoc(source, bodyStart, h);
        if (scan.found) {
          const body = source.slice(bodyStart, scan.bodyEnd);
          out += h.expand ? doubleQuotedText(body, depth) : protectQuoted(body);
          out += '\n';
          i = scan.lineEnd;
          bodyStart = scan.nextStart;
        } else {
          const body = source.slice(bodyStart);
          out += h.expand ? doubleQuotedText(body, depth) : protectQuoted(body);
          i = source.length;
          break;
        }
      }
      inWord = false;
      continue;
    }
    if (!inWord && ch === '#') {
      const q = source.indexOf('\n', i);
      const end = q < 0 ? source.length : q;
      out += protectQuoted(source.slice(i, end));
      i = end - 1;
      continue;
    }
    if (ch === '(' && source[i + 1] === '(') { // arithmetic command: << and >> are shifts
      const end = arithmeticEnd(source, i);
      const inner = source.slice(i + 2, end < source.length ? end - 1 : source.length);
      out += ` ${doubleQuotedText(inner, depth)} `;
      i = end < source.length ? end : source.length - 1;
      inWord = false;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<' && source[i + 2] === '<') {
      let j = i + 3;
      while (j < source.length && source[j] === '<') j++;
      out += ` ${protectQuoted(source.slice(i, j))} `;
      i = j - 1;
      inWord = false;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<') {
      const wordInfo = readHeredocWord(source, i + 2);
      if (wordInfo.present) heredocs.push({ delim: wordInfo.delim, stripTabs: wordInfo.stripTabs, expand: !wordInfo.quoted });
      out += ` ${protectQuoted(source.slice(i, wordInfo.end))} `;
      i = wordInfo.end - 1;
      inWord = false;
      continue;
    }
    if (ch === '$') {
      let quoteAt = i + 1;
      while (source[quoteAt] === '\\' && source[quoteAt + 1] === '\n') quoteAt += 2; // Bash removes a continuation between $ and its quote
      if (source[quoteAt] === "'") {
        let end = quoteAt + 1;
        while (end < source.length) {
          if (source[end] === '\\') { end += 2; continue; }
          if (source[end] === "'") break;
          end++;
        }
        if (end >= source.length) { out += escapeMarkers(ch); inWord = true; continue; }
        const value = decodeAnsiCBody(source.slice(quoteAt + 1, end)).replace(/\u0000[\s\S]*$/, ''); // Bash ends the word at the first decoded NUL ($'-n\0e' passes -n), so the flags a program reads are the text before it
        out += value.length === 0 ? (standaloneEmptyQuote(i, end + 1, source) ? EMPTY_QUOTE : '') : protectQuoted(value);
        i = end;
        inWord = true;
        continue;
      }
      if (source[quoteAt] === '"') { // locale quoting ($"bash") is a double-quoted word: the $ is not part of the program name
        const end = doubleQuoteEnd(source, quoteAt);
        if (end >= source.length) { out += escapeMarkers(ch); inWord = true; continue; }
        const content = source.slice(quoteAt + 1, end);
        out += content.length === 0 ? (standaloneEmptyQuote(i, end + 1, source) ? EMPTY_QUOTE : '') : doubleQuotedText(content, depth);
        i = end;
        inWord = true;
        continue;
      }
    }
    if (ch === '`') {
      let end = i + 1;
      for (; end < source.length; end++) { if (source[end] === '\\') { end++; continue; } if (source[end] === '`') break; }
      if (end >= source.length) { out += escapeMarkers(ch); inWord = true; continue; }
      // unquoted backticks run what they name, after Bash removes one backslash before a backslash, a dollar or a backtick (\` starts a nested substitution)
      const body = source.slice(i + 1, end).replace(/\\([\\`$])/g, '$1');
      out += ` ; ${writeCheckText(body, depth + 1)} ; `;
      i = end;
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let end = i + 1;
      if (ch === '"') end = doubleQuoteEnd(source, i);
      else while (end < source.length && source[end] !== "'") end++;
      if (end >= source.length) { out += escapeMarkers(ch); inWord = true; continue; }
      const content = source.slice(i + 1, end);
      out += content.length === 0 ? (standaloneEmptyQuote(i, end + 1, source) ? EMPTY_QUOTE : '') : ch === '"' ? doubleQuotedText(content, depth) : protectQuoted(content);
      i = end;
      inWord = true;
      continue;
    }
    if (ch === '\\' && i + 1 < source.length) {
      const next = source[i + 1];
      if (next !== '\n') { out += protectQuoted(next); inWord = true; } // a line continuation disappears
      i++;
      continue;
    }
    if (ch === '>') {
      let end = i + 1;
      while (end < source.length && source[end] === '>') end++;
      out += ` ${source.slice(i, end)} `;
      i = end - 1;
      inWord = false;
      continue;
    }
    if (ch === '<' && source[i + 1] !== '(') { // input redirects are separated from words too (`bash</dev/null -c script`), but process substitution `<(` stays one token
      let end = i + 1;
      if (source[end] === '&' || source[end] === '>') end++;
      out += ` ${source.slice(i, end)} `;
      i = end - 1;
      inWord = false;
      continue;
    }
    out += escapeMarkers(ch);
    if (ch === ' ' || ch === '\t') inWord = false;
    else if (/[;&|()<>]/.test(ch)) inWord = false;
    else inWord = true;
  }
  return out;
}
const RSYNC_PATH_OPTIONS = new Set(['--backup-dir', '--compare-dest', '--copy-dest', '--early-input', '--exclude-from', '--files-from', '--include-from', '--link-dest', '--log-file', '--only-write-batch', '--partial-dir', '--password-file', '--read-batch', '--rsync-path', '--temp-dir', '--write-batch']);
const RSYNC_DATA_OPTIONS = new Set(['--exclude', '--include', '--filter', '--out-format', '--log-file-format', '--log-format', '--chmod', '--usermap', '--groupmap', '--chown', '--suffix', '--rsh', '--max-size', '--min-size', '--bwlimit', '--timeout', '--contimeout', '--compress-level', '--compress-choice', '--skip-compress', '--block-size', '--port', '--sockopts', '--max-delete', '--modify-window', '--checksum-choice', '--checksum-seed', '--iconv', '--info', '--debug', '--stderr', '--protocol', '--address', '--outbuf', '--copy-as', '--stop-after', '--stop-at', '--time-limit', '--max-alloc']);
const RSYNC_SHORT_PATH_OPTIONS = new Set(['T']);
const RSYNC_SHORT_DATA_OPTIONS = new Set(['@', 'B', 'e', 'f']);
function rsyncForwardedOperands(value, depth) {
  if (!value || depth >= 4) return [];
  const text = String(value);
  if (text.startsWith('--') && text.includes('=')) return rsyncPathOperands([text], depth + 1);
  return rsyncPathOperands(text.trim().split(/[ \t]+/).filter(Boolean), depth + 1);
}
function rsyncPathOperands(args, depth = 0) {
  const operands = [];
  let afterOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterOptions && arg === '--') { afterOptions = true; continue; }
    if (!afterOptions && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const option = arg.slice(0, eq < 0 ? undefined : eq);
      if (option === '--remote-option') {
        const value = eq >= 0 ? arg.slice(eq + 1) : i + 1 < args.length ? args[++i] : '';
        operands.push(...rsyncForwardedOperands(value, depth));
        continue;
      }
      if (RSYNC_PATH_OPTIONS.has(option)) {
        if (eq >= 0) operands.push(arg.slice(eq + 1));
        else if (i + 1 < args.length) operands.push(args[++i]);
        continue;
      }
      if (RSYNC_DATA_OPTIONS.has(option)) { if (eq < 0 && i + 1 < args.length) i++; continue; }
      if (eq >= 0) operands.push(arg.slice(eq + 1)); // an unknown option value is still checked as a possible path
      continue;
    }
    if (!afterOptions && arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'M') {
          const value = j + 1 < arg.length ? arg.slice(j + 1) : i + 1 < args.length ? args[++i] : '';
          operands.push(...rsyncForwardedOperands(value, depth));
          break;
        }
        if (RSYNC_SHORT_PATH_OPTIONS.has(ch)) {
          if (j + 1 < arg.length) operands.push(arg.slice(j + 1));
          else if (i + 1 < args.length) operands.push(args[++i]);
          break;
        }
        if (RSYNC_SHORT_DATA_OPTIONS.has(ch)) { if (j + 1 === arg.length && i + 1 < args.length) i++; break; }
      }
      continue;
    }
    operands.push(arg);
  }
  return operands;
}
// rsync -e/--rsh names a local command that rsync runs as the remote shell (GIT_WRAPPERS has no table for it).
function rsyncRemoteShellOperands(args) {
  const out = [];
  let afterOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterOptions && arg === '--') { afterOptions = true; continue; }
    if (!afterOptions && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const option = arg.slice(0, eq < 0 ? undefined : eq);
      if (option === '--rsh') {
        if (eq >= 0) out.push(arg.slice(eq + 1));
        else if (i + 1 < args.length) out.push(args[++i]);
        continue;
      }
      if (RSYNC_PATH_OPTIONS.has(option) || RSYNC_DATA_OPTIONS.has(option)) {
        if (eq < 0 && i + 1 < args.length) i++;
      }
      continue;
    }
    if (!afterOptions && arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'e') {
          const attached = arg.slice(j + 1);
          if (attached) out.push(attached);
          else if (i + 1 < args.length) out.push(args[++i]);
          break;
        }
        if (RSYNC_SHORT_PATH_OPTIONS.has(ch) || RSYNC_SHORT_DATA_OPTIONS.has(ch)) {
          if (j + 1 === arg.length && i + 1 < args.length) i++;
          break;
        }
      }
    }
  }
  return out;
}
function writeCommandPathOperands(name, args) {
  if (name === 'sed') return sedPathOperands(args);
  if (name === 'rsync') return rsyncPathOperands(args);
  if (name === 'dd') return [...args, ...args.filter((x) => /^of=/.test(x)).map((x) => x.slice(3))]; // dd names its destination of=FILE, so the word alone carries no path
  return args;
}
// A Bash command that writes to the supervision or to a .git component: a write command (or sed -i) with a protected path among the arguments, or a redirect (>, >>) with a protected target.
// A heuristic like the parser above: interpreters (python -c, node -e), scripts and variables are not seen.
// A redirect operator (>, >>, >|, >&, &>, &>>, <>, with an optional fd number) and the word that follows it as its target. It is matched on the output of
// writeCheckText, which separates >, >> and <> from the words around them (>| and >& read as `> |` and `> &`) and turns a quoted operator into a marker.
const REDIRECT_TARGET = /(?:<>|>(?:[ \t]*[|&])?)[ \t]*([^\s;&|()<>{}`]+)/g;
function bashWritesSupervision(command, config = guardConfig(), depth = 0) {
  let text;
  try { text = writeCheckText(command); } catch { return 'shell command nesting deeper than the analysis limit of the guard'; }
  // a heredoc, a here-string, a -c operand or a find action fed to a shell is a script, not text
  const scripts = [...shellHeredocBodies(command), ...shellScriptOperands(command), ...sedCommandTexts(command)];
  if (scripts.length) {
    if (depth >= 8) return 'command nesting deeper than the analysis limit of the guard (repeated shell or eval wrappers)';
    for (const script of scripts) { const nested = bashWritesSupervision(script, config, depth + 1); if (nested) return nested; }
  }
  for (const action of findActionTexts(command)) { const nested = bashWritesSupervision(action, config, depth + 1); if (nested) return nested; }
  const isProtected = (x) => writesSupervision(x) || inExtraPaths(x, config);
  // The target of a redirect is the word after its operator, also when it is glued to the operator (>|path, >&path, 1<>path, 2>path). The split below
  // cuts at | and &, so the operators are read on the whole text, before the split.
  for (const [, word] of text.matchAll(REDIRECT_TARGET)) {
    const target = restoreQuoted(word);
    if (isProtected(target)) return `write to the supervision configuration (redirect to ${target})`;
    if (writesGit(target)) return `write to a .git component of the repository (redirect to ${target}); a hook written by the worker would run at the lead's next commit`;
  }
  const segments = normalizeRedirects(text).split(/&&|\|\||\$\(|<<<|[;|&\n(){}`]/);
  for (const segment of segments) {
    const t = segment.replace(/^[ \t]+|[ \t]+$/g, '').split(/[ \t]+/).filter(Boolean).map(restoreQuoted);
    if (!t.length) continue;
    for (let i = 0; i < t.length; i++) {
      const m = t[i].match(/^(\d*)(>>|>)(.*)$/);
      if (m) {
        const target = m[3] || t[i + 1] || '';
        if (target && isProtected(target)) return `write to the supervision configuration (redirect to ${target})`;
        if (target && writesGit(target)) return `write to a .git component of the repository (redirect to ${target}); a hook written by the worker would run at the lead's next commit`;
      }
    }
    let u = t;
    for (let n = 0; n < 16 && u.length; n++) {
      const p = u[0];
      if (isAssignment(p) || SHELL_WORDS.has(p)) { u = u.slice(1); continue; }
      if (/^\d+$/.test(p) && u[1] !== undefined && REDIRECT_WORD.test(u[1])) { u = u.slice(1); continue; } // the fd number of a redirect (writeCheckText keeps `2>` as `2` and `>`)
      if (REDIRECT_WORD.test(p)) { u = u.slice(1); if (!redirectTargetAttached(p) && u.length) u = u.slice(1); continue; }
      if (base(p) === 'eval') {
        if (depth >= 8) return 'command nesting deeper than the analysis limit of the guard (repeated shell or eval wrappers)';
        const source = u.slice(1);
        while (source.length && restoreQuoted(source[0]) === '--') source.shift(); // eval consumes its option terminator, it is no part of the source
        const nested = bashWritesSupervision(source.join(' '), config, depth + 1);
        if (nested) return nested;
        u = [];
        break;
      }
      if (WRAPPERS.has(base(p))) {
        const wrapper = base(p);
        u = u.slice(1);
        while (u.length && (/^-/.test(u[0]) || /^\d+[smhd]?$/.test(u[0]) || isAssignment(u[0]))) {
          const o = u[0];
          u = u.slice(1);
          if (wrapper !== 'command' && OPTIONS_WITH_ARGUMENT.has(o) && u.length) u = u.slice(1);
        }
        continue;
      }
      break;
    }
    if (!u.length) continue;
    const name = base(u[0]);
    const args = u.slice(1);
    const writes = WRITE_COMMANDS.has(name) || (name === 'sed' && args.some((x) => /^-{1,2}i/.test(x)));
    const pathArgs = writeCommandPathOperands(name, args);
    if (writes && pathArgs.some((x) => isProtected(x))) return `write to the supervision configuration (command ${name})`;
    if (writes && pathArgs.some((x) => writesGit(x))) return `write to a .git component of the repository (command ${name}); a hook written by the worker would run at the lead's next commit`;
  }
  return null;
}

// Hard block of writes to the git configuration: `git config` with a value or a write option, and `git remote` with a changing subcommand; in a linked worktree
// without extensions.worktreeConfig they write the shared .git/config (a change of the commit author and of the remotes of the repository in all trees).
// Reading (`git config --list`, `git config key`, `git remote -v`, `git remote show`) passes.
const GIT_CONFIG_WRITE_OPTIONS = new Set(['--add', '--unset', '--unset-all', '--replace-all', '--edit', '-e', '--remove-section', '--rename-section']);
const GIT_CONFIG_OPTIONS_WITH_ARGUMENT = new Set(['-f', '--file', '--blob', '--default']);
const GIT_REMOTE_WRITE = new Set(['add', 'set-url', 'remove', 'rename', 'prune', 'set-head']);
const GIT_WRITE_REASON = 'write to the git configuration (in a linked worktree `git config` with a value and `git remote add|set-url|remove|rename|prune` write the shared .git/config: a change of the commit author and of the remotes of the repository in all trees); the lead changes the configuration';
const gitPositional = (args, withArgument = GIT_OPTIONS_WITH_ARGUMENT) => { const out = []; for (let k = 0; k < args.length; k++) { const x = args[k]; if (withArgument.has(x)) { k++; continue; } if (x === '--') { out.push(...args.slice(k + 1)); break; } if (x.startsWith('-')) continue; out.push(x); } return out; };
function gitWriteReason(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) { if (GIT_OPTIONS_WITH_ARGUMENT.has(args[i]) && args[i + 1]) i++; i++; }
  const sub = args[i];
  if (sub === 'config') {
    const rest = args.slice(i + 1);
    if (rest.some((x) => GIT_CONFIG_WRITE_OPTIONS.has(x))) return GIT_WRITE_REASON;
    if (gitPositional(rest, GIT_CONFIG_OPTIONS_WITH_ARGUMENT).length >= 2) return GIT_WRITE_REASON;
  }
  if (sub === 'remote') {
    const positional = gitPositional(args.slice(i + 1));
    if (positional.length && GIT_REMOTE_WRITE.has(positional[0])) return GIT_WRITE_REASON;
  }
  return null;
}

// Guard of the file tools (Read, Edit, Write, Grep, Glob, MultiEdit, NotebookEdit; the matcher in lib/settings.cjs is wider than Bash).
// Denial: credential paths (always), paths outside the task directory (after realpath, so also outgoing links; the base is OMC_PROVIDER_FILE_ROOT, then
// OMC_TEAM_WORKTREE_PATH for omc team) and the components .git, .claude, .omc in the part of the path under the task directory (an OMC worktree lies under
// a .claude directory, so a rule on the whole path would block the whole task). Grep/Glob without `path` work in the cwd of the session and pass.
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'Grep', 'Glob', 'MultiEdit', 'NotebookEdit']);
// Tools whose `tool_input.command` is a shell command the host runs: Bash, PowerShell, and Monitor (a watch that runs its command the same way). All get the same command rules.
const COMMAND_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
// PowerShell writes: the cmdlets, their short aliases and the redirections name their target as a word, and the backslash is the path separator there.
// The command is read with `\` as `/`, split into words, and a word that names a protected path (the supervision configuration, an extra protected
// directory, a .git component) is a denial. A word that starts with `-` is a parameter, not a path.
const POWERSHELL_WRITE = /(?<![\w-])(?:set-content|add-content|out-file|clear-content|set-item|new-item|remove-item|copy-item|move-item|rename-item|tee-object|export-csv|export-clixml|sc|ac|ni|ri|rm|rd|rmdir|del|erase|cpi|cp|copy|mi|mv|move|ren|rni|tee|clc|si|expand-archive|start-bitstransfer)(?![\w-])|-outfile(?![\w-])|-destinationpath(?![\w-])|\[(?:system\.)?io\.file\]::(?:write|append|copy|move|delete|create|replace|open(?!read|text))|>/i;
const POWERSHELL_HOST = /(?<![\w-])(?:powershell|pwsh)(?:\.exe)?(?![\w-])/i;
// -EncodedCommand in any prefix (-e, -ec, -enc, ...), as a parameter: a dash, a slash, or an en, em or horizontal bar dash. The text of the command is hidden
// from the guard, so such a command is refused. Only the words after the PowerShell host count, up to its -File or -Command parameter or the end of the command
// (`;`, `|`, `&`, a line break); a word is read without quotes, backslashes, backticks and carets, split by spaces and commas.
const PS_HOST_ALL = new RegExp(POWERSHELL_HOST.source, 'gi');
const PS_PARAMETER_PREFIX = /^[-/\u2013\u2014\u2015]/;
function hasEncodedCommandParameter(command) {
  for (const host of command.matchAll(PS_HOST_ALL)) {
    const after = command.slice(host.index + host[0].length).split(/[;|&\r\n]/, 1)[0];
    for (const word of after.replace(/["'\\`^]/g, '').split(/[\s,]+/)) {
      if (!PS_PARAMETER_PREFIX.test(word)) continue;
      const name = word.slice(1).toLowerCase();
      if (name && ('command'.startsWith(name) || 'file'.startsWith(name))) break;
      if (/^[a-z]+$/.test(name) && ('encodedcommand'.startsWith(name) || name === 'ec')) return true; // -ec is the short form the existing guard tests and PowerShell accept
    }
  }
  return false;
}
// The components a write must not name, however the path is built: the repository state and the session configuration.
const PROTECTED_COMPONENTS = new Set(['.git', '.claude', '.claude.json']);
// A text that cannot be a path: after path.posix.normalize (`..` is removed lexically, as PowerShell reads it) a component longer than 255 bytes
// (NAME_MAX), or the whole text longer than 4095 bytes (PATH_MAX). The lookup of such a path fails with ENAMETOOLONG, so no path rule judges it.
function longComponent(s) {
  const p = nodePath.posix.normalize(s);
  return Buffer.byteLength(p) > 4095 || p.split('/').some((c) => Buffer.byteLength(c) > 255);
}
function powershellWriteReason(command, config) {
  const bare = command.replace(/`/g, ''); // the escape character of PowerShell: `Set-Con`tent` is Set-Content
  if (hasEncodedCommandParameter(bare)) return 'PowerShell -EncodedCommand (write the command out in full so that the guard can read it)';
  if (!POWERSHELL_WRITE.test(bare.replace(/[\d*]*>>?\s*\$null\b/gi, ' ').replace(/[\d*]*>&\d+/g, ' '))) return null; // a stream sent to $null, or merged into another stream, writes nothing
  const text = bare.replace(/\$\{HOME\}|\$env:(?:USERPROFILE|HOME)\b/gi, '$HOME').replace(/\\/g, '/').replace(/["']\s*\+\s*["']/g, ''); // `'.g'+'it'` is glued before the split
  // Every word between separators is a candidate, and so is each quoted text whole, spaces included: `pwsh -c "Set-Content .git/x"` names its path inside the quotes.
  // Such a candidate (see longComponent) is dropped here, for words and quoted texts alike; the other words of the same text are still checked.
  const quoted = (text.match(/"[^"]*"|'[^']*'/g) ?? []).map((q) => q.slice(1, -1));
  // A protected component (.git, .claude, .claude.json) in the text without quote characters: a path built from variables, Join-Path, concatenation or %USERPROFILE% names it too.
  // The task directory is cut off first (a worktree under .claude is no protected path); a component is compared in lower case, without its final dots.
  const root = config.taskRoot ? config.taskRoot.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const unquoted = text.replace(/["']/g, '');
  // The task directory is cut only from a path that normalizes (`..` resolved) to a place under it: `dir/.git/../x` gives `x`, `dir/../.git` keeps its `.git`.
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const inTask = root ? unquoted.replace(new RegExp(`${escaped}/[^\\s;,()|&{}=<>+$%]*`, 'g'), (m) => { const n = require('node:path').posix.normalize(m); return n.startsWith(`${root}/`) ? n.slice(root.length + 1) : m; }) : unquoted;
  if (inTask.split(/[\s;,()|&{}=<>+\/$%]+/).some((c) => PROTECTED_COMPONENTS.has(c.toLowerCase().replace(/\.+$/, '')))) return 'write to a protected path (.git, .claude or .claude.json) written in the command, possibly built from variables';
  for (const token of [...text.split(/[\s'"`;,()|&{}=<>]+/), ...quoted].filter((t) => !longComponent(t))) {
    if (token.startsWith('-') && !token.includes(':')) continue; // a bare parameter names no path
    const word = token.startsWith('-') ? token.slice(token.indexOf(':') + 1) : token; // `-Name:value` names its value after the colon
    if (!word) continue;
    if (writesSupervision(word) || inExtraPaths(word, config)) return `write to the supervision configuration (PowerShell ${word})`;
    if (writesGit(word)) return `write to a .git component of the repository (PowerShell ${word}); a hook written by the worker would run at the lead's next commit`;
  }
  return null;
}
const FORBIDDEN_COMPONENTS = new Set(['.git', '.claude', '.omc']);
const underDirectory = (path, dir) => { const s = String(path).replace(/\/+$/, ''); const d = String(dir).replace(/\/+$/, ''); return s === d || s.startsWith(`${d}/`); };
// The path restriction applies only to executors: the base comes from OMC_PROVIDER_FILE_ROOT (explicit) or OMC_TEAM_WORKTREE_PATH (omc team);
// in a session without these variables there is NO path restriction (the cwd from the hook input is not a base): credentials are still refused and,
// for write tools, writes to the supervision and to a .git component.
const taskDirectory = (env = process.env) => (env.OMC_PROVIDER_FILE_ROOT && typeof env.OMC_PROVIDER_FILE_ROOT === 'string' ? env.OMC_PROVIDER_FILE_ROOT : env.OMC_TEAM_WORKTREE_PATH || null);
function fileReason(input, config = guardConfig(), env = process.env) {
  const t = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const raw = typeof t.file_path === 'string' && t.file_path ? t.file_path : typeof t.notebook_path === 'string' && t.notebook_path ? t.notebook_path : typeof t.path === 'string' && t.path ? t.path : '';
  if (!raw) return null;
  const root = taskDirectory(env);
  const base = root || (config.scope === 'credentials' ? process.cwd() : null); // an account session resolves a relative path against the directory of the hook
  const absolute = isAbsolute(raw) ? raw : base ? `${base}/${raw}` : null; // not join: it would collapse `..` before a link in the path is followed
  if (!absolute) return null;
  const lexical = posix(resolve(absolute));
  const path = posix(canonicalPath(absolute));
  // both forms: a credential file that is itself a link is matched by its own name (lexical) and by its target (real)
  // the user patterns also see the native spelling of the path (backslashes on Windows), the one a pattern written for Windows names
  const native = [resolve(absolute), canonicalPath(absolute)];
  if (config.fileCredentials.some((re) => [lexical, path, ...native].some((form) => re.test(form)))) return 'reading credential files (the login of the host, copies of the session settings, provider key and profile files, process environments)';
  if (config.scope === 'credentials') { // an account session: the path rules are the executor's, but a parent of a credential file is refused
    if (config.protectedPaths.some((entry) => reaches(path, entry))) return 'a directory that holds credential files (the login of the host, the provider key and profile files, the gateway token, the accounts directory); read the file by its own name';
    return null;
  }
  if (!root) return null; // a session without executor variables: no path restriction (credentials checked above); writes to the supervision and .git are blocked by the write rule in guardResponse
  // The boundary is not derived from the pathname of the task directory on every request: a worker that can write its parent could swap the directory for a link (mv, ln -s)
  // and move the boundary to wherever the link points. It is the canonical root pinned by the trusted setup (OMC_PROVIDER_FILE_ROOT_REAL), else the root as written: a task
  // directory that is a link, or lies under one, is then refused unless it is pinned, as before the canonical form of a path was compared.
  const pinned = typeof env.OMC_PROVIDER_FILE_ROOT_REAL === 'string' && env.OMC_PROVIDER_FILE_ROOT_REAL ? env.OMC_PROVIDER_FILE_ROOT_REAL : null;
  const boundary = pinned ? posix(resolve(pinned)) : posix(resolve(root));
  if (!underDirectory(path, boundary)) return `path outside the task directory (${root})`;
  const hasForbidden = (candidate, base) => {
    if (!underDirectory(candidate, base)) return false;
    const relative = candidate.slice(base.replace(/\/+$/, '').length).replace(/^\/+/, '');
    return relative.split('/').some((x) => FORBIDDEN_COMPONENTS.has(x));
  };
  const lexicalBoundary = posix(resolve(root));
  if (hasForbidden(path, boundary) || hasForbidden(lexical, lexicalBoundary) || hasForbidden(lexical, boundary)) return 'path in a .git, .claude or .omc directory (shared repository state and session configuration; the task directory only)';
  return null;
}

// Windows shell hosts (powershell, pwsh, cmd, with an optional .exe and a path) that start a command. The fragment from the host to the first ;, &, |
// or line break outside quotes (a here-document body included) meets the PowerShell and cmd write rules. A host starts a command in a command position:
// at the start of a segment (after ; & | or a line break, after { followed by a space, after ( or $( ), after an assignment or a keyword of
// SHELL_WORDS), as the program of a wrapper (env, sudo, doas, exec, command, eval, nohup, time, timeout, xargs, nice, stdbuf, setsid) after the options
// and values of that wrapper, or at the start of the text that sh -c, bash -c or eval runs. A host inside a quoted text (a message, a file text, an
// argument) and a host that a wrapper does not run is not in a command position.
// No regular expression here has two overlapping repetitions: the time grows with the length of the command.
const WINDOWS_SHELL_NAME = /(?<![\w.$-])(?:powershell|pwsh|cmd)(?:\.exe)?(?![\w-]|\\|\/\w\w)/gi;
const HOST_PATH_MAX = 400; // the longest path in front of a host name that is read
const HOST_CUT = /["';|&<>\r\n]/; // what ends a quoted path in front of a host name
const WORD_CUT = /[\s;|&()"'<>{}`]/; // what ends a plain path in front of a host name
// The words that run a later word of their segment as a command (a path before the name is allowed). Each one that takes a value for an option is in
// WRAPPER_VALUE_OPTIONS (env is in ENV_VALUE_OPTIONS); a wrapper with a word before its command (flock, taskset, chrt) is not read here.
const WRAPPER_NAME = /^(?:[^\s"']*[\\/])?(env|sudo|doas|exec|command|eval|nohup|time|timeout|xargs|nice|stdbuf|setsid)$/;
const ENV_VALUE_OPTIONS = new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']);
// The delimiter of a here-document: a word that starts with a letter or _ (a backslash before it is allowed), or a quoted text. m[1] or m[3] is the delimiter.
// A here-string (<<<) is not a here-document.
const HEREDOC_OPERATOR = /(?<!<)<<-?[ \t]*(?:\\?([\w-]+)|(["'])([^"'\r\n]+)\2)/y;
// The here-document that starts with the << at i: { end, delim } (delim is the word or the quoted text), or null. A shift of arithmetic is none.
// How the << at i reads: null (no here-document operator), or { end, delim, reading }. reading is 'doc' (a here-document), 'shift' (an arithmetic
// shift with no later line equal to its delimiter; trimmed lines are compared) or 'ambiguous' (an arithmetic shift with such a line: both readings are checked).
function heredocReading(command, i) {
  HEREDOC_OPERATOR.lastIndex = i;
  const m = HEREDOC_OPERATOR.exec(command);
  if (!m) return null;
  const delim = m[1] ?? m[3];
  // A later line starts after the line of i, so its start is greater than i; the map keeps the last such start per trimmed line text.
  const reading = !isArithmeticShift(command, i) ? 'doc' : (lastLineStarts(command).get(delim) ?? -1) > i ? 'ambiguous' : 'shift';
  return { end: i + m[0].length, delim, reading };
}
// The here-document that starts with the << at i: { end, delim } (delim is the word or the quoted text), or null. A shift is none; an ambiguous <<
// is a here-document unless ambiguousAsShift is set.
function heredocAt(command, i, ambiguousAsShift = false) {
  const r = heredocReading(command, i);
  if (!r || r.reading === 'shift' || (r.reading === 'ambiguous' && ambiguousAsShift)) return null;
  return { end: r.end, delim: r.delim };
}
// Whether some << of the command is ambiguous (see heredocReading).
function hasAmbiguousShift(command) {
  for (let k = command.indexOf('<<'); k >= 0; k = command.indexOf('<<', k + 1)) {
    if (heredocReading(command, k)?.reading === 'ambiguous') return true;
  }
  return false;
}
// For each line text (trimmed) of the command, the start of its last line. Built once per command, in one pass over its lines.
let lineStarts = { command: '', last: new Map() };
function lastLineStarts(command) {
  if (lineStarts.command !== command) {
    const last = new Map();
    for (let start = 0; start <= command.length; ) {
      let end = command.indexOf('\n', start);
      if (end < 0) end = command.length;
      last.set(command.slice(start, end).trim(), start);
      start = end + 1;
    }
    lineStarts = { command, last };
  }
  return lineStarts.last;
}
// The << at i is a shift of an arithmetic command (( )) or $(( )) when a (( opens before it and a )) closes after it on the same line, each within
// ARITHMETIC_SCAN characters. The text between them has no quote, backtick, ;, #, backslash, brace or line break, and its parentheses and square brackets are balanced.
// Anything else is read as a here-document: a shift that is not proven one is refused.
const ARITHMETIC_SCAN = 200;
const ARITHMETIC_TEXT_REFUSED = /["'`;#{}\\\r\n]/;
function isArithmeticShift(command, i) {
  const before = command.slice(Math.max(0, i - ARITHMETIC_SCAN), i);
  const open = before.lastIndexOf('((');
  if (open < 0) return false;
  const after = command.slice(i + 2, i + 2 + ARITHMETIC_SCAN);
  const close = after.indexOf('))');
  if (close < 0) return false;
  const text = before.slice(open + 2) + '<<' + after.slice(0, close);
  if (ARITHMETIC_TEXT_REFUSED.test(text)) return false;
  let depth = 0;
  for (const c of text) {
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}
// The text before a host name that is the text of sh -c or bash -c: the host starts a command. A quote, a parenthesis or a word break may stand before the shell name.
const SHELL_TEXT_BEFORE = /(?:^|[\s\\/"'(])(?:ba|z|da|k)?sh(?:\s+-\S+)*\s+-\w*c\s*$/;
// The text before a quote that opens the text of sh -c, bash -c or eval: the quoted text is shell code, and its separators split segments.
const SHELL_CODE_BEFORE = /(?:^|[\s\\/"'(`;&|])(?:(?:ba|z|da|k)?sh(?:\s+-\S+)*\s+-\w*c|eval)\s*$/;

// The start of the word that names the host at `at`, with the quote that opens the word ('' for none). `long` marks a path longer than
// HOST_PATH_MAX: it counts as a host. A path in quotes may hold spaces ("C:\Program Files\PowerShell\7\pwsh.exe"); a relative one ends with / or \.
// `closes` is 1 at each quote that closes a text (see commandScanner); such a quote does not start a path. `inner` is the start of the
// plain word before the host (after the quote, if any): a host there can stand in a command position inside $( ) of a text.
function hostWord(command, at, closes) {
  const floor = Math.max(0, at - HOST_PATH_MAX);
  let i = at;
  while (i > floor && !HOST_CUT.test(command[i - 1])) i--;
  const cut = i > 0 && HOST_CUT.test(command[i - 1]);
  const path = command.slice(i, at);
  const quote = cut && (command[i - 1] === '"' || command[i - 1] === "'") && !closes[i - 1] ? command[i - 1] : '';
  let j = at;
  while (j > floor && !WORD_CUT.test(command[j - 1])) j--;
  const plain = command.slice(j, at);
  if (quote && (path === '' || /[\\/]$/.test(path))) return { start: i - 1, quote, long: false, inner: j };
  if (!cut && i === floor && floor > 0 && /[\\/]$/.test(path)) return { start: i, quote: '', long: true, inner: j };
  if (j === floor && floor > 0 && !WORD_CUT.test(command[j - 1]) && /[\\/]$/.test(plain)) return { start: j, quote: '', long: true, inner: j };
  return plain === '' || /[\\/]$/.test(plain) ? { start: j, quote: '', long: false, inner: j } : null;
}

// The end of the fragment of a host: the first ;, &, | or line break outside quotes. A backslash or a caret escapes a separator.
// `quote` is the open quote at `from`. \" closes only a quote that \" opened. A here-document body belongs to the fragment.
function fragmentEnd(command, from, quote, ambiguousAsShift) {
  let open = quote;
  let i = from;
  for (; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    if (open) {
      if (open === '\\"') {
        if (c === '\\' && next === '"') { open = ''; i++; }
      } else if (open === '"' && (c === '\\' || c === '`') && next === '"') i++;
      else if (c === open) open = '';
    } else if (c === '\\' && next === '"') { open = '\\"'; i++; }
    else if (c === '"' || c === "'") open = c;
    else if (c === '^') i++;
    else if (c === '\\' && next === '\r' && command[i + 2] === '\n') i += 2;
    else if (c === '\\' && next !== undefined && /[;&|\r\n]/.test(next)) i++;
    else if (/[;&|\r\n]/.test(c)) break;
  }
  if (i >= command.length) return command.length;
  let doc = null;
  for (let k = from; k < i && !doc; k++) if (command[k] === '<') doc = heredocAt(command, k, ambiguousAsShift);
  if (!doc) return i;
  const lineEnd = command.indexOf('\n', i);
  if (lineEnd < 0) return command.length;
  let line = lineEnd + 1;
  while (line < command.length) {
    let stop = command.indexOf('\n', line);
    if (stop < 0) stop = command.length;
    if (command.slice(line, stop).trim() === doc.delim) return stop;
    line = stop + 1;
  }
  return command.length;
}

// The reading of a command for its host names: one pass from left to right with a stack of frames. The root; a group ( or $( ); the text of a
// quote, which no separator splits; the code of a quote that sh -c, bash -c or eval runs, which its separators split. Each frame keeps the state
// of its segment: start (a host here runs), wrap (a wrapper runs the next word) or other (no host here runs). A comment is no command; the body of
// a here-document is read as commands, since a shell may run it, but its quotes are text.
function commandScanner(command, ambiguousAsShift) {
  const frames = [newFrame('root', '', false)];
  const heredocs = []; // the delimiters of here-documents whose bodies follow
  let pos = 0;
  let comment = false; // inside a comment, up to the line break
  let body = false; // inside the body of a here-document
  let lineStart = 0;

  function newFrame(kind, closer, esc) {
    return { kind, closer, esc, state: 'start', wrapper: '', valueNext: false, durationDone: false, redirectTarget: false, tok: -1 };
  }
  function startToken(f, i) {
    if (f.tok < 0) f.tok = i;
  }
  function endToken(f, end) {
    if (f.tok < 0) return;
    const word = command.slice(f.tok, end);
    f.tok = -1;
    classify(f, word);
  }
  function separate(f, i) {
    endToken(f, i);
    f.state = 'start';
    f.wrapper = '';
    f.valueNext = false;
    f.durationDone = false;
    f.redirectTarget = false;
  }
  // A word of a segment: the program of the segment, or a word before it (an assignment, a keyword, a redirection, a value or an option of a wrapper).
  function classify(f, word) {
    if (f.state === 'other') return;
    if (f.redirectTarget) {
      f.redirectTarget = false;
      return;
    }
    if (REDIRECTION.test(word)) {
      f.redirectTarget = REDIRECTION_OPERATOR.test(word);
      return;
    }
    if (f.state === 'start') {
      const name = WRAPPER_NAME.exec(word);
      if (name) {
        f.state = 'wrap';
        f.wrapper = name[1];
      } else if (!isAssignment(word) && !SHELL_WORDS.has(word)) f.state = 'other';
      return;
    }
    if (f.valueNext) {
      f.valueNext = false;
      return;
    }
    if (word.startsWith('-')) {
      const values = f.wrapper === 'env' ? ENV_VALUE_OPTIONS : (WRAPPER_VALUE_OPTIONS.get(f.wrapper) ?? NO_VALUE_OPTIONS);
      f.valueNext = optionValueWords(word, values) > 0;
      return;
    }
    if (isAssignment(word)) return;
    const name = WRAPPER_NAME.exec(word);
    if (name) {
      f.wrapper = name[1];
      f.durationDone = false;
      return;
    }
    if (f.wrapper === 'timeout' && !f.durationDone) {
      f.durationDone = true;
      return;
    }
    f.state = 'other';
  }
  function newline(f, i) {
    if (body) {
      if (command.slice(lineStart, i).trim() === heredocs[0]) {
        heredocs.shift();
        if (heredocs.length === 0) body = false;
      }
    } else if (heredocs.length > 0) body = true;
    lineStart = i + 1;
    separate(f, i);
  }
  // One character outside a quoted text. In the body of a here-document (raw) quotes, groups, comments and escapes are plain text.
  function unquoted(f, i, raw) {
    const c = command[i];
    const next = command[i + 1];
    if (!raw) {
      if (f.kind === 'code' && c === f.closer && c !== '"') {
        endToken(f, i);
        frames.pop();
        return i + 1;
      }
      if (c === '\\') {
        if (next === '\n') return i + 2;
        if (next === '\r' && command[i + 2] === '\n') return i + 3;
        startToken(f, i);
        return next === undefined ? i + 1 : i + 2;
      }
      if (f.kind === 'code' && c === f.closer) {
        endToken(f, i);
        frames.pop();
        return i + 1;
      }
      if (c === '#' && f.tok < 0) {
        comment = true;
        return i + 1;
      }
      if (c === '"' || c === "'" || c === '`') {
        startToken(f, i);
        if (c === '`') frames.push(newFrame('code', '`', false));
        else if (c === "'" && command[i - 1] === '$') frames.push(newFrame('text', "'", true));
        else if (SHELL_CODE_BEFORE.test(command.slice(Math.max(0, i - 200), i))) frames.push(newFrame('code', c, false));
        else frames.push(newFrame('text', c, c === '"'));
        return i + 1;
      }
      if (c === '(') {
        startToken(f, i);
        frames.push(newFrame('group', ')', false));
        return i + 1;
      }
      if (c === ')') {
        if (f.kind === 'group') frames.pop();
        else separate(f, i);
        return i + 1;
      }
      if (c === '<' && next === '<') {
        const doc = heredocAt(command, i, ambiguousAsShift);
        if (doc) {
          heredocs.push(doc.delim);
          startToken(f, i);
          return doc.end;
        }
      }
      if ((c === '&' || c === '|') && (command[i - 1] === '>' || command[i - 1] === '<')) {
        startToken(f, i);
        return i + 1;
      }
    }
    if (c === ';' || c === '&' || c === '|' || c === '\r') {
      separate(f, i);
      return i + 1;
    }
    if (c === ' ' || c === '\t') {
      endToken(f, i);
      return i + 1;
    }
    if (c === '{' && /\s/.test(next ?? '')) {
      separate(f, i);
      return i + 1;
    }
    startToken(f, i);
    return i + 1;
  }
  // One character of a quoted text: an escape (in a double or ANSI quote), its closing quote, or a backtick or $( that starts code inside it.
  function quoted(f, i) {
    const c = command[i];
    if (f.esc && c === '\\') return i + 2;
    if (c === f.closer) {
      frames.pop();
      return i + 1;
    }
    if (f.closer === '"' && c === '`') frames.push(newFrame('code', '`', false));
    else if (f.closer === '"' && c === '(' && command[i - 1] === '$') frames.push(newFrame('group', ')', false));
    return i + 1;
  }
  function step(i) {
    const c = command[i];
    if (comment) {
      if (c !== '\n') return i + 1;
      comment = false;
    }
    const f = frames[frames.length - 1];
    if (f.kind === 'text') return quoted(f, i);
    if (c === '\n') {
      newline(f, i);
      return i + 1;
    }
    return unquoted(f, i, body);
  }
  return {
    // Whether a host name that starts at `q` stands in a command position. Calls come in increasing `q`.
    commandAt(q) {
      while (pos < q) pos = step(pos);
      const f = frames[frames.length - 1];
      return !comment && f.kind !== 'text' && (f.state === 'start' || f.state === 'wrap');
    },
    // Whether the character at `q` is the quote that closes the text of the frame here. Calls come in increasing `q`, as for commandAt.
    closesAt(q) {
      while (pos < q) pos = step(pos);
      const f = frames[frames.length - 1];
      return pos === q && f.kind === 'text' && command[q] === f.closer;
    },
  };
}

// The fragments of the hosts that start a command (see the note above WINDOWS_SHELL_NAME). A host inside an earlier fragment is part of it.
function windowsShellFragments(command) {
  const names = [...command.matchAll(WINDOWS_SHELL_NAME)];
  if (names.length === 0) return [];
  // An ambiguous << is read both ways: the command is refused if either reading refuses it. Only such a command is read twice.
  const readings = hasAmbiguousShift(command) ? [false, true] : [false];
  return readings.flatMap((ambiguousAsShift) => shellFragmentsOf(command, names, ambiguousAsShift));
}
// The fragments of the hosts in one reading of the command (see windowsShellFragments).
function shellFragmentsOf(command, names, ambiguousAsShift) {
  // One pass over the command gives, for every position, whether a quote there closes a text and whether a command word may start there.
  const scan = commandScanner(command, ambiguousAsShift);
  const closes = new Uint8Array(command.length + 1);
  const runs = new Uint8Array(command.length + 1);
  for (let q = 0; q < command.length; q++) {
    closes[q] = scan.closesAt(q) ? 1 : 0;
    runs[q] = scan.commandAt(q) ? 1 : 0;
  }
  const hosts = [];
  for (const host of names) {
    const word = hostWord(command, host.index, closes);
    if (!word) continue;
    const position =
      word.long ||
      SHELL_TEXT_BEFORE.test(command.slice(Math.max(0, word.start - 200), word.start)) ||
      runs[word.start] === 1 ||
      runs[word.inner] === 1;
    if (position) hosts.push({ index: host.index, nameEnd: host.index + host[0].length, word });
  }
  const fragments = [];
  let last = 0; // end of the last fragment
  for (const h of hosts) {
    if (h.index < last) continue;
    const quote = h.word.quote && command[h.nameEnd] === h.word.quote ? h.word.quote : '';
    const end = fragmentEnd(command, h.nameEnd, quote, ambiguousAsShift);
    const fragment = command.slice(h.index, end);
    last = end;
    fragments.push({ start: h.index, end, text: /\bcmd(?:\.exe)?(?![\w-])/i.test(fragment) ? fragment.replace(/\^/g, '') : fragment });
  }
  return fragments;
}

function commandReason(command, config, powershellTool = false) {
  const w = reason(command, config) || (config.scope === 'worker' ? bashWritesSupervision(command, config) : null);
  if (w || config.scope !== 'worker') return w;
  // The here-document of a rendered stdin form is data, so only its command line can start a Windows shell (see reason()).
  const fragments = windowsShellFragments(powershellTool ? command : (teamApiStdinHead(command) ?? command));
  if (powershellTool) { // the whole text is PowerShell; only the carets of the cmd fragments are removed
    let text = '';
    let last = 0;
    for (const f of fragments) {
      text += command.slice(last, f.start) + f.text;
      last = f.end;
    }
    return powershellWriteReason(text + command.slice(last), config);
  }
  for (const f of fragments) {
    const found = powershellWriteReason(f.text, config);
    if (found) return found;
  }
  return null;
}
// mcp__ tools: the host does not judge their arguments, so each string argument is checked: the credential rule and, for an executor, the protected-path rule.
// The exception is a string under a content key (content, text, body, file_text, new_string, newtext, patch, ...): it is the text of a file or a message and passes.
// The shell rules apply to a string under a command key (command, cmd, commandLine, shell_command, commands, argv, args); an array under such a key is also checked whole, joined with spaces.
// Keys are compared lowercased and without `_` and `-`; in a nested object the key of the string itself counts.
const mcpKeyName = (key) => String(key).toLowerCase().replace(/[_-]/g, '');
const MCP_CONTENT_KEY = new Set(['content', 'contents', 'text', 'body', 'message', 'description', 'prompt', 'filetext', 'filecontent', 'newstring', 'oldstring', 'newtext', 'newcontent', 'replacement', 'patch', 'diff', 'commitmessage', 'title', 'summary', 'comment', 'sourcecode']);
const MCP_COMMAND_KEY = new Set(['command', 'cmd', 'commandline', 'shellcommand', 'commands', 'argv', 'args']);
// A line that cannot be one path is split into words the way powershellWriteReason splits its text: a space, a quote or a separator ends a word.
const MCP_WORD_SPLIT = /[\s'"`;,()|&{}=<>]+/;
// The most distinct values of one string argument that are checked as paths (see mcpPathValues). A value costs about 40 lstat calls (an estimate, not measured),
// so 10000 values stay well under the 10 s limit of the hook. A long ordinary text (a source file of a few thousand lines, or prose) has far fewer values than that;
// an argument with more is refused, since its values cannot all be checked in time.
const MCP_MAX_VALUES = 10000;
// The distinct values of a text that are checked as paths, or null when there are more than MCP_MAX_VALUES. The text is split into lines first: a line that
// fits the path limits is one value and is checked whole, as a short argument is. A line that cannot be one path (longComponent) is split into words, and only
// the words with a slash are values: a word without a slash is a name, not a path, so `.git` in prose or code passes. A word that cannot be a path is dropped.
function mcpPathValues(text) {
  const values = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (!longComponent(line)) values.add(line);
    else for (const word of line.split(MCP_WORD_SPLIT)) if (word.includes('/') && !longComponent(word)) values.add(word);
    if (values.size > MCP_MAX_VALUES) return null;
  }
  return [...values];
}
function mcpArgumentReason(value, config, key = '', depth = 0) {
  const name = mcpKeyName(key);
  if (typeof value === 'string') {
    if (MCP_CONTENT_KEY.has(name)) return null;
    if (MCP_COMMAND_KEY.has(name)) {
      const w = commandReason(value, config);
      if (w) return w;
    }
    if (config.fileCredentials.some((re) => re.test(value))) return 'reading credential files (an argument of an MCP tool)';
    // The path rules read the value with `\` as `/` on Windows (slashed). The value is split into lines (mcpPathValues): a line that fits the path limits is
    // checked whole, and a long line contributes only its words with a slash, so long prose or code that names `.git` without a slash passes.
    if (config.scope === 'worker') {
      const values = mcpPathValues(slashed(value));
      if (values === null) return `an argument of an MCP tool with more than ${MCP_MAX_VALUES} values to check (lines, and words with a slash in a long line); split it into several calls`;
      if (values.some((word) => writesSupervision(word) || writesGit(word) || inExtraPaths(word, config))) {
        return 'a protected path (the supervision configuration or a .git component) named by an argument of an MCP tool';
      }
    }
    return null;
  }
  if (value && typeof value === 'object' && depth < 8) {
    if (Array.isArray(value) && MCP_COMMAND_KEY.has(name)) {
      const w = commandReason(value.filter((item) => typeof item === 'string').join(' '), config);
      if (w) return w;
    }
    const entries = Array.isArray(value) ? value.map((item) => [key, item]) : Object.entries(value);
    for (const [name, item] of entries) {
      const found = mcpArgumentReason(item, config, name, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// The whole handling of the hook input is in a try/catch; on an exception the answer is deny (fail-closed): no answer is treated by the host as letting the command through.
// `data`: text from stdin or a parsed object (tests); returns the hook answer object or null (let through).
function guardResponse(data, env = process.env) {
  try {
    const input = typeof data === 'string' ? JSON.parse(data) : data;
    const tool = input?.tool_name;
    const config = guardConfig(env);
    let w = null;
    let fileRule = false;
    if (COMMAND_TOOLS.has(tool)) {
      w = commandReason(String(input?.tool_input?.command ?? ''), config, tool === 'PowerShell');
    } else if (typeof tool === 'string' && tool.startsWith('mcp__')) {
      w = mcpArgumentReason(input?.tool_input, config);
    } else if (FILE_TOOLS.has(tool)) {
      const path = String(input?.tool_input?.file_path ?? input?.tool_input?.notebook_path ?? '');
      const writeTool = tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob'; // Edit, Write, MultiEdit, NotebookEdit: the supervision rule
      const executorWrite = writeTool && config.scope === 'worker'; // the write rules are the executor's; an account session keeps the credential rules only
      if (executorWrite && path && (writesSupervision(path) || inExtraPaths(path, config))) w = `write to the supervision configuration (${path})`;
      if (!w && executorWrite && path && writesGit(path)) w = `write to a .git component of the repository (${path}); a hook written by the worker would run at the lead's next commit`; // also by file tools in sessions without a base
      if (!w) w = fileReason(input, config, env);
      fileRule = w !== null;
    }
    if (!w) return null;
    const supervision = w.startsWith('write to the supervision configuration');
    // An account session is the user's own session: its denial names the credential rules and is addressed to the user, not to a lead.
    if (config.scope === 'credentials') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Account session: blocked (${w}). This session refuses reading credential files and the environment of processes; use another command, or ask the user for the value.` } };
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: supervision
        ? `NEED: write to the supervision configuration of the provider session (${w}). Protected: the host settings files, hooks and plugins directories and the OMC jev state; the lead changes these files in a session of the host, not the provider worker.`
        : fileRule
          ? `Provider session: path blocked (${w}). File tools work only in the task directory; outside it are credential files, shared repository state (.git) and the session configuration (.claude, .omc). Do it in the lead session or describe it in the report.`
          : `Provider session: command blocked (${w}).${w.startsWith('starting claude') ? " A claude process with the provider address could send the user's login token to that address, and the session env holds keys." : ''} Do it in the lead session or describe it in the report. Exception: omc team api (the worker channel).` } };
  } catch {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Provider session: the guard could not safely parse the input (damaged input or a parsing error); blocked fail-closed. Discuss this command in the report to the lead.' } };
  }
}

// Fail-closed also when the script itself fails: an uncaught exception (or a stdin error) would end node with code 1, which the host treats as a
// non-blocking error (the command passes). The handler prints the deny JSON and ends with code 0.
function installFailClosed() {
  const crashResponse = () => { process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Provider session: the Bash guard did not finish correctly (script failure); command blocked fail-closed. Discuss this command in the report to the lead.' } })}\n`); process.exit(0); };
  process.on('uncaughtException', () => crashResponse());
  process.on('unhandledRejection', () => crashResponse());
  process.stdin.on('error', () => crashResponse());
}

module.exports = { canonicalPath, blockedCommand, reason, guardConfig, guardResponse, writesSupervision, writesGit, bashWritesSupervision, gitWriteReason, fileReason, FILE_TOOLS, installFailClosed };

if (require.main === module) {
  if (process.env.OMC_PROVIDER === 'test-fail-closed') { installFailClosed(); process.nextTick(() => { throw new Error('simulated guard failure'); }); } // failure test mode (deny from the handler)
  else if (!process.env.OMC_PROVIDER && !process.env.OMC_ACCOUNT_POOL) process.exit(0);
  else {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => {
      installFailClosed();
      const response = guardResponse(data);
      if (!response) process.exit(0);
      process.stdout.write(`${JSON.stringify(response)}\n`);
      process.exit(0);
    });
  }
}
