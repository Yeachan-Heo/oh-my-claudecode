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

// A long option of a wrapper written as a prefix takes its value in the next word too (measured: env --unse, nice --a, timeout --s, stdbuf --o and xargs --process
// do); a prefix that two options share makes the tool stop with an error, so it does not matter how it is read.
export const wrapperTakesValue = (val, a) => val.includes(a) || (a.startsWith('--') && a.length > 2 && !a.includes('=') && val.some((v) => v.startsWith(a)));
