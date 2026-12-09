#!/usr/bin/env node
'use strict';
// PreToolUse guard (Bash and file tools) of processes that run on an alternative provider. It is the second layer; the first is the provider key in the
// session env and the `claude` shim in PATH (see lib/settings.cjs).
// Blocks: (1) commands that start `claude` or its wrappers (the blocked command names from the guard configuration, `omc ask`, `omc team` other than
// `omc team api`, npx claude-code), also by absolute path and by the path of a versioned binary, and the launcher files of this package (`.cjs`) by name,
// by path and through `node` or a shell (`node provider-launch.cjs`); (2) printing the environment (`env`, `printenv`,
// `export -p`, /proc/*/environ); (3) reading credential files (.credentials.json, copies of the --settings file, the profile and key files named in the configuration).
// It works only when the process env has OMC_PROVIDER set (the marker from the --settings copy); in other processes it does nothing. The parsing is a
// heuristic: it does not see commands hidden in scripts, interpreters with an expansion (python -c, node -e), variables, or a program that reads its commands from a pipe
// (ssh host, su, make -f -, a literal sed e or awk program: the pipe rule refuses a command with a pipe sign unless its text is in a whitelist of characters and forms, and then the names, dot words and device paths it reads, but not
// every such program), so it is not a security boundary.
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
// `omc team api`, kill [-SIGNAL] N with literal numbers above 1, one plain read-only tmux call, and literal environment assignments that print nothing (export NAME=value,
// set -e, env NAME=value command; the exact lower-case spelling only, so SET -e or EXPORT FOO=1 hits the rule and has no exception), alone or chained with && or ; with a command that holds none of the words. A program word built by an expansion, a glob or a brace is refused too.
// A word that a glob, a brace or an expansion can spell from pieces and that matches one of the two lists (k?ll, print?nv, {printenv,}) is refused wherever it stands (builtWordDenial). A member of a word that only a glob or a brace builds (`dist/*`, `1*`, `{k,k}{i,i}`) is refused wherever it stands too (wildcardMemberDenial).
// Three refuse-on-doubt rules: a command over MAX_COMMAND_CHARS (16384) characters is refused before the text scan (a long word can push the scan past the 10 s limit of the hook), the quiet exception env NAME=value command needs a real command (a first word without = and without a leading -), and a wrapper word (flock, sudo, stdbuf, xargs and the like) together with an expansion ($, a backtick, <(, >() anywhere refuses the whole command (the wrapper may run a program built from pieces). Three more refuse-on-doubt rules: a command with $' and a numeric escape (\0 to \777, \xHH, \uHHHH, \UHHHHHHHH; Bash drops the NUL of \0 while it joins the word) or \cX anywhere in its text, or an ANSI C word with an escape outside the named set, is refused (an unknown control escape such as \cX truncates or glues the word when Bash runs it, and the decoder would read past the join), and so is a NUL byte in the command text (a shell may drop it); a nested shell word (sh, bash, eval, ssh and the like), the option -c, an interpreter by its name (perl, node, python, ruby and the like), whatever its options, or awk, sed and jq with their program text, with a $, a backtick or <(, refuses the whole command (the outer text builds the body that runs); and xargs together with a replacement option (-I, -i, --replace), a shell or interpreter word or -c refuses the whole command (the input stream, which the guard does not see, decides which program or shell body runs). A fourth of the family: find with -exec, -execdir, -ok or -okdir together with a shell or interpreter word, the option -c or an expansion ($, a backtick, <(, >() refuses the whole command (the body behind the option, which the guard does not see, is what runs).
// A pipe sign (a | that is no part of a pair ||; a clobber >| or |& counts too) passes only when its whole command is in the whitelist of pipeCharsDenial: letters, digits and the
// characters _ . / = : , + @ % ^ -, blanks, | and ||, quoted strings with no $, backtick, backslash, ! or double quote inside, and the redirects 2>&1, >/dev/null, 2>/dev/null, > file, >> file
// and 2> file. Any other character refuses it. A command that passes is refused whole when it holds a program or a stream that the pipe feeds or that the guard cannot read: a shell or
// interpreter name, a shell-text word (eval, exec, alias, function, coproc, enable, builtin, trap; source and . anywhere), a function definition, a process substitution, the word exe
// as the last element of a path, a /dev/ or /proc/ path (but not /dev/null), an option that reads the program or a file of awk, sed or jq (-f, the long options by prefix such as
// --fil and --inc, -E -W -i -l for awk, -L for jq; see stageOptionDenial), or the word - alone in a command that holds awk, sed or jq. The position of the word does not matter.
// Only the search for `claude` at the start of a statement reads the text without the message of git commit/tag; every other rule reads the whole text.
// The last rule refuses a command with two or more expansions ($, <(, >(, and a pair of backticks counts once) anywhere in its text, the family where a program name or a launcher argument comes from
// a parameter expansion and another expansion sits in the same command (eatmydata "$SHELL" "$o" "$b"); a single expansion is not refused by it.
const { basename, dirname, isAbsolute, join, normalize, resolve } = require('node:path');
const { homedir } = require('node:os');
const { realpathSync } = require('node:fs');
const { GUARD_BLOCKED } = require('./lib/profile.cjs');
const { COMMAND_NAMES } = require('./lib/settings.cjs');

// ---- configuration: OMC_PROVIDER_GUARD (JSON) from the --settings env block; without it general values ----
const ESCAPE_RE = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const GENERAL_CREDENTIAL_PATTERN = '\\.credentials\\.json|\\/proc\\/[^\\s;|&]*\\/environ|\\.claude\\.json';
const GENERAL_FILE_CREDENTIAL_PATTERN = '\\.credentials\\.json|\\/proc\\/[^\\s/]*\\/environ|\\.claude\\.json';
const compilePattern = (source) => { try { return new RegExp(source); } catch { return new RegExp(ESCAPE_RE(source)); } };
function guardConfig(env = process.env) {
  let raw = {};
  try { const parsed = JSON.parse(env.OMC_PROVIDER_GUARD || '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed; } catch { /* bad JSON: general values */ }
  const list = (v, fallback) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : fallback);
  const blocked = new Set(list(raw.blockedCommands, [...GUARD_BLOCKED]));
  const allowed = new Set(list(raw.allowedCommands, []));
  // Paths taken from the running session: the settings copies directory under the state directory and the copy of this session.
  const derived = [];
  if (env.OMC_PROVIDER_STATE_DIR) derived.push(ESCAPE_RE(join(env.OMC_PROVIDER_STATE_DIR, 'worker-settings')));
  if (env.OMC_PROVIDER_SETTINGS_FILE) derived.push(ESCAPE_RE(env.OMC_PROVIDER_SETTINGS_FILE));
  const extra = [...derived.map(compilePattern), ...list(raw.extraProtectedPatterns, []).map(compilePattern)];
  const extraPaths = list(raw.extraProtectedPaths, []);
  const names = [...blocked].map(ESCAPE_RE).join('|');
  const launchers = [...blocked].filter((n) => COMMAND_NAMES.includes(n)).map(ESCAPE_RE).join('|'); // only the launcher files this package ships have a .cjs form
  return {
    blocked,
    allowed,
    credentials: [new RegExp(GENERAL_CREDENTIAL_PATTERN), ...extra],
    fileCredentials: [new RegExp(GENERAL_FILE_CREDENTIAL_PATTERN), ...extra],
    extraPaths,
    ownPane: /\S/.test(env.TMUX ?? '') && /\S/.test(env.TMUX_PANE ?? ''), // TMUX_PANE names the pane of the worker and TMUX the server that holds it; a capture without a target needs both (the pairing is the guard's reading of tmux, not checked against its source)
    binary: names ? new RegExp(`(^|\\/)(${names})$` + (launchers ? `|(^|\\/)(${launchers})\\.cjs$` : '')) : /(?!)/,
  };
}

const WRAPPERS = new Set(['env', 'exec', 'sudo', 'nohup', 'command', 'time', 'nice', 'stdbuf', 'setsid', 'xargs', 'timeout', 'builtin', 'ionice', 'chrt', 'taskset', 'script', 'eval', 'doas', 'su', 'unshare', 'watch', 'flock', 'strace', 'ltrace']);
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
const STOP_MESSAGE = (word) => `the command spells ${word}, a word that ends or stops processes, units, sessions or the machine, and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number greater than 1 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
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
const WINDOWS_STOP_MESSAGE = (word) => `the command spells ${word}, a Windows or PowerShell command that ends processes, services, sessions or the machine (taskkill, Stop-Process, Stop-Computer, wmic process, net stop and the like), and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number greater than 1 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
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
const SERVICE_STOP_MESSAGE = (word) => `the command spells ${word}, a service, process or container manager word that stops services, units, containers or machines (service, supervisorctl, launchctl, pm2, docker stop and the like), and the guard refuses such a word by text wherever it stands (also in quotes, a message, a path or after a redirect) without reading the command; instead use the one allowed form kill [-SIGNAL] <pid> with a literal number greater than 1 (kill 4242), search with the Read, Grep and Glob tools, choose another word in a commit message, or ask the lead to do it on the host`;
const serviceStopHit = (text, winText = text) => {
  const single = SERVICE_STOP_ANY.exec(text) || SERVICE_STOP_PATHS.exec(text) || (winText === text ? null : SERVICE_STOP_ANY.exec(winText) || SERVICE_STOP_PATHS.exec(winText));
  if (single) return SERVICE_STOP_MESSAGE(single[0]);
  if (!SERVICE_STOP_PAIR_ANY.test(text) && (winText === text || !SERVICE_STOP_PAIR_ANY.test(winText))) return null;
  const pair = (t) => { const tool = SERVICE_STOP_TOOLS.find((w) => SERVICE_STOP_PAIR_WORD.get(w).test(t)); const verb = SERVICE_STOP_VERBS.find((w) => SERVICE_STOP_PAIR_WORD.get(w).test(t)); return tool && verb ? `${tool} ${verb}` : null; };
  return pair(text) || (winText === text ? null : pair(winText));
};
// The exceptions are patterns on the WHOLE command, never on a part of it.
const NUMBER_ABOVE_ONE = '(?:[2-9]|[1-9][0-9]+)';
const KILL_PID_CALL = new RegExp(`^kill(?: -(?:[A-Z][A-Z0-9]*|[0-9]+|s [A-Za-z0-9]+|n [0-9]+))? ${NUMBER_ABOVE_ONE}(?: ${NUMBER_ABOVE_ONE})*$`);
const LITERAL_VALUE = '[A-Za-z0-9_./:@%+,=-]*';
const ASSIGNMENT_LIST = `[A-Za-z_][A-Za-z0-9_]*=${LITERAL_VALUE}(?: [A-Za-z_][A-Za-z0-9_]*=${LITERAL_VALUE})*`;
const QUIET_ENV_STATEMENTS = [new RegExp(`^export ${ASSIGNMENT_LIST}$`), new RegExp(`^(?:declare|typeset)(?: -[riaAlug]+)* ${ASSIGNMENT_LIST}$`), /^set(?: [-+][euxvCfao]+(?: (?:pipefail|errexit|nounset|xtrace))?)+$/];
const ENV_COMMAND = new RegExp(`^env ${ASSIGNMENT_LIST} ([A-Za-z0-9_./][A-Za-z0-9_./-]*(?: [A-Za-z0-9_./:=+,@% -]*)?)$`); // the exception needs a real command: the first word holds no = and starts with no -, so the last assignment (env FOO=1 BAR=2) is no command
// `ps` with the environment option: the word ps in any letter case, with an .exe suffix and also behind a path (/usr/bin/ps, ./ps, C:\Tools\PS.exe), followed in the same
// statement by an option word that holds the letter e (eww, aux e, -e, -ef, --format e): every such spelling shows the environment of the processes (procps:
// e "show the environment after command"), which holds the provider key. The option words are the words with a leading dash and the bare letter words; an
// argument or a word of another statement is not read, so ps -o pid,comm passes (ps aux | grep node is refused by the pipe rule, not by this one). The price is that a harmless option word holding e is refused too, so ps -ef is refused as well.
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
const stopHit = (text, winText = text) => {
  const stop = STOP_WORD.exec(text);
  if (stop) return STOP_MESSAGE(stop[0]);
  const service = serviceStopHit(text, winText);
  if (service) return SERVICE_STOP_MESSAGE(service);
  const windows = windowsHit(text) || (winText === text ? null : windowsHit(winText));
  if (windows) return WINDOWS_STOP_MESSAGE(windows);
  const initCall = INIT_CALL.exec(text);
  if (initCall) return STOP_MESSAGE('init');
  return ENV_WORD.test(text) || ENV_OTHER.some((re) => re.test(text)) || psEnvironmentHit(text) || (winText !== text && psEnvironmentHit(winText)) ? ENV_MESSAGE : null;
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
// A wrapper word (flock, sudo, doas, stdbuf, nice, timeout, xargs, env and the like) together with an expansion anywhere ($, a backtick, <( or >() refuses the
// whole command: the wrapper may run the program assembled from pieces (a=pri; b=ntenv; flock /dev/null "$a$b" runs printenv) and the operands of every wrapper
// are not walked (flock FILE COMMAND, sudo -u root, stdbuf -o L). A literal wrapper call (sudo ls, timeout 5 ls, flock /tmp/x ls) passes.
const WRAPPER_TEXT_WORDS = ['flock', 'sudo', 'doas', 'stdbuf', 'nice', 'ionice', 'nohup', 'timeout', 'chrt', 'taskset', 'setsid', 'unshare', 'nsenter', 'chroot', 'runuser', 'su', 'env', 'command', 'builtin', 'exec', 'time', 'xargs', 'parallel', 'watch', 'script', 'busybox', 'toybox', 'strace', 'ltrace', 'systemd-run', 'daemonize', 'dtach', 'abduco', 'entr'];
const WRAPPER_TEXT_WORD = new RegExp(`(?<![A-Za-z0-9_-])(?:${WRAPPER_TEXT_WORDS.map(ESCAPE_RE).join('|')})(?![A-Za-z0-9_-])`);
const WRAPPER_EXPANSION_MARK = /[$`]|<\(|>\(/;
const WRAPPER_EXPANSION_MESSAGE = 'a wrapper (flock, sudo, doas, stdbuf, nice, timeout, xargs, env, command, exec, watch and the like) stands in the command together with an expansion ($, a backtick, <(, >(), and the wrapper may run a program assembled from pieces ($a$b can spell printenv), so the guard cannot tell which program runs and refuses the whole command; instead write the program literally, without variables or substitutions (flock /tmp/x ls)';
const wrapperExpansionDenial = (plain) => (WRAPPER_TEXT_WORD.test(plain) && WRAPPER_EXPANSION_MARK.test(plain) ? WRAPPER_EXPANSION_MESSAGE : null);
// A program word (after assignments, redirects, wrappers, shells and launchers) built, wholly or in part, by an expansion, a glob or a brace is refused: a variable set outside the
// command can hold kill, and a glob or brace can spell kill or printenv. Words that are only arguments (echo $HOME, ls "$DIR", ls *.ts) are not touched.
const PROGRAM_MESSAGE = 'the program word is built by an expansion, a glob or a brace ($VAR, ${VAR}, $(...), a backtick, * ? [ {), and a variable or a pattern can spell kill, printenv or another program that ends processes or prints the environment, so the guard cannot tell what runs; instead write the program name literally (ls, kill 4242) and put the variable or the glob in its arguments';
const SUBSTITUTION = /\$\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)|`([^`]*)`/g;
const PROGRAM_SKIPPED = new Set([...WRAPPERS, ...SHELLS, 'jobs', 'trap', 'runuser', 'done', 'fi', 'esac', '}']);
const LAUNCHERS = new Set(['ssh', 'slogin', 'mosh', 'autossh', 'sshpass', 'rsh', 'docker', 'podman', 'kubectl', 'lxc', 'incus', 'nsenter', 'systemd-run', 'systemd-inhibit', 'busybox', 'parallel', 'chroot', 'setpriv', 'sg', 'setarch', 'linux32', 'linux64', 'x86_64', 'i386', 'ssh-agent', 'at', 'i486', 'i586', 'i686', 'athlon', 'uname26', 'numactl', 'prlimit', 'runcon', 'pkexec', 'fakeroot', 'eatmydata', 'bwrap', 'firejail', 'nsjail', 'faketime', 'unbuffer', 'torsocks', 'proxychains', 'cpulimit', 'dtach', 'rush']); // programs that run the command line behind their own words
const BUILT_WORD = /[\uE002$`*?[{]/;
const isBuilt = (w) => BUILT_WORD.test(w) && !['[', '[[', '{', '{}'].includes(w);
const programExpansionDenial = (text, nest = 0) => programExpansionScan(text, nest) || (nest === 0 ? programExpansionScan(text.replace(/\$\(|[`()]/g, ';'), 5) : null); // the second reading cuts at every substitution bracket, so a case pattern inside a substitution cannot hide the word behind it
const programExpansionScan = (text, nest) => {
  const subs = [];
  const masked = text.replace(SUBSTITUTION, (_m, a, b) => { subs.push(a ?? b); return '\uE002'; }).replace(/\$\{[^}]*\}|\$[A-Za-z_0-9@*#?!$-]+/g, '\uE002');
  // A redirect ampersand (2>&1, >&, <&, &>) is no separator: splitting at it cut `2>&1 "{print}"` into a statement that starts with a brace word.
  for (const statement of masked.split(/&&|\|\||(?<![<>])&(?!>)|[;|\n()]/)) {
    const words = statement.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const name = base(w);
      if (/^[A-Za-z_]\w*\+?=/.test(w) || SHELL_WORDS.has(w) || PROGRAM_SKIPPED.has(name) || /^[\d.,]+[smhd]?$/.test(w)) continue;
      if (w === 'for' || w === 'case' || w === 'select') { i++; continue; }
      if (/^\d*(?:&>>?|>>?|<<<?|>&|<&|<>|>\|)$/.test(w)) { i++; continue; } // a redirect operator and its target
      if (/^\d*(?:&>|[<>])/.test(w) || w.startsWith('-')) continue;
      if (isBuilt(w)) return PROGRAM_MESSAGE;
      const rest = words.slice(i + 1);
      if (LAUNCHERS.has(name) && rest.some(isBuilt)) return PROGRAM_MESSAGE;
      for (let j = 0; j < rest.length; j++) if (/^-(?:exec|execdir|ok|okdir)$/.test(rest[j]) && rest[j + 1] !== undefined && isBuilt(rest[j + 1])) return PROGRAM_MESSAGE;
      break;
    }
  }
  if (nest > 4) return null;
  for (const inner of subs) { const d = programExpansionScan(inner, nest + 1); if (d) return d; }
  return null;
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
// A member of a word (between slashes or backslashes, or the whole word) that only a glob or a brace builds (`*`, `?`, `[..]` and `{a,b}`, in any mix, with no letter beside them;
// a digit is no letter) can spell any name, a protected path or kill, and the guard cannot tell which name the shell picks, so the word is refused wherever it stands (a wrapper or an
// argument alike). Examples: `/*/[p-p]*[n-n][v-v]`, `cat /pro?/self/[e-e]*[o-o][n-n]` (the member `[e-e]*[o-o][n-n]`), `cat /pro?/self/[]e]*[o-o][n-n]` (a ] first in a bracket
// expression is a member character), `cat /pro?/self/{{e,e}{n,n},x}` (braces to a fixed point), `dist/*`, `ls *`, `ls 1*`, `ls [a-z]*`, `flock /tmp/x /bin/{k,k}{i,i}`.
// A member with a letter beside its wildcards (`*.md`, `src/k*.ts`, `x[0-9]*`) is not refused here: the name rules judge it, and they match a built word only against the names of the stop and environment lists.
// The text is read by the quoting rules of the shell (readCommandText): a quoted glob character is a plain character only when no expansion outside quotes stands in its command, so
// `git commit -m "fix * bug"` and `grep '^[0-9]+' "$f"` pass, while `grep '^[0-9]+$' $f` and `p='/pro?/self/[e-e]*[o-o][n-n]'; cat $p` are refused (an unquoted value is globbed).
// The caller takes the quotes off in shell text (shellTextOf), where the quoted text is run by a shell (bash <<< '{k,k}{i,i}' is refused). A variable is removed before the members are read:
// `$DIR/*.md` passes, `$DIR/*` is refused, and the word of ${X:-...} is read. The price is listed in docs.
const WILDCARD_MEMBER_MESSAGE = 'a member of a word (between slashes, or the whole word) is built only by a glob or a brace (*, ?, [..] or {a,b}, in any mix, with no letter beside them; a digit is no letter), and such a member can spell any name, a protected path or a program that ends processes, so the guard cannot tell which file or program the word reaches; instead put a letter beside the wildcards (ls dist/*.js, ls *.md), name the directory literally (ls dist), or give the pattern to a program in quotes outside shell text (grep "^[0-9]+$" f)';
// The quoting rules of the shell, read left to right in one pass (no regex over the quotes). Outside quotes a backslash escapes the next character, and \' and \" are plain
// characters; a single quote runs to the next single quote and nothing expands in it; a double quote runs to the next double quote, a backslash in it escapes only " \ $ ` and a newline,
// and $ and a backtick expand in it. Outside quotes an expansion's value is word-split and globbed, so the quoted glob characters of its command are no plain characters then.
// A # that starts a word is a comment to the end of its line, read as plain text. A here-document sign (<<) or a quote that never closes makes the whole text read again with plain
// quotes: the body of a here-document is data, and a quote in it must not open a span that hides the glob after it. ${NAME:-word} keeps its word (globbed when the expansion is
// unquoted); ${NAME/pattern/word} keeps the word after the second slash (the pattern before it is no word); the other pattern operators (% # ^ ,) and the offsets keep no word. A substitution is a scope of its own: its quotes are read there, and its words are judged with the scope it sits in.
const GLOB_CHARS = '*?[]{}';
const SCAN_DEPTH = 32; // the substitutions nested deeper than this are refused (the scan is recursive)
const SCAN_DEPTH_MESSAGE = 'the command nests substitutions deeper than the analysis limit of the guard (32 levels), so the guard cannot read every word; simplify the command';
const PARAM_HEAD = /[!#]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])?(?::?[-=?+]|:|\/\/?[#%]?|[%#^,]{1,2})?/y; // the name and the operator of ${...}, read from the text after ${; the slash operators (/, //, /#, /%) are followed by a pattern and a word
const newScope = () => ({ out: [], quoted: [], bodies: [], expansion: false });
// Reads the text from index i into the scope up to the closing character close (')' of $(...), '}' of ${...}; '' reads to the end) met outside the quotes the reading began
// with (dq: it begins inside double quotes). Returns the index after the closing character. A quoted glob character is kept in scope.quoted for the released decision.
// slashWord (the word of ${NAME/pattern/word}): the first unquoted slash at the top level of the reading ends the pattern, and the rest is read into slashWord.
const readShell = (text, i, close, dq, scope, ctx, depth, slashWord = null) => {
  if (depth > SCAN_DEPTH) { ctx.deep = true; return text.length; }
  const entry = dq;
  const open = close === ')' ? '(' : close === '}' ? '{' : '';
  const put = (ch, quoted) => { if (quoted && GLOB_CHARS.includes(ch)) scope.quoted.push(scope.out.length); scope.out.push(ch); };
  let level = 0; // the brackets of the same kind opened inside this reading
  while (i < text.length) {
    const c = text[i];
    if (close && c === close && dq === entry) {
      if (level === 0) return i + 1;
      level--;
    } else if (open && c === open && !dq) {
      level++;
    }
    if (c === '$' && text[i + 1] === "'" && !dq && !ctx.plain) { // $'...' is ANSI C quoting (not a single-quoted span inside another quote): a backslash escapes the next character, and the span ends at the next unescaped quote
      let k = i + 2;
      while (k < text.length && text[k] !== "'") k += text[k] === '\\' ? 2 : 1;
      if (k >= text.length) { ctx.unclosed = true; put(c, false); i++; continue; }
      for (let m = i + 2; m < k; m++) put(text[m], true);
      i = k + 1;
      continue;
    }
    if (c === "'" && !dq && !ctx.plain) {
      const end = text.indexOf("'", i + 1);
      if (end < 0) { ctx.unclosed = true; put(c, false); i++; continue; }
      for (let k = i + 1; k < end; k++) put(text[k], true);
      i = end + 1;
      continue;
    }
    if (c === '/' && slashWord && !dq && level === 0) { scope = slashWord; slashWord = null; i++; continue; } // the pattern of ${NAME/pattern/word} ends here; the word is read into the scope of the expansion
    if (c === '"' && !ctx.plain) { dq = !dq; i++; continue; }
    if (c === '\\') {
      const n = text[i + 1];
      if (n === undefined) { put(c, false); i++; continue; }
      if (dq) {
        if (n === '\n') { i += 2; continue; }
        if ('"\\$`'.includes(n)) { put(n, false); i += 2; continue; }
        put(c, false); i++; continue;
      }
      if (n === "'" || n === '"') { put(n, false); i += 2; continue; }
      put(c, false); put(n, false); i += 2; continue; // an unquoted escaped character keeps its wildcard (the price of the rule)
    }
    if (c === '$' && i + 1 < text.length) {
      const n = text[i + 1];
      if (n === '(' && text[i + 2] === '(') { // $((...)) is arithmetic: the text is no pathname (its * is a product, not a glob), but a substitution inside it still runs and is read
        if (!dq) scope.expansion = true;
        const arithmetic = newScope();
        i = readShell(text, i + 3, ')', false, arithmetic, ctx, depth + 1);
        if (text[i] === ')') i++; // the second closing parenthesis of the pair
        scope.bodies.push(...arithmetic.bodies);
        continue;
      }
      if (n === '(') {
        if (!dq) scope.expansion = true;
        const body = newScope();
        scope.bodies.push(body);
        i = readShell(text, i + 2, ')', false, body, ctx, depth + 1);
        continue;
      }
      if (n === '{') {
        if (!dq) scope.expansion = true;
        PARAM_HEAD.lastIndex = i + 2;
        const head = PARAM_HEAD.exec(text)[0];
        const from = i + 2 + head.length;
        if (/:?[-=?+]$/.test(head)) {
          i = readShell(text, from, '}', dq, scope, ctx, depth + 1);
        } else if (head.includes('/')) { // ${NAME/pattern/word}: the pattern is no word; the word after the second slash is read as a word (an unquoted one is globbed)
          const cut = newScope();
          i = readShell(text, from, '}', dq, cut, ctx, depth + 1, scope);
          scope.bodies.push(...cut.bodies);
        } else {
          const cut = newScope(); // a pattern or an offset: its word is no glob, its substitutions still are read
          i = readShell(text, from, '}', dq, cut, ctx, depth + 1);
          scope.bodies.push(...cut.bodies);
        }
        continue;
      }
      if (/[A-Za-z_]/.test(n)) { if (!dq) scope.expansion = true; i += 2; while (i < text.length && /\w/.test(text[i])) i++; continue; }
      if (/[0-9@*#?!$-]/.test(n)) { if (!dq) scope.expansion = true; i += 2; continue; }
      if (n === '[') { if (!dq) scope.expansion = true; const e = text.indexOf(']', i + 2); i = e < 0 ? text.length : e + 1; continue; } // an arithmetic expansion
    }
    if (c === '`') {
      if (!dq) scope.expansion = true;
      const end = text.indexOf('`', i + 1);
      if (end < 0) ctx.unclosed = true;
      const body = newScope();
      scope.bodies.push(body);
      readShell(text.slice(i + 1, end < 0 ? text.length : end), 0, '', false, body, ctx, depth + 1);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '#' && !dq && (i === 0 || /[\s;&|()<>]/.test(text[i - 1]))) { // a comment: to the end of its line, read as plain text
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      for (let k = i; k < stop; k++) put(text[k], false);
      i = stop;
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && !dq) {
      if (text[i + 2] === '<') { put(c, false); put(c, false); put(c, false); i += 3; continue; } // a here-string is no here-document
      ctx.heredoc = true;
      put(c, false); put(c, false); i += 2;
      continue;
    }
    put(c, dq);
    i++;
  }
  if (close || dq) ctx.unclosed = true;
  return text.length;
};
// The first reading keeps the quotes; a reading that met a quote which never closes or a here-document sign is read again with every quote plain.
const readWord = (text, plain) => {
  const ctx = { plain, unclosed: false, heredoc: false, deep: false };
  const scope = newScope();
  readShell(text, 0, '', false, scope, ctx, 0);
  return { ctx, scope };
};
const readCommandText = (text) => {
  const first = readWord(text, false);
  return first.ctx.unclosed || first.ctx.heredoc ? readWord(text, true) : first;
};
// The members of the words of one scope (the glob characters masked by maskGlobs): a member with a wildcard and no letter is refused.
const memberDenial = (text) => {
  for (const word of maskGlobs(text).split(/[\s;&|()<>{}]+/)) {
    for (const member of word.split(/[\/\\]/)) {
      if (/[\uE000\uE001]/.test(member) && !/\p{L}/u.test(member)) return WILDCARD_MEMBER_MESSAGE;
    }
  }
  return null;
};
// The glob rule of one scope (a command or a substitution body): a quoted glob character stays a plain character only when neither this scope nor a scope it sits in holds an
// expansion outside quotes (released); the words of the scope are then judged by memberDenial, and so are the words of its substitution bodies.
const scopeDenial = (scope, released) => {
  const rel = released && !scope.expansion;
  if (rel) for (const k of scope.quoted) scope.out[k] = '_';
  const denial = memberDenial(scope.out.join(''));
  if (denial) return denial;
  for (const body of scope.bodies) { const inner = scopeDenial(body, rel); if (inner) return inner; }
  return null;
};
const wildcardMemberDenial = (text) => {
  const { ctx, scope } = readCommandText(text);
  return ctx.deep ? SCAN_DEPTH_MESSAGE : scopeDenial(scope, true);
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
const credentialGlobDenial = (plain) => {
  for (const word of maskGlobs(plain).split(/[\s;&|()<>{}`=]+/)) {
    if (!/[\uE000\uE001]/.test(word)) continue;
    for (const member of word.split(/[/\\]/)) {
      if (CREDENTIAL_FILE_NAMES.some((name) => (!name.startsWith('.') || member.startsWith('.') || member.startsWith('\uE001')) && builtGlobMatch(member, name))) return CREDENTIAL_GLOB_MESSAGE;
    }
  }
  return null;
};
const EXTGLOB = /extglob|[\w/.][+@!?*]\(/;
const EXTGLOB_MESSAGE = 'an extended glob group (+( @( !( ?( *( ) or extglob builds the name of a program from a pattern, so the guard cannot tell which program runs; instead write the name of the program literally';
const XARGS_MESSAGE = 'xargs stands in the command together with a replacement option (-I, -i, --replace), a shell or interpreter word (sh, bash, zsh, dash, ksh, fish, pwsh, powershell, cmd, eval, python, python3, node, perl, ruby, env), a wrapper word (nice, nohup, timeout, sudo, stdbuf, setsid and the like), a launcher word (setarch, prlimit, setpriv, runcon, numactl, fakeroot, eatmydata, linux64, i386 and the like) or the option -c, and then the text xargs reads from its input stream decides which program or shell body runs, a stream the guard does not see (printf with pri ntenv piped into xargs -I % sh -c % runs printenv); instead give xargs one literal program and no shell, wrapper or launcher (xargs ls, xargs grep foo), or ask the lead';
const XARGS_WORD = /(?<![A-Za-z0-9_-])xargs(?![A-Za-z0-9_-])/;
const SHELL_BODY_WORD = '(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|eval|python3|python|node|perl|ruby|env)';
const XARGS_TRIGGER = new RegExp(`(?<![\\w-])(?:-[IiJ]|--replace)(?:=[^\\s]*)?|(?<![\\w-])-c(?![\\w-])|(?<![A-Za-z0-9_-])${SHELL_BODY_WORD}(?![A-Za-z0-9_-])`);
// A wrapper word in the words that follow xargs (up to the next separator) counts like a shell word: the wrapper runs the program that the input stream names.
const XARGS_ARGUMENTS = /(?<![A-Za-z0-9_-])xargs(?![A-Za-z0-9_-])([^;&|\n()`]*)/g;
// The runner words after xargs: the wrapper words and the launchers (setarch, prlimit, setpriv, runcon, numactl, fakeroot, eatmydata, linux64, i386 and the like) run the program
// that the input stream names, so both lists count.
const XARGS_RUNNER_WORD = new RegExp(`(?<![A-Za-z0-9_-])(?:${[...WRAPPER_TEXT_WORDS, ...LAUNCHERS].map(ESCAPE_RE).join('|')})(?![A-Za-z0-9_-])`);
const xargsDenial = (visible) => (XARGS_WORD.test(visible) && (XARGS_TRIGGER.test(visible) || [...visible.matchAll(XARGS_ARGUMENTS)].some((m) => XARGS_RUNNER_WORD.test(m[1]))) ? XARGS_MESSAGE : null);
// find with -exec, -execdir, -ok or -okdir runs the command behind the option, so when the same text holds a shell or interpreter word, the option -c or an expansion ($, a backtick, <(, >(), the body that runs is written outside the view of the guard and the whole command is refused (the thread: cmd=$(printf '\x6b\x69\x6c\x6c -9 -1'); find . -maxdepth 0 -exec bash -c "$cmd" \; runs the decoded kill); a literal program (find . -name '*.ts' -exec ls {} \;) passes.
const FIND_WORD = /(?<![A-Za-z0-9_-])find(?![A-Za-z0-9_-])/;
const FIND_EXEC_OPTION = /(?<![\w-])-(?:exec|execdir|ok|okdir)(?![\w-])/;
const FIND_TRIGGER = new RegExp(`(?<![\\w-])-c(?![\\w-])|(?<![A-Za-z0-9_-])${SHELL_BODY_WORD}(?![A-Za-z0-9_-])`);
const FIND_EXEC_MESSAGE = 'find stands in the command together with -exec, -execdir, -ok or -okdir and a shell or interpreter word (sh, bash, zsh, dash, ksh, fish, pwsh, powershell, cmd, eval, python, python3, node, perl, ruby, env), the option -c or an expansion ($, a backtick, <(, >(), and the program behind the option runs the shell body, which the guard cannot read (find . -exec bash -c "$body" \\; runs the body); instead give find one literal program (find . -name "*.ts" -exec ls {} \\;), or ask the lead';
const findExecDenial = (visible) => (FIND_WORD.test(visible) && FIND_EXEC_OPTION.test(visible) && (FIND_TRIGGER.test(visible) || WRAPPER_EXPANSION_MARK.test(visible)) ? FIND_EXEC_MESSAGE : null);

// ANSI C quoting ($'...') decodes the escapes before the shell sees them, so a command name can hide there ($'\x6b\x69\x6c\x6c' is kill): the span is decoded in the text the word rule reads.
const ANSI_C_SPAN = /\$'((?:[^'\\]|\\[\s\S])*)'/g; // every escape is read, also a backslash before a line terminator, so a span always runs to its closing quote
const ANSI_C_ESCAPE = /\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|c([\s\S])|([\s\S]))/g;
// The numeric escapes (\0, \101, \x41, \u0041, \U00000041) are decoded to the character they name, and a NUL is dropped: Bash drops it while it joins the word (k$'\0'ill runs kill).
// A control escape (\cX) and a value above U+10FFFF stay as written; the residuals are named in docs/HOOKS.md.
const ANSI_C_NAMED = { n: '\n', t: '\t', r: '\r', e: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v' };
const decodeAnsiCBody = (body) => body.replace(ANSI_C_ESCAPE, (whole, oct, hex, u4, u8, cc, e) => { // the characters the process receives for the body of one $'...' span; a NUL stays as a NUL char
  const code = oct !== undefined ? parseInt(oct, 8) : hex !== undefined ? parseInt(hex, 16) : u4 !== undefined ? parseInt(u4, 16) : u8 !== undefined ? parseInt(u8, 16) : cc !== undefined ? cc.charCodeAt(0) & 0x1f : -1;
  if (code >= 0) return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  return e in ANSI_C_NAMED ? ANSI_C_NAMED[e] : `\\${e}`;
});
// The worker channel of the team mode, as OMC renders it to a worker (src/team/worker-bootstrap.ts, src/team/runtime-v2.ts): the whole instruction is `omc` or `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs`,
// `team api`, one verb of the closed list of the verbs a worker is told to call, `--input` with ONE word (in single quotes, or in double quotes without $ and backtick, a backslash only before " or \) and
// optionally `--json`, and nothing else. Only that instruction is exempt from the kill text rule and the tmux rule; every other rule reads it.
const TEAM_API_VERBS = ['claim-task', 'transition-task-status', 'mailbox-list', 'mailbox-mark-delivered', 'read-task', 'release-task-claim', 'renew-task-claim', 'send-message', 'write-task-checkpoint'];
const TEAM_API_CHANNEL = new RegExp(`^(?:omc|node "\\$CLAUDE_PLUGIN_ROOT"/bridge/cli\\.cjs) team api (?:${TEAM_API_VERBS.join('|')}) --input (?:'[^']*'|"(?:[^"\\\\$\`]|\\\\["\\\\])*")(?: --json)?$`);
// An instruction that starts like the worker channel but is not exactly its form: the refusal of the built program name gets the advice that fits `omc team api` (it takes the JSON as the --input word only, not as a file).
const TEAM_API_PREFIX = /^(?:omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api(?![\w-])/;
const TEAM_API_INPUT_MESSAGE = `this instruction starts like the worker channel (omc team api) but is not exactly its form, so the guard reads it as any other command and refuses a word that an expansion or a glob builds ($, backtick, * ? [ {, ~ inside the word); omc team api takes the JSON only as the word behind --input, not as a file; instead put the JSON in single quotes (omc team api <verb> --input '{"team_name":"t",...}' [--json], one verb of: ${TEAM_API_VERBS.join(', ')}) and run no other command in the same instruction; the JSON in double quotes passes only without $ and backtick`;
const GLUE = '\x1f'; // the byte the whitespace of a quoted span becomes, so the span stays one word
const keepWord = (span) => (/\s/.test(span) && !/[;&|`(){}<>\n]/.test(span) ? span.replace(/\s/g, GLUE) : span);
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
// An escape of ANSI C quoting that the decoder does not handle is refused on doubt: Bash decodes an unknown control escape (\cX and the like, \c@ is NUL) into a control
// character that truncates or glues the word when the command runs ($'printenv\c@ignored' execs printenv), while the decoder keeps the two letters and the word rule reads
// past the join (printenvc@ignored). Every $'...' span with an escape outside the named set (\n \t \r \\ \' \" \a \b \e \E \f \v) is refused, and so is every numeric escape (\0 to \777, \xHH, \uHHHH, \UHHHHHHHH) without computing its value; the plain quoted spelling of the same text passes.
const ANSI_C_DECODED_ESCAPE = /\\[ntrabefvE'\\"]/g;
const ANSI_C_ESCAPE_MESSAGE = "the command holds $' and an escape the guard does not read: a numeric escape (\\0 to \\777, \\xHH, \\uHHHH, \\UHHHHHHHH) or \\cX anywhere in the command, or an escape outside the named set (\\n \\t \\r \\\\ \\' \\\" \\a \\b \\e \\E \\f \\v). Bash drops the NUL of a \\0 escape while it joins the word (dec$'\\0'lare runs declare) and turns an unknown control escape (\\cX) into a control character that truncates or glues the word ($'printenv\\c@ignored' runs printenv), so the word the guard reads is not the word that runs; instead write the text as a plain quoted string ('...')";
const ansiCEscapeDenial = (text) => {
  // the pairing of ANSI_C_SPAN is not trusted: a quote spliced as '\'' or a backslash doubled in double quotes moves an escape out of the span that the regex pairs
  if (/\$'/.test(text) && /\\[0-7xXuUc]/.test(text)) return ANSI_C_ESCAPE_MESSAGE; // a $' anywhere and an escape anywhere in the command
  for (const span of text.matchAll(ANSI_C_SPAN)) {
    if (span[1].replace(ANSI_C_DECODED_ESCAPE, '').includes('\\')) return ANSI_C_ESCAPE_MESSAGE;
  }
  return null;
};

// A command longer than MAX_COMMAND_CHARS is refused before any text scan: the word rules read every position of the text, and a long word (echo followed by
// 60000 letters and kill -9 -1) can push the scan past the 10 s limit of the hook, so the denial would arrive too late and the command would run. The way out
// is the Write tool: save the script in a file and run it with a short command.
const MAX_COMMAND_CHARS = 16384;
const COMMAND_TOO_LONG_MESSAGE = 'the command is longer than 16384 characters, and the guard reads every command as text before it answers, so a command this long can outlast the 10 s limit of the hook and run unchecked; instead save the script in a file with the Write tool and run it with a short command (bash script.sh)';
// A NUL byte in the command text (a JSON \u0000 in the input) is refused: the shell drops a NUL from the text it reads, so the word that runs differs from the word the guard reads.
const NUL_MESSAGE = 'the command holds a NUL byte, which a shell drops from the text it reads (a NUL between dec and lare runs declare), so the word that runs is not the word the guard reads; instead remove the byte and write the text as a plain quoted string';
// A nested shell (or a builtin such as trap or source that runs shell text) runs a body that the outer command builds: the outer shell turns $, quotes and backslashes into the
// inner text (bash -c "k\$'\\0'ill" gives the inner shell k$'\0'ill), and a substitution builds any text. The guard reads only the outer text, so a nested shell word with
// a dollar sign, a backtick or <( in the command is refused whole: a dollar sign is the only way the outer text builds a $' for the inner shell (the quotes and the backslashes can come
// from printf or a variable, so they are not tested); a literal body (bash -c 'echo hi') passes. The option -c counts as a nested shell word: any option with one dash, letters only and a lower-case c (-lc, -ec, -cx; also -czf or -ctime, a price), read linearly.
const SHELL_NAMES = 'sh|bash|zsh|dash|ksh|ash|mksh|yash|rbash|fish|pwsh|powershell|tcsh|csh|elvish|nu|xonsh|posh|oksh|lksh';
const NESTED_SHELL_WORD = new RegExp(`(?<![A-Za-z0-9_.-])(?:${SHELL_NAMES}|eval|ssh|trap|source)[-0-9.]*(?![A-Za-z0-9_-])`);
// The option -c that hands a command body to a shell or to a launcher the guard does not list (eatmydata "$SHELL" -c "..."), in a cluster too; linear: a dash starts it only after a blank or a punctuation mark
const NESTED_SHELL_OPTION = /(?<![\w-])-(?=[A-Za-z]*c)[A-Za-z]+(?![\w-])/;
const NESTED_SPLICE_MESSAGE = "a nested shell or a builtin that runs shell text (sh, bash, zsh, dash, ksh, ash, mksh, yash, rbash, fish, pwsh, powershell, tcsh, csh, elvish, nu, xonsh, posh, oksh, lksh, eval, ssh, trap, source and . in the position of a command), the option -c (also in a cluster such as -lc), an interpreter (perl, node, python, ruby, php, lua, tclsh and the like, also with a version or a path), or a program text (awk, gawk, sed, gsed, jq and the like) stands in the command together with a dollar sign, a backtick, <( or >(: the outer text builds the body that the inner one runs (bash -c \"k\\$'\\\\0'ill\" gives the inner shell k$'\\0'ill), and the guard reads only the outer text, so it cannot tell which program runs; instead write the body of the nested shell without $ (bash -c 'echo hi'), run the program directly (ls, not bash -c 'ls'), keep the variable out of the command, or give a question to provider-advisor on standard input (provider-advisor < question.md)";
// An interpreter runs the text it is given, and the text can come from any option (-e, -0777ne, -M, -m, -R, --import), from its input (<<, <<<) or from a file. The rule does not list
// the options that carry the body: the name decides. An interpreter name (by its base name, behind a path or a launcher, with a version: python3.12, perl5.36) with a dollar sign,
// a backtick or <( anywhere in the command is refused, whatever the options. A call without an expansion passes (perl -e 'print 1', python3 script.py), and so does a literal file name.
const INTERPRETER_NAMES = 'python|pypy|ipython|perl|ruby|php|lua|luajit|node|nodejs|deno|bun|tclsh|raku|julia|Rscript|groovy|runghc|ghci|scala|tsx|ts-node|jruby|micropython|bpython|pythonw|octave|emacs|elixir|erl|sbcl|racket|jshell|ed|dc|sqlite3|gdb';
const INTERPRETER_WORD = new RegExp(`(?<![A-Za-z0-9_.-])(?:${INTERPRETER_NAMES})[-0-9.]*(?![A-Za-z0-9_-])`);
// awk, sed, jq and their variants take their program text from the first argument, or after an option such as -n: with an expansion in the command that text is a body the guard cannot read
const PROGRAM_TEXT_WORD = /(?<![A-Za-z0-9_.-])(?:g?awk|mawk|nawk|sed|gsed|jq|gojq)[-0-9.]*(?![A-Za-z0-9_-])/;
// A comment (# after a blank, a start or a separator) or a heredoc (<<) with a quote after it: the scanner reads the quote of the comment or of the heredoc body as a quote, so
// the statements and stages after it are cut in the wrong place (printf p | # it's, then awk -F';' -f prog.awk; A='1 2' . after such a comment). In nestedShellDenial such a text counts a dot or source anywhere as a command; a command with a pipe sign is refused by the whitelist of the pipe rule instead.
// Linear reads of the two tests (a regex with [^\n]* or [\s\S]* after each start is quadratic on a text of many # or << with no quote after them). The first << of the text has the
// most text after it, so a quote after any << is a quote after the first one; a # starts a comment after a start, a line break or a separator, and the first such # of a line has the most
// text after it, so the line holds a quote after one of them when the first one has one.
const COMMENT_START = /(?:^|[\s;&|()])#/;
const commentOrHeredocQuote = (text) => {
  const heredoc = text.indexOf('<<');
  if (heredoc >= 0 && /["']/.test(text.slice(heredoc))) return true;
  return text.split('\n').some((line) => {
    const start = COMMENT_START.exec(line);
    return start !== null && /["']/.test(line.slice(start.index));
  });
};
// The word . or source anywhere in the text (a dot or source that the scan above cannot place, read on the text with the quotes taken off).
const DOT_OR_SOURCE_ANYWHERE = /(?:^|[\s;&|()`{])(?:\.|source)(?=\s|$)/;
// A backslash before a line break is removed from joined, so a comment that ends in a backslash would run on into the next line in this reading. bash ends a comment at the
// line break, so a dot or source on that line is a command: a comment with a backslash at a line end and a dot or source anywhere is refused.
const CONTINUED_COMMENT_MESSAGE = 'a comment (#) in a command whose line ends with a backslash, with a dot or source in the same command: the guard joins the next line to the comment, but bash ends a comment at the line break, so the dot or source on the next line is a command of its own; instead drop the comment, or write the command on one line without the backslash';
// A word that only wildcards build: `*`, `?` and `[..]` with the separators `.`, `/` and `\` between them and no letter or digit (`*`, `/???/[k-k][i-i][l-l][l-l]`, `[0-9.]*`); a word with
// a letter (`*.md`) is no such word. A nested shell or a dot that runs text with such a word expands it into a program name that the guard cannot read.
const WILDCARD_ONLY_WORD = /^(?:[*?./\\]|\[[^\]\s[]+\])+$/;
const wildcardOnlyWord = (text) => text.split(/[\s;&|()<>{}`]+/).some((w) => /[*?[]/.test(w) && WILDCARD_ONLY_WORD.test(w));
const NESTED_WILDCARD_MESSAGE = 'a nested shell or a builtin that runs shell text (sh, bash, zsh, dash, ksh, ssh, eval, trap, source or . in the position of a command) stands in the command together with a word that only wildcards build (*, ?, [..] with . or / between them, such as * or /???/[k-k][i-i][l-l][l-l]): the shell expands that word into a program name the guard cannot read, and wildcards can spell kill or printenv; instead write the program name literally, give the pattern a letter (ls *.md), or keep the pattern out of the shell text';
// The shell text of a command: a nested shell word, the option -c (its argument is a body that a shell runs: flock x -c 'rm dist/*', script -qc, su -c, runuser -c), or a dot or source in the
// position of a command. The quotes of such a command are read as shell text (bash <<< '...' runs the text, and so does the argument of -c).
const shellTextOf = (joined, plain) => NESTED_SHELL_WORD.test(plain) || NESTED_SHELL_OPTION.test(plain) || dotOrSourceCommand(decodeAnsiC(joined)) || dotOrSourceCommand(plain);
const nestedShellDenial = (joined, plain, raw) => {
  if (raw.includes('#') && /\\\n/.test(raw) && DOT_OR_SOURCE_ANYWHERE.test(raw.replace(/["'\\]/g, ''))) return CONTINUED_COMMENT_MESSAGE;
  const body = NESTED_SHELL_WORD.test(plain) || NESTED_SHELL_OPTION.test(plain) || PROGRAM_TEXT_WORD.test(plain) || INTERPRETER_WORD.test(plain) || dotOrSourceCommand(decodeAnsiC(joined)) || dotOrSourceCommand(plain) || (commentOrHeredocQuote(joined) && DOT_OR_SOURCE_ANYWHERE.test(plain)); // . in the position of a command counts like source; behind a comment or heredoc with a quote, a dot or source anywhere counts
  if (!body) return null;
  if (joined.includes('$') || /`|<\(|>\(/.test(joined)) return NESTED_SPLICE_MESSAGE; // a process substitution in either direction hands its text to the nested shell
  const shellText = shellTextOf(joined, plain);
  return shellText && wildcardOnlyWord(plain) ? NESTED_WILDCARD_MESSAGE : null;
};
// The pipe rule. A command whose text holds a pipe sign (a | that is no part of a pair ||, a pair with a backslash before it counts too; a | in quotes, the clobber >| and |& count too) passes only when its whole raw text is in
// the whitelist of pipeCharsDenial: the characters A-Z a-z 0-9 _ . / = : , + @ % ^ -, blanks and tabs; the signs | and ||; a single-quoted string with no apostrophe inside; a
// double-quoted string with no dollar sign, backtick, backslash, ! or double quote inside; and the redirects 2>&1, >/dev/null, 2>/dev/null, > file, >> file and 2> file, the file a
// word of the same characters. Anything else refuses the command, so a passing text has no expansion, comment, heredoc, glob, group, background, separator or line break outside
// quotes: its stages are the pieces between the pipe signs. Then, with the quotes and the backslashes taken off, the command is refused for a name of a shell or an interpreter
// (the lists of the name rule, with a version or a path), a word that runs shell text in this shell (eval, exec, alias, function, coproc, enable, builtin, trap and source
// anywhere), a function definition (name()), a process substitution (<( or >( inside quotes), the word exe as the last element of a path (/proc/self/exe, ./exe), the word .
// anywhere, a /dev/ or /proc/ path (but not /dev/null), an option of awk, sed or jq that reads the program or a file (stageOptionDenial), and the word - alone
// in a command that holds awk, sed or jq. The guard does not read the program that a pipe feeds, so none of these passes. A name takes its version (python3.12, perl5.36)
// and a .exe suffix; a dot that starts another word ends it, so ed.txt, node.log and bun.lockb are files, not names.
const PIPE_NAME = new RegExp(`(?<![A-Za-z0-9_.-])(?:${SHELL_NAMES}|${INTERPRETER_NAMES})[-0-9.]*(?:\\.exe)?(?![A-Za-z0-9_.-])`);
const PIPE_KEYWORD = /(?<![A-Za-z0-9_.-])(?:eval|exec|alias|function|coproc|enable|builtin|trap|source)(?![A-Za-z0-9_.-])/;
// name() after a pipe sign: the match starts at the first character of a run of word, dot and dash characters (the lookbehind), so 1foo(), x.foo(), .f() and -f() all count,
// and the scan stays linear on a long run: a run starts once, and a start inside the run is no start
const PIPE_FUNCTION_DEFINITION = /(?<![\w.-])[\w.-]*\w\s*\(\s*\)/;
const PIPE_SUBSTITUTION = /<\(|>\(/;
// The word exe as the last element of a path (/proc/self/exe, ./exe, /proc//self/exe, /proc/self/task/1/exe). The match is the path form (?:\S*/)?exe with the lookbehind
// on the word start; the path prefix is not matched, because a bounded lookbehind keeps the scan linear on a long path.
const PIPE_EXE_WORD = /(?<![\w.-])exe(?![\w-])/;
// The words a shell reads before the word that names the command of a statement: they do not end the position of a command.
const COMMAND_PREFIX_WORD = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time', 'command']);
const REDIRECT_OPERATOR = /^\d*(?:&>>?|>>?|<<?<?|>&|<&|<>|>\|)$/; // the operator alone; its target is the next word
const REDIRECT_ATTACHED = /^\d*(?:&>|[<>])/;
const DOT_OR_SOURCE_WORD = /^(?:\.|source)$/;
// The text cut at the separators that stand outside quotes and backslash escapes: a quoted span keeps its separators in its piece, and an escaped character is no separator.
// separatorAt(text, i) gives the length of the separator at i (0 for none). Each piece comes with `end`, the index of the separator that ends it (text.length for the last piece).
const splitOutsideQuotes = (text, separatorAt) => {
  const pieces = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"') i++;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    const n = separatorAt(text, i);
    if (n > 0) { pieces.push({ piece: text.slice(start, i), end: i }); start = i + n; i += n - 1; }
  }
  pieces.push({ piece: text.slice(start), end: text.length });
  return pieces;
};
// The separators of a pipe stage: a pipe sign, a semicolon and a line break, and a background & (not the & of 2>&1, >&, <& and &>). The | of the clobber operator >| is no separator.
const stageSeparatorAt = (text, i) => {
  const ch = text[i];
  if (ch === '|') return text[i - 1] === '>' ? 0 : 1;
  if (ch === ';' || ch === '\n') return 1;
  return ch === '&' && text[i - 1] !== '<' && text[i - 1] !== '>' && text[i + 1] !== '>' ? 1 : 0;
};
// The separators of a statement: the stage separators and the group, subshell and backtick signs.
const statementSeparatorAt = (text, i) => ('(){}`'.includes(text[i]) ? 1 : stageSeparatorAt(text, i));
// The words of a piece: a blank outside quotes and escapes splits, a quoted or escaped blank does not; the quotes and the backslashes are taken off each word.
const quotedWords = (piece) => splitOutsideQuotes(piece, (text, i) => (/\s/.test(text[i]) ? 1 : 0)).map(({ piece: w }) => w.replace(/["'\\]/g, '')).filter(Boolean);
// The word . or source in the position of a command: the first word of a statement, after the prefixes above.
const dotOrSourceCommand = (text) => {
  for (const { piece } of splitOutsideQuotes(text, statementSeparatorAt)) {
    const words = quotedWords(piece);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (REDIRECT_OPERATOR.test(w)) { i++; continue; } // a redirect operator and its target
      if (REDIRECT_ATTACHED.test(w) || w.startsWith('-') || /^[A-Za-z_]\w*=/.test(w) || COMMAND_PREFIX_WORD.has(w)) continue;
      if (DOT_OR_SOURCE_WORD.test(w)) return true;
      break;
    }
  }
  return false;
};
const PIPE_STAGE_SEPARATOR = /\|\||(?<!>)\||[;&\n()]/;
// The long options that read a program or a source file. GNU getopt_long (awk and sed) takes an unambiguous prefix of a long option too: --fil is --file, --inc is --include and
// --e is --exec, so a word --X (with or without =value, X at least one letter) names the option when X is a prefix of one of these names. One list serves the three programs: sed --e
// is refused too (a prefix of exec), while --exp and --in-place pass. jq matches its long options by exact name (its isoption is a strcmp), so its names count whole: --rawfile,
// --slurpfile and --argfile read files and --library-path names the module directory; --slurp, --raw-output, --arg and --args are other options and pass. jq's --run-tests runs the
// programs of a file or, without a file, of the standard input, so a pipe feeds it: it is in the prefix list, and each prefix of it (--r, --run) is refused with it, the price of one list.
const LONG_SOURCE_PREFIXES = ['file', 'from-file', 'include', 'exec', 'load', 'run-tests'];
const LONG_SOURCE_EXACT = ['rawfile', 'slurpfile', 'argfile', 'library-path'];
const longOptionDenial = (word) => {
  const name = /^--([A-Za-z][\w-]*)(?:=|$)/.exec(word)?.[1];
  return name !== undefined && (LONG_SOURCE_PREFIXES.some((option) => option.startsWith(name)) || LONG_SOURCE_EXACT.includes(name));
};
// The short options of awk and sed that take an argument (or a suffix, as sed -i does): the rest of the word is that argument, so a letter after one of them is no option.
const PIPE_ARGUMENT_LETTERS = 'eFvWLli';
// The short option of jq that takes an argument: -L takes the directory of the modules, and the jq 1.8 manual lists no other short option with an argument.
// The letters of a jq cluster are read in full, so -ef, -nf and -nef hold f, and a letter after -L is its argument.
const JQ_ARGUMENT_LETTERS = 'L';
// A short option in a word, read as getopt reads a cluster: -nf and -fprog hold f; -vfoo=1 is -v with the argument foo=1 and holds no f.
const shortOptionIn = (word, letters, argumentLetters) => { // argumentLetters: the letters of the program that take an argument; a letter after one of them ends the cluster
  if (!/^-[A-Za-z]/.test(word)) return false;
  for (const ch of word.slice(1)) {
    if (letters.includes(ch)) return true;
    if (argumentLetters.includes(ch)) return false;
  }
  return false;
};
const PIPE_NAME_MESSAGE = 'a command whose text holds a pipe sign (|, |&, also inside quotes; || is no pipe, a `||` with a backslash before it counts as a pipe) and, anywhere in its text, the name of a shell or an interpreter (sh, bash, python3, node, perl, sqlite3 and the like, with a version or a path), a word that runs shell text in this shell (eval, exec, alias, function, coproc, enable, builtin, trap and source anywhere, and the word . anywhere, quoted or not), a function definition (name()), a process substitution (<( or >(), or the word exe as the last element of a path (/proc/self/exe, ./exe), is refused whole: the guard does not read the program that the pipe feeds, so printf x | sh, curl x | python3 -, cat x | python3 script.py, ps aux | grep node, echo x | tee log.txt && python3 a.py and source env.sh && ls | wc -l are refused alike; instead write the output of the first command to a file (ps aux > ps.txt) and run the second command alone (grep node ps.txt), or give a script its input as a redirect (python3 script.py < x.txt)';
const PIPE_TEXT_MESSAGE = 'awk, sed or jq reads its program, or a file that an option names, from a file after a pipe (-f, --file, --from-file; for awk -E, -W, -i, -l, --exec, --include, --load and @include in the program; for jq -L, --library-path, --rawfile, --slurpfile, --argfile and --run-tests; a prefix of a long option counts as GNU getopt reads it, so --fil=p.awk and --inc=lib.awk are refused too), and the guard does not read that file; instead give the program as a literal argument (echo x | awk "{print}"), or write the program with the Write tool and run it in a command of its own (awk -f prog.awk < x)';
// The names are read in the raw text and in the same text with the quotes and the backslashes taken off, so a
// name that quotes or a backslash split (pe''rl, p\erl) is read as the name.
const pipeWordHit = (text) => PIPE_NAME.test(text) || PIPE_KEYWORD.test(text) || PIPE_FUNCTION_DEFINITION.test(text) || PIPE_SUBSTITUTION.test(text) || PIPE_EXE_WORD.test(text);
// A stage holds an option that reads the program of its awk, sed or jq from a file or from the pipe. The words are read with the quotes and the backslashes taken off, so a
// quoted blank may split a word, which only adds words to read. From the program word on: -f and the long options of longOptionDenial; for awk also -E, -W, -i, -l and @include
// anywhere in the program; for jq also -L, and -f in any place of a cluster of short options (-nf, -ef).
const stageOptionDenial = (stage) => {
  const words = stage.replace(/["'\\]/g, '').split(/\s+/);
  const program = words.findIndex((w) => PROGRAM_TEXT_WORD.test(w));
  if (program < 0) return false;
  const rest = words.slice(program);
  const awk = rest.some((w) => AWK_WORD.test(w)); // an awk among the words of the program, not only the first program word (A=sed gawk -i and jq.txt gawk -l are read too)
  const jq = rest.some((w) => JQ_WORD.test(w)); // the -L of jq takes the directory its modules come from (the -L of awk is the lint option and passes)
  return rest.some((w) => longOptionDenial(w) || shortOptionIn(w, jq ? 'fL' : 'f', jq ? JQ_ARGUMENT_LETTERS : PIPE_ARGUMENT_LETTERS)) || (awk && rest.some((w) => shortOptionIn(w, 'EWil', PIPE_ARGUMENT_LETTERS) || w.includes('@include')));
};
// A /dev/ or /proc/ path anywhere in the quote-stripped text, except the word /dev/null: a program reads the standard input (/dev/stdin, /dev/fd/N), a process file or a terminal
// through such a path. /dev/null is no stream and passes.
const PIPE_DEVICE_PATH = /\/(?:dev|proc)\/(?!null(?![A-Za-z0-9_.\/=:,+@%^-]))/;
// The word . (quoted or not) anywhere in the quote-stripped text: the dot command reads the file it is given, and the guard does not read that file.
const PIPE_DOT_WORD = /(?:^|[\s|])\.(?=[\s|]|$)/;
// The word - alone in a command that holds awk, sed or jq: it names the standard input as the program or the input. A - as the value of an option (-f-, -f -, --file=-, -nf-) is refused by the option rule
// of stageOptionDenial, and a - inside a quoted program ('.a - .b') is part of that program, not a word of its own.
const STDIN_PROGRAM_WORD = /^-$/;
// awk and its variants (gawk, mawk, nawk, busybox awk, with a version): the awk-only options are read when one of them stands among the words of the program.
const AWK_WORD = /(?<![A-Za-z0-9_.-])(?:g|m|n)?awk[-0-9.]*(?![A-Za-z0-9_-])/;
const JQ_WORD = /(?<![A-Za-z0-9_.-])(?:jq|gojq)[-0-9.]*(?![A-Za-z0-9_-])/;
const PIPE_STREAM_MESSAGE = 'a command with a pipe sign that holds the word - alone (quoted or not) and awk, sed or jq anywhere in its text: the - names the standard input, and the guard does not read what a pipe feeds into it, so a program or data that comes through it passes unseen; the position of the word does not matter, and the quotes around the word change nothing; instead write the output of the first command to a file (ps aux > ps.txt) and run the second command with the file as its argument (grep node ps.txt, wc -c ps.txt), or give the program as a literal argument (echo x | awk "{print}")';
// The pipe sign: a | that is no part of a pair ||. A pair is blanked unless a backslash stands before it: \|| is an escaped | and then a pipe sign (printf x \|| sh), so the
// pair stays in the text and the whitelist of pipeCharsDenial refuses the backslash. A command with a pipe sign passes that whitelist; pipeSignAt gives the position of the first sign.
const blankPairs = (text) => text.replace(/(?<!\\)\|\|/g, '**'); // a pair || is no pipe; the blanks keep the positions of the text
const hasPipeSign = (raw) => blankPairs(raw).includes('|');
// The tokens of a raw text: a single-quoted or double-quoted span, a run of unquoted characters, blanks and a pipe sign. A lone quote matches no token and is caught by the length check.
const PIPE_TOKEN = /'[^']*'|"[^"]*"|[^ \t'"|]+|[ \t]+|\|/g;
const PIPE_WORD = /^[A-Za-z0-9_.\/=:,+@%^-]+$/; // an unquoted run of the whitelist; a redirect file is one too
const PIPE_BLANK = /^[ \t]+$/;
const PIPE_SPAN_TEXT = /^[\t\x20-\x7e]*$/; // printable ASCII and tabs: a line break, a carriage return or any other character refuses
const PIPE_DOUBLE_TEXT = /[$`\\!]/; // what a double-quoted span may not hold besides a double quote, which cannot stand inside the span
const PIPE_REDIRECT_JOINED = new Set(['2>&1', '>/dev/null', '2>/dev/null']);
const PIPE_REDIRECT_OPERATOR = new Set(['>', '>>', '2>']); // the file is the next word, after a blank
const PIPE_CHARS_MESSAGE = 'a command whose text holds a pipe sign (|, also in quotes and in >| or |&; || is no pipe, a `||` with a backslash before it counts as a pipe) and a character or form outside the whitelist of such a command: its text may hold only the letters and digits, the characters _ . / = : , + @ % ^ -, blanks and tabs, the signs | and ||, single-quoted strings with no apostrophe inside, double-quoted strings with no dollar sign, backtick, backslash, ! or double quote inside, and the redirects 2>&1, >/dev/null, 2>/dev/null, > file, >> file and 2> file (the file a word of the same characters); every other character or form is refused, among them a dollar sign or a backtick outside single quotes, a backslash, #, ;, &, parentheses, braces, < and > (apart from the redirects), a glob (* ? [), ~, ! and a line break; instead write the output of the first command to a file (cmd > out.txt) and give the next command that file (wc -l out.txt), or write the script with the Write tool and run it in a command of its own';
const PIPE_DEVICE_MESSAGE = 'a command with a pipe sign names a device or process path (a path that holds /dev/ or /proc/, also glued to an option such as -f/dev/stdin, except the word /dev/null: /dev/stdin, /dev/fd/0, /dev/tty, /proc/self/fd/0, /proc/cpuinfo), and the guard cannot tell which stream or file the program takes through it, the standard input of the pipe included; instead write the output of the first command to a file (ps aux > ps.txt) and give the second command that file as its argument (grep foo ps.txt), or name the file itself (sort x.txt)';
// The whitelist of a raw text with a pipe sign: every token is a quoted span, a word of the whitelist, a pipe sign, a blank or a redirect (a redirect operator takes the file after a blank).
const pipeCharsDenial = (raw) => {
  const tokens = raw.match(PIPE_TOKEN) ?? [];
  if (tokens.join('') !== raw) return PIPE_CHARS_MESSAGE; // a lone quote with no closing quote matches no token
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t[0] === "'") { if (!PIPE_SPAN_TEXT.test(t.slice(1, -1))) return PIPE_CHARS_MESSAGE; }
    else if (t[0] === '"') { const body = t.slice(1, -1); if (!PIPE_SPAN_TEXT.test(body) || PIPE_DOUBLE_TEXT.test(body)) return PIPE_CHARS_MESSAGE; }
    else if (t === '|' || PIPE_BLANK.test(t) || PIPE_WORD.test(t) || PIPE_REDIRECT_JOINED.has(t)) continue;
    else if (PIPE_REDIRECT_OPERATOR.has(t) && PIPE_BLANK.test(tokens[k + 1] ?? '') && PIPE_WORD.test(tokens[k + 2] ?? '')) k += 2;
    else return PIPE_CHARS_MESSAGE;
  }
  return null;
};
// The position of the first pipe sign of a text (the pairs are blanked as in hasPipeSign).
const pipeSignAt = (text) => blankPairs(text).indexOf('|');
const blankOrPipeAt = (text, i) => (text[i] === '|' || /\s/.test(text[i]) ? 1 : 0); // the separators of the words of a stage: a blank or a pipe sign outside quotes
const pipeDenial = (raw) => {
  if (!hasPipeSign(raw)) return null;
  const chars = pipeCharsDenial(raw);
  if (chars) return chars;
  const plain = raw.replace(/["'\\]/g, '');
  if (pipeWordHit(raw) || pipeWordHit(plain) || PIPE_DOT_WORD.test(plain)) return PIPE_NAME_MESSAGE; // the word . is refused anywhere, quoted or not
  const at = pipeSignAt(raw);
  // The stages after the first sign are read in two readings, and the command is refused when an option of its program reads the program from a file or from the pipe: the
  // pieces cut outside quotes (a quoted sign, blank or semicolon is no separator), and the pieces of the text with the quotes taken off (a quote cannot hide an option).
  const stages = [...splitOutsideQuotes(raw, stageSeparatorAt).filter(({ end }) => end > at).map(({ piece }) => piece), ...raw.slice(at).replace(/["'\\]/g, '').split(PIPE_STAGE_SEPARATOR)];
  if (stages.some(stageOptionDenial)) return PIPE_TEXT_MESSAGE;
  // The position-free rules: a /dev/ or /proc/ path, and the word - alone in a command that holds awk, sed or jq, refuse the command wherever they stand; the quotes around the - change
  // nothing (a quoted - is a word of its own), while a - inside a quoted span is part of that span.
  if (PIPE_DEVICE_PATH.test(plain)) return PIPE_DEVICE_MESSAGE;
  if (PROGRAM_TEXT_WORD.test(plain) && splitOutsideQuotes(raw, blankOrPipeAt).some(({ piece }) => STDIN_PROGRAM_WORD.test(piece.replace(/["']/g, '')))) return PIPE_STREAM_MESSAGE;
  return null;
};
// Two or more expansions in one command are refused whole. The family: a program name, or the argument of a launcher (an unknown one, eatmydata too), comes from a
// parameter expansion and the same command holds another expansion (eatmydata "$SHELL" "$o" "$b" runs a shell whose program and body the variables hold). Every $,
// <( and >( count, a pair of backticks counts once, also in single quotes and in a message: the price of the rule is listed in docs. The count reads the text with a backslash before a
// newline removed (<\<newline>(cmd) is a process substitution). It is the last rule and reads the top-level command only: the bodies of substitutions are part of its text.
// A single expansion is not counted here; its residual shapes are named in docs.
// A pair of backticks is one expansion, as $(...) is: the backtick count rounds up to pairs, so one pair counts once and two pairs count twice.
const expansionCount = (text) => (text.match(/\$|[<>]\(/g) ?? []).length + Math.ceil((text.match(/`/g) ?? []).length / 2);
const TWO_EXPANSIONS_MESSAGE = 'the command holds two or more expansions ($, <( or >(, and a pair of backticks counts once; a word such as "$a$b" counts twice), and the guard cannot tell which of them builds a program name or the argument of a launcher that the other one completes (eatmydata "$SHELL" "$o" "$b" runs a shell with the body the variables hold); instead split the command so that each command holds one expansion in its arguments, write the arguments literally, or give a long question to provider-advisor on standard input (provider-advisor < question.md)';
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
// Returns the reason of a denial (text) or null.
function reason(command, config = guardConfig(), depth = 0) {
  const raw = String(command);
  if (raw.length > MAX_COMMAND_CHARS) return COMMAND_TOO_LONG_MESSAGE; // the length rule first: a long command must not outlast the 10 s limit of the hook
  if (raw.includes('\u0000')) return NUL_MESSAGE; // before the channel exemption too: a NUL byte is refused in every command
  if (depth > 4) return 'command nesting deeper than the analysis limit of the guard (five nested command bodies); simplify the invocation'; // fail-closed
  const channel = depth === 0 && (TEAM_API_CHANNEL.test(raw.trim()) || plainTmuxCall(raw, config)); // the worker channel and one plain read-only tmux call are exempt from the text rules
  if (depth === 0 && !channel) { const t = tmuxRuleDenial(raw, config); if (t) return t; }
  const joined = raw.replace(/\\\n/g, ''); // a backslash before a newline is removed with the newline (kill \<newline>-9 -1 runs kill -9 -1)
  const plain = decodeAnsiC(joined).replace(/["'\\]/g, ''); // cla""ude, \claude, 'claude': the words the programs receive
  const plainWin = decodeAnsiC(joined).replace(/["']/g, ''); // the same words with the backslashes kept: in a Windows path (C:\Windows\System32\taskkill.exe) the program name stays whole
  if (config.credentials.some((re) => re.test(plain))) return 'reading credential files and the environment of a process (the login of the host, copies of the session settings, provider key and profile files, /proc/*/environ); instead ask the lead for the value you need';
  // Globs (* ? [) in a word with .cred: `cat /home/u/.claude/.cred*` reads credentials although the patterns above need the full name; denial fail-closed.
  if (/[*?[]/.test(plain) && /(^|[^A-Za-z0-9_])\.cred/.test(plain)) return 'glob on credential files (the patterns * ? [ cover key and login files)';
  if (credentialGlobDenial(plain)) return CREDENTIAL_GLOB_MESSAGE; // a glob whose member can spell a credential file name (.cr*.json spells .credentials.json)
  if (TEST_VARIABLES.test(plain)) return 'test variables of the provider tools (OMC_PROVIDER_ADVISOR_*, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_BASE_URL, OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_QUOTA_URL) are set only by the lead, not by the worker';
  if (TOKEN_REFERENCE.test(plain)) return 'a reference to $ANTHROPIC_AUTH_TOKEN (the session token does not go into commands or the transcript)';
  if (STOP_PROXY.test(plain)) return 'stopping the provider proxy with kill/pkill; the lead or the user stops the proxy';
  if (!channel) {
    const cut = decodeAnsiCCut(joined).replace(/["'\\]/g, ''); // the word as Bash runs it when a NUL ends a $'...' span
    if (cut !== plain) { const cutHit = stopHit(cut); if (cutHit) return cutHit; }
    const stop = stopTextDenial(raw, plain, plainWin); if (stop) return stop;
    const proc = procProcessDenial(plain) || groupPathDenial(plain); if (proc) return proc; // the process files of /proc/self, /proc/thread-self and /proc/<pid>, by name, also through a brace group with a slash
    if (/(?<![\w.-])enable\s+(?:[^;&|\n]*\s)?-[A-Za-z]*f|command_not_found_handle/.test(plain)) return 'enable -f loads a builtin from a library and command_not_found_handle runs code for every unknown command; the guard cannot read that code, so it refuses it; instead call the program by its path';
    const program = programDenial(plain); if (program) return program; // a program word that a glob, a brace or an expansion spells as kill, tmux, env or the like
  }
  // Only the rule that finds `claude` at the start of a statement reads the text without the message of git commit/tag (-m/-F/-C): a message line that starts with a blocked name is no command.
  // Every rule above reads the whole text, message included.
  const gitCommitTag = /\bgit\b[^;&|\n]*\b(?:commit|tag)\b/.test(plain);
  const commandText = gitCommitTag ? decodeAnsiC(joined.replace(/(-m|--message|-F|--file|-C|--reuse-message|--reedit-message)(\s+(?:"[^"]*"|'[^']*'|[^\s;&|()`"\\]+))?/g, '$1')).replace(/["'\\]/g, '') : plain;
  const segments = commandText.split(/&&|\|\||\$\(|<<<|[;|&\n(){}`]/);
  for (const segment of segments) {
    const t = segment.trim().split(/\s+/).filter(Boolean);
    for (let n = 0; n < 16 && t.length; n++) {
      const p = t[0];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(p) || SHELL_WORDS.has(p)) { t.shift(); continue; }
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
    if (SHELLS.has(name)) { const k = t.findIndex((x) => /^-[a-z]*c[a-z]*$/.test(x)); if (k >= 0 && t[k + 1]) { const w = reason(t.slice(k + 1).join(' '), config, depth + 1); if (w) return w; } }
    for (const x of args) if (!READERS.has(name) && isClaudeBinary(x, config)) return 'starting claude and its wrappers (a binary path in the command)'; // arguments of a file reader are not checked for a binary
  }
  return null;
}

const blockedCommand = (command, config) => reason(command, config) !== null;

// Protected supervision configuration of the worker: host settings (<config dir>/settings*.json), hooks (<config dir>/hooks/), plugins
// (<config dir>/plugins, includes the OMC plugin directory) and the OMC jev state. A process stopped by the guard could switch the supervision off
// with a write; reading these files is not blocked (except the credential files above). Expands ~, $HOME and ${HOME}; `home` can be given (tests).
const WRITE_COMMANDS = new Set(['tee', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'truncate', 'install', 'dd', 'rsync', 'ln', 'chmod', 'chown', 'chattr', 'patch', 'shred', 'unlink']);
function writesSupervision(path, home = homedir()) {
  let p;
  try { p = resolve(String(path).replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home)); } catch { return true; } // an unparsable path: denial (fail-closed)
  const configDirs = [join(home, '.claude')];
  if (process.env.CLAUDE_CONFIG_DIR) configDirs.push(resolve(process.env.CLAUDE_CONFIG_DIR));
  const name = basename(p);
  if (configDirs.some((dir) => dirname(p) === dir) && name.startsWith('settings') && name.endsWith('.json')) return true;
  const protectedDirs = [...configDirs.flatMap((dir) => [join(dir, 'hooks'), join(dir, 'plugins')]), join(homedir(), '.omc', 'state', 'jev')];
  return protectedDirs.some((dir) => p === dir || p.startsWith(`${dir}/`));
}
// A write to a .git component through Bash (echo >> .git/hooks/pre-commit, cp into .git/config, echo > .git/info/exclude): the blocks of .git/.claude/.omc
// in the file-tool rule cover only file tools, and a hook written by the worker would run at the lead's next commit. A `.git` component in the path (after
// expanding ~ and $HOME) is a denial; the file names .gitignore and .gitattributes (allowed in work) pass.
function writesGit(path, home = homedir()) {
  let p;
  try { p = resolve(String(path).replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home)); } catch { return true; } // an unparsable path: denial (fail-closed)
  return p.split('/').includes('.git');
}
// Directories added by the guard configuration (extraProtectedPaths) are protected like the supervision configuration.
function inExtraPaths(path, config, home = homedir()) {
  if (!config.extraPaths.length) return false;
  let p;
  try { p = resolve(String(path).replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home)); } catch { return true; } // an unparsable path: denial (fail-closed)
  return config.extraPaths.some((dir) => { const d = resolve(String(dir).replace(/^~(?=\/|$)/, home)); return p === d || p.startsWith(`${d}/`); });
}
// A Bash command that writes to the supervision or to a .git component: a write command (or sed -i) with a protected path among the arguments, or a redirect (>, >>) with a protected target.
// A heuristic like the parser above: interpreters (python -c, node -e), scripts and variables are not seen.
function bashWritesSupervision(command, config = guardConfig()) {
  const text = String(command).replace(/"[^"]*"|'[^']*'/g, (q) => keepWord(q)).replace(/["'\\]/g, ''); // the same word boundaries as the kill parser above: a quoted write target keeps its name whole (tee '/home/u/.claude/settings local.json')
  const segments = text.split(/&&|\|\||\$\(|<<<|[;|&\n(){}`]/);
  const isProtected = (x) => writesSupervision(x) || inExtraPaths(x, config);
  for (const segment of segments) {
    const t = segment.trim().split(/\s+/).filter(Boolean);
    if (!t.length) continue;
    const name = base(t[0]);
    const writes = WRITE_COMMANDS.has(name) || (name === 'sed' && t.some((x) => /^-{1,2}i/.test(x)));
    if (writes && t.slice(1).some((x) => isProtected(x))) return `write to the supervision configuration (command ${name})`;
    if (writes && t.slice(1).some((x) => writesGit(x))) return `write to a .git component of the repository (command ${name}); a hook written by the worker would run at the lead's next commit`;
    for (let i = 0; i < t.length; i++) {
      const m = t[i].match(/^(\d*)(>>|>)(.*)$/);
      if (m) {
        const target = m[3] || t[i + 1] || '';
        if (target && isProtected(target)) return `write to the supervision configuration (redirect to ${target})`;
        if (target && writesGit(target)) return `write to a .git component of the repository (redirect to ${target}); a hook written by the worker would run at the lead's next commit`;
      }
    }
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
  const absolute = isAbsolute(raw) ? raw : root ? join(root, raw) : null;
  if (!absolute) return null;
  let path; try { path = realpathSync(absolute); } catch { path = normalize(absolute); }
  if (config.fileCredentials.some((re) => re.test(path))) return 'reading credential files (the login of the host, copies of the session settings, provider key and profile files, process environments)';
  if (!root) return null; // a session without executor variables: no path restriction (credentials checked above); writes to the supervision and .git are blocked by the write rule in guardResponse
  if (!underDirectory(path, root)) return `path outside the task directory (${root})`;
  const relative = path.slice(String(root).replace(/\/+$/, '').length).replace(/^\/+/, '');
  if (relative.split('/').some((x) => FORBIDDEN_COMPONENTS.has(x))) return 'path in a .git, .claude or .omc directory (shared repository state and session configuration; the task directory only)';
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
    if (tool === 'Bash') {
      const command = String(input?.tool_input?.command ?? '');
      w = reason(command, config) || bashWritesSupervision(command, config);
    } else if (FILE_TOOLS.has(tool)) {
      const path = String(input?.tool_input?.file_path ?? input?.tool_input?.notebook_path ?? '');
      const writeTool = tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob'; // Edit, Write, MultiEdit, NotebookEdit: the supervision rule
      if (writeTool && path && (writesSupervision(path) || inExtraPaths(path, config))) w = `write to the supervision configuration (${path})`;
      if (!w && writeTool && path && writesGit(path)) w = `write to a .git component of the repository (${path}); a hook written by the worker would run at the lead's next commit`; // also by file tools in sessions without a base
      if (!w) w = fileReason(input, config, env);
      fileRule = w !== null;
    }
    if (!w) return null;
    const supervision = w.startsWith('write to the supervision configuration');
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

module.exports = { blockedCommand, reason, guardConfig, guardResponse, writesSupervision, writesGit, bashWritesSupervision, gitWriteReason, fileReason, FILE_TOOLS, installFailClosed };

if (require.main === module) {
  if (process.env.OMC_PROVIDER === 'test-fail-closed') { installFailClosed(); process.nextTick(() => { throw new Error('simulated guard failure'); }); } // failure test mode (deny from the handler)
  else if (!process.env.OMC_PROVIDER) process.exit(0);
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
