#!/usr/bin/env node
'use strict';
// PreToolUse guard (Bash and file tools) of processes that run on an alternative provider. It is the second layer; the first is the provider key in the
// session env and the `claude` shim in PATH (see lib/settings.cjs).
// Blocks: (1) commands that start `claude` or its wrappers (the blocked command names from the guard configuration, `omc ask`, `omc team` other than
// `omc team api`, npx claude-code), also by absolute path and by the path of a versioned binary, and the launcher files of this package (`.cjs`) by name,
// by path and through `node` or a shell (`node provider-launch.cjs`); (2) printing the environment (`env`, `printenv`,
// `export -p`, /proc/*/environ); (3) reading credential files (.credentials.json, copies of the --settings file, the profile and key files named in the configuration).
// It works only when the process env has OMC_PROVIDER set (the marker from the --settings copy); in other processes it does nothing. The parsing is a
// heuristic: it does not see commands hidden in scripts, interpreters (python -c, node -e), `echo ... | bash` and variables, so it is not a security boundary.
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
// Other commands that signal processes chosen by something other than their own pid are refused too (checked against procps, psmisc, util-linux, systemd,
// sysvinit and dpkg; the list is in the code): skill, snice, sendsigs, killproc, slay and rkill by name; start-stop-daemon in stop mode (-K, --stop and its
// abbreviations, --signal, -s, -R); systemctl kill and the stop of a slice, scope, user manager or glob; loginctl and machinectl kill and terminate verbs;
// busctl, gdbus and dbus-send calls of the systemd and logind managers; init, telinit, halt, poweroff, reboot and shutdown; screen -X and zellij kill and
// delete; writes naming cgroup.kill or sysrq-trigger. They go through the same walks as kill (wrappers, xargs, find -exec, launchers, shell bodies).
// The programs that pass text to another shell are read as shell commands too (REMOTE_SHELLS): ssh and its relatives (the command behind the host, also with
// options, quotes, -- and several words, -o RemoteCommand/ProxyCommand/LocalCommand), mosh, autossh, sshpass, rsh, telnet, rsync -e/--rsh, GIT_SSH_COMMAND, docker/podman/
// kubectl/lxc/incus exec, machinectl shell, nsenter, systemd-run, screen -X, at, batch and crontab: a killer word in the statement behind
// them is refused, and when the text cannot be read (a variable, a file, a here-string, a pipe into it) a killer word anywhere in the same input is refused.
// It refuses the kill rules of the machine guard: kill to every process, to init or to a whole group (kill -9 -1, kill 0, killall5), kill to a target that
// is not known to be a pid of this session (a variable without a check, the output of a substitution; a pid recorded with $!, a pid checked in a test, an
// assignment in an if/while condition, a case arm or behind declare also updates the state, and
// redirections and comments behind the targets pass), pkill and killall by name pattern (the LAST signal specification wins: pkill -0 -9 node sends 9;
// signal 0, listing, help and pkill narrowed to children with -P pass), a signal to the pids of a process enumeration (pgrep -f x | xargs kill, kill
// $(pgrep), also read out of a process substitution or of /proc; a recorded pid or a signal name before the substitution does not clear it, kill -s KILL $(pgrep -f node), kill -9 $! $(pgrep -f node)); the substitution inside the body of bash -c/sh -c sits in the same statement (the body behind -c, -lc and a glued value is walked, so bash -c 'kill -9 $! $(pgrep -f x)' is refused), kill behind xargs (every line of the input becomes a target; kill -0 asks; the long value
// options --arg-file, --delimiter and --process-slot-var keep their value off the command; the command behind the options of xargs is walked behind wrappers like a command at the start of a line, xargs -a pids.txt env kill -9;
// parallel, chroot, nsenter and the other launchers without an option table refuse a killer word behind them), find -exec
// of a killing command also behind wrappers (find /proc -exec timeout 5 kill -9 {} \;) and of a quoted array expansion ($@, ${a[@]}), fuser -k,
// a line that spells tmux is passed only when every tmux word in it belongs to a call that the guard proved harmless: tmux written out with plain words and a command of a short list of
// allowed commands (reads and send-keys without kill), or tmux as a plain argument of a program that only reads (see tmuxLiteralDenial); everything else with the text tmux is refused with
// one message that names what is allowed (kill-server, kill-session, new-session, run-shell, set-hook, tmux behind xargs, bash -c or eval, a variable, a substitution), also an unreadable
// word in front of a word that starts like a tmux kill verb, and a line that holds a construct the lexer does not model (flagged unsure) together with the text tmux, a kill word or a k-prefix before an expansion,
// systemctl stop|restart|kill|freeze of a systemd slice (the
// transport options -H/--host and -M/--machine keep their value off the verb),
// the action of trap (trap 'kill -9 -1' EXIT; the signal specs are case-insensitive and may carry SIG), and ending another task (provider-task kill, also
// through node with options). Quoting workarounds are
// dissected: ANSI C escapes are decoded ($'\\x6b\\x69\\x6c\\x6c' is kill) and the command values of wrapper options
// (su -c and --session-command anywhere in the segment, env -S, flock -c, script -c, runuser -c) are checked, glued, in the long = form and
// as getopt abbreviations of the long flags, also 3 character ones (su --comm, xargs --a); env with an option and no command prints the environment and
// is refused; busybox and runuser are wrappers; a killer fed by a substitution keeps its refusal behind wrapper options
// (env -u FOO kill $(pgrep -f node)) and behind leading redirections; eval re-parses the words behind its -- terminator.
// A quoted span keeps its shell word boundaries: its whitespace cannot split it (env -C '/tmp/dir with space' kill -9 -1 runs kill and is refused),
// and a command line that a shell or wrapper re-parses (the bodies of -c of a shell, also behind find -exec/-execdir/-ok/-okdir, the command values of
// su -c/env -S/flock -c/script -c, the words behind watch, eval, the action of trap) is un-glued again where it is read.
// Nesting deeper than the analysis limit (five nested command bodies) and a statement that hides behind more wrapper words than the prefix limit
// (sixteen) are denied fail-closed. The escaped or quoted terminator of a find -exec group (\;, ';', $';') and every {} placeholder of the invocation are read as one marker word of the find invocation,
// so every -exec group of the invocation is analyzed, also the groups behind the terminator; the marker is a word, never a separator.
// Every re-parse layer (the body of -c of a shell, also behind xargs and find -exec, the command values of su -c/runuser -c/env -S/flock -c/script -c,
// the words behind watch and eval) is also analyzed by reason itself on the exact line that layer receives (the words with
// one level of quoting removed, joined the way the program joins them), one recursion per layer: a quoted separator that one layer passes on as a
// word separates the line of the next layer (su -c 'watch echo find ";" kill -9 -1'), a separator still quoted for it stays a word there.
// It stays a heuristic: scripts, interpreters and variables as
// command names are not seen.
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
    binary: names ? new RegExp(`(^|\\/)(${names})$` + (launchers ? `|(^|\\/)(${launchers})\\.cjs$` : '')) : /(?!)/,
  };
}

const WRAPPERS = new Set(['env', 'exec', 'sudo', 'nohup', 'command', 'time', 'nice', 'stdbuf', 'setsid', 'xargs', 'timeout', 'builtin', 'ionice', 'chrt', 'taskset', 'script', 'eval', 'doas', 'su', 'unshare', 'watch', 'flock', 'strace', 'ltrace', 'busybox', 'runuser']);
const SHELL_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'coproc', 'time']);
// Wrapper options, per wrapper, from the usage text of the tool as installed (GNU coreutils, util-linux, procps-ng, sudo, findutils, busybox; doas, strace
// and ltrace from their manual pages): `value` are the options with a required value (a separate word, glued as -uroot or --user=root, and every unique
// long abbreviation), `flag` the options without one, `optional` the options whose value only comes glued (xargs -e/--eof, -i/--replace, -l/--max-lines,
// unshare --mount[=file], script -t[file]): the word behind such an option is not its value. A wrapper without an entry has no options. The command
// flags of the second table (su -c, runuser -c, env -S, flock -c, script -c) carry the command that runs; that value is pushed back into the words
// and checked like a command. An option the tables of the wrapper do not list is `unknown` (optionKind): the walks cannot tell whether it takes the
// next word, so unclassifiedAlternatives analyzes the line a second time without it.
const optionSet = (s) => new Set(s.split(' ').filter(Boolean));
const WRAPPER_VALUE_OPTIONS = new Map([
  ['env', optionSet('-u --unset -C --chdir -a --argv0')],
  ['exec', optionSet('-a')],
  ['sudo', optionSet('-C --close-from -D --chdir -g --group -h --host -p --prompt -R --chroot -r --role -t --type -T --command-timeout -U --other-user -u --user')],
  ['time', optionSet('-o --output -f --format')],
  ['nice', optionSet('-n --adjustment')],
  ['stdbuf', optionSet('-i --input -o --output -e --error')],
  ['xargs', optionSet('-a --arg-file -d --delimiter -E -I -L -n --max-args -P --max-procs -s --max-chars --process-slot-var')],
  ['timeout', optionSet('-k --kill-after -s --signal')],
  ['ionice', optionSet('-c --class -n --classdata -p --pid -P --pgid -u --uid')],
  ['chrt', optionSet('-T --sched-runtime -P --sched-period -D --sched-deadline')],
  ['script', optionSet('-I --log-in -O --log-out -B --log-io -T --log-timing -m --logging-format -E --echo -o --output-limit')],
  ['doas', optionSet('-a -C -u')],
  ['su', optionSet('-s --shell -w --whitelist-environment -g --group -G --supp-group')],
  ['unshare', optionSet('-l --load-interp --propagation -R --root -w --wd -S --setuid -G --setgid --map-user --map-group --map-users --map-groups --setgroups --monotonic --boottime')],
  ['watch', optionSet('-n --interval -q --equexit')],
  ['flock', optionSet('-w --timeout --wait -E --conflict-exit-code')],
  ['strace', optionSet('-a --columns -b --detach-on -e --trace -E --env -I --interruptible -o --output -O -p --attach -P --trace-path -s --string-limit -S --summary-sort-by -u --user -U --summary-columns -X --status --signal --inject --fault --read --write')],
  ['ltrace', optionSet('-a -A -D -e -F -l -n -o -p -s -u -w -x')],
  ['runuser', optionSet('-u --user -g --group -G --supp-group -s --shell -w --whitelist-environment')],
]);
const WRAPPER_FLAG_OPTIONS = new Map([
  ['env', optionSet('-i --ignore-environment -0 --null -v --debug --list-signal-handling --help --version')],
  ['exec', optionSet('-c -l')],
  ['sudo', optionSet('-A --askpass -b --background -B --bell -E --preserve-env -e --edit -H --set-home -i --login -K --remove-timestamp -k --reset-timestamp -l --list -n --non-interactive -P --preserve-groups -S --stdin -s --shell -V --version -v --validate --help')],
  ['nohup', optionSet('--help --version')],
  ['command', optionSet('-p -v -V')],
  ['time', optionSet('-a --append -p --portability -q --quiet -v --verbose -V --version -h --help')],
  ['nice', optionSet('--help --version')],
  ['stdbuf', optionSet('--help --version')],
  ['setsid', optionSet('-c --ctty -f --fork -w --wait -h -V --help --version')],
  ['xargs', optionSet('-0 --null -o --open-tty -p --interactive -r --no-run-if-empty -t --verbose -x --exit --show-limits --help --version')],
  ['timeout', optionSet('-f --foreground -p --preserve-status -v --verbose --help --version')],
  ['ionice', optionSet('-t --ignore -h -V --help --version')],
  ['chrt', optionSet('-a --all-tasks -b --batch -d --deadline -f --fifo -i --idle -m --max -o --other -p --pid -r --rr -R --reset-on-fork -v --verbose -h -V --help --version')],
  ['taskset', optionSet('-a --all-tasks -p --pid -c --cpu-list -h -V --help --version')],
  ['script', optionSet('-a --append -e --return -f --flush --force -q --quiet -h -V --help --version')],
  ['doas', optionSet('-L -n -s')],
  ['su', optionSet('-m -p --preserve-environment -l --login -f --fast -P --pty -T --no-pty -h -V --help --version')],
  ['unshare', optionSet('-r --map-root-user -c --map-current-user --map-auto -f --fork --keep-caps -h -V --help --version')],
  ['watch', optionSet('-b --beep -c --color -C --no-color -e --errexit -g --chgexit -p --precise -r --no-rerun -t --no-title -w --no-wrap -x --exec -h -v --help --version')],
  ['flock', optionSet('-s --shared -x --exclusive -u --unlock -n --nonblock -o --close -F --no-fork --fcntl --verbose -h -V --help --version')],
  ['strace', optionSet('-c -C -d -D -f -F -h -i -k -n -q -r -t -T -v -V -x -y -z -Z --help --version')],
  ['ltrace', optionSet('-c -C -d -f -h -i -L -r -S -t -T -V --help --version')],
  ['runuser', optionSet('-m -p --preserve-environment -l --login -f --fast -P --pty -T --no-pty -h -V --help --version')],
]);
const WRAPPER_OPTIONAL_OPTIONS = new Map([
  ['env', optionSet('--block-signal --default-signal --ignore-signal')],
  ['xargs', optionSet('-e --eof -i --replace -l --max-lines')],
  ['script', optionSet('-t --timing')],
  ['unshare', optionSet('-m --mount -u --uts -i --ipc -n --net -p --pid -U --user -C --cgroup -T --time --mount-proc --mount-binfmt --kill-child')],
  ['watch', optionSet('-d --differences')],
]);
const WRAPPER_COMMAND_VALUE = new Map([
  ['su', new Set(['-c', '--command', '--session-command'])],
  ['runuser', new Set(['-c', '--command', '--session-command'])],
  ['env', new Set(['-S', '--split-string'])],
  ['flock', new Set(['-c', '--command'])],
  ['script', new Set(['-c', '--command'])],
]);
const isCommandValue = (program, option) => (WRAPPER_COMMAND_VALUE.get(program) ?? new Set()).has(option) || isCommandValueGlued(program, option) || commandValueLong(program, option) !== '' || longOptionAbbreviation(program, option, WRAPPER_COMMAND_VALUE.get(program) ?? new Set()) !== '';
// getopt also matches unique abbreviations of a long option (su --comm is --command, env --spl is --split-string):
// the word --x (without =) stands for the one long flag of the set that starts with it; '' when none or several match
const longOptionAbbreviation = (program, option, flags) => {
  if (!option.startsWith('--') || option.length < 3 || option.includes('=')) return ''; // getopt matches any unique prefix of a long option, also 3 characters (xargs --a is --arg-file, measured on GNU findutils 4.10); a bare -- stays the terminator
  const long = [...flags].filter((f) => f.startsWith('--') && f.startsWith(option));
  return long.length === 1 ? long[0] : '';
};
// the long command-value form keeps the value glued to the flag (--command=kill -9 -1 of su is one shell word); getopt also matches unique abbreviations
// of a long option (su --comm='kill -9 -1' is --command), so an option --x=value is a command value when a long command flag starts with --x
const commandValueLong = (program, option) => {
  const set = WRAPPER_COMMAND_VALUE.get(program);
  if (!set || !option.startsWith('--')) return '';
  const eq = option.indexOf('=');
  if (eq <= 2) return '';
  const name = option.slice(0, eq);
  return [...set].some((f) => f.startsWith('--') && f.startsWith(name)) ? name : '';
};
// the glued short command-value form: the value stands in the word behind the flag (env -Skill runs kill, su -c'kill -9 -1' runs kill -9 -1);
// the letters before the flag must be flags that take no value; returns the glued value or null
const commandValueGluedArg = (program, option) => {
  const set = WRAPPER_COMMAND_VALUE.get(program);
  if (!set) return null;
  const values = WRAPPER_VALUE_OPTIONS.get(program) ?? new Set();
  for (let split = option.length - 1; split >= 1; split--) { // the command flag stands behind the letters that take no value and carries the glued value behind it (env -Skill, su -lc'kill -9 -1')
    const value = option.slice(split + 1);
    const flag = option[split];
    const prefix = option.slice(1, split);
    if (value === '' || !/[A-Za-z]/.test(flag) || !set.has(`-${flag}`) || !/^[A-Za-z]*$/.test(prefix)) continue;
    if ([...prefix].every((ch) => !values.has(`-${ch}`) && !set.has(`-${ch}`))) return value;
  }
  return null;
};
// Words of a wrapper that stand between its options and the command: durations (timeout 1.5, 5s,
// 2m30s, of every wrapper, as before), assignments (env A=1), the lock file of flock (one word), the
// cpu list or mask of taskset and the priority of chrt (the first word behind the options, whatever its
// spelling: a literal, a variable, taskset --cpu-list "$CPUS"). `remaining` is the word count with the
// current word (taskset and chrt keep the last word as the command).
const DURATION = /^(\d+(?:\.\d+)?[smhd]?)+$/;
const isWrapperPositional = (program, word, tookFile, remaining) => {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) return true;
  if (DURATION.test(word)) return true;
  if (program === 'flock') return !tookFile;
  if (program === 'taskset' || program === 'chrt') return remaining > 1 && !tookFile;
  return false;
};
// watch: the value of -n/--interval is a required getopt_long argument and must be a number; a
// non-numeric value makes watch itself end in its usage error before anything runs, so the guard
// refuses fail-closed like the duration rule of flock - also when getopt would eat the command
// word as the interval (watch --interval pkill -f worker). The glued forms carry the value in the
// word (-n5, --interval=2, the unique abbreviation --int=2). A number is what strtod reads (watch
// parses the value with strtod: 0.5, .5, 5., 1e1); a bare variable ($i, ${i}, "$i") passes like the
// duration word of timeout, because the command behind it is analyzed anyway; a sign or a word
// (-n -5, -n kill) stays refused.
const WATCH_INTERVAL_MSG = 'watch refuses a non-numeric interval (the value of -n/--interval, and the cycle count of -q/--equexit); pass a number';
const WATCH_NUMBER_LONG = new Set(['--interval', '--equexit']); // -q/--equexit takes a count the same way (strtol): a word there ends watch in its usage error too
const WATCH_INTERVAL_OPTION = (o) => o === '-n' || o === '-q' || WATCH_NUMBER_LONG.has(o) || longOptionAbbreviation('watch', o, WATCH_NUMBER_LONG) !== '';
const NUMERIC_INTERVAL = /^(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|\$[A-Za-z_]\w*)$/; // ${i} is $i after the brace strip of the text
const watchIntervalGlued = (o) => {
  const short = /^-[nq](.+)$/.exec(o);
  if (short) return short[1];
  const long = /^--([^=]+)=(.*)$/.exec(o);
  return long && (WATCH_NUMBER_LONG.has(`--${long[1]}`) || longOptionAbbreviation('watch', `--${long[1]}`, WATCH_NUMBER_LONG) !== '') ? long[2] : null;
};
// su and runuser carry the command behind -c/--command (also behind the user word, the option parser
// permutes), behind `--`, or (su) behind the user word; runuser takes the user behind -u, so its
// first word without a dash already is the command (with a `--` behind it, what is behind the `--`).
const suRunuserCommand = (program, words) => {
  const valueOptions = [...WRAPPER_VALUE_OPTIONS.get(program)];
  let at = -1;
  for (let i = 0; i < words.length; i++) {
    const x = words[i];
    if (isCommandValue(program, x) || commandValueGluedArg(program, x) !== null) at = i; // the LAST -c wins (su -c a -c b runs b); glued (-lc, -cVALUE), long (--command=) and getopt abbreviations (--comm) count too
  }
  if (at >= 0) {
    const x = words[at];
    const glued = commandValueLong(program, x) !== '' ? x.slice(commandValueLong(program, x).length + 1) : commandValueGluedArg(program, x);
    if (glued !== null) {
      // A glued value is one shell word; the words behind it belong to the value when they carry an option or a variable
      // (the quoted value reached behind the glued word: su --comm='kill -9 -1'), and to the wrapper when they do not
      // (su --command='kill 1234' root: kill 1234 is the command, root the user word).
      // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
      const rest = glued.split(/[\s\x1f]+/).filter(Boolean); // the command value is a command line (the quoted whitespace of the value separates again)
      const behind = words.slice(at + 1);
      return behind.length && behind.some((w) => w.startsWith('-') || /[$`]/.test(w)) ? [...rest, ...behind] : rest;
    }
    // The separate value is the one word behind the flag; the words behind it are the user word and the arguments
    // of the command. They return to the command when one of them carries an option or a variable (a continuation
    // of the quoted value: su -c 'timeout 5 kill -9 -1'), otherwise they are the wrapper's own
    // (su -c 'kill 1234' root runs kill 1234; root is the user word, not a kill target).
    // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
    const rest = (words[at + 1] ?? '').split(/[\s\x1f]+/).filter(Boolean); // the separate value is one shell word, and a quoted value keeps its command line whole until this split
    const behind = words.slice(at + 2);
    return behind.length && behind.some((w) => w.startsWith('-') || /[$`]/.test(w)) ? [...rest, ...behind] : rest;
  }
  for (let i = 0; i < words.length; i++) {
    const x = words[i];
    if (x === '--') return words.slice(i + 1);
    if (x === '-' && program === 'su') continue;
    if (!x.startsWith('-')) {
      if (program === 'su') return words.slice(i + 1);
      const dash = words.indexOf('--', i + 1);
      return dash >= 0 ? words.slice(dash + 1) : words.slice(i);
    }
    if (valueOptions.includes(x) && i + 1 < words.length) i++;
  }
  return [];
};
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'npm', 'yarn', 'uvx']);
const TEST_VARIABLES = /OMC_PROVIDER_(?:ADVISOR_[A-Z_]+|CLAUDE_BIN|BASE_URL|API_KEY_FILE|QUOTA_URL)/;
const TOKEN_REFERENCE = /\$\{?ANTHROPIC_AUTH_TOKEN/;
// Workarounds of the kill rules below. A `kill` fed by a command substitution (a pid file, a listed
// process) and a signal to enumerated pids (pgrep -f x | xargs kill) hit processes of the whole
// machine. The kill must stand at the start of a statement (only assignments, reserved words, trap,
// leading redirections and wrappers with their options before it), so `grep kill $(ps aux)` and
// `echo kill $(pgrep -f x)` stay ordinary work.
const SUBST_START = /\$\(|`/g;
// The bound of the prefix walk (wrappers, assignments, redirections, reserved words) and its fail-closed
// answer: a statement that hides behind more of them ends the walk inside the prefix, and the words
// behind it would pass unanalyzed, so the walks refuse instead of passing. The sentinel is a byte no
// real command carries.
const WRAPPER_LOOP_LIMIT = 16;
const WRAPPER_LIMIT_HIT = '\x03';
const WRAPPER_LIMIT_MSG = 'the command hides behind more wrappers than the analysis limit of the guard (sixteen); simplify the invocation';
// The statement prefix walked word by word with the same option tables as the wrapper loop (so the
// copies cannot drift apart): env -u FOO kill $(pgrep -f node), sudo -u root kill $(cat server.pid),
// 2>/dev/null kill $(cat server.pid). Returns the words at the killer position (the killer first,
// its flags behind), or null when nothing before the substitution runs a killer.
const killStatementPrefix = (before) => {
  let words = before.trim().split(/\s+/).filter(Boolean).map((w, i) => (i === 0 ? w.replace(/^[({]+/, '') : w)).filter(Boolean); // a subshell or group open glued to the command ((kill, {kill
  if (!words.length) return null;
  let n = 0;
  for (; n < WRAPPER_LOOP_LIMIT && words.length; n++) {
    const p = words[0];
    // eslint-disable-next-line no-control-regex -- \x01 is the masked & of a duplicated stream, a byte no real command carries
    const redirect = /^(\d*)(&>>|&>|>>|>|<<|<>|<&|>&|<|\x01)(.*)$/.exec(p);
    if (redirect) { words.shift(); if (redirect[3] === '') words.shift(); continue; } // a redirection before the command is not a word of it
    if (p === 'trap' || p === 'eval' || HOP_WORDS.has(p) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) {
      words.shift();
      if ((p === 'trap' || p === 'eval') && words[0] === '--') words.shift(); // the option terminator of trap and of eval; a second -- is a command word of the evaluated line (eval -- -- kill ... runs `-- kill ...`, bash: command not found)
      if (p === 'trap' || p === 'eval') words = ungluedWords(words); // the action of trap and the arguments of eval are re-parsed as one command line, so the quoted whitespace of 'kill -9' separates again
      if (p === 'time' && (words[0] === '-p' || words[0] === '--posix')) words.shift();
      continue;
    }
    const program = base(p);
    if (program === 'su' || program === 'runuser') { const rest = suRunuserCommand(program, words.slice(1)); words.splice(0, words.length, ...rest); continue; }
    if (SHELLS.has(program)) { // the body of bash -c is the statement the substitution sits in (bash -c 'kill -9 $! $(pgrep -f x)'); the prefix walk must reach the killer inside it
      const k = words.findIndex((x, j) => j > 0 && /^-[a-z]*c$/.test(x));
      if (k >= 0) { words.splice(0, words.length, ...ungluedWords(words.slice(k + 1))); continue; } // the command line behind -c (also -lc of a login shell) is the rest of the statement; bash re-parses it, so the quoted whitespace separates again
      const glued = words.slice(1).find((x) => /^-[a-z]*c.+/.test(x));
      // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
      if (glued) { words.splice(0, words.length, ...glued.replace(/^-[a-z]*c/, '').split(/[\s\x1f]+/).filter(Boolean)); continue; } // getopt takes the rest of a glued option as the value, so -ckill starts the body with kill; the body is re-parsed, the quoted whitespace separates again
      break;
    }
    if (program === 'jobs') { // jobs -x COMMAND runs the command; without -x it runs nothing
      words.shift();
      let runs = false;
      while (words.length && words[0].startsWith('-') && words[0] !== '--' && words[0].length > 1) { if (words[0].includes('x')) runs = true; words.shift(); }
      if (words[0] === '--') words.shift();
      if (!runs) return null;
      continue;
    }
    if (!WRAPPERS.has(program)) break;
    words.shift();
    let tookFile = false;
    while (words.length && (/^-/.test(words[0]) || isWrapperPositional(program, words[0], tookFile, words.length))) {
      const o = words.shift();
      if (/^-/.test(o)) {
        const pressed = pressCommandValue(program, o, words);
        if (pressed) { words.splice(0, words.length, ...pressed.words); if (pressed.stop) break; }
        else if (takesValue(program, o) && words.length) words.shift();
      } else if (!(program === 'flock' && DURATION.test(o))) { tookFile = true; }
    }
    if (program === 'watch') words = ungluedWords(words); // watch hands the words behind its options to sh -c as one command line, so the quoted whitespace separates again (watch 'kill -9' $(pgrep -f x))
  }
  if (n >= WRAPPER_LOOP_LIMIT && words.length) return WRAPPER_LIMIT_HIT; // fail-closed: the walk ended inside the wrappers, the killer position behind them is not analyzed
  return words;
};
// The kind of one option word of a wrapper, by the tables above: 'value' (the word behind it is its value), 'flag' (no separate value: a flag, an option whose
// value only comes glued), 'glued' (the value stands in the word: --user=root, -uroot), 'end' (--) or 'unknown' (the tables of the wrapper do not list it).
// A short cluster is read like getopt: left to right, the first letter that takes a value ends it (letters behind it are the value, none left means the next
// word is); a long option matches any unique prefix, and a prefix that matches several options of different kinds is an error of the tool (nothing runs): flag.
const NO_OPTIONS = new Set();
const optionKind = (program, option) => {
  const value = WRAPPER_VALUE_OPTIONS.get(program) ?? NO_OPTIONS;
  const command = WRAPPER_COMMAND_VALUE.get(program) ?? NO_OPTIONS;
  const flag = WRAPPER_FLAG_OPTIONS.get(program) ?? NO_OPTIONS;
  const optional = WRAPPER_OPTIONAL_OPTIONS.get(program) ?? NO_OPTIONS;
  if (option === '--') return 'end';
  if (option.startsWith('--')) {
    if (option.includes('=')) return 'glued';
    const kindOf = (f) => (value.has(f) || command.has(f) ? 'value' : 'flag');
    if (value.has(option) || command.has(option) || flag.has(option) || optional.has(option)) return kindOf(option);
    const kinds = new Set([...value, ...command, ...flag, ...optional].filter((f) => f.startsWith('--') && f.startsWith(option)).map(kindOf));
    if (!kinds.size) return 'unknown';
    return kinds.size === 1 ? [...kinds][0] : 'flag';
  }
  if (program === 'nice' && /^-\d+$/.test(option)) return 'flag'; // nice -5 kill: the adjustment in the old spelling
  for (let i = 1; i < option.length; i++) {
    const f = `-${option[i]}`;
    if (value.has(f) || command.has(f)) return i === option.length - 1 ? 'value' : 'glued';
    if (optional.has(f)) return 'flag'; // the rest of the word is its value
    if (!flag.has(f)) return 'unknown';
  }
  return 'flag';
};
const takesValue = (program, option) => optionKind(program, option) === 'value';
// the command value of a glued option (-nc of flock, -lc of su, -qc of script): the last letter is the command flag and
// the letters before it are flags that take no value
const isCommandValueGlued = (program, option) => {
  const set = WRAPPER_COMMAND_VALUE.get(program);
  if (!set || !/^-[A-Za-z]{2,}$/.test(option) || !set.has(`-${option.slice(-1)}`)) return false;
  const values = WRAPPER_VALUE_OPTIONS.get(program) ?? new Set();
  return [...option.slice(1, -1)].every((ch) => !values.has(`-${ch}`));
};
// The command value of a wrapper option pressed back into the words (the value runs like a command). One
// implementation for the reason loop, the pipeline hop, find -exec and the xargs body, so the copies cannot
// drift apart. `stop` is true when the walk ends at the pressed command: env walks on into the pressed
// command, flock and script keep the words behind the value as their own (the lock file, the typescript
// file). That file word stands last behind the value and carries a slash; it is no kill target (a kill
// target never holds a slash), so it is dropped. A separate value span that still holds quotes (the xargs
// body) is unquoted first; the empty-span placeholder q disappears (an empty value, the command follows it).
const unquote = (v) => (v.length > 1 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v);
const pressCommandValue = (program, option, words) => {
  const glued = commandValueGluedArg(program, option);
  const longFlag = glued === null ? commandValueLong(program, option) : '';
  const behind = (rest) => (program === 'env' || !rest.length || !rest[rest.length - 1].includes('/') ? rest : rest.slice(0, -1));
  // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
  if (longFlag) return { stop: program !== 'env', words: [...option.slice(longFlag.length + 1).split(/[\s\x1f]+/).filter(Boolean), ...behind(words)] }; // the value behind = is a command line (a quoted value keeps it whole until here)
  // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
  if (glued !== null) return { stop: program !== 'env', words: [...glued.split(/[\s\x1f]+/).filter(Boolean), ...behind(words)] }; // a glued value is one shell word, and a quoted value keeps its command line whole until this split
  if (isCommandValue(program, option) && words.length) {
    const v = unquote(words[0]);
    // eslint-disable-next-line no-control-regex -- \x1f is the byte the whitespace of a quoted span becomes, a byte no real command carries
    const rest = v === 'q' ? [] : v.split(/[\s\x1f]+/).filter(Boolean); // the value is a command line; a quoted value keeps it whole until here
    return { stop: program !== 'env', words: [...rest, ...behind(words.slice(1))] };
  }
  return null;
};
// Commands that signal processes chosen by something other than their own pid are refused by name wherever they stand as a command (killall5 signals
// every process of the machine; procps skill and snice select by user, tty, command or pid for a whole user; sendsigs, killproc, slay and rkill are the
// same kind from sysvinit, LSB and the like). The kill walks (xargs, find -exec, launchers, pipelines) treat them as killers that refuse by name.
const REFUSED_BY_NAME = new Set(['killall5', 'skill', 'snice', 'sendsigs', 'killproc', 'slay', 'rkill']);
const KILLERS = new Set(['kill', 'pkill', 'killall', ...REFUSED_BY_NAME]);
// Commands that end every process of the machine or of a user (sysvinit and systemd power and run level control).
const POWER_COMMANDS = new Set(['init', 'telinit', 'halt', 'poweroff', 'reboot', 'shutdown']);
// Verbs of systemd tools that signal or end whole sessions, users, machines or the machine.
const SYSTEMD_LAUNCHER_VERBS = new Set(['kill-session', 'kill-user', 'terminate-session', 'terminate-user', 'terminate-seat', 'poweroff', 'reboot', 'halt', 'kexec', 'isolate']); // the verbs that are safe to look for in the words behind a launcher (the word kill is a killer already)
const SYSTEMD_END_VERBS = new Set(['kill', 'kill-session', 'kill-user', 'terminate', 'terminate-session', 'terminate-user', 'terminate-seat', 'poweroff', 'reboot', 'halt', 'kexec', 'soft-reboot', 'isolate', 'rescue', 'emergency', 'exit', 'switch-root', 'stop']);
const ENUMERATORS = new Set(['pgrep', 'ps', 'pidof', 'lsof', 'fuser']);
const XARGS_INFO = new Set(['--version', '-V', '--help', '-h']); // xargs prints and exits, no input line runs
const HOP_WORDS = new Set([...SHELL_WORDS, 'done', 'fi', 'esac', '}']);
const SIGNAL_LIST = new Set(['-l', '-L', '--list', '-t', '--table']);
const PKILL_INFO = new Set(['--version', '-V', '-l', '--list', '-h', '--help']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const EXEC_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'node', 'env', 'sudo', 'nice', 'nohup', 'setsid', 'xargs', 'timeout', 'busybox', 'su', 'runuser', 'exec', 'builtin', 'command']);
const SYSTEMCTL_STOPS = new Set(['stop', 'restart', 'reload-or-restart', 'try-restart', 'kill', 'freeze']);
// ANSI C quoting ($'...') decodes the escapes before the shell sees them, so a command name can hide there (bash -c $'\\x6b\\x69\\x6c\\x6c -9 -1').
// The span is decoded at the text level; a decoded word is then checked in the position where bash would run it. Values without a Unicode
// representation (from 0x80000000 on) vanish, as in bash; the marker below is a placeholder for values that only have no single character.
const ANSI_C_SPAN = /\$'((?:[^'\\]|\\.)*)'/g;
const ANSI_C_ESCAPE = /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[^0-7xuU])/g;
const ANSI_C_REPLACEMENT = '\uFFFD';
const KERNEL_KILL_FILES = /cgroup\.kill|sysrq-trigger/;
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

// ---- kill rules: the worker ends only processes of its own session ----
// A pid is known to belong to this session when it is a number greater than 1 (a number the command
// itself spells), the recorded pid $!, the shell pid $$, a job spec, or a variable whose state at the
// position of the kill is still the recorded pid; a later write cancels the recorded pid (pid=$!;
// pid=$(pgrep -f x); kill $pid is a foreign pid). A comparison is no proof of ownership: a lower bound
// ([ "$pid" -gt 1 ], test "$pid" -ge 2, [[ $pid > 1 ]]) excludes init and not the processes of other
// sessions, a pid read from a file, a substitution or an argument stays foreign after it, and a test
// that does not guard the kill (a check behind it, `|| true`) proves nothing at all.
// Every write counts, not only the bare name=value: an appended value (pid+=...), an element or an
// array (pid[0]=, pid=(...)), read/mapfile/readarray/getopts and printf -v / wait -p / coproc /
// for / select with the name, a name or a code word that is a variable (read "$v", eval "$cmd":
// unknown, so every name is written), declare/typeset/local/export/readonly/let with a value,
// arithmetic ((pid=...), pid++, let), a descriptor variable ({pid}>file), and a name reference
// to the variable (declare -n ref=pid, then ref=...). Only a plain name=$! with nothing appended
// (also not by a substitution that follows in the same word) keeps the pid as the recorded one.
// Not followed: a function body or a sourced file that assigns the name, and the two-step
// indirection through a name that no word of the line spells.
const SEGMENT_SPLIT = /&&|\|\||\$\(|<<<|[;|&\n(){}`]/g;
const ASSIGN_WORD = /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=(.*)$/;
const DECLARING_WORDS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const TRANSPARENT_WORDS = new Set(['command', 'builtin', 'eval', 'exec']);
const NAME_WRITERS = new Set(['read', 'mapfile', 'readarray', 'getopts']);
const arithmeticWriteOf = (names) => {
  const n = [...names].join('|');
  return new RegExp(`(?<![\\w$])(?:${n})\\s*(?:\\[[^\\]]*\\]\\s*)?(?:(?:[-+*/%&^|]|<<|>>)?=(?!=)|\\+\\+|--)|(?:\\+\\+|--)\\s*(?:${n})(?!\\w)`);
};
// The nesting of function bodies that the write walk follows; a deeper nest is one write at an unknown place (the walk answers fail-closed, and the
// time stays linear in the length of the text times this limit).
const FUNCTION_NEST_LIMIT = 32;
// What a segment of the text is run in, for the grant of ownership: `frames` are the open scopes it stands in (a group, a function body, a subshell, a
// command substitution, a branch or loop body, a case), by identity, and `ok` is false when the segment may not run or runs in another process (behind
// && or ||, next to a pipe, before a background &). An assignment of $! proves ownership at a later kill only when it ran for certain in the shell of
// the kill: every scope it stood in is still open where the kill stands, so pid=-1; false && pid=$!; kill "$pid" (signals -1) and pid=-1; (pid=$!);
// kill "$pid" and a function that is defined and never called grant nothing, while a kill inside the same loop body, the same trap in a subshell or behind
// a brace group that ran for certain does.
const BODY_OPENERS = new Set(['if', 'while', 'until', 'for', 'select', 'case']);
const BODY_WORDS = new Set(['then', 'do', 'else', 'elif']);
const BODY_CLOSERS = new Set(['fi', 'done', 'esac']);
const segmentScopes = (segments) => {
  const stack = [];
  const scopes = [];
  let previous = '';
  let closedGroup = null; // the brace group the last segment closed: a pipe or a background & right behind it runs the group in another process
  let functionNext = false; // the segments since `name ( )` are empty: the { that follows opens a function body
  const innermost = (kinds) => { for (let k = stack.length - 1; k >= 0; k--) if (kinds.includes(stack[k].kind)) return k; return -1; };
  for (const segment of segments) {
    const words = segment.line.trim().split(/\s+/).filter(Boolean);
    for (const w of words) { // the reserved words at the command position; the words behind for/while/if/case are its header
      if (BODY_OPENERS.has(w)) { stack.push({ kind: 'body' }); break; }
      if (BODY_CLOSERS.has(w)) { const k = innermost(['body']); if (k >= 0) stack.splice(k, 1); continue; }
      if (BODY_WORDS.has(w) || w === '!' || w === 'time') continue;
      break;
    }
    const end = segment.end;
    if (closedGroup && words.length === 0 && (segment.end === '&' || segment.end === '|')) closedGroup.skip = true;
    closedGroup = null;
    const ok = previous !== '&&' && previous !== '||' && previous !== '|' && end !== '|' && end !== '&';
    scopes.push({ ok, frames: stack.slice() });
    if (end === '(') { stack.push({ kind: 'sub', fn: (words.length === 1 && !words[0].includes('=')) || (words[0] === 'function' && words.length <= 2) }); functionNext = false; }
    else if (end === '$(') { stack.push({ kind: 'sub' }); functionNext = false; }
    else if (end === '{') { stack.push({ kind: 'group', skip: functionNext || (words[0] === 'function' && words.length <= 2) || !ok }); functionNext = false; } // a brace group runs in this shell when it runs at all; a function body runs when it is called
    else if (end === '`') { const top = stack[stack.length - 1]; if (top && top.kind === 'tick') stack.pop(); else stack.push({ kind: 'tick' }); functionNext = false; }
    else if (end === ')') { const top = stack[stack.length - 1]; if (top && top.kind === 'sub') { stack.pop(); functionNext = top.fn === true && words.length === 0; } else functionNext = false; } // behind a case pattern it closes nothing
    else if (end === '}') { const top = stack[stack.length - 1]; if (top && top.kind === 'group') { stack.pop(); closedGroup = top; } functionNext = false; }
    else if (words.length) functionNext = false;
    previous = end;
  }
  return scopes;
};
const scopeIndexAfter = (segments, at) => { let k = 0; while (k < segments.length && segments[k].from <= at) k++; return k; }; // the first segment that starts behind the position
// The ranges of the text that are data and not a run: a comment and the body of a here-document. (The ranges of quoted spans come with the text.)
const inertRanges = (text) => {
  const out = [];
  for (const m of text.matchAll(/(?:^|[\s;&|])(#[^\n]*)/g)) out.push([m.index + m[0].length - m[1].length, m.index + m[0].length]);
  for (const m of text.matchAll(/(?<!<)<<-?[ \t]*([A-Za-z_]\w*)[^\n]*\n/g)) {
    const from = m.index + m[0].length;
    const end = text.slice(from).search(new RegExp(`^\\t*${m[1]}\\s*$`, 'm'));
    out.push([from, end < 0 ? text.length : from + end]);
  }
  return out;
};
const variableWrites = (name, source, nest = 0, scopeAt = Infinity, quoted = [], base = 0) => {
  const text = source.replaceAll(GLUE, ' '); // a quoted span keeps its whitespace as the glue byte: let "pid += 1" is the words of one expression
  const writes = []; // { index, own }
  const names = new Set([name]);
  const nameWord = (w) => new RegExp(`^(?:${[...names].join('|')})(?:\\[.*\\])?$`).test(w);
  let position = 0;
  const segments = [];
  for (const m of text.matchAll(SEGMENT_SPLIT)) { segments.push({ from: position, line: text.slice(position, m.index), end: m[0] }); position = m.index + m[0].length; }
  segments.push({ from: position, line: text.slice(position), end: '' });
  const scopes = segmentScopes(segments);
  let scopeIndex = 0; // the segment the kill (or the trap that runs it) stands in: the assignments of $! that count ran in scopes that are still open there
  while (scopeIndex + 1 < segments.length && segments[scopeIndex + 1].from <= scopeAt) scopeIndex++;
  const open = new Set(scopes[scopeIndex].frames);
  const dead = [...quoted.map(([from, to]) => [from - base, to - base]), ...inertRanges(text)]; // a string, a comment or a here-document body is text: an assignment in it grants nothing unless the kill stands in the same span
  const grantable = (position) => dead.every(([from, to]) => position < from || position >= to || (scopeAt >= from && scopeAt < to));
  const certain = scopes.map((x) => x.ok && x.frames.every((f) => open.has(f) || (f.kind === 'group' && !f.skip)));
  for (const [segmentIndex, segment] of segments.entries()) {
    const tokens = [...segment.line.matchAll(/\S+/g)].map((m) => ({ w: m[0], at: segment.from + m.index }));
    let i = 0;
    while (i < tokens.length && ['if', 'while', 'until', 'elif', 'then', 'do', 'else', '!', 'time'].includes(tokens[i].w)) i++;
    let declaring = false;
    let reference = false;
    for (; i < tokens.length; i++) {
      const { w, at } = tokens[i];
      const a = ASSIGN_WORD.exec(w);
      if (a) {
        if (declaring && reference && names.has(a[4])) names.add(a[1]); // declare -n ref=pid: a write to ref is a write to pid
        if (names.has(a[1])) {
          const plain = !a[2] && a[3] === '';
          const recorded = plain && a[4] === '$!' && !(i === tokens.length - 1 && (segment.end === '$(' || segment.end === '`')); // $! followed by a substitution in the same word is the recorded pid with more behind it
          writes.push({ index: at, own: recorded ? (certain[segmentIndex] && grantable(at) ? true : null) : (plain && /^\d+$/.test(a[4]) && Number(a[4]) > 1 ? null : false) }); // a literal pid above 1 leaves the state as it was (a pid the session started is known); every other value or form cancels the recorded pid
        }
        continue;
      }
      if (declaring && w.startsWith('-')) { if (/^-[A-Za-z]*n/.test(w)) reference = true; continue; }
      if (DECLARING_WORDS.has(w)) { declaring = true; reference = false; continue; }
      if (TRANSPARENT_WORDS.has(w)) {
        if (w === 'eval' && tokens.slice(i + 1).some((x) => x.w.startsWith('$'))) writes.push({ index: at, own: false }); // the code of eval is a variable: it can assign anything
        continue;
      }
      const rest = tokens.slice(i + 1);
      if (w === 'let') { if (arithmeticWriteOf(names).test(rest.map((x) => x.w).join(' '))) writes.push({ index: at, own: false }); break; } // the arguments of let are one expression each, and quoted spaces split them: let "pid += 1"
      if (NAME_WRITERS.has(w) && rest.some((x) => nameWord(x.w) || x.w.startsWith('$'))) writes.push({ index: at, own: false });
      else if (w === 'printf' || w === 'wait') {
        const flag = w === 'printf' ? '-v' : '-p';
        const k = rest.findIndex((x) => x.w === flag || (w === 'printf' && x.w.startsWith('-v')) );
        if (k >= 0) {
          const target = rest[k].w === flag ? rest[k + 1]?.w : rest[k].w.slice(2);
          if (target !== undefined && (nameWord(target) || target.startsWith('$'))) writes.push({ index: at, own: false });
        }
      } else if ((w === 'for' || w === 'select' || w === 'coproc') && rest.length && nameWord(rest[0].w)) writes.push({ index: at, own: false });
      break;
    }
  }
  const arithmetic = arithmeticWriteOf(names);
  for (let open = text.indexOf('(('); open >= 0; open = text.indexOf('((', open + 2)) { // ((pid=...)), $((pid++)): the span up to the closing ))
    const close = text.indexOf('))', open + 2);
    if (arithmetic.test(text.slice(open + 2, close < 0 ? text.length : close))) writes.push({ index: open, own: false });
  }
  for (const m of text.matchAll(/\w\[([^\]\n]*)\]/g)) if (arithmetic.test(m[1])) writes.push({ index: m.index, own: false }); // an index is arithmetic too: a[pid++]=x
  let bodyEnd = 0; // the end of the last body walked: a function defined inside it is part of that walk (walking it again for every enclosing definition is exponential in the nesting)
  for (const m of text.matchAll(/(?:\bfunction\s+([\w.-]+)\s*(?:\(\s*\))?|([\w.-]+)\s*\(\s*\))\s*\{/g)) { // a function body runs at every call behind it, wherever the call stands: a write in a body is a write at an unknown later place
    if (m.index < bodyEnd) continue;
    if (nest >= FUNCTION_NEST_LIMIT) { writes.push({ index: text.length, own: false, always: true }); break; } // deeper than the walk follows: a write at an unknown place (fail-closed)
    let depth = 1;
    let end = m.index + m[0].length;
    for (; end < text.length && depth > 0; end++) { if (text[end] === '{') depth++; else if (text[end] === '}') depth--; }
    bodyEnd = end;
    const bodyText = text.slice(m.index + m[0].length, end);
    const body = variableWrites(name, bodyText, nest + 1, bodyText.length - 1, quoted, base + m.index + m[0].length);
    if (body.some((w) => w.own === false)) { writes.push({ index: end, own: false, always: true }); continue; }
    const last = body.filter((w) => w.own !== null).sort((x, y) => x.index - y.index).pop();
    if (!last || !last.own) continue;
    const fname = m[1] ?? m[2]; // the body records $! only when the function runs: a call behind the definition that runs for certain in this scope
    for (let k = scopeIndexAfter(segments, end); k < segments.length; k++) {
      if (segments[k].line.trim().split(/\s+/)[0] === fname && certain[k] && grantable(segments[k].from)) writes.push({ index: segments[k].from + segments[k].line.indexOf(fname), own: true });
    }
  }
  const descriptor = new RegExp(`(?<![$\\w])\\{(?:${[...names].join('|')})\\}\\s*(?:[<>]|&>)`, 'g'); // exec {pid}>file stores a descriptor number in pid
  for (const m of text.matchAll(descriptor)) writes.push({ index: m.index, own: false });
  return writes;
};
const variableOwnAt = (name, text, at, scope = at, quoted = []) => {
  const events = variableWrites(name, text.slice(0, at), 0, scope, quoted).map((w) => ({ index: w.index, own: w.own, always: w.always }));
  if (events.some((e) => e.always)) return false; // a function that writes the name is defined before the position: its call can stand anywhere
  events.sort((x, y) => x.index - y.index);
  let own = false;
  for (const e of events) if (e.own !== null) own = e.own;
  return own;
};
const ownKillTarget = (t, text, at, scope = at, quoted = []) => {
  if (/^-?\d+$/.test(t)) return /^\d+$/.test(t) && Number(t) > 1; // a negative number is a process group, never a pid of this session
  if (t.startsWith('%') || t === '$!' || t === '$$') return true;
  const m = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(t);
  return Boolean(m) && variableOwnAt(m[1], text, at, scope, quoted);
};
// Redirection operators with their file and a comment are not kill targets (kill 1234 2>/dev/null,
// kill $! >/dev/null 2>&1, kill %1 # note). A comment runs from the word `#` to the end of the segment.
const redirectCut = (args) => {
  const out = [];
  let skipNext = false;
  for (const x of args) {
    if (skipNext) { skipNext = false; continue; }
    if (x.startsWith('#')) break;
    // eslint-disable-next-line no-control-regex -- \x01 is the masked & of a duplicated stream, a byte no real command carries
    const m = /^(\d*)(&>>|&>|>>|>|<<|<>|<&|>&|<|\x01)(.*)$/.exec(x); // \x01 is the masked & of a duplicated stream (2>&1); a bare < (stdin redirect) hides the command behind it
    if (m) { if (m[3] === '') skipNext = true; continue; }
    out.push(x);
  }
  return out;
};
// Read like the kill builtin of bash: -s/-n with a value and --signal= always set the signal (the last one wins: kill -s 0 -s 9 -1 sends 9), a bare
// -SIGSPEC counts only while no signal has been seen (kill -9 -1 sends 9 to the group -1: the second dash word is a target, and so is -0 in kill -9 -0
// and -12345 in kill -9 -12345, a process group), and the first word that is no signal option ends the options (so does `--`, which keeps the signal
// chosen before it: kill -0 -- $$ asks only). A signal list anywhere in the options (-l/-L/--list/-t/--table) never signals (kill -L -9 -1 lists).
// `start` is the index of the first target word.
const killOptions = (args) => {
  let spec = null;
  let seen = false;
  let i = 0;
  for (; i < args.length; i++) {
    const x = args[i];
    if (x === '--') { i++; break; }
    if (!x.startsWith('-') || x.length < 2) break; // the first word without a dash is a target: getopts stops there
    if (SIGNAL_LIST.has(x)) return { list: true, spec, start: args.length };
    if (x === '-s' || x === '--signal' || x === '-n') { seen = true; if (i + 1 < args.length) { i++; spec = { at: i, value: args[i] }; } continue; }
    if (x.startsWith('--signal=')) { seen = true; spec = { at: i, value: x.slice(9) }; continue; }
    if (seen || !/^-(?:\d+|[A-Za-z]+)$/.test(x)) break; // a second dash word is a target (a process group), not a signal
    seen = true;
    spec = { at: i, value: x.slice(1) };
  }
  // Zero only when every signal-like word of the dash prefix is zero: bash reads the first one, other implementations the last, and the words behind the
  // first one are process groups for bash (kill -0 -9 -1 asks bash and ends everything for a kill that reads the last one).
  const likes = [];
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (x === '--' || !x.startsWith('-') || x.length < 2) break;
    if (x === '-s' || x === '--signal' || x === '-n') { if (j + 1 < args.length) likes.push(args[++j]); }
    else if (x.startsWith('--signal=')) likes.push(x.slice(9));
    else if (/^-(?:\d+|[A-Za-z]+)$/.test(x)) likes.push(x.slice(1));
  }
  return { list: false, spec, start: i, zero: likes.length > 0 && likes.every((v) => /^0+$/.test(v)) };
};
// The spec index is returned, null means "no spec and nothing is sent" (a list, signal 0), 'end' means a `--` with no signal before it: everything
// behind it is a target. A bare kill -1 has no targets behind; it is refused as a target in killDenial (fail-closed).
const killSignalSpec = (args) => {
  const o = killOptions(args);
  if (o.list) return 'list';
  if (!o.spec) return args.includes('--') && args.indexOf('--') < o.start ? 'end' : null;
  return o.zero ? 'zero' : o.spec.at;
};
function killDenial(args, text, at, scope = at, quoted = []) {
  const o = killOptions(args);
  if (o.list || o.zero) return null;
  const targets = args.slice(o.start); // every word behind the options is a target, one that starts with a dash too (a process group)
  if (!targets.length && o.spec && args[o.spec.at] === '-1') targets.push('-1'); // a bare kill -1: -1 is the target (fail-closed)
  for (const t of targets) {
    if (t === '-1' || t === '0' || t === '1' || t === '-0') return 'kill to every process (-1), to init (1) or to a whole process group (0) ends processes of other sessions; kill a pid of this session (a number greater than 1)';
    if (!ownKillTarget(t, text, at, scope, quoted)) return 'kill to a value that is not known to be a pid or group of this session (a variable, a substitution, a name); kill the pid you recorded ($!) or a number greater than 1';
  }
  return null;
}
// The options of pkill and killall, read like getopt_long reads them (procps-ng pkill 4.0.4 and psmisc killall 23.7, from their --help): the
// options may stand behind the pattern too (pkill -0 -f node --signal 9 sends 9), a long option matches any unique prefix, a short cluster ends at
// the first letter that takes a value (the rest of the word, or the next word), and `--` ends the options. The separate value of an option is no
// pattern and no signal. Measured on pkill 4.0.4: with several signal specifications (-9 and --signal 0) the process was ended, so no order is
// trusted: the signal is zero only when EVERY specification is zero. Returns { info, signals, parents }: info is a help/version/list request
// (nothing is sent), signals the values of every specification, parents the values of every parent option (pkill -P).
const KILLER_OPTIONS = {
  pkill: {
    shortValue: 'qgGOPstuUFr', shortInfo: 'hV', shortFlag: 'HecfinoxLAvlw',
    long: { '--queue': 'value', '--pgroup': 'value', '--group': 'value', '--older': 'value', '--parent': 'value', '--session': 'value', '--signal': 'value', '--terminal': 'value', '--euid': 'value', '--uid': 'value', '--pidfile': 'value', '--runstates': 'value', '--cgroup': 'value', '--ns': 'value', '--nslist': 'value', '--require-handler': 'flag', '--echo': 'flag', '--count': 'flag', '--full': 'flag', '--ignore-case': 'flag', '--newest': 'flag', '--oldest': 'flag', '--exact': 'flag', '--logpidfile': 'flag', '--ignore-ancestors': 'flag', '--inverse': 'flag', '--help': 'info', '--version': 'info', '--list-name': 'info', '--list-full': 'info' },
  },
  killall: {
    shortValue: 'yosuZn', shortInfo: 'lVh', shortFlag: 'eIgiqrvw',
    long: { '--younger-than': 'value', '--older-than': 'value', '--signal': 'value', '--user': 'value', '--ns': 'value', '--context': 'value', '--exact': 'flag', '--ignore-case': 'flag', '--process-group': 'flag', '--interactive': 'flag', '--quiet': 'flag', '--regexp': 'flag', '--verbose': 'flag', '--wait': 'flag', '--list': 'info', '--version': 'info', '--help': 'info' },
  },
};
const killerOptionKind = (table, name) => {
  if (table.long[name]) return name;
  const matches = Object.keys(table.long).filter((k) => k.startsWith(name));
  return matches.length === 1 ? matches[0] : null; // an ambiguous or unknown long option is an error of the tool: nothing runs
};
const killerOptions = (program, args) => {
  const table = KILLER_OPTIONS[program] ?? KILLER_OPTIONS.pkill; // killall5 is refused by name before an option is read
  const out = { info: false, signals: [], parents: [] };
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') break;
    if (!t.startsWith('-') || t.length === 1) continue; // the pattern; options may follow it
    if (PKILL_INFO.has(t)) { out.info = true; continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const key = killerOptionKind(table, eq < 0 ? t : t.slice(0, eq));
      if (key === null) continue;
      const kind = table.long[key];
      if (kind === 'info') { out.info = true; continue; }
      let value;
      if (kind === 'value') { if (eq >= 0) value = t.slice(eq + 1); else if (i + 1 < args.length) value = args[++i]; }
      if (key === '--signal') out.signals.push(value ?? '');
      else if (key === '--parent') out.parents.push(value ?? '');
      continue;
    }
    const lone = t.length === 2 && (table.shortValue + table.shortFlag + table.shortInfo).includes(t[1]); // -P, -U, -H: an option letter, no signal name
    if (!lone && (/^-\d+$/.test(t) || /^-[A-Z][A-Za-z0-9]*$/.test(t))) { out.signals.push(t.slice(1)); continue; } // -9, -KILL: a signal by number or name
    for (let k = 1; k < t.length; k++) {
      const letter = t[k];
      if (table.shortInfo.includes(letter)) out.info = true;
      if (!table.shortValue.includes(letter)) continue;
      const value = k + 1 < t.length ? t.slice(k + 1) : args[++i]; // glued rest of the word, or the next word
      if (letter === 's' && program === 'killall') out.signals.push(value ?? '');
      else if (letter === 'P' && program === 'pkill') out.parents.push(value ?? '');
      break;
    }
  }
  return out;
};
const killerIsZero = (o) => o.signals.length > 0 && o.signals.every((v) => /^0+$/.test(v));
// pkill and killall kill every process matching the pattern. A signal 0 only asks whether a process exists; pkill narrowed to the
// children of this session (-P $!, -P $$, -P <number greater than 1>, also --parent=) reaches only
// processes it started.
function pkillDenial(program, args, text, at, scope = at, quoted = []) {
  const o = killerOptions(program, redirectCut(args));
  if (o.info) return null;
  const parent = o.parents.length > 0 && o.parents.every((v) => ownKillTarget(v, text, at, scope, quoted)); // every parent option must name a pid of this session
  if (killerIsZero(o) || parent) return null;
  return 'pkill and killall by name pattern kill every matching process of the machine; kill the pid you recorded ($!), check existence with signal 0 or narrow pkill to children of this session with -P';
}
// A word behind the killer that is no flag, no pid token of this session ($!, $$, a job spec, a
// number, a variable whose state at the kill is still a recorded pid) and no separate signal value
// is a kill target of its own (kill junk $(cat server.pid)). The separate value of a signal option
// (-s KILL, -n TERM, --signal=INT) is a signal name, not a target.
const targetBehindKiller = (behind, text, at) => {
  const signalValue = new Set();
  let seen = false;
  let optionsEnd = 0; // the words before it are options of the killer; a dash number behind it is a process group, a target of its own
  for (let i = 0; i < behind.length; i++) {
    const x = behind[i];
    if (x === '--' || !x.startsWith('-') || x.length < 2 || SIGNAL_LIST.has(x)) break;
    if (x === '-s' || x === '--signal' || x === '-n') { signalValue.add(i); if (i + 1 < behind.length) { signalValue.add(i + 1); i++; } seen = true; }
    else if (x.startsWith('--signal=')) { signalValue.add(i); seen = true; }
    else if (seen) break;
    else seen = true;
    optionsEnd = i + 1;
  }
  return behind.find((x, i) => !signalValue.has(i) && ((i >= optionsEnd && /^-\d+$/.test(x)) || (!/^(?:-\S+|\d+(?:\.\d+)?[smhd]?|[0-9a-fA-FxX,-]+|all|\$!|\$\$|%\S+)$/.test(x) && !ownKillTarget(x, text, at))));
};
// kill fed by a command substitution: the statement prefix is a kill at the start (assignments,
// reserved words, trap, leading redirections and wrappers with their options before it, so
// `grep kill $(ps aux)` and `echo kill $(pgrep -f x)` stay ordinary work). Behind the killer only
// flags and pid tokens of this session pass ($!, $$, a job spec, a number, a checked variable); any
// other word is a target of its own (`kill junk $(cat server.pid)`) and a signal name behind -s is
// a target beside the substitution (`kill -s KILL $(pgrep -f node)`). The exemption: exactly one
// substitution, its content is a plain `jobs` invocation (the pids of this shell), no target word
// behind the killer, and the rest of the statement holds no target (only redirections).
const killSubstitutionDenial = (text) => {
  for (const m of text.matchAll(SUBST_START)) {
    const before = text.slice(0, m.index).split(/&&|\|\||[;&|\n]/).pop();
    const close = text.indexOf(m[0] === '$(' ? ')' : '`', m.index + 1);
    const content = close >= 0 ? text.slice(m.index + m[0].length, close) : text.slice(m.index + m[0].length).split(/&&|\|\||[;&|\n]/)[0];
    const words = killStatementPrefix(before);
    if (words === WRAPPER_LIMIT_HIT) return WRAPPER_LIMIT_MSG; // the prefix of the substitution hides behind more wrappers than the walk analyzes (fail-closed)
    if (!words || !words.length || !KILLERS.has(base(words[0])) || REFUSED_BY_NAME.has(base(words[0]))) continue; // the walk must land on the killer; the commands refused by name (killall5, skill, snice) are refused by the name check
    const behind = redirectCut(words.slice(1)); // the flags of the killer; a redirection behind it is not a word of it (kill 2>/dev/null $(cat server.pid), kill -9 >/dev/null $(pgrep -f node))
    const spec = killSignalSpec(behind);
    const target = targetBehindKiller(behind, text, m.index - before.length); // a word beyond flags and pid tokens of this session is a target of its own; a recorded pid or a signal name before the substitution does not clear the substituted one (kill -9 $! $(pgrep -f node), kill -s KILL $(pgrep -f node))
    if (spec === 'list' || spec === 'zero') continue; // a signal 0 or a list only reads
    const after = text.slice(close >= 0 ? close + 1 : m.index + m[0].length).split(/&&|\|\||[;&|\n]/)[0];
    const rest = redirectCut(after.trim().split(/\s+/).filter(Boolean));
    if (/(?:^|\s)trap\s/.test(before)) while (rest.length && /^(?:sig)?[a-z0-9]+$/i.test(rest[rest.length - 1])) rest.pop(); // the signal names of trap behind the action are not kill targets (also lowercase and SIG names)
    const earlier = [...before.matchAll(SUBST_START)].length; // a second substitution of the same statement
    if (/^\s*jobs\b/.test(content) && !/[;&|]/.test(content) && earlier === 0 && rest.length === 0 && target === undefined) continue;
    return 'kill to the output of a command substitution (a pid file, a process list) can hit a foreign process; kill the pid you recorded ($!)';
  }
  return null;
};
// find runs the word after -exec/-execdir/-ok/-okdir on every found file; over /proc that is every
// process of the machine. The killing command is refused when it stands in the run position: directly
// behind the exec word, behind a shell, or behind a wrapper whose options are stripped like in the
// wrapper loop (find /proc -exec timeout 5 kill -9 {} \;). Arguments of another command are only data
// (find . -exec grep -l kill {} \;). A quoted array expansion ($@, ${a[@]}) in the run position splits
// into several words: the command it names is unknown, so it is refused (find /proc -exec "$@" \;).
// Every -exec/-execdir/-ok/-okdir group of the invocation is walked, whatever the terminator of the
// group before it (+, the escaped \;, a quoted ;), so a killer in a later group is refused too
// (find . -exec true \; -exec kill -9 -1 \;); the run group edits its own words only, so the groups
// behind the terminator stay in args for the group walk. The terminator word of a group (the marker
// from the segment read) is an ordinary word for this walk.
function findDenial(args) {
  for (let k = 0; k < args.length; k++) {
    if (!FIND_EXEC.has(args[k])) continue;
    let shellRun = true;
    for (let j = k + 1; j < args.length; j++) {
      const w = args[j];
      const b = base(w);
      if (shellRun && (POWER_COMMANDS.has(b) || signalToolDenial(b, args.slice(j + 1)))) return 'find -exec of a command that signals or ends processes runs it on every found file; over /proc that is every process of the machine';
      if (shellRun && KILLERS.has(b)) return 'find -exec of a killing command runs it on every found file; over /proc that is every process of the machine';
      if (shellRun && (w === '$@' || /^\$\{?[A-Za-z_]\w*\[@\]\}?$/.test(w))) return 'find -exec of a quoted array expansion ($@, ${a[@]}) runs an unknown word of the expansion on every found file; over /proc that is every process of the machine';
      if (shellRun && (b === 'su' || b === 'runuser')) { // su -c (glued -lc counts, the LAST -c wins) runs the word behind it on every found file
        const rest = suRunuserCommand(b, args.slice(j + 1));
        if (rest.length && KILLERS.has(base(rest[0]))) return 'find -exec of a killing command runs it on every found file; over /proc that is every process of the machine';
      }
      if (shellRun && SHELLS.has(b)) { // the body behind -c of the shell runs on every found file; it is read with its word boundaries like in the reason walk
        const plus = args.indexOf('+', j + 1); // the run group ends at the + terminator; a bare -c of a later exec group is not the option of this shell
        const mark = args.indexOf(FIND_SEQ, j + 1); // the marker word (the escaped/quoted terminator or the {} placeholder) bounds the group the same way
        const end = Math.min(plus < 0 ? args.length : plus, mark < 0 ? args.length : mark);
        const at = args.findIndex((x, m) => m > j && m < end && /^-[a-z]*c$/.test(x));
        if (at >= 0 && at + 1 < end) { args.splice(j + 1, end - (j + 1), ...ungluedWords(args.slice(at + 1, end))); continue; } // the words behind -c (also -lc of a login shell) are the body; the shell re-parses them, so the quoted whitespace separates again; the splice covers its own group only, so the groups behind the terminator stay in args for the group walk
        const behind = args.slice(j + 1, end);
        const gi = behind.findIndex((x) => /^-[a-z]*c.+/.test(x));
        if (gi >= 0) { args.splice(j + 1, behind.length, ...ungluedWords([...behind[gi].replace(/^-[a-z]*c/, '').split(/\s+/).filter(Boolean), ...behind.slice(gi + 1)])); continue; } // getopt takes the rest of a glued option as the value (sh -c'kill -9 -1' starts the body with kill); the splice covers its own group only
      }
      if (WRAPPERS.has(b)) {
        const program = b;
        let tookFile = false;
        j++;
        while (j < args.length && (/^-/.test(args[j]) || isWrapperPositional(program, args[j], tookFile, args.length - j))) {
          const o = args[j];
          if (/^-/.test(o)) {
            const pressed = pressCommandValue(program, o, args.slice(j + 1)); // the command value of the wrapper is pressed into the run position (find /proc -exec env -Skill -9 -1 \;)
            if (pressed) {
              args.splice(j + 1, args.length, ...pressed.words);
              if (pressed.stop) { j++; break; } // the pressed command is the run position; the outer walk reads it
            } else if (takesValue(program, o) && j + 1 < args.length) j++;
          } else if (!(program === 'flock' && DURATION.test(o))) { tookFile = true; }
          j++;
        }
        j--;
        if (program === 'watch') { // watch hands the words behind its options to sh -c as one command line; un-glued the walk reads them word by word (find /proc -exec watch 'kill -9 -1' \;)
          const cut = args.findIndex((w, idx) => idx > j && w === FIND_SEQ); // the watch words end at the terminator of the group (the standalone marker word); a marker inside a word of the body is a literal of that word, and the words behind the terminator stay in args for the group walk
          const stop = cut < 0 ? args.length : cut;
          args.splice(j, args.length, ...ungluedWords(args.slice(j, stop)), ...args.slice(stop)); // the words keep their positions, so the groups behind the terminator stay visible
        }
        continue;
      }
      if (!EXEC_SHELLS.has(b) && !w.startsWith('-')) shellRun = false;
    }
  }
  return null;
}
// The command table of tmux 3.5a (cmd.c cmd_table: the name and the alias of every command, in table order; checked against the manual page and the strings of the 3.5a binary).
const TMUX_COMMANDS = [
  ['attach-session', 'attach'], ['bind-key', 'bind'], ['break-pane', 'breakp'], ['capture-pane', 'capturep'], ['choose-buffer', null], ['choose-client', null], ['choose-tree', null], ['clear-history', 'clearhist'],
  ['clear-prompt-history', 'clearphist'], ['clock-mode', null], ['command-prompt', null], ['confirm-before', 'confirm'], ['copy-mode', null], ['customize-mode', null], ['delete-buffer', 'deleteb'], ['detach-client', 'detach'],
  ['display-menu', 'menu'], ['display-message', 'display'], ['display-popup', 'popup'], ['display-panes', 'displayp'], ['find-window', 'findw'], ['has-session', 'has'], ['if-shell', 'if'], ['join-pane', 'joinp'],
  ['kill-pane', 'killp'], ['kill-server', null], ['kill-session', null], ['kill-window', 'killw'], ['last-pane', 'lastp'], ['last-window', 'last'], ['link-window', 'linkw'], ['list-buffers', 'lsb'],
  ['list-clients', 'lsc'], ['list-commands', 'lscm'], ['list-keys', 'lsk'], ['list-panes', 'lsp'], ['list-sessions', 'ls'], ['list-windows', 'lsw'], ['load-buffer', 'loadb'], ['lock-server', 'lock'],
  ['lock-client', 'lockc'], ['lock-session', 'locks'], ['move-pane', 'movep'], ['move-window', 'movew'], ['new-session', 'new'], ['new-window', 'neww'], ['next-layout', 'nextl'], ['next-window', 'next'],
  ['paste-buffer', 'pasteb'], ['pipe-pane', 'pipep'], ['previous-layout', 'prevl'], ['previous-window', 'prev'], ['refresh-client', 'refresh'], ['rename-session', 'rename'], ['rename-window', 'renamew'], ['resize-pane', 'resizep'],
  ['resize-window', 'resizew'], ['respawn-pane', 'respawnp'], ['respawn-window', 'respawnw'], ['rotate-window', 'rotatew'], ['run-shell', 'run'], ['save-buffer', 'saveb'], ['select-layout', 'selectl'], ['select-pane', 'selectp'],
  ['select-window', 'selectw'], ['send-keys', 'send'], ['send-prefix', null], ['server-access', null], ['set-buffer', 'setb'], ['set-environment', 'setenv'], ['set-hook', null], ['set-option', 'set'],
  ['set-window-option', 'setw'], ['show-buffer', 'showb'], ['show-environment', 'showenv'], ['show-hooks', null], ['show-messages', 'showmsgs'], ['show-options', 'show'], ['show-prompt-history', 'showphist'], ['show-window-options', 'showw'],
  ['source-file', 'source'], ['split-window', 'splitw'], ['start-server', 'start'], ['suspend-client', 'suspendc'], ['swap-pane', 'swapp'], ['swap-window', 'swapw'], ['switch-client', 'switchc'], ['unbind-key', 'unbind'],
  ['unlink-window', 'unlinkw'], ['wait-for', 'wait'],
];
// The default command-alias of tmux 3.5a (options-table.c): tmux replaces a first word that equals one of them before it looks the command up.
const TMUX_DEFAULT_ALIASES = new Map([['split-pane', 'split-window'], ['splitp', 'split-window'], ['server-info', 'show-messages'], ['info', 'show-messages'], ['choose-window', 'choose-tree'], ['choose-session', 'choose-tree']]);
// How tmux 3.5a resolves the name of a command (cmd.c cmd_find): an alias that matches exactly wins, otherwise the name that the word is a prefix of, exactly one of them (an exact name wins at once but an
// ambiguity seen before it stays an error). Returns the full name, or null when the word names no command or several (tmux then fails and runs nothing).
const tmuxResolved = new Map();
const tmuxResolve = (word) => {
  if (TMUX_DEFAULT_ALIASES.has(word)) return TMUX_DEFAULT_ALIASES.get(word);
  if (tmuxResolved.has(word)) return tmuxResolved.get(word);
  let found = null;
  let ambiguous = false;
  for (const [name, alias] of TMUX_COMMANDS) {
    if (alias !== null && alias === word) { found = name; ambiguous = false; break; }
    if (!name.startsWith(word)) continue;
    if (found !== null) ambiguous = true;
    found = name;
    if (name === word) break;
  }
  const result = ambiguous ? null : found;
  if (tmuxResolved.size < 4096) tmuxResolved.set(word, result);
  return result;
};
// The word the terminator of a find -exec group becomes in the text (the escaped \\;, a quoted ; and
// the ANSI C forms $';' and $'\\x3b'): find receives the terminator as one word and the shell does not
// split the command there, so the split of the shell must not cut the invocation into two segments.
// The marker is a byte no real command carries.
const FIND_SEQ = '\x04';
// A word that the guard cannot attribute to a program may be the destructive verb of tmux. Every destructive verb of tmux 3.5a starts with kill (kill-server, kill-session, kill-window and its alias killw), and the shorter
// forms k, ki and kil are prefixes of them (ambiguous for tmux itself, but an expansion can complete them). A literal word is a verb candidate when it starts with kill; a word with an expansion when the text in front
// of the first expansion starts with kill or is k, ki or kil.
const tmuxVerbWord = (w) => {
  if (!w.bad) return /^kill/.test(w.text);
  const head = w.text.split(/[$*?[{}`]/)[0];
  return /^kill|^k(?:il?)?$/.test(head);
};
// Splits a line into the commands of the shell (separators ; & | newline, groups, substitutions and backticks as commands of their own) and their words. A word keeps the text the shell hands
// to the program and the marks that tell whether the shell composed it: bad (an expansion, a glob, braces, ANSI C or locale quoting), esc (a backslash outside quotes), dq (the whole word is one
// span in double quotes). Redirections and their targets, comments and the bodies of here-documents are no words of a command.
const lexShellLine = (src) => {
  const commands = [];
  const heredocs = [];
  let overflow = false;
  let unsure = false; // the line holds a construct that this reader does not model exactly (a heredoc it cannot end, arithmetic, a case word, a nested ${...}, a carriage return, a parenthesis glued to a word, a backslash in a backtick, an unclosed quote): what it read is not the whole line
  const skipHeredocs = (from) => {
    let at = from;
    while (heredocs.length && at < src.length) {
      const h = heredocs.shift();
      let found = false;
      const body = [];
      for (;;) {
        const end = src.indexOf('\n', at);
        const line = src.slice(at, end < 0 ? src.length : end);
        at = end < 0 ? src.length : end + 1;
        if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) { found = true; break; }
        body.push(line);
        if (at >= src.length) break;
      }
      if (!found || (!h.quoted && /`|\$[({]/.test(body.join('\n')))) unsure = true; // a heredoc that never ends, or a body of an unquoted delimiter that the shell expands (its substitutions run commands)
    }
    return at;
  };
  const heredocDelimiter = (from) => { // the delimiter word of << as the shell reads it: the quotes and backslashes are removed, and a quoted delimiter keeps the body inert
    let j = from;
    while (src[j] === ' ' || src[j] === '\t') j++;
    let delim = '';
    let quoted = false;
    const start = j;
    while (j < src.length && !/[ \t\n;&|()<>]/.test(src[j])) { // the delimiter ends at a blank, a newline or a metacharacter of the shell; a carriage return, a vertical tab and the other control or non-ASCII characters belong to it
      const d = src[j];
      if (d === "'") { const e = src.indexOf("'", j + 1); if (e < 0) { unsure = true; j = src.length; break; } delim += src.slice(j + 1, e); quoted = true; j = e + 1; }
      else if (d === '"') {
        let k = j + 1;
        for (; k < src.length && src[k] !== '"'; k++) { if (src[k] === '\\' && /[$`"\\]/.test(src[k + 1] ?? '')) k++; delim += src[k]; }
        if (k >= src.length) unsure = true;
        quoted = true;
        j = k + 1;
      }
      else if (d === '\\') { if (j + 1 < src.length) delim += src[j + 1]; quoted = true; j += 2; }
      else { delim += d; j++; }
    }
    if (j === start || /[$`]/.test(delim) || /[^\x21-\x7e]/.test(delim)) unsure = true; // no delimiter, one the shell composes ($'EOF'), or one with a character outside printable ASCII (the line that ends the body is compared to it exactly, and what the reader makes of such a character is not modelled)
    return { delim, quoted, end: j };
  };
  const skipArithmetic = (from, open) => { // $(( ... )), (( ... )) and $[ ... ]: read as opaque text with its parentheses counted; its operators (<<) are no redirections
    unsure = true;
    let j = from;
    let d = open === '[' ? 1 : 2;
    for (; j < src.length && d > 0; j++) {
      const ch = src[j];
      if (open === '[') { if (ch === '[') d++; else if (ch === ']') d--; }
      else if (ch === '(') d++;
      else if (ch === ')') d--;
    }
    return j;
  };
  const skipBraces = (from) => { // ${...}: the braces counted; a quote, a backslash, a backtick or a nested expansion inside is not modelled
    let j = from + 2;
    let d = 1;
    for (; j < src.length && d > 0; j++) {
      const ch = src[j];
      if (ch === '{') d++;
      else if (ch === '}') d--;
      else if (ch === "'" || ch === '"' || ch === '`') unsure = true;
      else if (ch === '\\') { unsure = true; j++; }
      else if (ch === '$' && /[{('"]/.test(src[j + 1] ?? '')) unsure = true;
    }
    if (d > 0) unsure = true;
    return j;
  };
  let tickDepth = 0; // how many backticks enclose the text being read
  const parseTick = (from, depth) => { tickDepth++; const j = parse(from, '`', depth); tickDepth--; return j; };
  const parse = (from, closer, depth) => {
    if (depth > TMUX_LEX_DEPTH) { overflow = true; return src.length; }
    let i = from;
    let words = [];
    let word = null;
    let skip = false; // the next word is the target of a redirection
    const open = () => { word ??= { text: '', bad: false, esc: false, parts: 0, dq: false }; return word; };
    const endWord = () => { if (word) { if (skip) skip = false; else words.push(word); word = null; } };
    const endCommand = () => {
      endWord();
      skip = false;
      if (words.length) {
        if (words.some((w) => !w.bad && w.text === 'case')) unsure = true; // the pattern of a case clause ends in ) and closes a substitution early (a case word behind if, while, until, a pipeline or another word that the reader does not follow counts too)
        commands.push(words);
      }
      words = [];
    };
    while (i < src.length) {
      const c = src[i];
      if ((closer === ')' && c === ')') || (closer === '`' && c === '`')) { endCommand(); return i + 1; }
      if (c === '\r') unsure = true; // a carriage return is no blank for the shell (it is a character of the word) and the other layers read it as one: the reader does not model it, and it falls through as a character of the word
      if (c === ' ' || c === '\t') { endWord(); i++; continue; }
      if (c === '\n') { endCommand(); i = skipHeredocs(i + 1); continue; }
      if (c === '#' && word === null) { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '&' && src[i + 1] === '>') { endWord(); i += src[i + 2] === '>' ? 3 : 2; skip = true; continue; }
      if (c === ';' || c === '&' || c === '|') { endCommand(); i++; continue; }
      if (c === '(' && src[i + 1] === '(' && word === null) { i = skipArithmetic(i + 2, '('); continue; } // (( ... )) behind if, while, until, for and the other reserved words too: the shell reads it as arithmetic
      if (c === '(') {
        if (word !== null && !(!word.bad && (word.text.endsWith('=') || (src[i + 1] === ')' && /^[A-Za-z_][\w.-]*$/.test(word.text))))) unsure = true; // a parenthesis glued to a word (the extglob @(tmux), +(a|b), a pattern list) is not a subshell: only an array assignment (a=(...)) and a function definition (f() {) are modelled
        endCommand();
        i = parse(i + 1, ')', depth + 1);
        continue;
      }
      if (c === ')') { endCommand(); i++; continue; }
      if (c === '<' || c === '>') {
        if (src[i + 1] === '(') { open().bad = true; word.text += c; word.parts++; i = parse(i + 2, ')', depth + 1); continue; }
        if (word && !word.bad && word.parts === word.text.length && /^\d+$/.test(word.text)) word = null; // the digits in front of the operator are a descriptor
        else endWord();
        const op = /^(?:>>|>&|>\||>|<<<|<<-|<<|<&|<>|<)/.exec(src.slice(i, i + 3))[0];
        i += op.length;
        if (op === '<<' || op === '<<-') {
          const h = heredocDelimiter(i);
          heredocs.push({ delim: h.delim, quoted: h.quoted, dash: op === '<<-' });
        }
        skip = true;
        continue;
      }
      if ((c === '{' || c === '}') && word === null && words.length === 0 && (i + 1 >= src.length || /[\s;&|()<>]/.test(src[i + 1]))) { i++; continue; } // the keyword of a group
      if (c === '[' && word !== null && !word.bad && /^[A-Za-z_]\w*$/.test(word.text)) unsure = true; // the subscript of an assignment (a[1<<x]=1, a[$(cmd)]=1) is part of the word for the shell, whatever it holds (a heredoc operator, a separator); the reader does not follow it
      if (c === '{' || c === '}' || c === '*' || c === '?' || c === '[') { open().bad = true; word.text += c; word.parts++; i++; continue; }
      if (c === '`') { open().bad = true; word.parts++; word.text += '`'; i = parseTick(i + 1, depth + 1); continue; }
      if (c === '$') {
        const n = src[i + 1];
        open().bad = true;
        word.parts++;
        if (n === '(' && src[i + 2] === '(') { word.text += '$'; i = skipArithmetic(i + 3, '('); continue; }
        if (n === '[') { word.text += '$'; i = skipArithmetic(i + 2, '['); continue; }
        if (n === '(') { word.text += '$'; i = parse(i + 2, ')', depth + 1); continue; }
        if (n === "'") { let j = i + 2; while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1; if (j >= src.length) unsure = true; word.text += decodeAnsiCBody(src.slice(i + 2, j)); i = j + 1; continue; }
        if (n === '"') { i++; continue; }
        if (n === '{') { const j = skipBraces(i); word.text += src.slice(i, j); i = j; continue; }
        word.text += '$';
        i++;
        continue;
      }
      if ((c === "'" || c === '"') && tickDepth > 0) unsure = true; // inside a backtick the shell ends the substitution at the next backtick whatever quotes stand in front of it (echo `echo 'x`), which the quote handling below does not model
      if (c === "'") { const j = src.indexOf("'", i + 1); const end = j < 0 ? src.length : j; if (j < 0) unsure = true; open(); word.text += src.slice(i + 1, end); word.parts++; i = end + 1; continue; }
      if (c === '"') {
        open();
        if (word.parts === 0) word.dq = true;
        word.parts++;
        i++;
        while (i < src.length && src[i] !== '"') {
          const d = src[i];
          const e = src[i + 1];
          if (d === '\\' && tickDepth > 0) unsure = true; // inside a backtick the shell removes one level of backslashes before it reads the text again, which this reader does not model
          if (d === '\\' && e !== undefined) { if (e === '$' || e === '`' || e === '"' || e === '\\') { word.text += e; i += 2; continue; } if (e === '\n') { i += 2; continue; } }
          else if (d === '`') { word.bad = true; word.text += '`'; i = parseTick(i + 1, depth + 1); continue; }
          else if (d === '$' && e === '(' && src[i + 2] === '(') { word.bad = true; word.text += '$'; i = skipArithmetic(i + 3, '('); continue; }
          else if (d === '$' && e === '[') { word.bad = true; word.text += '$'; i = skipArithmetic(i + 2, '['); continue; }
          else if (d === '$' && e === '(') { word.bad = true; word.text += '$'; i = parse(i + 2, ')', depth + 1); continue; }
          else if (d === '$' && e === '{') { word.bad = true; const j = skipBraces(i); word.text += src.slice(i, j); i = j; continue; }
          else if (d === '$' && e !== undefined && /[A-Za-z_0-9@*#?$!-]/.test(e)) word.bad = true;
          word.text += d;
          i++;
        }
        if (i >= src.length) unsure = true;
        i++;
        continue;
      }
      if (c === '\\') {
        if (tickDepth > 0) unsure = true; // see the backslash in double quotes: inside a backtick (also in a substitution inside one) the text is read twice
        const e = src[i + 1];
        if (e === undefined) { i++; continue; }
        if (e === '\n') { i += 2; continue; }
        open();
        word.parts++;
        if (e === ';') word.text += ';';
        else { word.esc = true; word.text += e; }
        i += 2;
        continue;
      }
      open();
      word.text += c;
      word.parts++;
      i++;
    }
    endCommand();
    if (closer !== null) unsure = true; // the substitution or the backtick is not closed
    return src.length;
  };
  parse(0, null, 0);
  return { commands, overflow, unsure };
};
// ---- tmux: a list of allowed calls ----
// The guard does not try to read what an arbitrary tmux call does: tmux has too many ways to run a command (aliases, hooks, if-shell, separators, the escapes and variables of its own lexer)
// for a list of forbidden shapes to be complete. So a line that spells tmux (the quotes and backslashes taken off, the ANSI C escapes decoded, any letter case; the names TMUX, TMUX_PANE and TMUX_TMPDIR do
// not count) is passed only when EVERY word of it that spells tmux belongs to something the guard proved:
//  - a call: the lexer read the whole line (no unsure flag, no overflow); the program is the literal word tmux or a path that ends in /tmux, behind at most assignments without expansions,
//    reserved words of the shell and the wrappers nohup, command, env, time, nice and timeout with their exact options; every word of the call is plain (no $, backtick, backslash, tilde, glob character or
//    brace, no #( anywhere; a tmux format, the value of -F and -f and the message of display-message, may hold #{...}); the call is split at ; and \; and the command of every part resolves like
//    cmd_find of tmux 3.5a (after its default command-alias) to a command of TMUX_ALLOWED with only the options listed for it;
//  - an argument of a program of TMUX_READ_ONLY (grep tmux, man tmux, which tmux) and of git log|grep|show|diff|status and apt-get install|show|search|policy whose words are all plain.
// Anything else with the text tmux is refused with one message that names what is allowed (tmux behind xargs, bash -c, eval, an alias, a function, flock, a variable or a substitution, and every
// command outside the list: kill-*, new-session, run-shell, if-shell, set-hook, set-option, source-file, ...). The kill-server of a user alias of the config files cannot be seen from the text.
// A word that composes the program (a variable, a substitution) in a line that spells tmux is refused, and so is an unreadable word before a word that starts like a tmux kill verb in any line.
// The commands of tmux 3.5a that the list allows read state or type keys: the getopt strings below are the letters of those commands that the call may carry. send-keys types text into a pane;
// the text is refused when it holds quotes or the letters kill (the shell of the pane would run it), the rest of the typing is outside the guard.
const TMUX_ALLOWED = new Map([
  ['list-sessions', { opts: 'F:f:', formats: 'Ff' }],
  ['list-windows', { opts: 'F:f:at:', formats: 'Ff' }],
  ['list-panes', { opts: 'asF:f:t:', formats: 'Ff' }],
  ['list-clients', { opts: 'F:f:t:', formats: 'Ff' }],
  ['list-buffers', { opts: 'F:f:', formats: 'Ff' }],
  ['list-commands', { opts: 'F:', formats: 'F' }],
  ['list-keys', { opts: '1aNP:T:', formats: '' }],
  ['display-message', { opts: 'aplvt:F:', formats: 'F', need: 'p', format: true, max: 1 }],
  ['capture-pane', { opts: 'aCeJNpPqS:E:t:T', formats: '', need: 'p' }],
  ['has-session', { opts: 't:', formats: '' }],
  ['show-options', { opts: 'AgHpqst:vw', formats: '' }],
  ['show-window-options', { opts: 'gvt:', formats: '' }],
  ['show-environment', { opts: 'hgst:', formats: '' }],
  ['show-hooks', { opts: 'gpt:w', formats: '' }],
  ['show-messages', { opts: 'JTt:', formats: '' }],
  ['show-buffer', { opts: 'b:', formats: '' }],
  ['send-keys', { opts: 'lN:Rt:', formats: '', keys: true }],
]);
// Programs that only read and run no program named by their options: a tmux word among their plain arguments is a name to look for, not a call (grep tmux file, man tmux, which tmux, rg tmux src).
// man takes no option (-P and -H run a program), rg takes no --pre and no --hostname-bin, command only -v and -V.
const TMUX_READ_ONLY = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'which', 'whereis', 'type', 'man', 'head', 'tail', 'wc', 'file', 'stat', 'realpath', 'readlink', 'basename', 'dirname', 'test', '[', '[[', 'diff', 'cmp', 'uniq', 'cut', 'tr', 'cd', 'command']);
// Programs that read only for the listed first word (git log --grep tmux, apt-get install tmux): the first argument is the subcommand, so no option can reach a pager or a configuration.
const TMUX_SUBCOMMAND = new Map([['git', ['log', 'grep', 'show', 'diff', 'status']], ['apt-get', ['install', 'show', 'search', 'policy']], ['apt', ['install', 'show', 'search', 'policy']]]);
const TMUX_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const TMUX_ALLOWED_MESSAGE = 'a line that spells tmux is passed only when every tmux word in it is a call the guard reads to its end: tmux written out (behind at most plain assignments, nohup, command, env, time, nice or timeout) with plain words (no variable, substitution, backtick, backslash, tilde, glob or brace; a #{...} format only as the value of -F or -f or the message of display-message -p) and a command of the allowed list (list-sessions, list-windows, list-panes, list-clients, list-buffers, list-commands, list-keys, display-message -p, capture-pane -p, has-session, show-options, show-window-options, show-environment, show-hooks, show-messages, show-buffer, send-keys without kill), or tmux as a plain argument of a program that only reads (grep, rg, man, which, echo, cat, ls); everything else is refused (kill-server, kill-session, new-session, run-shell, if-shell, set-hook, set-option, tmux behind xargs, bash -c, eval, a variable or a substitution)';
const TMUX_PROGRAM_MESSAGE = 'the program of this instruction cannot be read (a substitution, a variable, a glob or a backtick builds the name) and a word of it is a tmux verb that ends sessions (kill-server, kill-session, kill-window or a prefix or alias of them): it may run tmux; write the program name out';
const TMUX_UNREAD_MESSAGE = 'this line holds a construct that the guard does not read to its end (a here-document whose delimiter it cannot match or whose body the shell expands, arithmetic, a case clause, a nested ${...}, a carriage return, a parenthesis glued to a word, a quote or a backslash inside a backtick, the subscript of an assignment or an unclosed quote) and a word that is or can become a kill verb: a kill may hide behind the construct; split the line or write the construct more plainly';
const TMUX_LEX_DEPTH = 24;
// The names of the environment of tmux are no call: $TMUX, ${TMUX_PANE}, TMUX_TMPDIR=/x, unset TMUX.
const TMUX_ENV_NAME = /\$?\{?TMUX(?:_PANE|_TMPDIR)?\}?(?![A-Za-z0-9_])/g;
const tmuxText = (s) => /tmux/i.test(s.replace(TMUX_ENV_NAME, ''));
const TMUX_PLAIN_BAD = /[$`\\~*?[{]|#\(/;
const TMUX_FORMAT_BAD = /[$`\\]|#\(/;
const TMUX_PATH = /^(?:[\w.+-]*\/)*tmux$/;
// The words of a call split at the separator of tmux: a word that is ; and a word that ends in ; (not in \;), the way tmux splits the vector of arguments it receives.
const tmuxSplit = (texts) => {
  const groups = [[]];
  for (const t of texts) {
    if (t === ';') groups.push([]);
    else if (t.length > 1 && t.endsWith(';') && !t.endsWith('\\;')) { groups[groups.length - 1].push(t.slice(0, -1)); groups.push([]); }
    else groups[groups.length - 1].push(t);
  }
  return groups.filter((g) => g.length);
};
// The options and the words of one allowed command: true when the call stays within what the list allows for it.
const tmuxCallAllowed = (spec, args) => {
  const plain = (v, format) => !(format ? TMUX_FORMAT_BAD : TMUX_PLAIN_BAD).test(v);
  const seen = new Set();
  let i = 0;
  for (; i < args.length; i++) {
    const w = args[i];
    if (w === '--') { i++; break; }
    if (w.length < 2 || w[0] !== '-') break; // tmux reads options up to the first word that is no option
    for (let k = 1; k < w.length; k++) {
      const at = spec.opts.indexOf(w[k]);
      if (at < 0 || w[k] === ':') return false;
      seen.add(w[k]);
      if (spec.opts[at + 1] !== ':') continue;
      const value = k + 1 < w.length ? w.slice(k + 1) : args[++i]; // the rest of the cluster, or the next word, is the value
      if (value === undefined || !plain(value, spec.formats.includes(w[k]))) return false;
      break;
    }
  }
  const rest = args.slice(i);
  if (spec.need && !seen.has(spec.need)) return false;
  if (spec.max !== undefined && rest.length > spec.max) return false;
  if (!rest.every((v) => plain(v, spec.format === true))) return false;
  return !spec.keys || (!rest.some((v) => /['"]/.test(v)) && !/kill/i.test(rest.join('')));
};
// The words behind the program tmux: the global options (the getopt string of tmux is 2c:CDdf:lL:NqS:T:uUvV; only the flags 2 l N q u v V and the sockets L and S are allowed, -c and -f run or read a
// config, -C and -D change the mode), then the commands split at the separator of tmux; every command resolves like cmd_find after the default aliases of tmux 3.5a and must be on the list.
const tmuxInvocationAllowed = (words) => {
  if (words.some((w) => w.bad || w.esc)) return false;
  const groups = tmuxSplit(words.map((w) => w.text));
  if (!groups.length) return false;
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    let at = 0;
    let version = false;
    if (g === 0) {
      for (; at < group.length; at++) {
        const w = group[at];
        if (w === '--') { at++; break; }
        if (w.length < 2 || w[0] !== '-') break;
        for (let k = 1; k < w.length; k++) {
          const c = w[k];
          if (c === 'V') version = true;
          else if ('2lNquv'.includes(c)) continue;
          else if (c === 'L' || c === 'S') {
            const value = k + 1 < w.length ? w.slice(k + 1) : group[++at];
            if (value === undefined || TMUX_PLAIN_BAD.test(value)) return false;
            break;
          } else return false;
        }
      }
      if (at >= group.length) { if (version) continue; return false; } // tmux without a command starts a session
    }
    const spec = TMUX_ALLOWED.get(tmuxResolve(group[at]));
    if (!spec || !tmuxCallAllowed(spec, group.slice(at + 1))) return false;
  }
  return true;
};
// The program of a command of the shell: the index of the word behind the assignments, the reserved words and the wrappers of the list (-1 when nothing is left). tainted: an assignment
// that changes how programs are found or words split stands in front.
const tmuxProgramAt = (words) => {
  let i = 0;
  let tainted = false;
  for (let n = 0; n < WRAPPER_LOOP_LIMIT; n++) {
    const w = words[i];
    if (w === undefined) return { at: -1, tainted };
    if (ASSIGN_WORD.test(w.text) && !w.dq && !w.esc) { // an assignment may carry an expansion (x=$(date)): the command behind the substitution is read as a command of its own
      if (/^(?:PATH|ENV|BASH_ENV|LD_\w+|IFS|SHELLOPTS|BASHOPTS)\+?=/.test(w.text)) tainted = true;
      i++;
      continue;
    }
    if (w.bad || w.esc) return { at: i, tainted };
    if (HOP_WORDS.has(w.text)) { i++; if (w.text === 'time' && words[i]?.text === '-p') i++; continue; }
    const next = words[i + 1];
    if (w.text === 'nohup' || w.text === 'env') { i++; continue; } // env takes assignments only: its other options end up as the program word, which is no tmux
    if (w.text === 'command') {
      if (next && !next.bad && (next.text === '-v' || next.text === '-V')) return { at: i, tainted }; // command -v tmux asks for the path and runs nothing
      i += next && !next.bad && next.text === '-p' ? 2 : 1;
      continue;
    }
    if (w.text === 'nice') {
      if (next && !next.bad && next.text === '-n' && words[i + 2] && !words[i + 2].bad && /^-?\d+$/.test(words[i + 2].text)) i += 3;
      else if (next && !next.bad && /^-\d+$/.test(next.text)) i += 2;
      else i++;
      continue;
    }
    if (w.text === 'timeout') {
      i++;
      for (;;) {
        const o = words[i];
        if (!o || o.bad || o.esc) break;
        if (o.text === '--preserve-status' || o.text === '--foreground' || o.text === '-v') { i++; continue; }
        if ((o.text === '-s' || o.text === '-k') && words[i + 1] && !words[i + 1].bad && /^[A-Za-z0-9]+$/.test(words[i + 1].text)) { i += 2; continue; }
        break;
      }
      if (words[i] && !words[i].bad && TMUX_DURATION.test(words[i].text)) i++; // a duration that is not one (1e3) stays the program word, which is no tmux
      continue;
    }
    return { at: i, tainted };
  }
  return { at: -1, tainted, limit: true };
};
const tmuxComposed = (w) => w.bad && w.text !== '[' && w.text !== '[['; // a word that an expansion composes (a literal word has no more than its text: the quotes and backslashes are removed); the word of the test command [ is flagged bad by its glob character, it is no expansion
const tmuxUnreadable = (w) => w.esc || tmuxComposed(w); // the words of a tmux call and of a read-only program must have no backslash outside quotes either
// One command of the shell (the words of lexShellLine): null when it passes, the message otherwise. tmuxInLine: the line spells tmux somewhere.
const tmuxCommandDenial = (words, tmuxInLine) => {
  const { at, tainted, limit } = tmuxProgramAt(words);
  const program = at >= 0 ? words[at] : null;
  const name = program && !tmuxUnreadable(program) ? program.text : null;
  const isTmux = name !== null && TMUX_PATH.test(name);
  const plainPrefix = at >= 0 && words.slice(0, at).every((w) => !w.bad && !w.esc && HOP_WORDS.has(w.text));
  const readOnly = name !== null && !isTmux && plainPrefix && !tainted && (TMUX_READ_ONLY.has(name) || TMUX_SUBCOMMAND.has(name));
  if (limit) return tmuxInLine ? TMUX_ALLOWED_MESSAGE : null; // more prefix words than the analysis limit: the program stays unknown (a line without the text tmux is left to the kill rules, which refuse it themselves)
  if (!isTmux && !readOnly) { // a word that the guard cannot attribute: a program an expansion builds, or an unreadable word in front of a word that starts like a tmux kill verb
    const composed = program !== null && tmuxComposed(program);
    const from = composed ? at : words.findIndex((w, k) => k > at && tmuxComposed(w) && !w.text.startsWith('-'));
    if (from >= 0 && ((composed && tmuxInLine) || words.slice(from + 1).some((w) => (composed || w.bad ? tmuxVerbWord(w) : /^kill-|^killw/.test(w.text))))) return tmuxInLine ? TMUX_ALLOWED_MESSAGE : TMUX_PROGRAM_MESSAGE;
  }
  const bearing = words.map((w) => tmuxText(w.text));
  if (!bearing.some(Boolean)) return null;
  if (name === null || words.slice(0, at).some((_, k) => bearing[k])) return TMUX_ALLOWED_MESSAGE;
  const args = words.slice(at + 1);
  if (isTmux) return tmuxInvocationAllowed(args) ? null : TMUX_ALLOWED_MESSAGE;
  if (!readOnly || args.some((w) => w.bad || w.esc)) return TMUX_ALLOWED_MESSAGE;
  const first = args[0]?.text;
  if (name === 'command' && first !== '-v' && first !== '-V') return TMUX_ALLOWED_MESSAGE;
  if (TMUX_SUBCOMMAND.has(name) && (!TMUX_SUBCOMMAND.get(name).includes(first) || args.some((w) => /^-[A-Za-z]*O|^--open-files-in-pager|^--output|^--ext-diff|^--textconv/.test(w.text)))) return TMUX_ALLOWED_MESSAGE;
  if (name === 'man' && args.some((w) => w.text.startsWith('-'))) return TMUX_ALLOWED_MESSAGE;
  if (name === 'rg' && args.some((w) => /^--(?:pre|hostname-bin)(?:=|$)/.test(w.text))) return TMUX_ALLOWED_MESSAGE;
  return null;
};
// The tmux layer of the guard: null when the line passes. A line without the text tmux and without a kill word, or a k-prefix that an expansion can complete, is not read at all.
const tmuxLiteralDenial = (line) => {
  // eslint-disable-next-line no-control-regex -- \x05, \x06 and \x1e mark the quoted spans of the pipeline, bytes no real command carries
  const text = String(line).replace(/[\x05\x06\x1e]/g, '');
  const stripped = decodeAnsiC(text.replace(/\\\n/g, '')).replace(/["'\\]/g, ''); // the text the shell hands to the programs: no quotes, no backslashes, no line continuations, ANSI C decoded
  const tmuxInLine = tmuxText(stripped);
  if (!tmuxInLine && !/kill|(?:^|[^\w-])k(?:il?)?[$`*?[{]/i.test(stripped)) return null; // the gate: no word of the line can be tmux or a kill verb
  const { commands, overflow, unsure } = lexShellLine(text);
  if (overflow || unsure) return tmuxInLine ? TMUX_ALLOWED_MESSAGE : TMUX_UNREAD_MESSAGE; // the reader did not follow the whole line: what it lost may be the call
  for (const words of commands) { const r = tmuxCommandDenial(words, tmuxInLine); if (r) return r; }
  return null;
};
// A systemd slice holds the processes of whole sessions; stopping, freezing or signalling it ends all of them.
// The global options with a separate value (-H host, -M machine, -t type, -n lines) must not hide the verb.
const SYSTEMCTL_VALUE_OPTIONS = new Set(['-H', '--host', '-M', '--machine', '-t', '--type', '--state', '-p', '--property', '-P', '-s', '--signal', '-n', '--lines', '-o', '--output', '--root', '--image', '--image-policy', '--job-mode', '--kill-whom', '--kill-value', '--message', '--legend', '--preset-mode', '--timestamp', '--drop-in', '--when', '--what', '--check-inhibitors', '--boot-loader-menu', '--boot-loader-entry', '--reboot-argument']);
const systemctlDenial = (args) => {
  let verb = '';
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (!x.startsWith('-') || x.length === 1) { verb = x; break; }
    if (x.includes('=')) continue; // the value is glued to the option
    if ((SYSTEMCTL_VALUE_OPTIONS.has(x) || longOptionAbbreviation('systemctl', x, SYSTEMCTL_VALUE_OPTIONS) !== '') && i + 1 < args.length) i++;
  }
  if (verb === 'kill') return 'systemctl kill signals every process of a unit (--kill-whom=all, -s KILL), also processes of other sessions; kill the pid you recorded';
  if (SYSTEMD_END_VERBS.has(verb) && verb !== 'stop' && verb !== 'terminate' && verb !== 'kill') return `systemctl ${verb} ends the processes of the whole machine or of every session; the lead does it on the host`;
  const holdsSessions = (x) => x.endsWith('.slice') || x.endsWith('.scope') || /^(?:user@|user-|session-)/.test(x) || /[*?[]/.test(x); // slices, scopes, the user manager and glob patterns hold or match whole sessions
  return SYSTEMCTL_STOPS.has(verb) && args.some(holdsSessions)
    ? 'stopping, freezing or signalling a systemd slice, scope, user manager or a glob of units ends every process they hold, of all sessions; the lead does it on the host' : null;
};
// Tools that signal or end processes chosen by user, session, machine or unit name instead of their own pid (systemd, util-linux, sysvinit, psmisc, dpkg).
const START_STOP_SIGNAL = /^(?:-[A-Za-z]*[KsR]|--(?:sto|sig|ret))/; // the stop mode of start-stop-daemon: -K, --stop and its getopt abbreviations, --signal, -s, --retry, -R (a short cluster with any of the letters counts: fail-closed)
const signalToolDenial = (name, args) => {
  const words = args.map(String);
  if (name === 'start-stop-daemon') {
    const end = words.indexOf('--'); // the words behind -- belong to the started program
    if ((end < 0 ? words : words.slice(0, end)).some((x) => x.startsWith('-') && START_STOP_SIGNAL.test(x))) return 'start-stop-daemon --stop (-K, --signal) signals every process that matches its name, user or pidfile options, also processes of other sessions; kill the pid you recorded';
  }
  if (name === 'loginctl' || name === 'machinectl') {
    if (words.some((x) => SYSTEMD_END_VERBS.has(x) || /^(?:kill|terminate)/.test(x))) return `${name} kills or terminates whole sessions, users, seats or machines, also those of other sessions; the lead does it on the host`;
  }
  if (name === 'busctl' || name === 'gdbus' || name === 'dbus-send' || name === 'qdbus') {
    if (words.some((x) => /kill|terminate|poweroff|reboot|halt|stopunit|org\.freedesktop\.(?:systemd1|login1|machine1)/i.test(x))) return `${name} can call the systemd and logind methods that kill units, sessions and users; the lead does it on the host`;
  }
  if (name === 'screen' || name === 'byobu' || name === 'byobu-screen') {
    if (words.some((x) => /^-[A-Za-z]*X/.test(x))) return 'screen -X sends a command (quit, stuff, kill) to a shared session; end only what you started';
  }
  if (name === 'zellij' && words.some((x) => /^(?:kill|delete)/.test(x))) return 'zellij kill-session and kill-all-sessions end shared sessions; end only what you started';
  return null;
};
// The command of a pipeline hop (after assignments, reserved words and wrappers): ps aux | grep node | xargs kill -9 has the commands ps, grep, kill.
const hopCommand = (hop) => {
  let words = hop.trim().split(/\s+/).filter(Boolean);
  let n = 0;
  for (; n < WRAPPER_LOOP_LIMIT && words.length; n++) {
    const p = words[0];
    if (HOP_WORDS.has(p) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) { words.shift(); if (p === 'time' && (words[0] === '-p' || words[0] === '--posix')) words.shift(); continue; } // the reserved word time takes -p before the pipeline it times
    const program = base(p);
    if (program === 'su' || program === 'runuser') { const rest = suRunuserCommand(program, words.slice(1)); words.splice(0, words.length, ...rest); continue; }
    if (!WRAPPERS.has(program)) return program;
    words.shift();
    let tookFile = false;
    while (words.length && (/^-/.test(words[0]) || isWrapperPositional(program, words[0], tookFile, words.length))) {
      const o = words.shift();
      if (/^-/.test(o)) {
        const pressed = pressCommandValue(program, o, words); // the command value (glued, long or separate, with its getopt abbreviation) is pressed back; env walks on into the pressed command (env -S '-i kill -9 -1')
        if (pressed) { words.splice(0, words.length, ...pressed.words); if (pressed.stop) break; }
        else if (takesValue(program, o) && words.length) words.shift();
      } else if (!(program === 'flock' && DURATION.test(o))) { tookFile = true; }
    }
    if (program === 'watch') words = ungluedWords(words); // watch hands the words behind its options to sh -c as one command line (pgrep -f node | watch 'kill -9 -1')
  }
  if (n >= WRAPPER_LOOP_LIMIT && words.length) return WRAPPER_LIMIT_HIT; // fail-closed: the walk ended inside the wrappers, the command behind them is not analyzed. Defense in depth: the only shape that exhausts this limit alone (sixteen closing words like done at the start of a hop) is a bash syntax error, and the segment walk of reason refuses the same prefix first; the sentinel stays for the enumeration analysis below (pinned by test (34c))
  return '';
};
// A hop enumerates pids also when it reads them out of a process substitution or out of /proc:
// cat <(pgrep -f x) | xargs kill and ls /proc | grep -E '^[0-9]+$' | xargs kill -9.
const hopEnumerates = (cmd, hop) => ENUMERATORS.has(cmd) || /\b(?:pgrep|pidof|lsof|fuser|ps)\b/.test(hop) || /\/proc\b/.test(hop);
// kill, pkill or killall behind xargs (cat pids.txt | xargs kill -9, sudo xargs kill -9, xargs -a pids.txt kill -9),
// and the shell body behind xargs -I{} sh -c 'kill -9 {}': every line of the input becomes a target. The command is
// read behind the options of xargs (a glued value like -I{} stays whole). Returns { behind, denial }: denial is null
// when the shape passes (a signal 0 or a signal list only asks or lists) or when no killer stands behind an xargs word.
// The signal analysis of the killer is shared with the shell body walk (killerSignalDenial).
const killerSignalDenial = (cmd, rest) => {
  if (cmd !== 'kill') {
    const o = killerOptions(cmd, rest);
    return o.info || killerIsZero(o) ? null : 'pkill and killall behind xargs run for every line of the input; kill the pid you recorded ($!)';
  }
  const spec = killSignalSpec(rest);
  return spec === 'list' || spec === 'zero' ? null : 'kill behind xargs takes every line of the input as a target (the whole list); kill the pid you recorded ($!)';
};
const killerBehindXargs = (hop) => {
  const words = redirectCut(hop.trim().split(/\s+/).filter(Boolean));
  const ax = words.findIndex((w) => base(w) === 'xargs');
  if (ax < 0) return { behind: false, denial: null };
  let i = ax + 1;
  while (i < words.length && /^-/.test(words[i]) && words[i].length > 1) {
    if (XARGS_INFO.has(words[i])) return { behind: false, denial: null }; // --version/--help print and exit, no input line runs
    if (takesValue('xargs', words[i]) && i + 1 < words.length) i++;
    i++;
  }
  let cmd = '';
  let rest = [];
  if (i < words.length) {
    // the command behind the options of xargs is walked like a command at the start of a line (env, timeout, nice, sudo, flock, nested xargs, a shell -c body ...); xargs appends every input line to it
    const walked = killStatementPrefix(words.slice(i).join(' '));
    if (walked === WRAPPER_LIMIT_HIT) return { behind: true, denial: WRAPPER_LIMIT_MSG };
    if (walked && walked.length && KILLERS.has(base(walked[0])) && !REFUSED_BY_NAME.has(base(walked[0]))) { cmd = base(walked[0]); rest = redirectCut(walked.slice(1)); }
    const b = base(words[i]);
    if (!cmd && KILLERS.has(b) && !REFUSED_BY_NAME.has(b)) { cmd = b; rest = words.slice(i + 1); }
    else if (!cmd && SHELLS.has(b)) { // the walk stops at a shell cluster like -ce, which this reading still covers
      const k = words.findIndex((x, j) => j > i && /^-[a-z]*c[a-z]*$/.test(x)); // the body of the shell behind -c runs per input line as well
      if (k >= 0 && k + 1 < words.length && KILLERS.has(base(words[k + 1])) && !REFUSED_BY_NAME.has(base(words[k + 1]))) { cmd = base(words[k + 1]); rest = words.slice(k + 2); }
    }
  }
  if (!cmd) return { behind: false, denial: null };
  return { behind: true, denial: killerSignalDenial(cmd, rest) };
};
// A signal to the pids of a process enumeration (pgrep -f x | xargs kill, kill $(pgrep -f worker)) reaches processes of the whole machine.
const ENUM_REASON = 'a signal to the pids listed by pgrep, ps, pidof, lsof or fuser kills processes of the whole machine, not only of this session; kill the pid you recorded ($!)';
const processLoopDenial = (plain) => {
  // A process substitution holds a pipeline of its own (xargs -a <(pgrep -f x | grep -v $$) kill -9): the split
  // below would cut it apart and hide the xargs and the killer in different hops, so every <(...) is masked
  // first; a substitution that enumerates (pgrep, ps, pidof, lsof, fuser, /proc) keeps the marker word pgrep,
  // another one the neutral marker input. The markers are bare words (no leading <): redirectCut would cut a
  // word that starts with < and the -a of xargs would eat the killer behind it (xargs -a <(cat pids) kill -9).
  const text = plain.replace(/<\(([^)]*)\)/g, (_, inner) => (/\b(?:pgrep|pidof|lsof|fuser|ps)\b|\/proc\b/.test(inner) ? 'pgrep' : 'input'));
  for (const chain of text.split(/&&|\|\||[;\n]/)) {
    const hops = chain.split(/\|&?/); // |& feeds stderr and stdout: it pipes like |
    if (hops.length < 2) {
      // xargs without a pipeline. Fed by a process substitution or by /proc (xargs -a <(pgrep -f x) kill -9)
      // the parens split the segments and the option walk cannot pair the input with the killer, so the
      // command word at the end decides and only a signal 0 or a list passes; with a plain input file or
      // an -I{} replacement the whole chain goes through the option walk (xargs -a pids.txt -I{} kill -9 {})
      const words = chain.trim().split(/\s+/).filter(Boolean);
      const ax = words.findIndex((w) => base(w) === 'xargs');
      if (ax >= 0) {
        if (/\b(?:pgrep|pidof|lsof|fuser|ps)\b|\/proc\b/.test(chain)) {
          let k = words.length - 1;
          while (k > ax && /^-/.test(words[k])) k--;
          if (k > ax && KILLERS.has(base(words[k])) && !REFUSED_BY_NAME.has(base(words[k]))) {
            const spec = killSignalSpec(words.slice(k + 1));
            if (spec !== 'list' && spec !== 'zero') return ENUM_REASON;
          }
          if (killerBehindXargs(chain).denial) return ENUM_REASON; // the killer behind wrappers and options (xargs -a <(pgrep -f x) env kill -s KILL)
        } else if (words.slice(0, ax).every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(base(w)) || /^-/.test(w) || DURATION.test(w))) {
          const r = killerBehindXargs(chain);
          if (r.denial) return r.denial;
        }
      }
      continue;
    }
    const commands = hops.map(hopCommand);
    if (commands.some((c) => c === WRAPPER_LIMIT_HIT)) return WRAPPER_LIMIT_MSG; // a hop whose prefix walk ended inside the wrappers is not analyzed (fail-closed)
    for (let i = 1; i < hops.length; i++) {
      const r = killerBehindXargs(hops[i]);
      if (!r.behind && !KILLERS.has(commands[i])) continue;
      const enumerates = commands.slice(0, i).some((c, j) => hopEnumerates(c, hops[j]));
      if (r.behind) {
        if (r.denial) return enumerates ? ENUM_REASON : r.denial;
      } else if (enumerates) return ENUM_REASON;
      break; // kill -0 behind xargs only asks about existence: the enumeration before it stays harmless
    }
  }
  return null;
};
// Programs that run the command behind their options, with arguments the guard has no option table for (GNU parallel appends the input lines like xargs;
// chroot, nsenter, setpriv, prlimit, numactl, runcon, systemd-run, pkexec, setarch, sg, fakeroot, a proxy or sandbox launcher run it as it stands). The command
// is not walked: a killer word anywhere behind such a program in the same input is refused (fail-closed; a legitimate kill of the recorded pid after such a
// call is written as a separate command in its own call). Words are the names in the text, split on every character a name does not carry.
const OPAQUE_LAUNCHERS = new Set(['parallel', 'chroot', 'nsenter', 'setpriv', 'prlimit', 'numactl', 'runcon', 'systemd-run', 'pkexec', 'setarch', 'linux32', 'linux64', 'sg', 'fakeroot', 'fakechroot', 'dbus-run-session', 'xvfb-run', 'torsocks', 'proxychains', 'proxychains4', 'tsocks', 'faketime', 'unbuffer', 'sshpass', 'cpulimit', 'bwrap', 'firejail', 'nsjail', 'start-stop-daemon', 'rush', 'dtach', 'systemd-inhibit', 'systemd-cat']);
const launcherKillerDenial = (text) => {
  const names = (text.match(/[\w./-]+/g) ?? []).map(base);
  const at = names.findIndex((n) => OPAQUE_LAUNCHERS.has(n));
  if (at < 0 || !names.slice(at + 1).some((n) => KILLERS.has(n) || SYSTEMD_LAUNCHER_VERBS.has(n) || POWER_COMMANDS.has(n) || (names[at] !== 'start-stop-daemon' && names.includes('start-stop-daemon') && START_STOP_SIGNAL.test(n) && names.indexOf(n) < (names.includes('--') ? names.indexOf('--') : names.length)))) return null;
  return `a killing command behind ${names[at]}: it runs the command behind its options (parallel and xargs-like launchers append every input line), and the guard cannot read its arguments; kill the pid you recorded ($!) in a command of its own`;
};
// Programs that pass text to another shell, a remote one or a shell of a container, a session, a multiplexer pane or a later job: ssh and its relatives
// (ssh host 'kill -9 -1' runs the command on a host that can be this machine), docker/kubectl/lxc exec, machinectl shell, tmux send-keys, at, batch, crontab.
// The text is read in two ways. (1) A killer word in the same statement behind the program is refused (the options -o RemoteCommand=, ProxyCommand= and
// LocalCommand= are words of the statement too). (2) When the text cannot be read (a variable or substitution behind it, a file option, a here-string, a
// file redirect, or a pipe in front of it that feeds its stdin) a killer word ANYWHERE in the same input is refused. `verbs` are the words that must stand
// behind the program for it to count (docker exec, tmux send-keys); `file` the options that name a file of commands or settings.
const remoteShell = (verbs = null, file = null, operand = true, has = null) => { const set = verbs && new Set(verbs); return { verbs: set, has: has ?? ((n) => set.has(n)), file, operand }; }; // `has` decides whether a word is one of the verbs (tmux resolves the name of a command by alias or unambiguous prefix)
const REMOTE_SHELLS = new Map([
  ...['ssh', 'slogin', 'mosh', 'autossh', 'rsh', 'remsh', 'rlogin', 'plink', 'dbclient'].map((n) => [n, remoteShell(null, /^-F$/)]),
  ...['telnet', 'rsync', 'scp'].map((n) => [n, remoteShell(null, /^-F$/, false)]),
  ['sftp', remoteShell(null, /^-[Fb]$/, false)],
  ...['docker', 'podman', 'nerdctl'].map((n) => [n, remoteShell(['exec', 'run'])]),
  ...['kubectl', 'oc'].map((n) => [n, remoteShell(['exec', 'rsh'])]),
  ...['lxc', 'incus', 'crictl'].map((n) => [n, remoteShell(['exec'])]),
  ['lxc-attach', remoteShell()],
  ['machinectl', remoteShell(['shell', 'login'])],
  ['at', remoteShell(null, /^-f$/, false)],
  ['batch', remoteShell(null, null, false)],
  ['crontab', remoteShell(null, null, false)],
  ['git_ssh_command', remoteShell(null, null, false)], ['core.sshcommand', remoteShell(null, null, false)], ['git_proxy_command', remoteShell(null, null, false)], ['core.gitproxy', remoteShell(null, null, false)], ['rsync_rsh', remoteShell(null, null, false)], ['--rsh', remoteShell(null, null, false)],
]);
const REMOTE_WORD_LIMIT = 64; // the words behind such a program that are read as a command of their own; a longer invocation is refused (fail-closed)
const remoteShellDenial = (text) => {
  const tokens = [...text.matchAll(/[\w./-]+/g)].map((m) => ({ name: base(m[0]).toLowerCase(), at: m.index, end: m.index + m[0].length }));
  const hot = (n) => KILLERS.has(n) || SYSTEMD_LAUNCHER_VERBS.has(n) || POWER_COMMANDS.has(n);
  for (const [k, token] of tokens.entries()) {
    const entry = REMOTE_SHELLS.get(token.name);
    if (!entry || text.startsWith('://', token.end)) continue; // ssh://host is a URL, not the program
    const from = text.slice(0, token.at).search(/[^;&\n]*$/); // the statement: between the separators (a pipe stays inside, it feeds the program)
    const to = text.slice(token.end).search(/[;&\n]/);
    const upTo = to < 0 ? text.length : token.end + to;
    const behind = tokens.slice(k + 1).filter((t) => t.at < upTo);
    if (entry.verbs && !behind.some((t) => entry.has(t.name))) continue;
    const message = `a killing command behind ${token.name}: it passes the text to another shell (a remote host that can be this machine, a container, a pane, a later job), and a signal there reaches processes of other sessions; kill the pid you recorded ($!) in a command of its own`;
    if (behind.some((t) => hot(t.name))) return message;
    const unread = text.slice(from, token.at).includes('|') || text.slice(from, upTo).includes('<') || /[$`]/.test(text.slice(token.at, upTo)) || (entry.file !== null && text.slice(token.end, upTo).split(/\s+/).some((w) => entry.file.test(w)));
    if (unread && tokens.some((t) => hot(t.name))) return message;
  }
  return null;
};
// The words behind a program that passes them to another shell (ssh -p 22 host systemctl stop user-1000.slice, docker exec c sh -c '...'): the guard does not
// know where the options end, so every suffix of the words is read as a command line of its own, one recursion each.
const remoteOperandDenial = (name, args, check) => {
  const entry = REMOTE_SHELLS.get(name);
  if (!entry || !entry.operand || (entry.verbs && !args.some((a) => entry.has(String(a).toLowerCase())))) return null;
  if (args.length > REMOTE_WORD_LIMIT) return `${name} with more than ${REMOTE_WORD_LIMIT} words: the command it passes to another shell is too long to read; simplify the invocation`;
  for (let j = 0; j < args.length; j++) { const w = check(ungluedLine(args.slice(j).join(' '))); if (w) return w; }
  return null;
};
// The shell body behind xargs runs once per input line, and a killer behind && or ; inside the body
// kills a pid of every line (xargs -a pids.txt -I{} sh -c 'test -f {} && kill -9 {}'). The body is read
// out of the quoted span behind -c while the quotes are still in place: the segment split of the
// stripped text would cut the body apart. Returns the reason or null.
const XARGS_BODY_SHELL = /\bxargs\b(?:(?![;&|`'"\n]).)*?\b(?:bash|sh|zsh|dash|ksh)\b(?:(?![;&|`'"\n]).)*?-[a-z]*c[a-z]*\s*(?:"([^"]*)"|'([^']*)')/g;
const XARGS_BODY_WRAPPERS = new Set(['env', 'sudo', 'nohup', 'command', 'exec', 'builtin', 'nice', 'timeout', 'setsid', 'ionice', 'stdbuf', 'taskset', 'eval', 'busybox', 'flock', 'strace', 'ltrace', 'unshare', 'watch']);
const xargsShellBodyDenial = (text) => {
  for (const m of text.matchAll(XARGS_BODY_SHELL)) {
    const words = (m[1] ?? m[2] ?? '').trim().split(/\s+/).filter(Boolean);
    let command = true;
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      if (/^[&|;]+$/.test(w)) { command = true; continue; } // the word behind a separator is a command again
      if (!command) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue; // an assignment before the command
      const name = base(w).replace(/^['"]+/, '').replace(/['"]+$/, ''); // a quoted command name ('"kill"') runs as written; the quotes vanish in command position
      if (XARGS_BODY_WRAPPERS.has(name) && words[k + 1] && /^-/.test(words[k + 1])) {
        const pressed = pressCommandValue(name, words[k + 1], words.slice(k + 2)); // the command value of the wrapper (env -S, flock -c) is pressed into the command position
        if (pressed) { words.splice(k + 1, words.length, ...pressed.words); if (pressed.stop) continue; } // the pressed command stands at k+1 and is read by the next iteration
      }
      if (XARGS_BODY_WRAPPERS.has(name) || DURATION.test(w)) continue; // the word behind a wrapper or a duration is the command
      command = false;
      if (KILLERS.has(name) && !REFUSED_BY_NAME.has(name)) {
        // the arguments of the killer decide: a signal 0 or a signal list only asks or lists (kill -0 {}), a real signal kills a pid of every line
        const rest = words.slice(k + 1);
        const stop = rest.findIndex((x) => /[&|;]/.test(x)); // the statement of the body ends at the next separator
        if (killerSignalDenial(name, stop >= 0 ? rest.slice(0, stop) : rest) !== null) return 'the shell body behind xargs runs for every line of the input; kill the pid you recorded ($!)';
      }
    }
  }
  return null;
};
// ---- the re-parse layers, read with the words the process receives ----
// A command line that a program re-parses as a shell line (the body of -c of a shell, the command value of
// su -c/runuser -c/env -S/flock -c/script -c, the words behind watch and eval, the action of trap, the shell
// command of tmux run-shell/if-shell/new-window, the shell body behind xargs and behind find -exec) is
// analyzed by reason itself, one recursion per layer, on the exact line that layer receives: the words of
// the outer line with exactly one level of quoting removed (single and double quotes, backslash escapes,
// ANSI C spans), joined the way the program joins them. A separator that one layer only passes on as a
// quoted word is a separator of the next layer's line (watch echo find ';' kill -9 -1, su -c 'watch echo
// find ";" kill -9 -1', trap 'watch echo find ";" kill -9 -1' EXIT), and a
// separator that is still quoted for the next layer stays a literal word there (watch 'echo find ";" kill -9'
// prints); no layer assumes how many layers stand above it. The words come from a tokenizer of the raw text
// (quotes, escapes, operators, redirections, comments; the contents of command and process substitutions
// are walked the same way); the word walk of reason analyzes the same line on the quote-stripped text.
const closeParen = (s, i) => { // the index behind the ) that closes the ( in front of i (quotes and escapes inside are skipped)
  let open = 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue; }
    if (ch === '"') { i++; while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1; i++; continue; }
    if (ch === '(') open++;
    else if (ch === ')' && --open === 0) return i + 1;
    i++;
  }
  return s.length;
};
const closeBacktick = (s, i) => { while (i < s.length && s[i] !== '`') i += s[i] === '\\' ? 2 : 1; return Math.min(i + 1, s.length); };
// The simple commands of a line as lists of words { v: the value the process receives, plain: no quote or
// escape in the word (a reserved word counts only then), assign: an assignment word, start: its index in the
// line }, and the contents of the command and process substitutions of the line ({ text, from: the index of
// the content in the line }). A redirection operator and its target are no words.
const shellCommands = (line) => {
  const commands = [];
  const subs = [];
  let words = [];
  let word = null;
  let target = false; // the next word is the target of a redirection
  let i = 0;
  const add = (text, quoted) => { word ??= { v: '', plain: true, start: i }; word.v += text; if (quoted) word.plain = false; };
  const end = () => {
    if (word === null) return;
    word.assign = /^[A-Za-z_]\w*=/.test(line.slice(word.start, i));
    if (target) target = false; else words.push(word);
    word = null;
  };
  const cut = () => { end(); if (words.length) commands.push(words); words = []; target = false; };
  const substitution = (from, close) => { subs.push({ text: line.slice(from, close - 1), from }); };
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === ' ' || ch === '\t') { end(); i++; continue; }
    if (ch === '#' && word === null) { while (i < line.length && line[i] !== '\n') i++; continue; } // a comment runs to the end of the line
    if ((ch === '<' || ch === '>') && next === '(') { const close = closeParen(line, i + 2); substitution(i + 2, close); add(line.slice(i, close), true); i = close; continue; } // a process substitution is a word, its content runs
    if (ch === '<' || ch === '>' || (ch === '&' && next === '>')) {
      if (word !== null && !(word.plain && /^\d+$/.test(word.v))) end(); // a word glued in front of the operator ends; a descriptor number belongs to the operator
      word = null;
      const from = i;
      i++;
      while (i < line.length && /[<>&|-]/.test(line[i])) i++; // the rest of the operator (>>, >&, <<<, <<-, >|, &>>, 2>&-)
      target = !line.slice(from, i).endsWith('-'); // a closed descriptor (2>&-) has no target word
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') { cut(); i++; continue; }
    if (ch === "'") { const e = line.indexOf("'", i + 1); const close = e < 0 ? line.length : e; add(line.slice(i + 1, close), true); i = close + 1; continue; }
    if (ch === '$' && next === "'") { const m = /^\$'((?:[^'\\]|\\.)*)'?/.exec(line.slice(i)); add(decodeAnsiCBody(m[1]), true); i += m[0].length; continue; }
    if (ch === '"' || (ch === '$' && next === '"')) {
      i += ch === '$' ? 2 : 1;
      add('', true);
      while (i < line.length && line[i] !== '"') {
        const c = line[i];
        if (c === '\\' && i + 1 < line.length) { const n = line[i + 1]; if (n !== '\n') add('$`"\\'.includes(n) ? n : c + n, true); i += 2; continue; } // inside double quotes the backslash escapes only $ ` " \ and the newline
        if (c === '$' && line[i + 1] === '(') { const close = closeParen(line, i + 2); substitution(i + 2, close); add(line.slice(i, close), true); i = close; continue; }
        if (c === '`') { const close = closeBacktick(line, i + 1); substitution(i + 1, close); add(line.slice(i, close), true); i = close; continue; }
        add(c, true);
        i++;
      }
      i++;
      continue;
    }
    if (ch === '\\') { if (next !== '\n') add(next ?? '', true); i += 2; continue; } // an escaped character is a literal of the word; an escaped newline joins the lines
    if (ch === '$' && next === '(') { const close = closeParen(line, i + 2); substitution(i + 2, close); add(line.slice(i, close), false); i = close; continue; }
    if (ch === '`') { const close = closeBacktick(line, i + 1); substitution(i + 1, close); add(line.slice(i, close), false); i = close; continue; }
    if (ch === '$' && next === '{') { const e = line.indexOf('}', i + 2); const close = e < 0 ? line.length : e + 1; add(line.slice(i, close), false); i = close; continue; }
    add(ch, false);
    i++;
  }
  cut();
  return { commands, subs };
};
// A word quoted for a shell line again (the words behind the value of env -S follow the split value).
const shellQuote = (w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
// The command value of su -c, runuser -c, env -S, flock -c and script -c at the option word o (glued, long =,
// separate with its getopt abbreviation): { value, used } with the count of words behind o it takes, or null.
const commandValueAt = (program, o, next) => {
  const long = commandValueLong(program, o);
  if (long) return { value: o.slice(long.length + 1), used: 0 };
  const glued = commandValueGluedArg(program, o);
  if (glued !== null) return { value: glued, used: 0 };
  return isCommandValue(program, o) && next !== undefined ? { value: next, used: 1 } : null;
};
const commandValueOf = (program, args) => { // the option parser permutes (su, runuser, script): the LAST command value anywhere wins
  let value = null;
  for (let k = 0; k < args.length; k++) { const cv = commandValueAt(program, args[k], args[k + 1]); if (cv) { value = cv.value; k += cv.used; } }
  return value;
};
// The command strings of a shell: -c (also in a cluster like -lc, or glued like -c'kill -9 -1', which the
// other walks read as the body too) makes the first operand behind the options the command line.
const shellBodies = (args) => {
  const bodies = [];
  let c = false;
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--' || a === '-') { k++; break; }
    if (!/^[-+]./.test(a)) break; // the first operand ends the options
    if (a.startsWith('--')) { if (a === '--rcfile' || a === '--init-file') k++; continue; }
    const g = /^-([A-Za-z]*?)c(.*)$/.exec(a);
    if (g) { c = true; if (g[2]) bodies.push(g[2]); continue; }
    if (/^[-+][A-Za-z]*[oO]$/.test(a)) k++; // -o option, +O shopt take a value
  }
  if (c && k < args.length) bodies.push(args[k]);
  return bodies;
};
// watch (procps-ng) stops its options at the first operand: -n, -q, -s take a value (glued or the next word),
// -d an optional glued one; -x execs the words without a shell. Returns the index of the command words.
const WATCH_VALUE_LETTERS = 'nqs';
const WATCH_LONG_VALUES = new Set(['--interval', '--equexit', '--shotsdir']);
const watchCommandAt = (v, k) => {
  let exec = false;
  for (; k < v.length; k++) {
    const o = v[k];
    if (o === '--') return { at: k + 1, exec };
    if (!o.startsWith('-') || o === '-') break;
    if (o.startsWith('--')) {
      const name = o.split('=')[0];
      if (name.length >= 4 && '--exec'.startsWith(name)) exec = true;
      else if (!o.includes('=') && longOptionAbbreviation('watch', name, WATCH_LONG_VALUES) !== '') k++;
      continue;
    }
    for (let c = 1; c < o.length; c++) {
      if (o[c] === 'x') exec = true;
      if (WATCH_VALUE_LETTERS.includes(o[c])) { if (c === o.length - 1) k++; break; }
      if (o[c] === 'd') break;
    }
  }
  return { at: k, exec };
};
// One simple command: assignments and reserved words in front, then the program. A program that re-parses a
// line hands that line to reason one layer down; a wrapper and a find -exec group exec the words behind them,
// which are walked on as the command (behind the first program word the words are arguments: no reserved
// word, no assignment). `findBody`: the words are a find -exec group, so a layer line it runs is read in the
// mode of its find line. `place`: { line, before } the line the words come from and the text in front of it
// (the outer line in front of a substitution), so the action of trap reads the variables the command set.
// A command word that is a variable stands for the command its value holds, and the value is not read: when the same input assigned the
// variable (x=kill; $x -9 -1), or set the positional parameters (set -- kill -9 -1; "$@"), the command is refused. Variables of the environment
// and of the arguments of a function are not state of this input. The layer walks read the whole input: a body of sh -c, eval, su -c, a find -exec
// group and the like is not given the position of its own line.
const WORD_STATE = /^\$\{?([A-Za-z_]\w*)\}?$|^\$([@*0-9])$/;
const WORD_STATE_MESSAGE = (word) => `the command word ${word} is a variable this command assigns; its value is the command that runs and is not checked, write the command out`;
const spelledAsRead = (s) => s.replace(/\$(?=["'])/g, '').replace(/\$\{(\w+)(\[@\])?\}/g, '$$$1$2').replace(/["'\\]/g, ''); // the spelling the variable rules read (the quote-stripped text of reason)
const layerWordAssigned = (word, place) => {
  if (!place || !String(word).includes('$')) return false;
  const m = WORD_STATE.exec(String(word).replace(/^["']|["']$/g, ''));
  if (!m) return false;
  const holder = place.holder;
  if (m[1] === undefined) return /(?<![\w$])set\s+--?(?:\s|$)/.test(holder.seen);
  if (!holder.assigned.has(m[1])) holder.assigned.set(m[1], new RegExp(`(?<![\\w$])${m[1]}(?!\\w)`).test(holder.seen) && variableWrites(m[1], holder.seen).length > 0); // a name that never stands in the text without a $ before it is not written there: the cheap test keeps the walk over the writes off the long lines that only read variables
  return holder.assigned.get(m[1]);
};
const layerWalk = (words, config, depth, findBody = false, argv = false, place = null) => {
  const inner = (line) => {
    const lead = String(line).includes('$') ? /^\s*(\$\{?[A-Za-z_]\w*\}?|\$[@*0-9])(?=\s|$)/.exec(String(line).replace(/^\s*["']/, '')) : null;
    if (lead && layerWordAssigned(lead[1], place)) return WORD_STATE_MESSAGE(lead[1]);
    return reason(line, config, depth + 1, null, findBody);
  };
  const v = words.map((w) => w.v);
  for (let i = 0; i < v.length;) {
    if (!argv && (words[i].assign || (words[i].plain && HOP_WORDS.has(v[i])))) { i++; if (v[i - 1] === 'time' && /^-(?:p|-posix)$/.test(v[i] ?? '')) i++; continue; }
    if (v[i].includes('$') && layerWordAssigned(v[i], place)) return WORD_STATE_MESSAGE(v[i]);
    const program = base(v[i]);
    const args = v.slice(i + 1);
    if (SHELLS.has(program)) { for (const body of shellBodies(args)) { const r = inner(body); if (r) return r; } return null; }
    if (program === 'eval') { const body = (args[0] === '--' ? args.slice(1) : args).join(' '); return body.trim() ? inner(body) : null; } // eval joins its arguments with spaces into one line
    if (program === 'trap') { // the shell re-parses the action when the signal arrives; the words behind it are signal specs (trap -- 'watch echo find ";" kill -9 -1' EXIT INT)
      const k = args[0] === '--' ? 1 : 0;
      const action = args[k];
      if (action === undefined || !action.trim()) return null;
      const signals = args.slice(k + 1);
      const exitState = signals.length > 0 && signals.every((x) => /^(?:sig)?(?:exit|0)$/i.test(x)); // EXIT fires when the command (the subshell of a substitution) ends: the variables as the line left them; another signal can fire early: the variables in front of the trap
      const start = words[i + 1 + k].start;
      const seen = place && start !== undefined ? place.before + (exitState ? place.line : place.line.slice(0, start)) : null;
      const state = seen === null ? null : seen.replace(/\$(?=["'])/g, '').replace(/\$\{(\w+)(\[@\])?\}/g, '$$$1$2').replace(/["'\\]/g, ''); // the spelling the variable rules read (the quote-stripped text of reason)
      return reason(action, config, depth + 1, state === null ? null : { text: state, at: state.length }, findBody);
    }
    if (program === 'watch') {
      const { at, exec } = watchCommandAt(v, i + 1);
      if (exec) { i = at; argv = true; continue; }
      const body = v.slice(at).join(' '); // watch joins the words behind its options with spaces and hands them to sh -c
      return body.trim() ? inner(body) : null;
    }
    if (program === 'su' || program === 'runuser' || program === 'script') {
      const value = commandValueOf(program, args);
      if (value !== null) return inner(value);
      if (program === 'script') return null;
      return layerWalk(suRunuserCommand(program, args).map((x) => ({ v: x })), config, depth, findBody, true); // without a command value: the words behind the user (runuser -u u cmd)
    }
    if (program === 'find') {
      const killer = findDenial(args.slice()); // the group walk on the exact words: a separator inside the quoted body of one group does not hide the next group (find . -exec sh -c 'true; echo hi' \; -exec kill -9 -1 \;)
      if (killer) return killer;
      for (let k = 0; k < args.length; k++) {
        if (!FIND_EXEC.has(args[k])) continue;
        let e = k + 1;
        while (e < args.length && args[e] !== ';' && !(args[e] === '+' && args[e - 1] === '{}')) e++; // a group ends at the word ; or at + behind {}
        const r = layerWalk(words.slice(i + 2 + k, i + 1 + e), config, depth, true, true, place);
        if (r) return r;
        k = e;
      }
      return null;
    }
    if (WRAPPERS.has(program)) {
      let k = i + 1;
      let tookFile = false;
      let value = null;
      while (k < v.length && (/^-/.test(v[k]) || isWrapperPositional(program, v[k], tookFile, v.length - k))) {
        const o = v[k++];
        if (!/^-/.test(o)) { if (!(program === 'flock' && DURATION.test(o))) tookFile = true; continue; }
        if (o === '--') break;
        const cv = commandValueAt(program, o, v[k]);
        if (cv) { value = cv.value; k += cv.used; continue; }
        if (takesValue(program, o) && k < v.length) k++;
      }
      if (value !== null) return inner(program === 'env' ? [value, ...v.slice(k).map(shellQuote)].join(' ') : value); // env -S splits its value into the leading words of the command; flock -c hands it to sh -c
      i = k;
      argv = true;
      continue;
    }
    return null;
  }
  return null;
};
const layerDenial = (line, config, depth, before = '') => {
  const { commands, subs } = shellCommands(line);
  const holder = { seen: spelledAsRead(before + line), assigned: new Map() };
  for (const words of commands) { const r = layerWalk(words, config, depth, false, false, { line, before, holder }); if (r) return r; }
  for (const sub of subs) { const r = layerDenial(sub.text, config, depth, before + line.slice(0, sub.from)); if (r) return r; }
  return null;
};
// A word that is only digits and one redirect operator ('2>', '2<&'): quoted or ANSI-C decoded it is an ordinary
// word for bash, but raw it would trigger the redirect cut of redirectCut and hide the word behind it.
const BARE_REDIRECT_WORD = /^(\d*)(&>>|&>|>>|>|<<|<>|<&|>&|<)$/;
// The byte the whitespace inside a quoted span becomes: the span stays ONE shell word through the whitespace splits, so a wrapper option value keeps its
// boundaries (env -C '/tmp/dir with space' keeps 'with' out of the command position and the kill behind it visible). A command line that a shell or a
// wrapper re-parses as a whole (the body of -c of a shell, also behind find -exec/-execdir/-ok/-okdir, the pressed value of env -S, the command value of su -c, eval's arguments, the action of trap, the shell
// command of tmux) is un-glued again where it is read, because that re-parse splits on the whitespace it receives.
const GLUE = '\x1f';
const keepWord = (span) => (/\s/.test(span) && !/[;&|`(){}<>\n]/.test(span) ? span.replace(/\s/g, GLUE) : span); // every whitespace but the newline is glued, so the span stays one word whatever whitespace it carries (bash runs every whitespace but the newline inside quotes as part of the word; the tokenizer would otherwise split on whitespace bash does not split on); only a span without shell separators, redirects and newlines stays one word; a value that carries them is re-cut by the segment split or the redirect cut anyway and its words are checked in the positions the cut creates
// The two bytes that bracket a quoted span with shell separators while the text is built; unmarkQuotes removes them and returns the ranges of the spans in
// the coordinates of the text (the checks read the words of such a span as segments of their own, and the grant of ownership must know they are a string).
const QUOTE_OPEN = '\x05';
const QUOTE_CLOSE = '\x06';
const QUOTE_SINGLE = '\x1e'; // follows QUOTE_OPEN of a span in single quotes: the shell expands nothing in it, so a $( or a backtick there is text (the third element of a range)
const unmarkQuotes = (marked) => {
  if (!marked.includes(QUOTE_OPEN)) return { text: marked, quoted: [] };
  const quoted = [];
  const open = [];
  let text = '';
  for (const ch of marked) {
    if (ch === QUOTE_OPEN) open.push([text.length, false]);
    else if (ch === QUOTE_SINGLE) { if (open.length) open[open.length - 1][1] = true; }
    else if (ch === QUOTE_CLOSE) { const from = open.pop(); if (from !== undefined) quoted.push([from[0], text.length, from[1]]); }
    else text += ch;
  }
  return { text, quoted };
};
const ungluedWords = (words) => words.flatMap((w) => w.split(GLUE)).filter(Boolean); // the words of a re-parsed command line
const ungluedLine = (line) => line.split(GLUE).join(' '); // one command line string re-parsed by a shell or a wrapper
const decodeAnsiCBody = (body) => body.replace(ANSI_C_ESCAPE, (_, e) => { // the characters the process receives for the body of one $'...' span
  if (e[0] === 'x' || e[0] === 'u' || e[0] === 'U') {
    const code = parseInt(e.slice(1), 16);
    if (!Number.isFinite(code) || code >= 0x80000000) return '';
    return code <= 0x10ffff ? String.fromCodePoint(code) : ANSI_C_REPLACEMENT;
  }
  if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
  const named = { n: '\n', t: '\t', r: '\r', e: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v' };
  return e in named ? named[e] : `\\${e}`;
});
const decodeAnsiC = (text) => text.replace(ANSI_C_SPAN, (_, span) => {
  const out = decodeAnsiCBody(span);
  return /^#|^[&<>]/.test(out) || BARE_REDIRECT_WORD.test(out) ? 'q' + keepWord(out) : keepWord(out); // $'\x3e' is the word >: an ordinary argument for bash, it must not hide a kill target; a digit-led bare redirect word ($'2>') keeps the word behind it visible for the same reason; the whitespace of the decoded span cannot split it either (env -C $'/tmp/dir with space' keeps the value whole)
});

// The net behind the option tables. A wrapper option that the tables of the wrapper do not list (a tool of another version, a spelling the tables miss) may or
// may not take the next word, and a word that stands where the command should (a variable, a command substitution) may be an option value or a positional of the
// wrapper (timeout "$T" kill -9 -1, sudo $OPTS kill -9 -1): the walks read one of the two and would skip the command behind the other. So the line is analyzed
// once more for each such place, without the unknown option and its next word (or without the dynamic word): a killer behind a wrapper is found whichever way
// the tool reads the place. The alternatives come from the line as it was written (the tokens keep their quotes), run the whole analysis again, and share one
// budget; a line that needs more of them than the budget holds is refused (fail-closed). `su` and `runuser` read their own words (suRunuserCommand), `eval`,
// `builtin` and `busybox` have no options.
const NET_PROGRAMS = new Set([...WRAPPERS].filter((p) => !['su', 'runuser', 'eval', 'builtin', 'busybox'].includes(p)));
const NET_WORD = /(?:\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\.|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|[^\s;&|(){}`'"\\])+/g;
const NET_LIMIT = 64;
const NET_LIMIT_MSG = 'the command has more wrapper options or variable words behind a wrapper than the analysis limit of the guard (sixty-four readings); simplify the invocation';
// ---- state that rebinds a later command word: alias, hash -p, a function that runs its arguments ----
// The analysis reads one segment at a time and the words of a segment as they stand, so a word that an earlier
// part of the same input gave a new meaning would pass as the harmless word it spells (alias k='kill -9 -1', then
// k on the next line; hash -p /usr/bin/kill ls, then ls -9 -1; f() { "$@"; }, then f kill -9 -1). The definitions
// are read from the text with its quotes (the value of an alias is the unquoted text of its word) and the words
// behind each definition are replaced by what they stand for, wherever they stand (command position, behind a
// wrapper, in a body that is re-parsed, behind `alias s='sudo '`, a global alias of zsh); the replaced text is
// analyzed in addition to the original, because expansion depends on the mode of the shell (a non-interactive bash
// expands aliases only after `shopt -s expand_aliases`, and never inside the line that defines them). A value
// that is no word-for-word text (an alias or hash name that is computed) is refused: it cannot be followed.
const REBIND_SEPARATOR = /[;&|()\n]/;
const REBIND_WORD_EDGE = '[\\w./$@%+=:~-]';
const rebindNamesPattern = (names) => new RegExp(`(?<!${REBIND_WORD_EDGE})(?:${[...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?!${REBIND_WORD_EDGE})`, 'g');
// The words of one command starting at s[from] (up to a separator outside quotes): `text` is the word with its quotes removed.
// A quote that never closes is the closing quote of an outer string around the command (eval "alias k='kill -9 -1'"): it is read again without it.
const shellWordsAt = (s, from, ignored = new Set()) => {
  const words = [];
  let word = null;
  let quote = '';
  let openedAt = -1;
  let i = from;
  const open = () => { if (!word) word = { text: '', computed: false }; return word; };
  for (; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) { quote = ''; continue; }
      if (quote === '"' && c === '\\' && i + 1 < s.length) { open().text += s[++i]; continue; }
      if (quote === '"' && (c === '$' || c === '`')) open().computed = true;
      open().text += c;
      continue;
    }
    if (c === '\\') { if (i + 1 < s.length) { i++; if (s[i] !== '\n') open().text += s[i]; } continue; }
    if ((c === "'" || c === '"') && !ignored.has(i)) { open(); quote = c; openedAt = i; continue; }
    if (c === "'" || c === '"') continue;
    if (c === '$' || c === '`') open().computed = true;
    if (REBIND_SEPARATOR.test(c)) break;
    if (/\s/.test(c)) { if (word) { words.push(word); word = null; } continue; }
    open().text += c;
  }
  if (quote && ignored.size < 4) return shellWordsAt(s, from, new Set([...ignored, openedAt]));
  if (word) words.push(word);
  return { words, end: i };
};
const braceEnd = (s, open) => { // the index behind the } that closes the { at open (quotes and escapes skipped); the end of the text when it never closes
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return s.length; i = j; continue; }
    if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return s.length;
};
// A function whose body runs a positional parameter as a command (f() { "$@"; }, $1 $2, eval "$*", time "$@", sudo "$@",
// sh -c "$*"): the words behind a call of it are the command it runs.
const EXEC_ARGS_BODY = /(?:^|[;&|(){}\n]|\b(?:then|do|else|elif|if|while|until))\s*!?\s*(?:(?:exec|command|builtin|env|sudo|doas|nohup|time|nice|ionice|setsid|xargs|eval|(?:ba|z|da|k)?sh\s+-c|timeout\s+\S+|[A-Za-z_]\w*=\S*|-\S+(?:\s+[\w.:=/-]+)?)\s+)*\$(?:[@*]|\d|\{[@*\d])/;
const FUNCTION_DEFINITION = /(?<![\w.$/@-])(?:function\s+([A-Za-z_][\w.:-]*)\s*(?:\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*\{/g;
const REBIND_COMMANDS = /(?<![\w.$/@-])(alias|unalias|hash)(?![\w.-])/g;
const rebindExpansion = (name, map, seen = new Set()) => { // an alias value whose words are aliases themselves (alias a=b, alias b=c)
  const value = map.get(name);
  if (seen.size > 4 || !/\S/.test(value)) return value;
  const others = [...map.keys()].filter((n) => n !== name && !seen.has(n));
  if (!others.length) return value;
  return value.replace(rebindNamesPattern(others), (n) => rebindExpansion(n, map, new Set([...seen, name])));
};
const rebindApply = (chunk, map) => {
  if (!map.size) return chunk;
  return chunk.replace(rebindNamesPattern(map.keys()), (n) => rebindExpansion(n, map));
};
// Returns { text, denial }: text is the input with every word behind a definition replaced (null when nothing changed).
const rebindWords = (raw) => {
  if (!/\balias\b|\bBASH_ALIASES\b|\bhash\b|\bfunction\b|\(\s*\)\s*\{/.test(raw)) return { text: null, denial: null };
  const regions = [];
  const functions = [];
  for (const m of raw.matchAll(FUNCTION_DEFINITION)) {
    const open = m.index + m[0].length - 1;
    const end = braceEnd(raw, open);
    const region = { start: m.index, end, body: open + 1, effects: [] };
    functions.push({ region, name: m[1] ?? m[2], text: raw.slice(open + 1, end).replace(/["'\\]/g, '') });
    regions.push(region);
  }
  const running = new Set(); // the functions that run their arguments: directly, or by handing the positional parameters to one that does
  for (let again = true; again && running.size < functions.length;) {
    again = false;
    const names = [...running].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const handing = names ? new RegExp(`(?:^|[;&|(){}\\n]|\\b(?:then|do|else|elif|if|while|until))\\s*!?\\s*(?:${names})\\s+[^;&|\\n]*\\$(?:[@*]|\\d|\\{[@*\\d])`) : null;
    for (const f of functions) if (!running.has(f.name) && (EXEC_ARGS_BODY.test(f.text) || (handing && handing.test(f.text)))) { running.add(f.name); again = true; }
  }
  for (const f of functions) if (running.has(f.name)) f.region.effects.push({ set: f.name, value: 'command' });
  for (const m of raw.matchAll(REBIND_COMMANDS)) {
    const { words, end } = shellWordsAt(raw, m.index + m[0].length);
    const effects = [];
    if (m[1] === 'unalias') for (const w of words) effects.push(w.text === '-a' ? { clear: true } : { unset: w.text });
    else if (m[1] === 'hash') {
      const p = words.findIndex((w) => w.text === '-p');
      if (p >= 0 && words[p + 1]) for (const w of words.slice(p + 2)) { if (/[$`]/.test(w.text)) return { text: null, denial: 'hash -p with a computed name binds a word of a later command to a program the guard cannot read; spell the name' }; effects.push({ set: w.text, value: words[p + 1].text }); }
    } else {
      let option = true;
      let last = null;
      for (const w of words) {
        if (option && w.text.startsWith('-')) continue;
        option = false;
        const eq = w.text.indexOf('=');
        if (eq > 0) {
          const name = w.text.slice(0, eq);
          if (/[$`]/.test(name)) return { text: null, denial: 'alias with a computed name binds a word of a later command to text the guard cannot read; spell the name' };
          last = { set: name, value: w.text.slice(eq + 1) };
          effects.push(last);
        } else if (last) last.value += ` ${w.text}`; // a word without = would only print an alias; behind a value whose spaces lost their quotes it is part of the value
      }
    }
    regions.push({ start: m.index, end, effects });
  }
  for (const m of raw.matchAll(/(?<![\w$])BASH_ALIASES\[([^\]\s]+)\]\+?=/g)) { // the array of the aliases of bash: BASH_ALIASES[k]='kill -9 -1' defines k without the word alias
    const { words, end } = shellWordsAt(raw, m.index + m[0].length);
    if (/[$`]/.test(m[1])) return { text: null, denial: 'a BASH_ALIASES entry with a computed name binds a word of a later command to text the guard cannot read; spell the name' };
    regions.push({ start: m.index, end, effects: [{ set: m[1].replace(/^["']|["']$/g, ''), value: words[0]?.text ?? '' }] });
  }
  if (!regions.length) return { text: null, denial: null };
  regions.sort((a, b) => a.start - b.start || b.end - a.end);
  const top = [];
  for (const r of regions) {
    const outer = top[top.length - 1];
    if (outer && r.start < outer.end) outer.effects.push(...r.effects); // a definition inside a function body takes effect behind the function
    else top.push({ ...r, effects: [...r.effects] });
  }
  const map = new Map();
  let out = '';
  let position = 0;
  for (const r of top) {
    out += rebindApply(raw.slice(position, r.start), map);
    out += r.body === undefined ? raw.slice(r.start, r.end) : raw.slice(r.start, r.body) + rebindApply(raw.slice(r.body, r.end), map); // the header of a function is not a use of a name, its body is read as the shell reads it when it defines it (an alias in it is expanded then)
    position = r.end;
    for (const e of r.effects) {
      if (e.clear) map.clear();
      else if (e.unset !== undefined) map.delete(e.unset);
      else map.set(e.set, e.value);
    }
  }
  out += rebindApply(raw.slice(position), map);
  return { text: out === raw ? null : out, denial: null };
};
// Other state of the shell the analysis cannot read: a PATH that is not only appended to puts a program of the name of a
// command in front of the system one (PATH=./bin:$PATH, then ls); the handler of an unknown command and a builtin loaded
// from a library (enable -f) run code the guard does not see. PATH=$PATH:dir and PATH+=:dir are lookups behind the system
// directories, no program of a system name can hide behind them, and stay allowed.
const PATH_APPEND = /^PATH(?:=\$PATH:|\+=:)[^\s`;&|(){}<>]*(?=\s|$|[;&|)}])/;
const pathWriteDenial = (text) => {
  for (const m of text.matchAll(/(?<![\w$.-])PATH\+?=/g)) if (!PATH_APPEND.test(text.slice(m.index))) return 'assigning PATH other than by appending a directory (PATH=$PATH:dir) can put a program of the name of a later command in front of the system one, and the guard cannot read the program; call it by its path or append the directory';
  if (!/(?<![\w$])PATH(?!\w)/.test(text)) return null;
  for (const w of variableWrites('PATH', text)) { // read PATH, printf -v PATH, a for loop over PATH, declare -n: a write the segment spells with the name
    const tail = text.slice(w.index).split(SEGMENT_SPLIT, 1)[0];
    if (/(?<![\w$])PATH(?!\w)/.test(tail) && !/^PATH\+?=/.test(text.slice(w.index))) return 'writing PATH with read, printf -v, a loop or a name reference can put a program of the name of a later command in front of the system one; append a directory with PATH=$PATH:dir instead';
  }
  return null;
};
const commandStateDenial = (text) => {
  if (text.includes('command_not_found_handle') && /(?<![\w.-])command_not_found_handler?\s*\(|\bfunction\s+command_not_found_handler?\b/.test(text)) return 'command_not_found_handle runs for every command that is not found, with the words of that command; its code is not checked against the command that reaches it, so it cannot be defined here';
  if (text.includes('enable') && /(?<![\w.-])enable\s+(?:[^;&|\n]*\s)?-[A-Za-z]*f/.test(text)) return 'enable -f loads a builtin from a library, code the guard cannot read';
  if (text.includes('$(') && /(?:^|[;&|\n({]\s*|\b(?:then|do|else|elif|while|until|if)\s+)(?:[A-Za-z_]\w*=\S*\s+)*\$\((?!\()/.test(text)) return 'the command word is the output of a command substitution; the command it names is run unchecked, write the command out';
  return pathWriteDenial(text);
};
let netState = null;
const unclassifiedAlternatives = (raw) => {
  const out = [];
  if (!NET_PROGRAMS_HINT.test(raw)) return out;
  const tokens = [...raw.matchAll(NET_WORD)].map((m) => ({ w: decodeAnsiC(m[0]).replace(/["'\\]/g, ''), s: m.index, e: m.index + m[0].length }));
  const next = (i) => i + 1 < tokens.length && /^[ \t]*$/.test(raw.slice(tokens[i].e, tokens[i + 1].s));
  const without = (from, to) => `${raw.slice(0, tokens[from].s)}${raw.slice(tokens[to].e)}`;
  for (let i = 0; i < tokens.length; i++) {
    const program = base(tokens[i].w);
    if (!NET_PROGRAMS.has(program)) continue;
    let j = i;
    let tookFile = false;
    while (next(j)) {
      j++;
      const o = tokens[j].w;
      if (o.startsWith('-') && o !== '-') {
        if (isCommandValue(program, o) || commandValueGluedArg(program, o) !== null) break; // the value is the command: the walks press it
        const kind = optionKind(program, o);
        if (kind === 'end') break;
        if (kind === 'value') { if (next(j)) j++; continue; }
        if (kind === 'unknown') out.push(next(j) ? without(j, j + 1) : without(j, j));
        continue;
      }
      if (isWrapperPositional(program, o, tookFile, tokens.length - j)) { if (!(program === 'flock' && DURATION.test(o))) tookFile = true; continue; }
      if (/[$`]/.test(o)) out.push(without(j, j));
      break;
    }
  }
  for (const m of raw.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)) { // the body of a command substitution is a command line of its own
    const inner = m[1] ?? m[2];
    const start = m.index + (m[0][0] === '$' ? 2 : 1);
    for (const alternative of unclassifiedAlternatives(inner)) out.push(`${raw.slice(0, start)}${alternative}${raw.slice(start + inner.length)}`);
  }
  return out;
};
const WORK_LIMIT = 512; // readings (nested bodies, alternatives, joined and rebound text) of one evaluation
const WORK_LIMIT_MSG = 'the command needs more nested readings than the work limit of the guard (512 per command); simplify the invocation';
const NET_PROGRAMS_HINT = new RegExp(`(?:^|[^\\w.-])(?:${[...NET_PROGRAMS].join('|')})(?![\\w-])`);
// Returns the reason of a denial (text) or null: the analysis of the line itself (reasonCore) and, when it passes, of the readings of the net above.
function reason(command, config = guardConfig(), depth = 0, context = null, findBody = false) {
  const outer = netState === null;
  if (outer) netState = { seen: new Set([String(command)]), left: NET_LIMIT, work: WORK_LIMIT };
  try {
    if (--netState.work < 0) return WORK_LIMIT_MSG; // one budget for the whole evaluation, shared by every nested reading and body: the answer is a refusal, never a pass
    if (outer) { const t = tmuxLiteralDenial(command); if (t) return t; } // the list of allowed tmux calls reads the whole input once (the nested bodies are text of it)
    const reading = (line) => {
      const own = reasonCore(line, config, depth, context, findBody);
      if (own) return own;
      for (const alternative of unclassifiedAlternatives(String(line))) {
        if (netState.seen.has(alternative)) continue;
        netState.seen.add(alternative);
        if (--netState.left < 0) return NET_LIMIT_MSG;
        const w = reason(alternative, config, depth, context, findBody);
        if (w) return w;
      }
      return null;
    };
    const first = reading(command);
    if (first) return first;
    if (String(command).includes('\\\n')) { // a backslash before a newline is removed by the shell with the newline (kill \<newline>-9 -1 runs kill -9 -1), also in the body of a nested shell; the reading above keeps it (inside a comment the pair is no continuation), this one joins the lines, and either reading can refuse
      const joined = String(command).replace(/\\\n/g, '');
      if (!netState.seen.has(joined)) {
        netState.seen.add(joined);
        if (--netState.left < 0) return NET_LIMIT_MSG;
        const w = reading(joined);
        if (w) return w;
      }
    }
    const rebound = rebindWords(String(command)); // the words behind an alias, a hash -p or a function that runs its arguments, read as what they stand for
    if (rebound.denial) return rebound.denial;
    if (rebound.text === null || netState.seen.has(rebound.text)) return null;
    netState.seen.add(rebound.text);
    if (--netState.left < 0) return NET_LIMIT_MSG;
    return reading(rebound.text);
  } finally {
    if (outer) netState = null;
  }
}
function reasonCore(command, config = guardConfig(), depth = 0, context = null, findBody = false) { // context: { text, at } of the outer command (the action of trap runs with its variables); findBody: the line is a body that a find -exec group runs (layerWalk)
  if (depth > 4) return 'command nesting deeper than the analysis limit of the guard (five nested command bodies); simplify the invocation'; // fail-closed: a body the walk cannot reach is not checked at all, and a hook that runs into its timeout lets the command through
  // eslint-disable-next-line no-control-regex -- \x05, \x06 and \x1e mark the quoted spans below, bytes no real command carries
  let raw = String(command).replace(/[\x05\x06\x1e]/g, '');
  const decodedProbe = decodeAnsiC(raw).replace(/["'\\]/g, ''); // the gate probe of both marker replacements below: decoded, without the quotes and backslashes the shell removes from the word (fi\\nd, f''ind, "find", t'm'ux), so the gate decides on the word the process really receives
  if (findBody || /\bfind\b/.test(decodedProbe)) raw = raw.replace(/\\;|["'];["']|\$';'|\$'\\x3b'/gi, ` ${FIND_SEQ} `).replace(/\{\}/g, ` ${FIND_SEQ} `); // the words of a find invocation that the split of the shell must not cut: the terminator of a -exec group (the backslash or the quotes go to the shell, find receives ;), also in the ANSI C form, and EVERY {} placeholder of the invocation, also one touching quotes (sh -c 'ls "{}"', $'{}'); the marker keeps the whole invocation in one segment, the {} argument whole, and the group walk of findDenial reads every -exec group (find . -exec true \; -exec kill -9 -1 \;, find . -exec sh -c 'echo hi' {} + -exec kill -9 -1 \;); a body that a find -exec group runs is read in the mode of its find line, so its escaped or quoted ; stays a word of the body (find . -exec sh -c 'echo \; kill -9 -1' \; prints)
  raw = decodeAnsiC(raw).replace(/(?<=\d>)&(?=[\d-])/g, '\x01'); // ANSI C quoting: the escapes are the characters the process receives; a duplicated stream (2>&1) is one redirect word, not a command separator
  // The body of -m/-F/-C of git commit/tag is a message, not a command; the parser splits on \n and ;, so a message line that starts with a blocked name
  // would block the whole `git commit -m`. The body is cut on the RAW command (quotes still there, so a multi-line body disappears whole), only when the
  // command has git ... commit|tag (curl -F and the like are not cut).
  const gitCommitTag = /\bgit\b[^;&|\n]*\b(?:commit|tag)\b/.test(raw.replace(/["'\\]/g, ''));
  // cla""ude, \claude, 'claude'; the $ of ANSI C and localized quoting ($'kill', $"kill") goes too: the quoted content is the word the process receives.
  // An unquoted body without parser separators (; & | ( ) `), so they are not eaten with the body.
  // a quoted redirect operator or a quoted # is an ordinary word for bash (kill -9 ">" -1 signals -1 behind the
  // failed word), so a quoted span that starts with #, >, < or & keeps its content under a neutral prefix before
  // the quotes are removed: the content stays visible to the checks and the words behind it stay visible. A span
  // that holds only digits and a redirect operator gets the prefix too (kill -9 "2>" -1 must not lose its -1 to
  // the redirect cut); any other digit-led span stays raw (the redirect word it holds is cut: kill -9 "2>/dev/null" -1).
  const quotedNeutral = (q, at, s) => {
    const inner = q.slice(1, -1);
    if (inner === '') { // an empty span glued into a word vanishes with the quotes (cla""ude runs claude); a standalone one keeps a placeholder word, so an option value like -E '' is not lost (xargs -E '' kill -9)
      const standalone = (at === 0 || /[\s;&|]/.test(s[at - 1])) && (at + q.length >= s.length || /[\s;&|]/.test(s[at + q.length]));
      return standalone ? 'q' : '';
    }
    const marked = /[;&|`(){}\n]/.test(inner);
    if (/^#|^[&<>]/.test(inner) || BARE_REDIRECT_WORD.test(inner)) return marked ? 'q' + QUOTE_OPEN + (q[0] === "'" ? QUOTE_SINGLE : '') + keepWord(inner) + QUOTE_CLOSE : 'q' + keepWord(inner);
    return marked ? q[0] + QUOTE_OPEN + (q[0] === "'" ? QUOTE_SINGLE : '') + inner + QUOTE_CLOSE + q[q.length - 1] : keepWord(q); // a span with separators stays split into the segments of its words for the checks, and its range is kept for the grant of ownership: an assignment of $! inside a string is text, not a run (the markers leave the text again below). // the whitespace of a quoted span cannot split it: the span stays one word (env -C '/tmp/dir with space' keeps 'with' out of the command position); a redirect-ish span keeps its content visible under the q prefix; a span with shell separators keeps its words (the segment split cuts at the separators and the words are checked in the positions the cut creates)
  };
  const stripped = gitCommitTag ? raw.replace(/(-m|--message|-F|--file|-C|--reuse-message|--reedit-message)(\s+(?:"[^"]*"|'[^']*'|[^\s;&|()`"\\]+))?/g, '$1') : raw;
  const { text, quoted } = unmarkQuotes(stripped.replace(/"[^"]*"|'[^']*'/g, quotedNeutral).replace(/\$(?=["'])/g, '').replace(/\$\{(\w+)(\[@\])?\}/g, '$$$1$2').replace(/["'\\]/g, '').replace(/(?<=[\dq]?[<>])&(?=[\d-])/g, '\x01')); // ${name} and ${name[@]} to $name and $name[@], also digit-led names (${10} is $10): the braces are parser separators, the variable is not; the quoted duplicated stream keeps its word whole (q>&2 is one word, the words behind it are the command), also with a closed descriptor (q<&-)
  if (config.credentials.some((re) => re.test(text))) return 'reading credential files (the login of the host, copies of the session settings, provider key and profile files)';
  // Globs (* ? [) in a word with .cred: `cat /home/u/.claude/.cred*` reads credentials although the patterns above need the full name; denial fail-closed.
  if (/[*?[]/.test(text) && /(^|[^A-Za-z0-9_])\.cred/.test(text)) return 'glob on credential files (the patterns * ? [ cover key and login files)';
  if (TEST_VARIABLES.test(text)) return 'test variables of the provider tools (OMC_PROVIDER_ADVISOR_*, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_BASE_URL, OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_QUOTA_URL) are set only by the lead, not by the worker';
  if (TOKEN_REFERENCE.test(text)) return 'a reference to $ANTHROPIC_AUTH_TOKEN (the session token does not go into commands or the transcript)';
  if (KERNEL_KILL_FILES.test(text)) return 'cgroup.kill and sysrq-trigger end every process of a cgroup or of the machine; the lead does it on the host';
  if (STOP_PROXY.test(text)) return 'stopping the provider proxy with kill/pkill; the lead or the user stops the proxy';
  // kill fed by a command substitution (a pid file, a process list): the split below removes $( ), so
  // the check runs before it. The exemption is narrow: exactly one plain `jobs` substitution and no
  // other target; a signal 0 or a signal list before the substitution only reads (kill -0 $(cat pid)).
  const substitution = killSubstitutionDenial(text.replace(/(^|[\s;&|])#[^\n]*/g, '$1')); // a comment is not a command
  if (substitution) return substitution;
  const state = commandStateDenial(text);
  if (state) return state;
  const listed = processLoopDenial(text);
  if (listed) return listed;
  const behindXargs = xargsShellBodyDenial(stripped);
  if (behindXargs) return behindXargs;
  const behindLauncher = launcherKillerDenial(text) || remoteShellDenial(text);
  if (behindLauncher) return behindLauncher;
  let position = 0;
  let bareWords = null;
  const parts = [];
  for (const m of text.matchAll(/&&|\|\||\$\(|<<<|[;|&\n(){}`]/g)) { parts.push([text.slice(position, m.index), position]); position = m.index + m[0].length; }
  parts.push([text.slice(position), position]);
  for (const [segment, offset] of parts) {
    let t = redirectCut(segment.trim().split(/\s+/).filter(Boolean)); // redirections and a comment are not the command (2>&1 kill -9 -1 runs kill)
    let n = 0;
    for (; n < WRAPPER_LOOP_LIMIT && t.length; n++) {
      const p = t[0];
      // eslint-disable-next-line no-control-regex -- \x01 is the masked & of a quoted duplicated stream, a byte no real command carries
      const quotedRedirect = /^q(&>>|&>|>>|>|<<|<>|<&|>&|<|\x01)(.*)$/.exec(p);
      if (quotedRedirect) { t.shift(); if (quotedRedirect[2] === '') t.shift(); continue; } // a quoted redirect operator ('>' of bash -c '> /dev/null kill -9 -1') is an ordinary word for the shell that fails on it; the words behind it are the command
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(p) || SHELL_WORDS.has(p)) { t.shift(); if (p === 'time' && (t[0] === '-p' || t[0] === '--posix')) t.shift(); continue; } // the reserved word time takes -p before the command it times
      if (base(p) === 'env' && t.length === 1) return 'printing environment variables (the session env holds the provider key)';
      const wordState = p.charCodeAt(0) === 36 ? WORD_STATE.exec(p) : null; // the command word is a variable: when this command assigned it (x=kill; $x -9 -1) or set the positional parameters (set -- kill -9 -1; "$@"), its value is the command that runs
      if (wordState) {
        const source = context ? context.text : text;
        const upTo = context ? context.at : offset;
        if (!bareWords || bareWords.source !== source) bareWords = { source, first: new Map() };
        if (wordState[1] !== undefined && !bareWords.first.has(wordState[1])) { // the first place the name stands in the text without a $ before it: a name that never stands there is not written there, and the walk over the writes stays off the long lines that only read variables
          const at = new RegExp(`(?<![\\w$])${wordState[1]}(?!\\w)`).exec(source);
          bareWords.first.set(wordState[1], at ? at.index : Infinity);
        }
        const before = source.slice(0, upTo);
        const assigned = wordState[1] !== undefined ? (bareWords.first.get(wordState[1]) ?? Infinity) < upTo && variableWrites(wordState[1], before).length > 0 : /(?<![\w$])set\s+--?(?:\s|$)/.test(before);
        if (assigned) return WORD_STATE_MESSAGE(p);
      }
      const program = base(p);
      if (program === 'su' || program === 'runuser') { t = suRunuserCommand(program, t.slice(1)); continue; } // the command behind -c/--command, behind -- or behind the user word
      if (program === 'eval') { // eval concatenates the words behind it into one command line: the quotes are gone when the shell parses it (eval '' kill -9 -1 runs kill, eval '>&2' kill -9 -1 keeps the redirect); a leading -- is eval's option terminator (eval -- kill -9 -1 runs the kill)
        const rest = t.slice(1);
        if (rest[0] === '--') rest.shift();
        t = redirectCut(ungluedWords(rest.map((w) => (/^q[&<>#]/.test(w) ? w.slice(1) : w)).filter((w) => w !== 'q'))); // the evaluated line is re-parsed by the shell, so the quoted whitespace of 'kill -9 -1' separates again
        continue;
      }
      if (program === 'xargs') { const r = killerBehindXargs(t.join(' ')); if (r.denial) return r.denial; } // kill behind xargs also without a pipeline (xargs -a pids.txt kill -9)
      if (WRAPPERS.has(program)) {
        t.shift();
        let tookFile = false;
        let tookAssignment = false;
        while (t.length && (/^-/.test(t[0]) || isWrapperPositional(program, t[0], tookFile, t.length))) {
          const o = t.shift();
          if (/^-/.test(o)) {
            const pressed = pressCommandValue(program, o, t); // su -c, env -S, flock -c: the value (glued, long or separate, with its getopt abbreviation) is the command that runs; an empty span as the value is empty and the command follows it (env -S '' kill -9 -1); flock and script keep their file word behind the value as their own, env walks on into the pressed command (env -S '-i kill -9 -1')
            if (pressed) { t = pressed.words; if (pressed.stop) break; }
            else {
              const gluedInterval = program === 'watch' ? watchIntervalGlued(o) : null;
              if (gluedInterval !== null && !NUMERIC_INTERVAL.test(gluedInterval)) return WATCH_INTERVAL_MSG; // fail-closed: watch itself refuses the invocation, and getopt_long takes the next word as the value
              if (takesValue(program, o) && t.length) {
                if (program === 'watch' && WATCH_INTERVAL_OPTION(o) && !NUMERIC_INTERVAL.test(t[0])) return WATCH_INTERVAL_MSG; // the value must be a number (watch --interval pkill -f worker: getopt eats the command word)
                t.shift();
              }
            }
          } else if (!(program === 'flock' && DURATION.test(o))) { tookFile = true; tookAssignment = tookAssignment || /^[A-Za-z_][A-Za-z0-9_]*=/.test(o); } // a duration word after -w of flock is an option value, not the lock file
        }
        if (program === 'watch') t = ungluedWords(t); // watch hands the words behind its options to sh -c as one command line, so the quoted whitespace separates again (watch 'kill -9 -1', watch -n 5 'pkill -f worker'); the exact line watch hands on is analyzed by the layer walk
        if (program === 'env' && !t.length && !tookAssignment) return 'printing environment variables (the session env holds the provider key)'; // env with options and no command prints the environment (env -u X, env -S '', env -i); an assignment in the option list keeps it passing (the segment split behind GIT_REAL=$(which git) can hide the pressed command)
        continue;
      }
      break;
    }
    if (n >= WRAPPER_LOOP_LIMIT && t.length) return WRAPPER_LIMIT_MSG; // fail-closed: the walk ended inside the wrappers, the command behind them is not analyzed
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
    if ((name === 'provider-task' || name === 'provider-task.cjs') && t[1] === 'kill') return 'provider-task kill ends the task and the worker of another task (the shared task list); the lead kills tasks';
    if (name === 'node' || name === 'nodejs' || name === 'bun') { // bun runs scripts like node; an option value can carry the file (node -r ./hook.js provider-task.cjs kill), so every argument is a candidate script
      const words = t.slice(1);
      for (let i = 0; i + 1 < words.length; i++) {
        if (!words[i].startsWith('-') && /provider-task/.test(words[i]) && words[i + 1] === 'kill') return 'provider-task kill ends the task and the worker of another task (the shared task list); the lead kills tasks';
      }
    }
    if (config.blocked.has(name) || config.blocked.has(bareName) || (launcher && config.blocked.has(launcher)) || isClaudeBinary(t[0], config)) return 'starting claude and its wrappers';
    if (name === 'omc') {
      const rest = t.slice(1).map(base);
      if (rest[0] === 'team' && rest[1] !== 'api') return 'starting claude and its wrappers (omc team; exception: omc team api)';
      if (rest.includes('ask')) return 'starting claude and its wrappers (omc ask)';
    }
    const args = t.slice(1);
    if (name === 'killall5') return 'killall5 signals every process of the machine except its own process group and the calling shell; end only the processes you started';
    if (REFUSED_BY_NAME.has(name)) return `${name} signals processes selected by user, terminal, command or session, also those of other sessions of the same account; kill the pid you recorded ($!)`;
    if (POWER_COMMANDS.has(name)) return `${name} ends every process of the machine (run level or power change); the lead does it on the host`;
    { const w = signalToolDenial(name, args); if (w) return w; }
    { const w = remoteOperandDenial(name, args, (cmd) => reason(cmd, config, depth + 1)); if (w) return w; }
    if (name === 'kill') { const w = killDenial(redirectCut(args), context ? context.text : text, context ? context.at : offset, context ? context.scope : offset, context ? context.quoted : quoted); if (w) return w; }
    if (name === 'pkill' || name === 'killall') { const w = pkillDenial(name, args, context ? context.text : text, context ? context.at : offset, context ? context.scope : offset, context ? context.quoted : quoted); if (w) return w; }
    if (name === 'jobs') { // jobs -x COMMAND [ARGS] runs the command after it replaced the job specifications in the arguments: the command is read like any other line
      let k = 0;
      let runs = false;
      for (; k < args.length; k++) {
        if (args[k] === '--') { k++; break; }
        if (!args[k].startsWith('-') || args[k].length < 2) break;
        if (args[k].includes('x')) runs = true;
      }
      if (runs && k < args.length) { const w = reason(ungluedLine(args.slice(k).join(' ')), config, depth + 1, { text: context ? context.text : text, at: context ? context.at : offset, scope: context ? context.scope : offset, quoted: context ? context.quoted : quoted }); if (w) return w; }
    }
    if (name === 'find') { const w = findDenial(args); if (w) return w; }
    if (name === 'fuser' && args.some((x) => x.startsWith('-') && /k/i.test(x))) return 'fuser -k signals every process using the file, also processes of other sessions; kill the pid you recorded';
    if (name === 'systemctl') { const w = systemctlDenial(args); if (w) return w; }
    if (name === 'trap' && t.length > 1) { // the action runs when the signal arrives; the signal names behind it (EXIT, INT, 15) are not part of it
      const action = t.slice(1);
      let lead = 1;
      if (action[0] === '--') { action.shift(); lead = 2; }
      const signals = [];
      while (action.length > 1 && /^(?:sig)?[a-z0-9]+$/i.test(action[action.length - 1])) signals.unshift(action.pop()); // a signal spec is case-insensitive and may carry SIG (help trap)
      if (action.length) {
        // EXIT fires after the whole command, so the action sees the variables as the command left them
        // (a later assignment wins); another trapped signal can arrive before the command ends, so the
        // early state of the variables decides for it: when a signal with an early firing is trapped
        // together with EXIT, an assignment anywhere behind the trap (also in an if or a for body) is
        // refused (fail-closed).
        const exitState = signals.length > 0 && signals.every((x) => /^(?:sig)?(?:exit|0)$/i.test(x));
        const behind = text.slice(offset + t.join(' ').length + 1);
        if (!exitState) {
          const refs = [...action.join(' ').matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]);
          if (refs.some((v) => variableWrites(v, behind).length > 0)) return 'the action of trap reads the variable when the signal arrives, and an assignment behind the trap can replace the recorded pid before that; assign before the trap'; // any write counts (a condition, a case arm, arithmetic, declare/let/local, +=, an array, read, printf -v, for), the same walk as the ownership of a pid
        }
        const at = exitState ? text.length : offset + t.slice(0, lead).join(' ').length + 1; // the action runs with the variables the command set before trap (pid=$!; trap 'kill $pid' EXIT)
        const w = reason(ungluedLine(action.join(' ')), config, depth + 1, { text, at, scope: offset, quoted }); // the action is re-parsed by the shell, so the quoted whitespace separates again
        if (w) return w;
      }
    }
    if (PACKAGE_RUNNERS.has(name) && args.some((x) => /claude-code|anthropic-ai\/claude/.test(x))) return 'starting claude and its wrappers (claude-code through a package manager)';
    if (name === 'printenv' || (name === 'env' && t.length === 1) || (name === 'export' && t[1] === '-p') || (name === 'declare' && /^-[a-z]*x/.test(t[1] || '')) || (name === 'set' && t.length === 1)) return 'printing environment variables (the session env holds the provider key)';
    if (SHELLS.has(name)) { // the body behind -c is checked like a command line; a value glued to the option (-c'kill -9 -1' -> -ckill after the strip) starts the body
      const k = t.findIndex((x) => /^-[a-z]*c$/.test(x));
      if (k >= 0 && t[k + 1]) { const w = reason(ungluedLine(t.slice(k + 1).join(' ')), config, depth + 1); if (w) return w; } // the body is re-parsed by the shell, so the quoted whitespace separates again
      else { const glued = t.slice(1).find((x) => /^-[a-z]*c.+/.test(x)); if (glued) { const w = reason(ungluedLine([...glued.replace(/^-[a-z]*c/, '').split(/\s+/), ...t.slice(t.indexOf(glued) + 1)].join(' ')), config, depth + 1); if (w) return w; } }
    }
    for (const x of args) if (!READERS.has(name) && isClaudeBinary(x, config)) return 'starting claude and its wrappers (a binary path in the command)'; // arguments of a file reader are not checked for a binary
  }
  return layerDenial(String(command), config, depth); // every re-parse layer of the line, analyzed by this function on the exact line the layer receives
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
          : `Provider session: command blocked (${w}). A claude process with the provider address could send the user's login token to that address, and the session env holds keys. Do it in the lead session or describe it in the report. Exception: omc team api (the worker channel).` } };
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
