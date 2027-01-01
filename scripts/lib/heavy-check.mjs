// The heavy-check label of a Bash command: the first simple command that runs a test suite, a build or a type check. The check queue
// (omc queue) makes such a command wait for a slot. A light command, and a text splitSimpleCommands cannot read exactly, gives null.
// The label is the program and its script, goal or subcommand, never the arguments.
//
// Exports: heavyCheckLabel(command) -> string | null.

import { splitSimpleCommands } from './bash-segments.mjs';

// A wrapper runs the command that follows it. The words of a wrapper are dropped from the front of a command. timeout is read by timeoutPrefixLength.
const WRAPPERS = [['poetry', 'run'], ['bundle', 'exec'], ['uv', 'run'], ['pnpm', 'exec'], ['npx'], ['bunx']];
// The options of timeout that take a value. The duration after the options is not the command either.
const TIMEOUT_VALUE_OPTIONS = new Set(['-k', '-s', '--kill-after', '--signal']);
const PROGRAM_ALIASES = new Map([['gradlew', 'gradle'], ['mvnw', 'mvn']]);
const PYTHON = /^python3?$/;
// Options that make a command light whatever the program. --watchAll takes an optional value: `--watchAll false` is not watch mode (see isLightOption).
const LIGHT_OPTIONS = new Set(['--help', '--version', '--watch', '--watchAll', '--ui', '--list']);
// The first word of the arguments that makes a command light.
const LIGHT_SUBCOMMANDS = new Set(['watch', 'dev']);
// Programs where -w starts watch mode.
const WATCH_SHORT_OPTION = new Set(['tsc', 'vue-tsc', 'vitest', 'jest']);
// Options whose value is not a test file.
const TEST_VALUE_OPTIONS = new Set(['--config', '-c', '--root', '--dir', '--project', '--reporter', '--outputFile', '-k', '-m', '-t', '-o']);
const TEST_FILE = [/\.(?:test|spec)\.[^./]+$/, /_test\.[^./]+$/, /_spec\.rb$/, /Test\.php$/];
// The location after a test file: `:12` (a line) or `[1:2]` (an RSpec example).
const TEST_LOCATION = /(?::\d+|\[[^\]]*\])$/;
const TEST_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'phpunit', 'rspec']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Options before the script name of npm, pnpm, yarn and bun. The value options take the next word too; the others stand alone.
const PACKAGE_MANAGER_VALUE_OPTIONS = new Set(['--prefix', '-C', '-w', '--workspace', '--filter']);
// In pnpm, -w is --workspace-root, a switch without a value.
const PNPM_VALUE_OPTIONS = new Set([...PACKAGE_MANAGER_VALUE_OPTIONS].filter((option) => option !== '-w'));
const LIGHT_SCRIPT_MEMBERS = new Set(['watch', 'dev', 'serve', 'ui', 'start']);
const HEAVY_SCRIPTS = new Set(['build', 'typecheck', 'type-check', 'tsc']);
const GO_SUBCOMMANDS = new Set(['test', 'build']);
const CARGO_SUBCOMMANDS = new Set(['test', 'build', 'check', 'clippy']);
// Cargo options that take a value; the value is not the name of a test or a target.
const CARGO_VALUE_OPTIONS = new Set(['--features', '-F', '--manifest-path', '--target', '-j', '--jobs', '--bin', '--example', '--test', '--bench', '--profile', '--target-dir', '--color', '--message-format']);
const MAKE_VALUE_OPTIONS = new Set(['-C', '-f', '-I', '-o', '-W']);
const MAKE_HEAVY_TARGETS = new Set(['test', 'build']);
const JVM_HEAVY_GOALS = new Set(['test', 'build', 'package', 'verify']);
const JVM_VALUE_OPTIONS = new Set(['-pl', '--projects', '-f', '--file', '-P', '-s', '--settings', '-x', '--exclude-task', '-p', '--project-dir']);

function startsWithWrapper(words, wrapper) {
  return wrapper.length <= words.length && wrapper.every((part, i) => words[i] === part);
}

// The number of words of a timeout call before its command: timeout, its options and its duration.
function timeoutPrefixLength(words) {
  let i = 1;
  while (i < words.length && words[i].startsWith('-')) i += TIMEOUT_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
  return i + 1;
}

// The words after the wrappers at the front of a command.
function unwrap(words) {
  let rest = words;
  for (;;) {
    if (rest[0] === 'timeout') {
      rest = rest.slice(timeoutPrefixLength(rest));
      continue;
    }
    const wrapper = WRAPPERS.find((w) => startsWithWrapper(rest, w));
    if (wrapper === undefined) return rest;
    rest = rest.slice(wrapper.length);
  }
}

// The name of a program: its basename without a Windows extension; ./gradlew and ./mvnw name the tool they run.
function programName(word) {
  const base = word.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '');
  return PROGRAM_ALIASES.get(base) ?? base;
}

// True when an operand is a test file, a test id (`::`) or, for pytest, a `.py` file. The value of a test option is no file.
function namesTest(args, pytest) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (TEST_VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    const file = arg.replace(TEST_LOCATION, '');
    if (arg.includes('::') || (pytest && file.endsWith('.py')) || TEST_FILE.some((re) => re.test(file))) return true;
  }
  return false;
}

// The operands of a command: the words that are neither options nor the values of valueOptions. The words after -- are not read.
function operands(args, valueOptions) {
  const found = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (valueOptions.has(arg)) i++;
    else if (!arg.startsWith('-')) found.push(arg);
  }
  return found;
}

// The index of the first word from i that is not an option. The value options take the next word too.
function skipPackageOptions(args, i, valueOptions) {
  let next = i;
  while (next < args.length && args[next].startsWith('-')) next += valueOptions.has(args[next]) ? 2 : 1;
  return next;
}

// npm, pnpm, yarn and bun: the label of the script they run, or null when the script is light.
function packageScriptLabel(program, args) {
  const valueOptions = program === 'pnpm' ? PNPM_VALUE_OPTIONS : PACKAGE_MANAGER_VALUE_OPTIONS;
  let i = skipPackageOptions(args, 0, valueOptions);
  if (args[i] === 'run') i = skipPackageOptions(args, i + 1, valueOptions);
  const script = args[i];
  if (script === undefined || script.split(':').some((member) => LIGHT_SCRIPT_MEMBERS.has(member))) return null;
  const isTest = script === 'test' || script.startsWith('test:');
  const heavy = isTest ? !namesTest(args.slice(i + 1), false) : HEAVY_SCRIPTS.has(script) || script.startsWith('build:');
  return heavy ? `${program} ${script}` : null;
}

// A make -j takes the next word only when it is a job count; a bare -j is an option, and the next word is a target.
function withoutMakeJobs(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-j' && /^\d+$/.test(args[i + 1] ?? '')) i++;
    else rest.push(args[i]);
  }
  return rest;
}

// True when an argument makes the command light: a light option, except --watchAll followed by its value false.
function isLightOption(arg, next) {
  return LIGHT_OPTIONS.has(arg) && !(arg === '--watchAll' && next === 'false');
}

// The label of one simple command (its words, assignments and redirections removed), or null when it is light.
function segmentLabel(words) {
  const rest = unwrap(words);
  if (rest.length === 0) return null;
  let program = programName(rest[0]);
  let args = rest.slice(1);
  if (PYTHON.test(program) && args[0] === '-m' && args.length > 1) {
    program = programName(args[1]);
    args = args.slice(2);
  }
  if (args.some((arg, i) => isLightOption(arg, args[i + 1])) || LIGHT_SUBCOMMANDS.has(args[0])) return null;
  if (WATCH_SHORT_OPTION.has(program) && args.includes('-w')) return null;
  if (PACKAGE_MANAGERS.has(program)) return packageScriptLabel(program, args);
  if (TEST_RUNNERS.has(program)) return namesTest(args, program === 'pytest') ? null : program;
  if (program === 'tsc' || program === 'vue-tsc') return args.includes('--init') ? null : program;
  switch (program) {
    case 'go':
      return GO_SUBCOMMANDS.has(args[0]) && args.some((arg) => arg.includes('...')) ? `go ${args[0]}` : null;
    case 'cargo': {
      const tail = args.slice(1);
      const packaged = tail.some((arg) => arg === '-p' || arg === '--package' || arg.startsWith('--package='));
      if (!CARGO_SUBCOMMANDS.has(args[0]) || packaged || operands(tail, CARGO_VALUE_OPTIONS).length > 0) return null;
      return `cargo ${args[0]}`;
    }
    case 'make': {
      const targets = operands(withoutMakeJobs(args), MAKE_VALUE_OPTIONS).filter((target) => !target.includes('='));
      if (targets.length === 0) return 'make';
      const heavy = targets.find((target) => MAKE_HEAVY_TARGETS.has(target));
      return heavy === undefined ? null : `make ${heavy}`;
    }
    case 'mvn':
    case 'gradle': {
      const goal = operands(args, JVM_VALUE_OPTIONS).find((g) => JVM_HEAVY_GOALS.has(g));
      return goal === undefined ? null : `${program} ${goal}`;
    }
    default:
      return null;
  }
}

export function heavyCheckLabel(command) {
  const split = splitSimpleCommands(command, { newlineSeparates: true });
  // A brace list expands into words the splitter cannot read, so the whole text is unreadable, as the role guard reads it.
  if (!split.ok || split.segments.some((segment) => segment.braced !== null)) return null;
  for (const segment of split.segments) {
    const label = segmentLabel(segment.words);
    if (label !== null) return label;
  }
  return null;
}
