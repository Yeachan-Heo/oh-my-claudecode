// The wrappers that run another command after their own options and operands, read by the /dev guard (dev-guard.mjs) and the git guard
// (git-guardrails.mjs) alike: one table, so a wrapper with an option that takes a value is read the same way by both.

// Wrappers: options with a value (a long option with its value in the next argument too), and how many operands to skip before the wrapped
// command (timeout: the duration). env -S TEXT and env --split-string=TEXT are handled by each guard.
export const DEV_WRAPPERS = {
  sudo: { val: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '-r', '-t', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--chroot', '--role', '--type', '--other-user', '--command-timeout'], assign: true },
  doas: { val: ['-u', '-C'] }, env: { val: ['-u', '-C', '-S', '-a', '--unset', '--chdir', '--argv0'], assign: true }, command: { val: [] }, builtin: { val: [] }, busybox: { val: [] },
  exec: { val: ['-a'] }, nice: { val: ['-n', '--adjustment'] }, ionice: { val: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'] }, nohup: { val: [] },
  timeout: { val: ['-s', '--signal', '-k', '--kill-after'], skip: 1 }, stdbuf: { val: ['-i', '-o', '-e', '--input', '--output', '--error'] }, setsid: { val: [] }, time: { val: ['-f', '-o', '--format', '--output'] }, coproc: { val: [] },
  xargs: { val: ['-n', '-I', '-L', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--max-chars', '--arg-file', '--process-slot-var'], opt: 'lei' }, // opt: -l, -e and -i (and their long forms) take an attached value only, so the rest of a cluster after them is that value
};

// The option of a long list that a word names: the whole name, or a prefix of it with at least one character after the dashes (getopt_long reads an
// unambiguous prefix as the option it abbreviates).
export const longOption = (list, name) => list.find((v) => v === name || (name.length >= 3 && v.startsWith(name)));

// A long option of a wrapper written as a prefix takes its value in the next word too (measured: env --unse, nice --a, timeout --s, stdbuf --o and xargs --process
// do); a prefix that two options share makes the tool stop with an error, so it does not matter how it is read.
export const wrapperTakesValue = (val, a) => val.includes(a) || (a.startsWith('--') && a.length > 2 && !a.includes('=') && val.some((v) => v.startsWith(a)));

// The wrappers the git guard reads: DEV_WRAPPERS, and the entries below. The flags of an entry, read by git-guardrails.mjs:
//   text: the options whose value is a shell text (env -S, the -c of flock and script);
//   joined: the words after the options are a shell text (watch);
//   shell: the options that make the words after the options a shell text, joined as sudo joins them (sudo -s, -i, --login, --shell);
//   input: the command is fed the input of xargs: its command is the first word after the options, and the options are read as xargs' (xargs, gxargs);
//   replace: the options that name the replace string of the input: -I STR, -i[STR] and --replace[=STR] (xargs, gxargs);
//   parallel: its words are read as words by parallelLabel (git-guardrails.mjs): no option table, every word counts (parallel, and its alias sem);
//   scan: the options are not read. Every word after the wrapper is read where it stands (scanLabel in git-guardrails.mjs): a git word starts a git
//         command, a shell word starts its text, and a word that holds shell syntax is read as the text it holds. The wrappers whose options take a
//         value (strace, unshare, su) and the wrappers whose operands name a command (find -exec, sg, runuser) are scanned, not read by a table.
// A wrapper that is in neither table is read by its own name: a git command behind its options is not seen (known limit, see docs/HOOKS.md).
const SCAN = { scan: true, val: [] };
export const GIT_WRAPPERS = {
  ...DEV_WRAPPERS,
  xargs: { ...DEV_WRAPPERS.xargs, input: true, replace: true },
  gxargs: { ...DEV_WRAPPERS.xargs, input: true, replace: true },
  gtimeout: DEV_WRAPPERS.timeout,
  gnice: DEV_WRAPPERS.nice,
  env: { ...DEV_WRAPPERS.env, text: ['-S', '--split-string'] },
  sudo: { ...DEV_WRAPPERS.sudo, shell: ['-s', '-i', '--login', '--shell'] },
  chrt: { val: ['-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'], skip: 1 },
  taskset: { val: [], skip: 1 },
  flock: { val: ['-E', '--conflict-exit-code', '-w', '--timeout'], skip: 1, text: ['-c', '--command'] },
  script: { val: ['-E', '--echo', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-T', '--log-timing', '-m', '--logging-format', '-o', '--output-limit'], opt: 't', skip: 1, text: ['-c', '--command'], shellInput: true },
  watch: { val: ['-n', '--interval'], joined: true },
  parallel: { val: [], parallel: true },
  sem: { val: [], parallel: true },
  find: SCAN, su: SCAN, strace: SCAN, ltrace: SCAN, unshare: SCAN, chroot: SCAN, nsenter: SCAN, runuser: SCAN, pkexec: SCAN, 'systemd-run': SCAN,
  firejail: SCAN, bwrap: SCAN, setpriv: SCAN, prlimit: SCAN, numactl: SCAN, fakeroot: SCAN, unbuffer: SCAN, caffeinate: SCAN, arch: SCAN, sg: SCAN,
};
