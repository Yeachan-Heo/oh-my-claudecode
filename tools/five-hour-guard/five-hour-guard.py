#!/usr/bin/env python3
"""Five-hour limit guard: a pause file plus a PreToolUse hook, no signals to any session.

Mechanism: at the threshold the guard writes a pause file; the PreToolUse hook (five-hour-guard-hook.py, registered once
in settings.json by five-hour-guard-settings.py) makes every tool call of every session wait while that file says
"paused". Sessions stay alive and keep their id and their connections; a session that calls a tool stops spending at that call,
after at most one more model response (an answer without a tool call is not held: no PreToolUse event fires for it). At the reset time plus a margin the guard deletes the pause file and every waiting session continues
exactly where it stopped.

Safety: the pause file carries `valid_until` (rewritten every tick); when the guard dies the hook lets sessions go within
--heartbeat seconds. The guard removes the pause file on SIGTERM/SIGINT and on every orderly exit path (a restart therefore
releases the sessions; the pause comes back from the first fresh reading of the usage cache). After a crash the state file
keeps the pause across the restart.

Input: the usage cache that OMC writes for its status line (see README.md, "Input"). The guard only reads it. It works only
for a Claude subscription (OAuth) account, and only while something refreshes that file: the OMC status line showing rate
limits, or a running `omc wait`. When the file is missing, stale or has no percentage, the guard says so in its log
(WARNING, at most once per --warn-every seconds for each kind of problem) and holds nothing.

Configuration: one JSON file (--config, or the OMC_FIVE_HOUR_GUARD_CONFIG variable) with these keys; a command line option
of the same meaning wins over the file. No path is built into the code except the default of `usage_cache`.
  usage_cache    optional  JSON file with `timestamp` (ms) and `data.fiveHourPercent` / `data.fiveHourResetsAt`;
                           default: <CLAUDE_CONFIG_DIR or ~/.claude>/plugins/oh-my-claudecode/.usage-cache-anthropic.json
  pause_file     required  file the hook reads
  state_file     required  guard state (a pause survives a crash of the guard); not needed with --test-pause
  log_file       optional  log appended next to stdout
  settings_file  optional  settings.json checked for the hook entry (loud warning when it is missing)
  exclude        optional  list of session id prefixes whose tool calls are never held
  hook_log_file  optional  log of the hook; used by five-hour-guard-settings.py only
  pause_command  optional  list: absolute path of a program and its arguments, run for as long as a pause lasts (see README.md)
"""
import argparse, ctypes, datetime, fnmatch, glob, itertools, json, math, os, re, shlex, signal, stat, sys, time
for stream in (sys.stdout, sys.stderr):
    if callable(getattr(stream, 'reconfigure', None)):
        stream.reconfigure(encoding='utf-8', errors='backslashreplace')

try:
    import fcntl
except ImportError:   # Windows: msvcrt.locking is the lock between two guards
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None
LOCKING = fcntl is not None or msvcrt is not None   # without any lock the pid and the heartbeat in the pause file are all there is

HOOK_NAME = 'five-hour-guard-hook.py'
MAX_RESET_AHEAD_S = 5 * 3600 + 900   # a window is 5 h long: a reset time further ahead is not believed (15 min of slack)
MAX_MARGIN_S = 1800
WEEK_MAX_RESET_AHEAD_S = 7 * 86400 + MAX_MARGIN_S   # a weekly limit resets once a week: a reset further ahead than 7 days plus the margin is not believed
MAX_HEARTBEAT_S = 1800               # the hook ignores a valid_until more than 3600 s ahead
MAX_TEST_PAUSE_S = 1800
HEARTBEAT_SLACK_S = 1                 # --heartbeat must exceed two intervals by this much: a failed tick takes time and the retry is a whole interval later
STATE_MAX_AHEAD_S = 21600            # a stored pause (or its start) further ahead than the hook honours is not ours
STATE_WEEK_MAX_AHEAD_S = WEEK_MAX_RESET_AHEAD_S + 900   # a stored weekly pause: a weekly reset time can sit 7 days ahead, plus the hook grace
FUTURE_SKEW_S = 120                  # a cache timestamp further ahead than this is not believed
MIN_INTERVAL_S = 0.1
DEFAULT_HEARTBEAT_S = 300
DEFAULT_WEEKLY_THRESHOLD = 99        # both weekly modules pause at 99 percent when they are enabled without a threshold
CAP_MARGIN_S = 30                    # the hook stops waiting this long before the hold cap, so Claude Code does not cancel it first
USAGE_SNAPSHOT_MAX_FILES = 40        # usage snapshots kept next to the log (the oldest is deleted past this)


def finite_float(text):
    v = float(text)
    if not math.isfinite(v):
        raise argparse.ArgumentTypeError(f'{text!r} is not a finite number')
    return v


ap = argparse.ArgumentParser(description='Five-hour limit guard: pause file plus PreToolUse hook, no signals to sessions')
ap.add_argument('--config', default=os.environ.get('OMC_FIVE_HOUR_GUARD_CONFIG'), help='JSON configuration file (see the module docstring)')
ap.add_argument('--cache', default=None, help='usage cache file (config: usage_cache)')
ap.add_argument('--pause-file', default=None, help='pause file (config: pause_file)')
ap.add_argument('--state', default=None, help='state file (config: state_file)')
ap.add_argument('--log', default=None, help='log file (config: log_file)')
ap.add_argument('--settings', default=None, help='settings.json checked for the hook entry; "" disables the check (config: settings_file)')
ap.add_argument('--exclude', default=None, help='comma separated session id prefixes whose tool calls are never held (config: exclude)')
ap.add_argument('--threshold', type=finite_float, default=97)
ap.add_argument('--resume-below', type=finite_float, default=None, help='early resume when the fresh cache shows less than this percent (default: 10 under the threshold, but at least half of it)')
ap.add_argument('--weekly-pause', action='store_true', default=None, help='watch the weekly limit too (config: weekly_pause; off by default)')
ap.add_argument('--weekly-threshold', type=finite_float, default=None, help=f'weekly threshold in percent (default {DEFAULT_WEEKLY_THRESHOLD} when the weekly module is on)')
ap.add_argument('--weekly-resume-below', type=finite_float, default=None, help='resume the weekly pause early when a fresh cache shows less than this percent (default: 10 under the weekly threshold, but at least half of it)')
ap.add_argument('--weekly-action', default=None, help='what the weekly module does at its threshold: pause (default) or warn')
ap.add_argument('--model-weekly-pause', action='store_true', default=None, help='watch the weekly model buckets too: the weekly percentage of Sonnet, of Opus and of every scoped bucket (config: model_weekly_pause; off by default)')
ap.add_argument('--model-weekly-threshold', type=finite_float, default=None, help=f'weekly model bucket threshold in percent (default {DEFAULT_WEEKLY_THRESHOLD} when the model weekly module is on)')
ap.add_argument('--model-weekly-resume-below', type=finite_float, default=None, help='resume a model bucket pause early when a fresh cache shows less than this percent (default: 10 under the bucket threshold, but at least half of it)')
ap.add_argument('--model-weekly-action', default=None, help='what the model weekly module does at its threshold: pause (default) with the same rules as the weekly one (config: model_weekly_action)')
ap.add_argument('--max-age', type=finite_float, default=180, help='data older than this many seconds is not acted on (keep it above the status line usage poll interval, 90 s by default)')
ap.add_argument('--margin', type=finite_float, default=150, help=f'resume this many seconds after the reset time (0 to {MAX_MARGIN_S})')
ap.add_argument('--interval', type=finite_float, default=30, help=f'seconds between ticks (at least {MIN_INTERVAL_S:g})')
ap.add_argument('--heartbeat', type=finite_float, default=None, help=f'pause file validity after each tick; the hook lets sessions go when it lapses (guard dead); from twice --interval plus {HEARTBEAT_SLACK_S} s to {MAX_HEARTBEAT_S} (default {DEFAULT_HEARTBEAT_S}, or twice --interval plus {HEARTBEAT_SLACK_S} s when that is more)')
ap.add_argument('--warn-every', type=finite_float, default=600, help='at most one WARNING about the usage data (missing, stale, no percentage, implausible reset time), a hook command that is not read to its end or pause_command per this many seconds and kind')
ap.add_argument('--test-pause', type=finite_float, default=0, metavar='SECONDS', help=f'install check: hold sessions for this many seconds (up to {MAX_TEST_PAUSE_S}), then release; touches no state')
ap.add_argument('--test-only', default='', metavar='PREFIXES', help='with --test-pause: comma separated session id prefixes; only those sessions are held')
ap.add_argument('--once', action='store_true', help='run a single tick and exit without cleaning a pause started by it (tests)')
ap.add_argument('--dry-run', action='store_true', help='log what would happen and write nothing')
A = ap.parse_args()


def fail(msg):
    print(f'five-hour-guard: {msg}', file=sys.stderr)
    sys.exit(2)


def check_range(name, value, low, high=None):
    if value < low or (high is not None and value > high):
        want = f'at least {low:g}' if high is None else f'between {low:g} and {high:g}'
        fail(f'{name} must be {want} seconds, not {value:g}')


check_range('--margin', A.margin, 0, MAX_MARGIN_S)
check_range('--max-age', A.max_age, 1)   # a negative or zero age makes every entry stale: the guard would fail open for ever
check_range('--interval', A.interval, MIN_INTERVAL_S)
if A.heartbeat is None:   # a default that is refused for an interval the user may choose is no default: it follows the interval (an interval too long for any heartbeat is refused below)
    A.heartbeat = min(max(DEFAULT_HEARTBEAT_S, 2 * A.interval + HEARTBEAT_SLACK_S), MAX_HEARTBEAT_S)
check_range('--heartbeat', A.heartbeat, 2 * A.interval + HEARTBEAT_SLACK_S, MAX_HEARTBEAT_S)   # a pause must outlive one missed tick, with room for the time that tick took
check_range('--warn-every', A.warn_every, 0, 86400)
check_range('--test-pause', A.test_pause, 0, MAX_TEST_PAUSE_S)
if not 0 < A.threshold <= 100:
    fail(f'--threshold must be greater than 0 and at most 100 percent, not {A.threshold:g}')
if A.resume_below is not None and not 0 <= A.resume_below <= A.threshold:
    # above the threshold one tick would enter the pause and the next would leave it, again and again
    fail(f'--resume-below must be between 0 and the threshold ({A.threshold:g}) percent, not {A.resume_below:g}')


MAX_JSON_BYTES = 1048576   # as in the hook: the documents the guard reads are a few KiB; a larger file is none of them and is not read in full


def load_json(f):
    """json.load of an open file, but a file larger than MAX_JSON_BYTES (a mistaken path, a file replaced by a huge one) is not read to its
    end: it is a ValueError, as a document that cannot be decoded is."""
    raw = f.read(MAX_JSON_BYTES + 1)
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError(f'more than {MAX_JSON_BYTES} bytes')
    return json.loads(raw)


def fs_text(value):
    """A string read from JSON as the file system of this platform spells it (what argv gives too): a path with non-ASCII letters is opened
    under a POSIX locale that is not UTF-8 (its UTF-8 bytes are read with the file system codec), a string the file system can encode is
    kept as it is (a normal Unicode path of a legacy single-byte locale, and a surrogate-escaped byte of os.fsdecode). Lists are
    normalized element by element (pause_command)."""
    if isinstance(value, list):
        return [fs_text(item) for item in value]
    if not isinstance(value, str):
        return value
    try:
        os.fsencode(value)
    except UnicodeEncodeError:
        return os.fsdecode(value.encode('utf-8', 'surrogateescape'))
    return value


def load_config(path):
    if not path:
        return {}
    try:
        with open(path, encoding='utf-8') as f:
            cfg = load_json(f)
    except Exception as e:
        fail(f'cannot read configuration {path}: {e!r}')
    if not isinstance(cfg, dict):
        fail(f'configuration {path} is not a JSON object')
    path_keys = {'pause_file', 'usage_cache', 'state_file', 'log_file', 'settings_file', 'hook_log_file', 'pause_command'}
    return {key: fs_text(value) if key in path_keys else value for key, value in cfg.items()}


CFG = load_config(A.config)


def setting(cli, key, required=False):
    """Command line value (an empty string counts: it disables an optional feature), else the configuration value."""
    v = cli if cli is not None else CFG.get(key)
    if v is not None and not isinstance(v, str):
        fail(f'"{key}" must be a string (a file path), not {v!r}')
    if v and '\0' in v:
        fail(f'"{key}" holds a NUL character: not a file path')
    if required and not v:
        fail(f'"{key}" is not set: give it in the configuration file (--config or OMC_FIVE_HOUR_GUARD_CONFIG) or on the command line')
    return v or ''


def claude_config_dir():
    """Claude Code configuration directory as OMC resolves it (src/utils/config-dir.ts): CLAUDE_CONFIG_DIR with surrounding
    blanks removed; ~, ~/x and ~\\x are expanded (both separators), anything else is kept; default ~/.claude."""
    home = os.path.expanduser('~')
    configured = os.environ.get('CLAUDE_CONFIG_DIR', '').strip()
    if not configured:
        return os.path.normpath(os.path.join(home, '.claude'))
    if configured == '~':
        return os.path.normpath(home)
    if configured.startswith('~/') or configured.startswith('~\\'):
        return os.path.normpath(os.path.join(home, configured[2:]))
    return os.path.normpath(configured)


def default_settings():
    """The settings.json the settings tool registers the hook in when no path is given (the same rule as the tool)."""
    return os.path.join(claude_config_dir(), 'settings.json')


def default_usage_cache():
    """The file OMC's status line and `omc wait` write (src/hud/usage-api.ts); the guard only reads it."""
    return os.path.join(claude_config_dir(), 'plugins', 'oh-my-claudecode', '.usage-cache-anthropic.json')


PAUSE_FILE = setting(A.pause_file, 'pause_file', required=True)
CACHE = setting(A.cache, 'usage_cache') or default_usage_cache()
STATE = setting(A.state, 'state_file', required=not A.test_pause)
LOG = setting(A.log, 'log_file')
SETTINGS = setting(A.settings, 'settings_file')


def check_writable_dir(path, label):
    """A pause or state file in a directory that is missing or read-only would fail only when a pause is due: say it at start."""
    d = os.path.dirname(os.path.abspath(path))
    if not (os.path.isdir(d) and os.access(d, os.W_OK | os.X_OK)):
        fail(f'the directory {d} of {label} does not exist or is not writable')


if not os.path.isabs(PAUSE_FILE):
    fail(f'"pause_file" must be an absolute path, not {PAUSE_FILE!r}: the hook entry accepts only an absolute path and would read another file')
if isinstance(CFG.get('hook_log_file'), str) and CFG['hook_log_file'] and not os.path.isabs(CFG['hook_log_file']):
    fail(f'"hook_log_file" must be an absolute path, not {CFG["hook_log_file"]!r}: the hook would append to a file of the working directory of each session (the entry the guard offers to paste would carry the path)')


def path_key(path):
    """A path once links are resolved, in the case rules of the platform (Windows; macOS volumes are mostly case-insensitive): two
    paths of files that do not exist yet can differ only by case and still be one file."""
    key = os.path.normcase(os.path.realpath(path))
    return key.lower() if sys.platform == 'darwin' else key


def same_file(a, b):
    """The same path once links are resolved, or the same existing file (a hard link)."""
    if path_key(a) == path_key(b):
        return True
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


HOOK_PROGRAMS = {'hook script', 'registered hook', 'registered interpreter'}
ENTRY_LOG = 'registered hook log'   # the value of --log in a hook entry that carries the marker: the hook appends a line to it for every call it holds
ENTRY_FILE = 'file named by the hook entry'   # a word of the command of the hook entry in settings.json that the entry the guard generates does not have (another hook, interpreter or log path)
UNSCANNED = 'command that cannot be read to its end'   # the entry for a command that command_programs cannot read to its end: while it is there, the guard writes a file only where that destroys nothing of somebody else (holds_own_output)
SHADOWED = 'file of the guard that a PATH of a command shadows'   # a file the guard writes, that does not exist yet, in a directory of the PATH of a command that comes before the program of that name: the start and every write of the guard refuse it
UNRESOLVED_PATH = 'file of the guard that a command not read to its end may name'   # a file the guard writes, that does not exist yet, which a command the scan cannot read to its end may name by a path that only the session knows (`$DIR/audit`, `./audit` after a cd that is not known), by a name in its text, or by a name in a PATH directory of the process or the default path; the start and every write of the guard refuse it
OTHER_PROGRAM = 'program of another hook'   # a file that a command of any other hook (or the status line) in settings.json runs
PROGRAM_LABELS = HOOK_PROGRAMS | {OTHER_PROGRAM, 'guard script', 'settings tool script', 'entry module'}
READ_ONLY_LABELS = {'configuration file', 'usage_cache', 'usage_cache lock', 'settings_file'}   # files the guard only reads (many hooks name them): a command of another hook that names one is no collision
PROTECTED_LABELS = {'registered hook', 'registered interpreter', OTHER_PROGRAM, ENTRY_FILE, ENTRY_LOG}   # the programs that no write of the guard may replace


def may_be_one_file(la, pa, lb, pb):
    """The pairs that are one file by design: the hook as the bundled and as the registered one (and a hook that two entries name),
    an interpreter that two entries name, a hook that is run directly and so is its own launcher (the same path in both places: a
    hook that is a link to the interpreter is not), the hook log of the configuration that is the log of the entry,
    and a program of another hook entry that is one of those programs."""
    if OTHER_PROGRAM in (la, lb):   # the interpreter or script of another hook can be one of ours; what it may not be is a file the guard writes (state, pause, log and their locks: not the files it only reads)
        return (lb if la == OTHER_PROGRAM else la) in PROGRAM_LABELS | READ_ONLY_LABELS
    if {la, lb} == {'hook_log_file', ENTRY_LOG}:
        return True
    if ENTRY_FILE in (la, lb):   # a word of the entry beyond the generated ones (the hook, interpreter, pause file) may be the same file as another one of them; it may not be a file of the guard, nor the log of the entry
        return (lb if la == ENTRY_FILE else la) in (ENTRY_FILE, 'registered hook', 'registered interpreter')
    if la in ('hook script', 'registered hook') and lb in ('hook script', 'registered hook'):
        return True
    if la == lb == 'registered interpreter':
        return True
    if la in HOOK_PROGRAMS and lb in HOOK_PROGRAMS:   # a hook and an interpreter
        return os.path.normcase(os.path.abspath(pa)) == os.path.normcase(os.path.abspath(pb))   # the same path as written, not the same file: a link to the interpreter is not the hook
    return False


def collisions(files):
    """[(label a, path a, label b, path b)]: pairs of files that are one file and may not be."""
    named = [(label, path) for label, path in files if path and label not in (UNSCANNED, SHADOWED, UNRESOLVED_PATH)]   # (an unread command is a message, not a path; a shadowed file is reported by its own refusal)
    return [(la, pa, lb, pb) for i, (la, pa) in enumerate(named) for lb, pb in named[i + 1:]
            if not may_be_one_file(la, pa, lb, pb) and same_file(pa, pb)]


def check_distinct(files):
    """Two configured files that are one file would be read as each other's content: a pause file that is settings.json
    would be removed as a leftover pause at start. Refuse before anything is touched."""
    for la, pa, lb, pb in collisions(files)[:1]:
        fail(f'"{la}" ({pa}) and "{lb}" ({pb}) are the same file: the guard would remove or overwrite one as the other')


HERE = os.path.dirname(os.path.abspath(__file__))


def load_entry_module():
    """five_hour_guard_entry.py next to this script: the one definition of the hook entry (see there)."""
    import importlib.util
    path = os.path.join(HERE, 'five_hour_guard_entry.py')
    spec = importlib.util.spec_from_file_location('five_hour_guard_entry', path)
    module = importlib.util.module_from_spec(spec)
    keep, sys.dont_write_bytecode = sys.dont_write_bytecode, True   # no __pycache__ in the install directory
    try:
        spec.loader.exec_module(module)
    except Exception as e:
        fail(f'cannot load {path}: {e!r} (it belongs next to the scripts)')
    finally:
        sys.dont_write_bytecode = keep
    return module


ENTRY = load_entry_module()
BUNDLED_HOOK = os.path.join(HERE, HOOK_NAME)


def command_hooks(groups):
    """The command handlers of PreToolUse groups that are the hook entry of this guard (ENTRY.is_entry): [(group, handler)]."""
    found = []
    for g in groups if isinstance(groups, list) else []:
        if not isinstance(g, dict) or not isinstance(g.get('hooks', []), list):
            continue   # not a group of Claude Code: skipped here, so that the entries after it are still seen
        found += [(g, h) for h in g.get('hooks', []) if ENTRY.is_entry(h, BUNDLED_HOOK, PAUSE_FILE)]
    return found


MAX_COMMAND_CHARS = 65536   # a longer command is not read (the command of a hook is a few hundred characters)
MAX_PATH_CHARS = 4096
MAX_COMMAND_WORDS = 4096
MAX_COMMAND_PROGRAMS = 4096
PUNCTUATION = '();<>|&\n'


SHELL_KEYWORDS = frozenset({'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}'})   # words that stand before the command of a simple command
BRANCH_WORDS = frozenset({'then', 'else', 'elif', 'do', 'case', 'for', 'select'})   # the words that start a branch, a case, a loop body, or the list of a `for` or `select` (its body may run zero times): what stands after them in the command may not run, so no assignment and no `cd` from there on settles anything
SHELL_GROUPING = frozenset({'esac', 'function', 'time', 'coproc'})   # words that group or time a command, or define one: a simple command with one of them may run its cd in a way the scan does not follow (`case` and `!` are in BRANCH_WORDS and SHELL_KEYWORDS)
RESERVED_SYNTAX_WORDS = SHELL_KEYWORDS | SHELL_GROUPING | BRANCH_WORDS | frozenset({'in'})   # reserved words that the shell recognises only as unquoted words (`'time'` runs a command named time instead of timing a pipeline)
COMPOUND_COMMAND_STARTS = frozenset({'{', 'if', 'while', 'until', 'for', 'select', 'case', '((', '(', '[[', '!', 'time'})   # words that can begin the compound-command body of `coproc NAME`
SHELL_WRAPPERS = frozenset({'exec', 'command', 'env', 'time', 'nohup'})   # words that run the word after them (and its options)
OPERAND_RUNNERS = SHELL_WRAPPERS | {'timeout', 'sudo', 'nice', 'xargs', 'stdbuf', 'ionice'}   # programs whose operand is the program they run (`timeout 5 audit`, `sudo -u root audit`): every word after one is a program name too, as after a SHELL_WRAPPERS word; command_word reads them as the program word only
CHDIR_WORDS = frozenset({'-C', '--directory', '--chdir'})   # options of a wrapper that change the working directory of the command it runs (`--directory=DIR` and `--chdir=DIR` too); `cd` and `pushd` change that of the shell: together the only constructs that tell where a relative path is run from


ENV_TAKES = frozenset({'-u', '--unset', '-C', '--chdir', '--directory', '-a', '--argv0', '-P'})   # options that take the word after them as their operand (`env -u NAME`, `env -C DIR`, `exec -a NAME`, GNU `env --argv0 NAME`, BSD and macOS `env -P DIR`): that word is no program name (see takes_operand). `env -S` is not one of them: its word is the command, which the scan reads as the program
SHELL_RESETS = frozenset({'popd', 'eval', 'source', '.', 'builtin'})   # words that change the directory of the shell in a way the scan does not read: popd returns to a directory that is not known, eval, source and `.` run what they are given, builtin may run a cd
ASSIGNMENT_BUILTINS = frozenset({'export', 'declare', 'typeset', 'readonly', 'local'})
PATH_SETTERS = frozenset({'eval', 'source', '.', 'builtin', 'for', 'select', 'wait'})   # words after which the PATH that stood before them is not known: they run code, or assign a name that is no NAME=value word (`for PATH in`, `wait -p PATH`)
DEFINERS = frozenset({'function', 'trap', 'alias', 'eval', 'source', '.', 'enable'})   # words that give the shell code that it runs or defines later (a function, a trap, an alias, what eval and source are given) or switch a builtin off (`enable -n cd`, after which the cd runs another program): a command with one of them may cd at any later point, so no cd of it counts


class ScanIncomplete(Exception):
    """A command that command_programs cannot read to its end (a limit was reached, or a construct whose result it cannot know): what it names
    may be a file of the guard (see UNSCANNED)."""

    def __init__(self, message, cwd=()):
        super().__init__(message)
        self.cwd = list(cwd)   # the directories that a cd of the command names, when known before the scan stopped (windows_literal_entries)


class ShadowedGuardFile(ScanIncomplete):
    """A file the guard writes that does not exist yet, in a directory of the PATH of a command that comes before the program of that name: the
    session would run the guard's file once it is there (`path`: the file as the guard writes it). The command is not read to its end from there
    on (UNSCANNED), and every file of the guard that does not exist yet in one of the PATH directories of the command is refused too (`search`,
    as for UnknownProgram: absent_in)."""

    def __init__(self, path, search):
        super().__init__(f'{path} is a file of the guard in a PATH directory before the program of its name')
        self.path = path
        self.search = search


class UnknownProgram(ScanIncomplete):
    """A program word whose name is not known here, while the command gives a PATH (`search`): its names cannot be computed (program_names: too
    many brace expansions), or only the session of the hook gives them (`PATH=dir $CMD`, a parameter nothing here gives a value to); a PATH that a
    word after a wrapper of OPERAND_RUNNERS gives to its operand (`sudo env PATH=dir prog`) is searched the same way. The program
    may then be a file of the guard in any directory of that PATH, so the files of the guard that do not exist yet there are refused (SHADOWED,
    absent_in), and the rest of the command is not read to its end (UNSCANNED)."""

    def __init__(self, message, search, paths=(), name=None, cwd=()):
        super().__init__(message)
        self.search = search
        self.paths = list(paths)   # the files of the guard that do not exist yet, which the name or the path of the word may be (named_by_path)
        self.name = name   # the name of the program when the word is only a name (bare_name): the files of the guard that do not exist yet are shadowed only when one of them has that name (unknown_entries)
        self.cwd = list(cwd)   # the directories that a cd of the command names: a bare word that the shell runs there or reads as an operand is a file in one of them (windows_literal_entries)


class FdWord(str):
    """A word that the shell reads as the descriptor of the redirection after it: digits glued to its operator and unquoted (`2>&1`, `12>out`).
    Digits with a blank before the operator, or quoted or escaped, are a word (see is_descriptor); a word that is a FdWord is equal to the same text."""


class QuotedWord(str):
    """A word that the shell reads as text though it is made only of operator characters (`python3 ';'`, `printf '%s' ')'`): shlex removes
    the quotes, so the lexer marks it here; it is no operator (see is_operator). A word that is a QuotedWord is equal to the same text."""


def takes_operand(word):
    """Whether the option `word` of a wrapper takes the next word as its operand: the words of ENV_TAKES, and a cluster of short options whose
    first option that takes an operand is its last letter (`-iu NAME`). `-uPATH`, `-ui` and `-Cu` take the rest of their word, so the next word is a program."""
    if word in ENV_TAKES:
        return True
    if word.startswith('-') and not word.startswith('--') and len(word) > 1:
        for k, c in enumerate(word[1:], 1):
            if c in 'uCa':
                return k == len(word) - 1
            if c == 'S':
                return False   # -S: the word after it is the command, read as the program
    return False


def operand_indices(words):
    """The indices of the words of `words` that are the operand of the option before them (takes_operand), read from the left: an operand is no
    option itself, so `env -u -u -i audit` unsets the name -u and then clears the environment. The shell removes redirections before env reads
    its arguments, so they are skipped: in `env -u > out -u -i audit` the operand of the first -u is the second -u."""
    operands = set()
    redirected = redirect_words(words)
    pending = False   # the next word that is no redirection is the operand of the option before it
    for i, word in enumerate(words):
        if i in redirected:
            continue
        if pending:
            operands.add(i)
            pending = False
        else:
            pending = takes_operand(word)
    return operands


def clears_environment(word):
    """Whether the option `word` of env clears the whole environment, and the PATH with it: `-i`, `-`, `--ignore-environment` (or a prefix of it of
    eight letters or more), or a cluster in which `i` comes before any option that takes an operand (`-iu NAME`). `-ui` is `-u` with the operand `i`."""
    if word == '-':
        return True
    if word.startswith('--'):
        name = word[2:].partition('=')[0]
        return len(name) >= 8 and 'ignore-environment'.startswith(name)
    if word.startswith('-') and len(word) > 1:
        for c in word[1:]:
            if c == 'i':
                return True
            if c in 'uCSa':
                return False
    return False


def unsets_path(words, i, literal=False):
    """Whether the option words[i] of env unsets the PATH: `-u PATH` and `--unset PATH` (the name is the next word), `--unset=PATH`, `-uPATH` and
    `-iuPATH`, and a name with a parameter (`-u "$V"`), which may be PATH. The name after `-u` is read from `words` as it stands; the scan takes it for the program only where no other word comes first."""
    word = words[i]
    nxt = words[i + 1] if i + 1 < len(words) else None
    if word.startswith('--'):
        name, eq, value = word[2:].partition('=')
        if not name or not 'unset'.startswith(name):
            return False
        return may_be_path(value, literal) if eq else may_be_path(nxt, literal)
    if word.startswith('-') and len(word) > 1:
        for k, c in enumerate(word[1:], 1):
            if c == 'u':
                rest = word[k + 1:]
                return may_be_path(rest, literal) if rest else may_be_path(nxt, literal)
            if c in 'CSa':
                return False
    return False


def may_be_path(name, literal=False):
    """Whether the name that env -u or --unset is given may be PATH: the word PATH, or a word with a parameter that may give it (`env -u "$V"`):
    the scan cannot read its value, so the PATH may be cleared and the default path is searched too."""
    return name is not None and (name == 'PATH' or (not literal and PARAMETER.search(name) is not None))


def env_removed(words):
    """The variable names that env options in words remove from the environment (`-u NAME`, `--unset NAME`, `--unset=NAME`, `-uNAME`; a name
    with a parameter is unknown), and whether the whole environment is cleared (`-i`, `--ignore-environment`, `-`)."""
    names = set()
    clear_all = False
    operands = operand_indices(words)
    redirected = redirect_words(words)
    for i, word in enumerate(words):
        if i in operands or i in redirected:
            continue
        if clears_environment(word):
            clear_all = True
            continue
        if word.startswith('--'):
            option, equals, value = word[2:].partition('=')
            if option and 'unset'.startswith(option):
                name = value if equals else (words[i + 1] if i + 1 < len(words) else None)
                if not name or PARAMETER.search(name) or '`' in name:
                    clear_all = True
                else:
                    names.add(name)
            continue
        if word.startswith('-') and len(word) > 1:
            for k, c in enumerate(word[1:], 1):
                if c in 'CSa':
                    break
                if c == 'u':
                    rest = word[k + 1:]
                    name = rest if rest else (words[i + 1] if i + 1 < len(words) else None)
                    if not name or PARAMETER.search(name) or '`' in name:
                        clear_all = True
                    else:
                        names.add(name)
                    break
    return names, clear_all


def clear_index(words):
    """The index of the last word of `words` that clears the PATH that the program is looked up on, or -1: the options of env that clear the
    environment (clears_environment) and the ones that unset the literal name PATH (unsets_path, literal). A name with a parameter (`env -u "$V"`) may be PATH, so it clears nothing here: the PATH before it stays a candidate, and the default path is searched too (clears_any). `env -u NAME` for another NAME and `exec -c` clear nothing the
    lookup uses: the program is looked up on the PATH that the command gives, and `exec -c` only gives the program an empty environment
    (`PATH=/d exec -c prog` runs /d/prog). The word after an option that takes an operand (ENV_TAKES: -u, -C, -a, -P) is not a clearing option: it is the operand of that option."""
    at = -1
    operands = operand_indices(words)
    redirected = redirect_words(words)
    for i, word in enumerate(words):
        if i in operands or i in redirected:
            continue
        if clears_environment(word) or unsets_path(words, i, literal=True):
            at = i
    return at


def command_word(words, functions=()):
    """The index of the word that a simple command runs, or None: the first word that is no operator, no NAME=value, no keyword of the shell,
    no wrapper (`exec`, `command`, `env`, `time`, `nohup`) or option of a wrapper, and no redirection: an operator with `<` or `>` (not a process
    substitution `<(`), a descriptor in front of it (a FdWord: digits glued to the operator, `2>&1`; `2 >&1` and `'2'>out` have a word there), and
    the word after it, which is its file. A name that a function definition of the command `functions` gives is the word it runs (Bash looks a
    function up before a builtin or a wrapper: `builtin() { true; }; builtin declare SCRIPT=x` runs the function), unless `command` suppresses
    function lookup for it. Nothing else is recognised."""
    wrapped = skip = command_bypass = options_done = assignment_seen = time_option_seen = False
    active_wrapper = None
    for i, word in enumerate(words):
        if skip:
            skip = False
            continue
        if is_operator(word) and ('<' in word or '>' in word) and not word.endswith('('):
            skip = True
            continue
        if isinstance(word, FdWord) and i + 1 < len(words) and is_operator(words[i + 1]) and ('<' in words[i + 1] or '>' in words[i + 1]) and not words[i + 1].endswith('('):
            continue
        if is_operator(word) or (word in SHELL_KEYWORDS and not isinstance(word, QuotedWord) and not assignment_seen and (active_wrapper is None or active_wrapper in ('time', 'coproc'))):
            continue
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', word, re.DOTALL):
            if active_wrapper == 'command':
                pass
            elif not isinstance(word, QuotedWord) or active_wrapper == 'env':
                assignment_seen = True   # a leading assignment turns the reserved `time` into an ordinary command
                continue
        if word in functions and not command_bypass:
            return i
        if word in SHELL_WRAPPERS and not isinstance(word, QuotedWord) and not (word == 'time' and (wrapped or assignment_seen)):
            active_wrapper = word
            if word == 'command':
                command_bypass = True
            if word == 'time':
                time_option_seen = False
            wrapped = True
            options_done = False
        elif wrapped and word == '--' and not options_done and not (active_wrapper == 'time' and isinstance(word, QuotedWord)):
            options_done = True   # `command -- -p`: after `--` every word is a command operand, no wrapper option (`time "--"` is a command word)
        elif wrapped and word.startswith('-') and not options_done:
            if active_wrapper == 'time':
                if isinstance(word, QuotedWord) or word != '-p' or time_option_seen:   # `time -pp`, `time -p -p` and quoted `time "-p"` make the option the command operand
                    return i
                time_option_seen = True
            else:
                skip = takes_operand(word)   # the operand of an option of a wrapper is no program: `env -u NAME prog`, `exec -a NAME prog`
        else:
            return i
    return None


def command_bypasses_functions(words, end):
    """Whether a `command` wrapper before words[end] suppresses shell function lookup for the command word there."""
    wrapped = skip = bypass = False
    for i, word in enumerate(words[:end]):
        if skip:
            skip = False
            continue
        if is_operator(word) and ('<' in word or '>' in word) and not word.endswith('('):
            skip = True
            continue
        if isinstance(word, FdWord) and i + 1 < len(words) and is_operator(words[i + 1]) and ('<' in words[i + 1] or '>' in words[i + 1]) and not words[i + 1].endswith('('):
            continue
        if is_operator(word) or (word in SHELL_KEYWORDS and not isinstance(word, QuotedWord)) or (re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', word, re.DOTALL) and not isinstance(word, QuotedWord)):
            continue
        if word in SHELL_WRAPPERS and not isinstance(word, QuotedWord) and not (word == 'time' and wrapped):
            if word == 'command':
                bypass = True
            wrapped = True
        elif wrapped and word.startswith('-'):
            skip = takes_operand(word)
        else:
            return bypass
    return bypass


def defined_function_names(tokens):
    """The names that a function definition in the tokens gives (`name ()`, `name ( )`, `function name`): Bash looks a function up before a
    builtin or a wrapper of the same name, so those words run the function and not the builtin."""
    names = set()
    for i, token in enumerate(tokens):
        if token == 'function' and not isinstance(token, QuotedWord) and i + 1 < len(tokens) and not is_operator(tokens[i + 1]):
            names.add(tokens[i + 1])
        elif token == '()' and i > 0 and not is_operator(tokens[i - 1]):
            names.add(tokens[i - 1])
        elif token == '(' and i + 1 < len(tokens) and tokens[i + 1] == ')' and i > 0 and not is_operator(tokens[i - 1]):
            names.add(tokens[i - 1])
    return names


def compound_prefix_has_coproc(words):
    """Whether the compound-command prefix before a brace group includes `coproc` (`coproc {`, `time coproc {`, `! coproc {`): its body
    runs asynchronously, so what it assigns does not change the caller."""
    for word in words:
        if is_operator(word):
            continue
        if isinstance(word, QuotedWord):
            return False
        if word == '{':
            break
        if word == 'coproc':
            return True
        if word in SHELL_KEYWORDS or word == 'time' or word.startswith('-'):
            continue
        return False
    return False


def group_redirection_hazards(simple):
    """The simple commands inside a compound command whose own redirection (`{ ...; } 1>&9`, `if ...; fi 1>&9`, `while ...; done 1>&9`) may
    fail before it runs; a failure leaves no assignment of the compound command standing, including one in a nested compound command."""
    scopes = []   # (closing token, group id) of each open compound command
    closer_for = {'{': '}', 'if': 'fi', 'while': 'done', 'until': 'done', 'for': 'done', 'select': 'done', 'case': 'esac'}
    parents = {}
    redirected = set()
    simple_groups = [set() for _ in simple]
    next_gid = 0
    for k, words in enumerate(simple):
        at_command_start = True
        prefix_mode = None
        for wi, word in enumerate(words):
            if not is_operator(word):
                quoted = isinstance(word, QuotedWord)
                if not quoted and at_command_start and word in closer_for:
                    parent = scopes[-1][1] if scopes else None
                    gid = next_gid
                    next_gid += 1
                    parents[gid] = parent
                    scopes.append((closer_for[word], gid))
                    if word not in SHELL_KEYWORDS:
                        at_command_start = False
                    prefix_mode = None
                elif not quoted and at_command_start and scopes and scopes[-1][0] == word:
                    _, gid = scopes.pop()
                    if redirect_words(words[wi + 1:]):
                        redirected.add(gid)
                    at_command_start = False
                    prefix_mode = None
                elif quoted:
                    at_command_start = False
                    prefix_mode = None
                elif at_command_start:
                    if word in SHELL_KEYWORDS:
                        pass
                    elif word in ('time', 'coproc'):
                        prefix_mode = word
                    elif prefix_mode == 'time' and not isinstance(word, QuotedWord) and word.startswith('-'):
                        pass
                    elif (prefix_mode == 'coproc' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', word)
                          and wi + 1 < len(words) and not isinstance(words[wi + 1], QuotedWord) and words[wi + 1] in COMPOUND_COMMAND_STARTS):
                        prefix_mode = None
                    else:
                        at_command_start = False
                        prefix_mode = None
            simple_groups[k].update(gid for _, gid in scopes)
    def under_redirect(gid):
        while gid is not None:
            if gid in redirected:
                return True
            gid = parents.get(gid)
        return False
    return {k for k, gids in enumerate(simple_groups) if any(under_redirect(gid) for gid in gids)}


def wrapper_option_allowed(wrapper, word):
    """Whether an option word of a shell wrapper lets the wrapper execute its operand."""
    if word == '--':
        return True
    if wrapper == 'builtin':
        return False
    if wrapper == 'command':
        return re.fullmatch(r'-p+', word) is not None
    if wrapper == 'env':
        if word.startswith('--'):
            return word.split('=', 1)[0] in {'--ignore-environment', '--null', '--unset', '--chdir', '--directory', '--argv0', '--debug'}
        if len(word) <= 1:
            return False
        for k, c in enumerate(word[1:], 1):
            if c in 'i0S':
                continue
            if c in 'uCaP':
                return True   # the rest of this word is an attached operand (`-CDIR`, `-uNAME`)
            return False
        return True
    if wrapper == 'exec':
        return len(word) > 1 and all(c in 'cla' for c in word[1:])
    if wrapper == 'time':
        return word == '-p'
    return False


def wrapper_option_blocks_execution(words, end, external_wrapper_blocks=True):
    """Whether an option of a wrapper in words[:end] prints help, displays something, or is invalid instead of running the command; with
    external_wrapper_blocks, a wrapper env, exec or nohup runs its command as an external program, so no builtin of this shell runs either."""
    wrapper = None
    skip = False
    time_p = False
    for word in words[:end]:
        if skip:
            skip = False
            continue
        if is_operator(word):
            continue
        if word in SHELL_WRAPPERS and not isinstance(word, QuotedWord):
            if external_wrapper_blocks and word in {'env', 'exec', 'nohup'}:
                return True
            wrapper = word
            time_p = False
            continue
        if wrapper is None:
            continue
        if word == '--':
            wrapper = None
            continue
        if word == '-':
            if wrapper == 'env':
                continue
            return True
        if word.startswith('-'):
            if wrapper == 'time':
                if isinstance(word, QuotedWord) or word != '-p' or time_p:
                    return True
                time_p = True
            elif not wrapper_option_allowed(wrapper, word):
                return True
            if takes_operand(word):
                skip = True
            continue
        if wrapper == 'env' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', word, re.DOTALL):
            continue
        wrapper = None
    return False


def effective_builtin_index(words, functions=(), bash=True):
    """The index of the builtin that a simple command runs, through `builtin` and its options, or None. A function of the command that
    shadows the command word or `builtin` runs instead (`functions`), so it is no builtin. In a shell that is not Bash (`bash=False`, a
    nested `sh -c` command), `builtin` and the Bash-only builtins are no builtin."""
    index = command_word(words, functions)
    if index is None or index >= len(words):
        return None
    if wrapper_option_blocks_execution(words, index) or (words[index] in functions and not command_bypasses_functions(words, index)):
        return None
    while bash and words[index] in ('builtin', 'command'):
        wrapper = words[index]
        index += 1
        if index >= len(words):
            return None
        while index < len(words):
            word = words[index]
            if word == '--':
                index += 1
                if index >= len(words):
                    return None
                break
            if word == '-' or (word.startswith('-') and not wrapper_option_allowed(wrapper, word)):
                return None
            if word.startswith('-'):
                index += 1
                continue
            if is_operator(word):
                return None
            break
    if index >= len(words) or is_operator(words[index]):
        return None
    if not bash and words[index] in {'builtin', 'declare', 'typeset', 'local', 'mapfile', 'readarray', 'let', 'enable'}:
        return None
    return index


def assignment_builtin_index(words, functions=(), bash=True):
    """The index of the assignment builtin (export, declare, typeset, readonly, local) that a simple command runs, through `builtin` and wrapper words, or None."""
    index = effective_builtin_index(words, functions, bash)
    return index if index is not None and words[index] in ASSIGNMENT_BUILTINS else None


def runs_enable(words, assigned, functions=(), bash=True):
    """Whether a simple command runs Bash's enable builtin, which can disable a declaration builtin."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    return names_one_of(names, {'enable'})


def defines_alias(words, assigned, functions=(), bash=True):
    """Whether a simple command runs Bash's alias builtin with a NAME=value word or an operand the scan cannot resolve: what a later word of
    the command runs may then be changed by an alias (`alias builtin=:; builtin declare SCRIPT=x`, `A=builtin=:; alias "$A"`), which the scan
    does not model."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    if not names_one_of(names, {'alias'}):
        return False
    redirected = redirect_words(words)
    return any(i > index and i not in redirected and not is_operator(word) and not word.startswith('-')
               and ('=' in word or '$' in word or '`' in word) for i, word in enumerate(words))


def standalone_assignment_words(plain_words):
    """The NAME=value words of a standalone assignment command, after an optional `time [-p]` prefix, or [] if any word is not an assignment."""
    candidates = [w for w in plain_words if w not in SHELL_KEYWORDS]
    if candidates and candidates[0] == 'time' and not isinstance(candidates[0], QuotedWord):
        candidates = candidates[1:]
        if candidates and candidates[0] == '-p':
            candidates = candidates[1:]
    return candidates if candidates and all(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', w, re.DOTALL) for w in candidates) else []


def redirect_words(words):
    """The indices of the words that command_word skips as redirections: an operator with `<` or `>` (not a process substitution `<(`) with the file
    after it, and a descriptor (FdWord) glued in front of such an operator. A word after a wrapper that is one of them is no program name."""
    found = set()
    for i, word in enumerate(words):
        if i in found:
            continue
        if is_operator(word) and ('<' in word or '>' in word) and not word.endswith('('):
            found.update((i, i + 1))
        elif isinstance(word, FdWord) and i + 1 < len(words) and is_operator(words[i + 1]) and ('<' in words[i + 1] or '>' in words[i + 1]) and not words[i + 1].endswith('('):
            found.add(i)
    return found


def unknown_run(words):
    """Whether the program that a simple command runs is a word the scan cannot read: it holds a parameter, a backquote, braces, a glob pattern,
    or a `[` that is more than the test command (`$CMD`, `{cd,dir}`). It may be cd, source or a function of the shell."""
    run = command_word(words)
    return run is not None and (any(c in words[run] for c in '$`{*?') or ('[' in words[run] and words[run] not in ('[', '[[')))


NAME_SETTERS = frozenset({'read', 'mapfile', 'readarray', 'getopts', 'let'})   # builtins that set the variable they are given by name, from input, from the options of the command or from an arithmetic expression (`let A=1+1`)


def sets_by_name(words, run, assigned, functions=(), bash=True):
    """Whether the simple command runs a builtin that assigns to a variable it is given by name, so that what the variable holds afterwards is known only to
    the shell that ran it: `read`, `mapfile`, `readarray`, `getopts`, `let`, `printf -v NAME` and `declare`, `typeset`, `local` with the option `-n` (a name
    reference, through which another variable is assigned). `words[run]` is the word that the command runs, and each of its names counts (program_names): a word whose names cannot be computed is
    left to the scan of the program word. A function of the command that shadows the builtin (`functions`) runs instead."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    printf = names_one_of(names, {'printf'})
    options = []
    for word in words[index + 1:]:
        if word in ('-', '--'):
            break
        if word.startswith('-') or word.startswith('+'):
            options.append(word)
            continue
        if printf:
            try:
                variants = parameter_variants(word, assigned)
            except ScanIncomplete:
                return True
            if any(v.startswith('-v') for v in variants):
                return True
            if any(PARAMETER.search(v) or '`' in v or any(c in v for c in '{*?[') for v in variants):
                return True
            if all(v.startswith(('-', '+')) for v in variants):
                options.extend(variants)
                continue
        break
    return names_one_of(names, NAME_SETTERS) or (printf and any(o.startswith('-v') for o in options)) or (
        names_one_of(names, {'declare', 'typeset', 'local'}) and any(re.fullmatch(r'-[A-Za-z]*n[A-Za-z]*', o) for o in options))


DECLARATION_OPTIONS = {
    'declare': frozenset('aAfFgiIlnprtux'),
    'typeset': frozenset('aAfFgiIlnprtux'),
    'local': frozenset('aAfFgiIlnprtux'),
    'export': frozenset('fnp'),
    'readonly': frozenset('aAfp'),
}


def unsafe_declaration(words, assigned, functions=(), bash=True):
    """Whether a declaration builtin has an unmodeled option: a value transform (`-l`, `-u`, `-i`), a name reference (`-n`),
    an inherited attribute (`-I`), an invalid flag, or an option whose expansion is not known. A function that shadows the builtin (`functions`) is no declaration."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    builtin = next((name for name in DECLARATION_OPTIONS if names_one_of(names, {name})), None)
    if builtin is None:
        return False
    valid = DECLARATION_OPTIONS[builtin]
    transform = frozenset('luiIn') if builtin in ('declare', 'typeset', 'local') else frozenset()
    compound = frozenset('aA') if builtin in ('declare', 'typeset', 'local', 'readonly') else frozenset()
    operand_seen = False
    for word in words[index + 1:]:
        if not operand_seen and (word == '--' or word == '-'):
            operand_seen = True
            continue
        if not operand_seen and (word.startswith('-') or word.startswith('+')):
            flags = word[1:]
            if not flags or not flags.isascii() or not flags.isalpha() or PARAMETER.search(word):
                return True
            if any(c not in valid for c in flags):
                return True
            if word.startswith('-') and any(c in transform for c in flags):
                return True
            if any(c in compound for c in flags):
                return True
            continue
        operand_seen = True
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', word, re.DOTALL) and (PARAMETER.search(word) or any(c in word for c in '$`{}*?[')):
            return True
    return False


def display_declaration(words, assigned, functions=(), bash=True):
    """Whether a declaration builtin is in a display-only mode (-p, -f, -F), so its operands do not assign variables."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    if not names_one_of(names, {'declare', 'typeset', 'local', 'export', 'readonly'}):
        return False
    display_flags = 'fF' if names_one_of(names, {'export', 'readonly'}) else 'pfF'   # export/readonly -p still assign supplied values
    for word in words[index + 1:]:
        if word == '--' or word == '-':
            break
        if word.startswith('+'):
            if not re.fullmatch(r'\+[A-Za-z]+', word):
                return True
            if any(c in word[1:] for c in display_flags):
                return True
            continue
        if word.startswith('-'):
            if not re.fullmatch(r'-[A-Za-z]+', word):
                return True
            if any(c in word[1:] for c in display_flags):
                return True
            continue
        break
    return False


def readonly_declared_names(words, assigned, functions=(), bash=True):
    """The names that a readonly or declare -r simple command marks read-only, so later assignments cannot change them."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return set()
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return set()
    if not names_one_of(names, {'readonly', 'declare', 'typeset', 'local'}):
        return set()
    readonly_builtin = names_one_of(names, {'readonly'})
    has_r = False
    j = index + 1
    while j < len(words):
        word = words[j]
        if word == '--' or word == '-':
            j += 1
            break
        if word.startswith('-') or word.startswith('+'):
            if word.startswith('-') and 'r' in word[1:]:
                has_r = True
            j += 1
            continue
        break
    if not readonly_builtin and not has_r:
        return set()
    redirected = redirect_words(words)
    found = set()
    unresolved = False
    for pos in range(j, len(words)):
        word = words[pos]
        if pos in redirected or is_operator(word):
            continue
        if 'IFS' in assigned and '$' in word and not isinstance(word, QuotedWord):
            unresolved = True   # an unquoted expansion is field-split on the IFS the command gives, not only on blanks
        try:
            variants = word_pieces(word, assigned)
            values = parameter_variants(word, assigned)
        except ScanIncomplete:
            return None
        if any(PARAMETER.search(value) for value in values):
            unresolved = True
        for piece in variants:
            name, equals, _value = piece.partition('=')
            if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                found.add(name)
    if unresolved:
        return None   # an operand the scan cannot resolve may mark any name read-only
    return found


def local_declaration(words, assigned, functions=(), bash=True):
    """Whether a simple command runs `local`, whose assignment fails outside a function; its variables stay unsettled unless a
    function context is known."""
    index = effective_builtin_index(words, functions, bash)
    if index is None:
        return False
    try:
        names = program_names(words[index], assigned)
    except ScanIncomplete:
        return False
    return names_one_of(names, {'local'})


def has_unsettled(text, settled):
    """Whether the text holds a parameter that nothing gives a value to at its place (`settled`: the names that have one there), or a leading `~` (the
    HOME of the session): what it names is known only to the session."""
    scan = re.sub(r'^~[^/\\]*', '${HOME}', text)
    return any((m.group(1) or m.group(2) or m.group(5)) not in settled for m in PARAMETER.finditer(scan))


def is_directory(text, assigned):
    """Whether the text is an existing absolute directory in every way its parameters can be filled in (parameter_variants): a cd, pushd, -C,
    --directory or --chdir to anything else moves nothing that is known (it fails, or the command runs from another directory)."""
    return all(os.path.isabs(path) and os.path.isdir(path) for path in map(msys_drive, parameter_variants(text, assigned)))


def unsettled_entry(entry, here, settled):
    """Whether one entry of a PATH cannot be read here: a parameter that nothing gives a value to at its place, a leading `~`, a NUL character,
    a relative entry where no cd or -C named the directory, or a brace (a list the shell expands). The entry may then be a directory of the guard's
    file of the program's name, which only the session can see, so that file is named by the program's word (named_by_path). A command `command -p`
    looks the program up in the default path, which is known (system_search_dirs), and an entry that is an absolute path with no parameter is known.
    On Windows a Git Bash `/tmp` entry is unsettled too: the temporary directory of the hook session is not known here, and whether ntpath.isabs
    takes `/tmp/x` for an absolute path depends on the Python version."""
    return has_unsettled(entry, settled) or entry.startswith('~') or '\0' in entry or (not os.path.isabs(entry) and not here) or '{' in entry or '}' in entry or (os.name == 'nt' and re.match(r'/tmp(?:[/\\]|$)', entry, re.IGNORECASE) is not None)


def path_known(path_values, path_unknown, settled):
    """Whether the PATH that a command searches is known here: it has values, none of its entries is unknown (path_unknown), and every parameter
    in them has a value at this place (`settled`). Only then is every bare word after the program a name it may have, and the program a file the
    guard writes can shadow (session_dependent)."""
    return bool(path_values) and not path_unknown and not any((m.group(1) or m.group(2) or m.group(5)) not in settled for value in path_values for m in PARAMETER.finditer(value))


def msys_drive(text):
    """The text with a Git Bash drive read as the drive it names: the shell writes the drive C as /c/x (and /c alone), and Python reads /c/x on Windows
    as a root-relative path, so it becomes C:/x (C:/ for /c). The same for every path that a word of a command or an entry of a PATH names
    (word_files, session_dependent, the directories a command names, is_directory, path_entries, the PATH= words of a command). Any other text,
    and every text on the other systems, is unchanged."""
    if os.name != 'nt' or not text.startswith('/'):
        return text
    m = re.fullmatch(r'/([A-Za-z])(/.*)?', text)
    return f'{m.group(1).upper()}:{m.group(2) or "/"}' if m else text


def path_entries(text):
    """The entries of a PATH written in the text of a command or of settings.json (in the form settings_path gives it), split at ':' as the shell
    splits them on every system. On
    Windows the shell (Git Bash) writes a drive as /c/...: that entry is read as C:/... here, the form Python reads. Any other entry is kept
    as it is, and unreadable_entry refuses the ones that start with a slash."""
    return [msys_drive(d) for d in text.split(':')]


def path_word_entries(text):
    """The entries of the value of a `PATH=` word on Windows, split at each colon that separates two entries. A drive colon (`C:/dir`, as
    WINDOWS_DRIVE reads it, also after the `=` of a whole PATH= word) is no separator there and stays in its entry."""
    drives = {m.end() - 1 for m in re.finditer(r'(?:^|(?<=[:=]))(?:[\\/]{2}[?.][\\/])?[A-Za-z]:(?=[/\\$]|$)', text)}
    cuts = [i for i, c in enumerate(text) if c == ':' and i not in drives]
    return [text[start:end] for start, end in zip([0] + [i + 1 for i in cuts], cuts + [len(text)])]


def canon_name(name):
    """The name that a key of the env of settings.json has in the environment of the hook process: on Windows every spelling of PATH (`Path`, `path`) is PATH, since MSYS maps such a key of the environment block to PATH when a process starts; elsewhere the name is unchanged (on POSIX `Path` and `PATH` are two variables). A NAME=value word of a command is not canonized: the shell that runs the command keeps the name as written."""
    return 'PATH' if os.name == 'nt' and name.upper() == 'PATH' else name


def hook_env(env):
    """The `env` of settings.json as command_programs reads it: each name that is a shell name, with a list of its values. The PATH is settings_path of its
    value. Each spelling that canon_name takes for PATH joins that PATH, so a PATH written as Path on Windows is the PATH of the hook too."""
    found = {}
    for k, v in (env.items() if isinstance(env, dict) else []):
        if isinstance(k, str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', k) and isinstance(v, str):
            name = canon_name(k)
            found.setdefault(name, []).append(settings_path(v) if name == 'PATH' else v)
    return found


def environment_functions(env):
    """Names of the Bash functions that an environment carries (`BASH_FUNC_name%%=() { ... }`): a Bash hook shell imports them as
    functions, and a child Bash reads them from the inherited environment too."""
    found = set()
    for key, value in (env.items() if hasattr(env, 'items') else []):
        if isinstance(key, str) and isinstance(value, str):
            m = re.fullmatch(r'BASH_FUNC_(.+)%%', key)
            if m and value.startswith('()'):
                found.add(m.group(1))
    return found


def hook_scans(items, env):
    """Scan each command separately for each possible Windows PATH. An executable
    found in one spelling cannot terminate the search in another."""
    paths = env.get('PATH', [])
    alternatives = [dict(env, PATH=[v]) for v in dict.fromkeys(paths)] if len(paths) > 1 else [env]
    for item in items:
        for alternative in alternatives:
            yield item, alternative


def settings_path(text):
    """The PATH that settings.json gives, in the form path_entries reads. On Windows its entries are split at os.pathsep (';', the form the system
    writes), and each drive entry with a separator after the drive is written as /c/... as the shell writes it in the text of a command.
    An entry with a colon that is not such a drive entry (`C:bin`, the working directory of that drive, which only the session knows; or a
    colon in the middle of an entry) gets a backslash in front: path_entries would split it at the colon, and the backslash makes
    unreadable_entry refuse the first piece. Elsewhere it is unchanged."""
    if os.name != 'nt':
        return text
    entries = []
    for d in text.split(os.pathsep):
        m = re.fullmatch(r'([A-Za-z]):([\\/][^:]*)', d, re.DOTALL)
        if m:
            entries.append('/' + m.group(1).lower() + m.group(2).replace('\\', '/'))
        elif ':' in d:
            entries.append('\\' + d)
        else:
            entries.append(d)
    return ':'.join(entries)


def unreadable_entry(entry):
    """On Windows an entry that starts with a slash or a backslash (after path_entries) is no drive: `/usr/bin` names a directory of the MSYS
    tree, `\\x` one of the drive of the session, and `\\C` the working directory of drive C that settings_path marks for `C:bin` (the scan
    places neither). A PATH with such an entry is not known. Always False elsewhere."""
    return os.name == 'nt' and entry[:1] in ('/', '\\')


WINDOWS_DRIVE = re.compile(r'(?:^|(?<=:))(?:[\\/]{2}[?.][\\/])?[A-Za-z]:(?=[/\\$]|$)')   # a drive at the start of a piece or of a PATH entry (after a colon), with the extended-length and device prefixes; the colon of a drive is followed by a separator, a parameter or the end
DRIVE_RELATIVE = re.compile(r'(?:[\\/]{2}[?.][\\/])?([A-Za-z]):(?![\\/])(.+)', re.DOTALL)   # `C:audit`, `C:sub/audit`, `C:..\\audit`: a path relative to the working directory of that drive, which only the session has


STREAM_PARAMETER = re.compile(r'\$(?:\w+|\{[^{}]*\})')


def names_guard_file(text, written, named=()):
    """Whether the text in front of a colon may name a file the guard writes, or a directory that holds one (`written`: the keys of those files). On Windows
    such a colon is the start of an NTFS stream (`audit.py:stream`, `audit.py::$DATA`, `dir:stream`), and a write to the stream of a file is a write to
    that file (the default stream is `::$DATA`), not a PATH separator. The text is read as a path: with a drive it names a file or a directory by its
    start; without one (relative, rooted, or the part after a parameter that only the session gives) it names one by its end, as the parameter rule of
    session_dependent compares the rest of a word. A `..` or a part that is only a parameter may be any file: refused; text with no name before the colon names none."""
    parts = STREAM_PARAMETER.split(text)
    literal = parts[-1]
    anchored = len(parts) == 1
    if anchored:
        # Extended paths can name literal trailing dots and spaces. Check the
        # exact file before also considering the ordinary Win32 spelling.
        if re.match(r'^[\\/]{2}[?.][\\/]', literal) and any(same_file(literal, out) for out in written):
            return True
        literal = re.sub(r'^[\\/]{2}[?.][\\/]UNC[\\/]', '//', literal, flags=re.IGNORECASE)
        # Only drive letters stand alone; Volume{GUID} needs its namespace for same_file.
        literal = re.sub(r'^[\\/]{2}[?.][\\/](?=[A-Za-z]:)', '', literal)
    drive = re.match(r'[A-Za-z]:', literal) if anchored else None
    if drive:
        literal = literal[2:]
    names = [n for n in re.split(r'[\\/]+', literal) if n not in ('', '.')]
    if '..' in names:
        return True
    names = [n.rstrip('. ') for n in names]   # Windows drops trailing dots and blanks of a name: `audit.py.:s` is `audit.py:s`
    if drive:
        base = path_key(drive.group(0) + os.sep + os.sep.join(names))   # (as the files of the guard are keyed: links and short names resolved)
        return any(out.startswith(base.rstrip(os.sep) + os.sep) or same_file(base, out) for out in written)
    wanted = name_key(os.sep.join(names))
    if not wanted:
        return not anchored   # nothing in front of the colon (`:`, the null command, `::`): no file; a parameter alone in front of it may be any
    # A differently named hard link cannot be detected by suffix alone.
    if anchored:
        # A single leading separator inherits the hook's drive, not necessarily
        # ours. Check each output's volume: hard links cannot cross volumes.
        if re.match(r'^[\\/](?![\\/])', literal):
            if any(same_file(os.path.join(os.path.splitdrive(out)[0], literal), out) for out in written):
                return True
        for directory in (('',) if literal.startswith(('//', '\\\\')) else ('', *named)):
            base = os.path.join(directory, literal)
            if any(same_file(base, out) for out in written):
                return True
    needle = (os.sep if anchored or literal[:1] in ('/', '\\') else '') + wanted
    return any(out.endswith(needle) or needle + os.sep in out for out in written)


def stream_colon(text, written, named=()):
    """Whether a colon of the word `text` that is no drive colon follows a part that may name a file the guard writes (names_guard_file): on Windows that
    colon starts a stream of the file, and a command that writes to it may overwrite the file. A colon right after a parameter and in front of a separator,
    a parameter or the end is read as the drive colon that the parameter gives, as session_dependent reads it. With no known cd, a relative first part
    before a colon is refused whatever it is (the hook may run in another directory, so the part may name a file of the guard there): on Windows
    `node x.js --at 12:30` is therefore not read to its end."""
    drives = {m.end() - 1 for m in WINDOWS_DRIVE.finditer(text)}
    # Parameter operators and drive prefixes in their words are not streams.
    # Keep checking every other colon, including ones after the expansion.
    syntax = {m.start(1) for m in re.finditer(r'\$\{\w+(:)[-=+?]', text)}
    drives.update(m.start(1) for m in re.finditer(r'\$\{\w+:?[-=+?][A-Za-z](:)(?=[\\/])', text))
    start = 0
    for i, c in enumerate(text):
        if c != ':' or i in drives or i in syntax:
            continue
        head = text[start:i]
        first = start == 0
        start = i + 1
        if re.fullmatch(r'[A-Za-z]', head) and not any(out.endswith(os.sep + name_key(head)) for out in written):
            continue   # a drive with a name that follows it (`C:audit`): a name relative to the working directory of that drive, which session_dependent reads below
        if STREAM_PARAMETER.search(head) and not STREAM_PARAMETER.split(head)[-1] and re.match(r'[\\/$]|$', text[i + 1:]):
            continue
        # A session-dependent base may be a hard link with a different name.
        # No suffix comparison can rule it out without the parameter value.
        if STREAM_PARAMETER.search(head):
            return True
        # The hook can inherit a different cwd. A relative base there may
        # alias an output even when no matching link exists in our cwd.
        if first and not named and head and not head.startswith(('/', '\\')) and not re.match(r'[A-Za-z]:', head) and not text.startswith(('/', '\\'), i + 1):
            return True
        # Like word_files, keep the native spelling when MSYS conversion is excluded.
        converted = msys_drive(head)
        if names_guard_file(head, written, named) or (converted != head and names_guard_file(converted, written, named)):
            return True
    return False


def session_dependent(piece, runs, program, directories, named, moved, shell_known, settled, path_values, path_unknown, search, operand, unsettled=False, path_word=False):
    """Whether the piece may be a file the guard writes that only the process of the session that runs the hook can find: the guard has
    neither its working directory nor its PATH. A path that is relative (`./prog`, `sub/prog`) where the command does not move its working
    directory (`moved`: no `-C`, `--directory` or `--chdir` option in front of the word that its own simple command runs (an option of a wrapper, `env -C DIR prog`;
    after that word it is an argument of the program) and no simple command that runs `cd` or `pushd` before it in its chain of
    commands, none of them with a target that only the session knows (`cd "$DIR"`) or one that is relative (`cd child`: it is run from a directory that is not known either), so the shell runs it from the directory of the session, whatever directories the words of the command name as arguments; a cd in a
    subshell, a pipe, the background or before `||` moves nothing after it) and that ends the path of a file the guard writes; a word without a
    directory part that stands in a simple command that runs something (`runs`: any bare word, as a wrapper such as `timeout 5 audit` or `sudo audit` runs the operand that follows its own, and which operands a wrapper takes is not read here; an operator is no word) and that is the name of a file the guard writes: the shell looks it up on the PATH of
    the session, which the guard does not know, so a file that the guard finds on its own PATH does not tell which one runs; only a PATH that a
    `PATH=` word of the simple command itself, an assignment that stands alone or the settings give (`path_values`) is the PATH of the hook, and then
    the word is a candidate in each directory of that PATH (`search`, in the order the shell searches them): a file the guard writes there that does not exist yet is refused where that directory comes before the program of that name, and an existing one is a collision (`directories`); a PATH that is not known here makes the word refused (`path_unknown`: a relative entry where nothing moved, a `~` entry, `command -p`, a `PATH=` word that `env -i` clears, and a parameter that nothing gives a value to, as `PATH=$DIR:$PATH` with `DIR` only in the session). A program word of a command with no PATH of its own is looked up in the PATH of this process (`search` is that PATH then, variant B): a file of the guard that a directory of it holds, existing or not, is refused as one before the program, and none is leaves the command unread as before. A parameter that nothing here gives a value (the command and the settings assign none; what the guard has in its own environment is a
    candidate, not the value of the hook, whose session may have none or another one, `HOME` and `~` too) is the session's too, and so is one that only a
    scoped assignment gives (`settled`: the names that settings.json or an assignment of its own, `A=x; cmd`, `export A=x` or `${A:=x}`, give for the whole command; `A=x cmd` and
    `env A=x cmd` give A to `cmd` alone, and `unset A` takes it away): it is refused when what follows it in the word is empty or ends the path of a file the
    guard writes (`"$AUDIT"`, `$DIR/audit`); a word with something else after it is read as before. A piece that holds blanks is a quoted command
    (read as one), one that still holds a `$` has a parameter that is not decided here. On Windows a colon that is no drive colon in a piece that is not the value of a `PATH=` word (`path_word`)
    follows a part that may be a file of the guard or a directory that holds one: it starts an NTFS stream of that file and not a PATH separator (stream_colon), so the piece is refused. With no known cd, any relative part before such a colon counts too, since the hook may run elsewhere (the cost: a word such as `12:30` makes the command unread on Windows)."""
    path = msys_drive(os.path.expanduser(os.path.expandvars(piece)))   # (a Git Bash drive is the drive it names: msys_drive, as in word_files)
    # Git Bash mounts the session's temporary directory at /tmp. The guard's TEMP need not be the hook's, so the directory is not known here, and the path
    # match whole components against both the file and its ancestors: a PATH entry or cd can name a directory containing an absent output.
    # The entries of a PATH= word are checked one by one: `PATH=/tmp/hooks:/usr/bin audit` names the directory of its first entry too.
    entries = (path_word_entries(path) if path_word else [path]) if os.name == 'nt' else []
    for entry in entries:
        if not re.match(r'^/tmp(?:[/\\]|$)', entry, re.IGNORECASE):
            continue
        tail = [n for n in re.split(r'[\\/]+', entry[4:]) if n not in ('', '.')]
        suffix = name_key(os.sep.join(n.rstrip('. ') for n in tail))
        part = os.sep + suffix + os.sep
        if not tail or '..' in tail or re.search(r'[*?\[$]', suffix) or any(part in name_key(path_key(out)) + os.sep for _label, out in written_files()):
            raise ScanIncomplete('command uses a Git Bash /tmp path whose Windows directory only the hook session knows', cwd=named)
    if os.name == 'nt' and path.startswith('/') and not re.match(r'^/tmp(?:[/\\]|$)', path, re.IGNORECASE):
        raise ScanIncomplete('command uses an absolute MSYS-root path whose Windows directory only the hook session knows', cwd=named)
    if not path or len(path) > MAX_PATH_CHARS or '\0' in path:
        return False
    # An operand can look like an assignment, option or quoted command. Check its
    # complete stream base before leaving the individual parts to word_pieces.
    split_word = path[0] == '-' or bool(re.match(r'[^/\\$]*=', path)) or any(c.isspace() for c in path)
    check_stream = os.name == 'nt' and not path_word and ':' in piece
    if split_word and not check_stream:
        return False
    key = name_key
    written = [key(path_key(out)) for _label, out in written_files()]
    scan = re.sub(r'^~[^/\\]*', '${HOME}', piece)   # (a leading ~ is the HOME of the session)
    if check_stream and stream_colon(scan, written, named if moved else ()):
        return True   # a colon after a part that may be a file of the guard is the start of an NTFS stream of it, not a separator (`C:/dir/audit.py:$STREAM`, `audit.py:stream`, `dir/audit.py::$DATA`)
    if split_word:
        return False
    unknown = lambda m: (m.group(1) or m.group(2) or m.group(5)) not in settled and not ((m.group(1) or m.group(2) or m.group(5)) == 'PATH' and path_values)   # a parameter that nothing gives a value to at this place, whatever operator follows it (`${A:-word}` is the value of A when the session has one; `$PATH` has a value when a PATH is given: the one before it is the guard's candidate)
    for m in PARAMETER.finditer(scan):
        name = m.group(1) or m.group(2) or m.group(5)
        if unknown(m):
            prefix = scan[:m.start()]
            rest = os.path.expandvars(scan[m.end():])
            if os.name == 'nt':
                if re.search(r'\$(?:\w+|\{[^{}]*\}):', prefix):
                    return True   # a colon right after a parameter that is in front of this one (`$DRV:$X/audit`): the colon may be the drive colon that DRV gives, and what follows it is not decided here
                if rest.startswith(':'):
                    tail = rest[1:]
                    if not tail or re.search(r'[$\\\'"*?\[\]{}]|\.\.|(?:^|:)[A-Za-z]:', tail):
                        return True   # a colon right after a parameter is the drive colon that the parameter gives or a separator: what follows it is compared below only when it is a plain path (no quote, backslash, parameter, pattern, `..` or drive colon, which the scan cannot read the way the shell does)
                    rest = tail   # a plain path after the colon names the file either way (`$X:/dir/audit`, a drive `C:/dir/audit`), so it is compared as on the other systems: `$X:/usr/bin` names no file of the guard and is no refusal here (a PATH with such an entry is unknown instead, see path_unknown)
                if re.search(r'(?:^|:)[A-Za-z]:[^/\\$]', prefix):
                    return True   # a colon after a letter that is no drive (`a:b$X`) cannot be told from a separator on Windows either: refused, as the rule for an undecidable colon
                prefix = WINDOWS_DRIVE.sub('', prefix)   # a drive at the start of the piece or of a PATH entry is no separator, whatever follows it (`C:$X/audit`); a colon that is left after it still is one, the shell splits a PATH there
            if ':' in prefix and not any(':' in os.path.splitdrive(out)[1] for out in written):   # a literal separator before the parameter (`/dir:$X`, the value of a PATH word; the shell splits a PATH at ':' on every system): a file of the guard has none (and on Windows no colon here follows a part that names a file of the guard, or the piece is a PATH value: stream_colon refused the others above), so this piece is no file of the guard whatever the parameter gives, and the program word after it is read on its own (`PATH=/dir:$X audit`, `PATH=/dir:$X` with the parameter last)
                continue
            if not rest or any(out.endswith(key(rest)) for out in written):
                return True
            if any(c in rest for c in '*?['):   # a pattern after the parameter (`$DIR/audit?`): the file of the guard ends with a name that the pattern matches
                if any(fnmatch.fnmatchcase(out, '*' + key(shell_pattern(rest))) for out in written):
                    return True
    if '$' in path:
        return False
    if os.name == 'nt':
        drive_relative = DRIVE_RELATIVE.fullmatch(path)
        if drive_relative:
            parts = [p for p in re.split(r'[\\/]+', drive_relative.group(2)) if p not in ('', '.')]
            while parts and parts[0] == '..':
                parts.pop(0)
            if parts:
                name = parts[-1] if '..' in parts else os.sep.join(parts)   # a `..` after a name: only the name is compared, as for a relative path (a link may lead elsewhere)
                if any(out.endswith(os.sep + key(name)) for out in written):
                    return True
    if os.sep in path or (os.altsep and os.altsep in path):
        if program and any(c in path for c in '*?['):   # a program path that is a pattern (`/tmp/hooks/audit?`): the shell runs the first file it matches, and a file of the guard that does not exist yet and matches it may sort first (the scan reads only the files that exist)
            # The pattern is split after its last separator before its first glob character: the directory part is resolved as the link-free
            # path the guard writes (macOS /tmp is /private/tmp), and the rest is a pattern that a file of the guard matches on that path or on
            # its lexical form. The shell's escapes are read on the text first (shell_pattern); the case rules of the platform (normcase, which
            # turns a separator into a backslash on Windows) come after that, so a backslash is no escape of the path there.
            cut = min(path.index(c) for c in '*?[' if c in path)
            split = max(path.rfind(s, 0, cut) for s in (os.sep, os.altsep) if s)
            head_text, tail = (path[:split], path[split + 1:]) if split >= 0 else ('', path)
            tail_pattern = shell_pattern(tail)
            if os.path.isabs(path):
                heads = [os.path.expanduser(head_text) or os.sep]
            elif named and shell_known:
                heads = [os.path.join(d, os.path.expanduser(head_text)) for d in named]   # a relative pattern is expanded by the shell in its own directory, so only a cd before the command that is known names it (a -C moves the program, not the expansion): the directories that the command names, one for each
            else:
                heads = []   # a relative pattern after a cd that is not known: the file's name, or the text it ends with
            patterns = [key(os.path.join(path_key(h), tail_pattern)) for h in heads]
            lexical = [key(os.path.normpath(os.path.join(h, tail_pattern))) for h in heads]
            name = key(os.path.basename(tail_pattern))
            matched = []
            for _label, out in written_files():
                if not out or (heads and os.path.lexists(out)):   # (an existing file in a known directory is a file that word_files finds; where no directory is known the shell expands to existing files too, and the name it gives is looked up on the PATH)
                    continue
                if heads:
                    hits = any(fnmatch.fnmatchcase(key(path_key(out)), p) or fnmatch.fnmatchcase(key(os.path.normpath(out)), l) for p, l in zip(patterns, lexical))
                else:
                    hits = fnmatch.fnmatchcase(key(os.path.basename(out)), name)
                if hits:
                    matched.append(out)
            if matched:
                raise UnknownProgram('command runs a program path that is a pattern, and a file of the guard that does not exist yet may be the file that the pattern matches first', [], matched)
        if os.path.isabs(path) or (named and moved):
            return False
        segments = path.split(os.sep)
        lead = next((i for i, s in enumerate(segments) if s != '..'), len(segments))
        if '..' in segments[lead:] and os.path.basename(path) and any(out.endswith(os.sep + key(os.path.basename(path))) for out in written):
            return True   # a `..` after a name: the system goes up from the directory that a link leads to, which a lexical cut of the text does not follow (`link/../audit`)
        parts = os.path.normpath(path).split(os.sep)
        while parts and parts[0] == '..':
            parts.pop(0)
        return bool(parts) and parts != ['.'] and any(out.endswith(os.sep + key(os.sep.join(parts))) for out in written)
    pattern = program and any(c in path for c in '*?[')   # a program that is a pattern runs the file of any name that the pattern matches
    if not (runs and any(os.path.basename(out) == key(path) or (pattern and fnmatch.fnmatchcase(os.path.basename(out), shell_pattern(key(path)))) for out in written)):
        return False

    def guard_file_in(directory):
        """The file of the guard that the program `path` (a pattern: each file it matches) is in `directory`, as the guard writes it, or None. The
        file need not exist yet: a file of that name that exists there is word_files' business (a collision)."""
        if pattern:
            return next((out for _label, out in written_files() if os.path.dirname(path_key(out)) == path_key(directory) and fnmatch.fnmatchcase(os.path.basename(path_key(out)), shell_pattern(key(path)))), None)
        candidate = os.path.join(directory, path)
        return candidate if key(path_key(candidate)) in written else None

    def cwd_glob():
        """A bare glob (`audit?`) is expanded by the shell in the working directory of the hook before the program is looked up on the PATH, so a
        file of the guard that does not exist yet and matches it in that directory may sort first and become the name that runs. That directory is
        known only where a cd before the command moved the shell to a directory it names (`shell_known`, with the absolute directories of `named`);
        a -C or --chdir moves the program, not the expansion, so it names nothing here. Anywhere else it is the session's, so a matching file of the
        guard in any directory may be there (refused, as a name the command may give). Where that directory is not known, a file of the guard that
        matches it is refused whether it exists or not: the shell expands the glob to the existing files too, and the name it gives is looked up on the PATH."""
        if not pattern:
            return
        known = {path_key(d) for d in named if os.path.isabs(d)} if shell_known else set()
        hits = [out for _label, out in written_files() if (not known or (not os.path.lexists(out) and os.path.dirname(path_key(out)) in known))
                and fnmatch.fnmatchcase(os.path.basename(path_key(out)), shell_pattern(key(path)))]
        if hits:
            raise UnknownProgram('command runs a bare glob that the shell expands in the working directory of the hook first, and a file of the guard that matches it may be there and sort first', [], hits)

    def shadowed(directories, existing_ends):
        """Raise ShadowedGuardFile for the first of `directories` where a file of the guard is the program. With `existing_ends`, a file of the
        program's name that exists in a directory is the program that runs: the search ends there, and nothing is shadowed (False)."""
        for directory in directories:
            try:
                if existing_ends and not pattern and os.path.lexists(os.path.join(directory, path)):
                    return False
                hit = guard_file_in(directory)
            except (OSError, ValueError):   # a NUL character in a directory that the settings or the command give: nothing is known of it
                return True
            if hit:
                raise ShadowedGuardFile(hit, search)
        return False

    if not path_values and program and not path_unknown:   # variant B: a command without a PATH of its own is run with the PATH of this process, which the guard takes for the session's (a stated assumption, see the README): a file of the guard in one of its directories is refused, as one before the program; none is, and the command stays unread as before
        shadowed(search, False)
        cwd_glob()
        return True
    if not path_values or path_unknown or any((m.group(1) or m.group(2) or m.group(5)) not in settled for value in path_values for m in PARAMETER.finditer(value)):
        if program and path_values:   # the name of the program is known and only its PATH is not (`PATH=$X:/opt/hooks audit`, a brace or `~` in an entry): a file of the guard of that name that does not exist yet in a known directory before the program is refused as with a known PATH; an entry that the scan does not know (`$X`, set only by the session) may be the directory of a file of that name too, so that file is refused as a name the command may give (named_by_path); the other files of the guard are not refused for it, and the command is not read to its end
            shadowed(search, True)
            cwd_glob()
            raise UnknownProgram('command runs a program from a PATH that is not known here, and a file of the guard of its name may be the program in one of its directories', search, named_by_path(piece) if unsettled else [], name=bare_name(piece))   # only an entry the session may fill in can be the directory of that file (`command -p` and an absolute entry are known)
        cwd_glob()
        return not (moved and not program)   # a bare operand in a directory the command knows (`cd DIR; python3 'time'`) is a file of that directory, which word_files reads for a collision; elsewhere the working directory of the session is not known
    def operand_rule():
        return not any(key(path_key(c)) in written for c in word_files(path, directories, named))

    if not program:   # an operand: a file of the working directory of the session or of a directory that the command names, or a program that a wrapper runs
        return operand_rule()
    if operand:   # a bare word after the program on a known PATH is a name the program may have: a file of the guard in front of that name is refused (shadowed); with none there, the word is an operand again, and the operand rule decides (the session may run it from its working directory)
        if shadowed(search, True):
            return True
        cwd_glob()
        return operand_rule()

    # the directories that the command searches for the program, in order: a file the guard writes there that does not exist yet is refused where it comes before the program of that name (the first file of that name that exists is the program: word_files finds it, and a collision is reported)
    if shadowed(search, True):
        return True
    cwd_glob()
    return False


def word_files(word, directories, named=()):
    """The files a word of a command can be: a word with a directory part is that path as written (with ~ and variables of this process
    expanded); a word without one is the file of that name in each of `directories` (the working directory first, then the PATH) where there is one.
    A word with `*`, `?` or `[` is also every file that the shell would expand it to (glob, at most MAX_COMMAND_PROGRAMS + 1 results: more is
    ScanIncomplete in the caller), as the word with a directory part or in each of `directories`. A word with a relative directory part (`./prog`,
    `sub/prog`) is also that path in each of `named`, the directories that the command names (the shell may run it from there)."""
    native = os.path.expanduser(os.path.expandvars(word))
    word = msys_drive(native)
    if not word or len(word) > MAX_PATH_CHARS or '\0' in word:
        return []
    pattern = any(c in word for c in '*?[')
    cap = MAX_COMMAND_PROGRAMS + 1
    if os.sep in word or (os.altsep and os.altsep in word):
        # The hook may exclude this argument from MSYS conversion (MSYS2_ARG_CONV_EXCL).
        found = [word] if native == word else [word, native]
        written = {path_key(path) for _label, path in written_files()}
        for candidate in found.copy():
            # A single leading slash inherits the working drive even on Python
            # versions where Windows isabs('/c/...') returns True.
            if os.name == 'nt' and not os.path.splitdrive(candidate)[0] and candidate[:1] in ('/', '\\'):
                found.extend(os.path.join(d, candidate) for d in named)
            elif not os.path.isabs(candidate):
                # Relative joins against named directories are speculative:
                # keep those that exist, match a guard output, or are a
                # pattern with an existing match. Missing unrelated joins
                # otherwise push a command past MAX_COMMAND_PROGRAMS and
                # discard definite absolute programs already found.
                for directory in named:
                    joined = os.path.join(directory, candidate)
                    if joined in found or path_key(joined) in written:
                        found.append(joined)
                    elif pattern:
                        if next(glob.iglob(joined), None) is not None:
                            found.append(joined)
                    elif os.path.lexists(joined):
                        found.append(joined)
        if pattern:
            for path in found.copy():
                found += list(itertools.islice(glob.iglob(path), cap))
        return found
    found = []
    for directory in directories:
        try:
            path = os.path.join(directory, word)
            if os.path.lexists(path):
                found.append(path)
            if pattern:
                found += list(itertools.islice(glob.iglob(path), cap))
        except (OSError, ValueError):
            pass
    return found


def is_operator(token):
    """Whether shlex returned the token as a shell operator: it is made of operator characters only. It splits a command into simple commands
    and names no program, but it is still a candidate for a file (`python3 ';'` runs the script `;`): a quoted word that merely starts with one
    (`';audit'`, `'>out'`) is a word, and a file name."""
    return not isinstance(token, QuotedWord) and bool(token) and all(c in PUNCTUATION for c in token)


def unquoted_mask(text):
    """For each character of text, whether the shell reads it as an unquoted, unescaped character (outside single and double quotes and not
    after a backslash). Used to tell an operator token (`;`) from a quoted or escaped word that shlex returns as the same text (`';'`)."""
    mask = [False] * len(text)
    quote, i = None, 0
    while i < len(text):
        c = text[i]
        if quote is None:
            if c == '\\':
                i += 2
                continue
            if c in ('\'', '"'):
                quote = c
                i += 1
                continue
            mask[i] = True
            i += 1
        elif quote == "'":
            if c == "'":
                quote = None
            i += 1
        else:
            if c == '\\':
                i += 2
                continue
            if c == '"':
                quote = None
            i += 1
    return mask


def is_unquoted_token(text, token, end, mask=None):
    """Whether the token that the lexer returned from text is exactly one whole raw word, not a word with any quoted or escaped part
    (`python3 ';'`, `''}`, `'time'`, `\\time`): the raw word ending before `end` (shlex's position, which may include one lookahead
    character) is the token, with every character unquoted and unescaped, and a word boundary before and after it."""
    if not token:
        return False
    if mask is None:
        mask = unquoted_mask(text)
    if all(c in PUNCTUATION for c in token):
        for end0 in (end, end - 1):
            start = end0 - len(token)
            if start >= 0 and text[start:end0] == token and all(mask[start:end0]):
                return True
        return False
    for end0 in (end, end - 1):
        if end0 < len(token) or text[end0 - len(token):end0] != token:
            continue
        if end0 < len(text) and not (mask[end0] and (text[end0] in ' \t\n' or text[end0] in PUNCTUATION)):
            continue
        start = end0 - len(token)
        while start > 0 and not (mask[start - 1] and (text[start - 1] in ' \t\n' or text[start - 1] in PUNCTUATION)):
            start -= 1
        if text[start:end0] == token and all(mask[start:end0]):
            return True
    return False


SUBSTITUTION_STARTS = ('$(', '$[', '$?', '$$', '$!', '$#', '$*', '$@', '$-')   # a command substitution, an arithmetic expansion, and the special parameters without braces (the status of the last command, the PID of the shell, the PID of the last job, the number of arguments, the arguments, the options)


EXTGLOB_STARTS = ('?(', '*(', '+(', '@(', '!(')   # the operators of an extended glob pattern, which Bash reads where `extglob` is on (`bash -O extglob`, `shopt -s extglob` on an earlier line, `BASHOPTS` in the environment)


APPEND_ASSIGNMENT = re.compile(r'[A-Za-z_][A-Za-z0-9_]*\+=')   # a word `NAME+=value`: it adds to the value that NAME has, which the scan does not combine


GLOB_MODES = ('nocaseglob', 'dotglob', 'globstar')   # shell options (`bash -O NAME`, `shopt -s NAME`, `BASHOPTS`) that change which files a pattern matches: the scan does not model them


def has_substitution(command):
    """Whether the text has a command substitution `$(...)`, an arithmetic expansion `$((...))` or `$[...]`, a backtick, a special parameter
    without braces (`$?`, `$$`, `$!`, `$#`, `$*`, `$@`, `$-`) that a shell would expand, or an operator of an extended glob pattern (`@(`, `?(`,
    `*(`, `+(`, `!(`): outside single quotes (also those of `$'...'`, where a backslash escapes) and not after a backslash (the substitutions also
    inside double quotes, a pattern only outside quotes). The result of a program, the value of a special parameter of the shell of the session
    and the files that an extended pattern matches cannot be known or modelled, so the file that they name is not found by reading the words. The
    name of an option that changes what a pattern matches (GLOB_MODES) anywhere in the text does the same, and so does an append assignment
    `NAME+=value` at the start of a word outside quotes."""
    if any(mode in command for mode in GLOB_MODES):
        return True
    quote, i = None, 0
    while i < len(command):
        c = command[i]
        if quote:
            if c == '\\' and quote == "$'":
                i += 1
            elif c == quote[-1]:
                quote = None
            elif quote == '"' and c == '\\':
                i += 1
            elif quote == '"' and (c == '`' or command.startswith(SUBSTITUTION_STARTS, i)):
                return True
        elif c == '\\':
            i += 1
        elif c == "'":
            quote = "'"
        elif c == '"':
            quote = '"'
        elif command.startswith("$'", i):
            quote = "$'"
            i += 1
        elif c == '`' or command.startswith(SUBSTITUTION_STARTS, i) or command.startswith(EXTGLOB_STARTS, i) or ((i == 0 or command[i - 1] in ' \t\n;&|(') and APPEND_ASSIGNMENT.match(command, i)):
            return True
        i += 1
    return False


ANSI_C_SINGLE = {'a': '\a', 'b': '\b', 'e': '\x1b', 'E': '\x1b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v', '\\': '\\', "'": "'", '"': '"', '?': '?'}


ANSI_C_NUMBER = re.compile(r'\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))')


GETTEXT_QUOTE = re.compile(r'(?<!\\)\$"')   # a Bash gettext quote `$"` that a backslash does not escape


class LocaleQuote(ScanIncomplete):
    def __init__(self, reason, decoded):
        super().__init__(reason)
        self.decoded = decoded


def decode_ansi_c(command, locale_raises=True):
    """The command with each Bash quote `$'...'` replaced by its text, decoded as Bash does and quoted as plain text (`$'/dir/a\\x75dit'` is
    `/dir/audit`; a number is quoted too, `$'\\x32'` is `'2'`, a word and no descriptor), and the `$` of `$"..."` dropped (the same word in the C
    locale; refused on Windows), outside single and double quotes and not after a backslash. The escapes are `\\a \\b \\e \\E \\f \\n \\r \\t \\v`, a backslash, `'`, `"`, `?`, `\\nnn` (octal, up to three digits), `\\xHH`, `\\uHHHH` and `\\UHHHHHHHH`;
    any other sequence stays with its backslash, and a decoded NUL ends the text, as in Bash. `\\cX` (a control character) is not decoded: ScanIncomplete.
    A quote that is not closed stays as written."""
    if "$'" not in command and '$"' not in command:
        return command
    locale_reason = None
    out, quote, i = [], None, 0
    while i < len(command):
        c = command[i]
        if quote:
            out.append(c)
            if c == '\\' and quote == '"' and i + 1 < len(command):
                i += 1
                out.append(command[i])
            elif c == quote:
                quote = None
        elif c == '\\' and i + 1 < len(command):
            out.append(command[i:i + 2])
            i += 1
        elif c in '\'"':
            quote = c
            out.append(c)
        elif command.startswith('$"', i):
            locale_reason = 'command has a locale-dependent Bash gettext quote'
            quote = '"'
            out.append('"')
            i += 1
        elif command.startswith("$'", i):
            raw, k, ended = bytearray(), i + 2, False
            while k < len(command):
                d = command[k]
                if d == "'":
                    ended = True
                    break
                m = ANSI_C_NUMBER.match(command, k) if d == '\\' else None
                if m:
                    if m.group(1) or m.group(2):
                        raw.append(int(m.group(1) or m.group(2), 16 if m.group(1) else 8) & 0xFF)
                    else:
                        point = int(m.group(3) or m.group(4), 16)
                        # Git Bash may leave an unrepresentable escape literal in the hook's locale.
                        if os.name == 'nt' and point > 127:
                            locale_reason = 'command has a locale-dependent Unicode escape in a Bash quote'
                        try:
                            raw += chr(point).encode('utf-8')
                        except (ValueError, OverflowError):
                            raw += m.group(0).encode('utf-8')
                    k = m.end()
                elif d == '\\' and k + 1 < len(command):
                    e = command[k + 1]
                    if e == 'c':
                        raise ScanIncomplete('command has a control sequence in a Bash quote, whose result the scan does not know')
                    raw += (ANSI_C_SINGLE[e] if e in ANSI_C_SINGLE else d + e).encode('utf-8')
                    k += 2
                else:
                    raw += d.encode('utf-8')
                    k += 1
            if not ended:
                out.append(command[i:])
                break
            value = raw.split(b'\0')[0].decode('utf-8', 'surrogateescape')
            quoted = shlex.quote(value)
            out.append(f"'{value}'" if re.fullmatch(r'[0-9]+', value) else (quoted if quoted != value else f"'{value}'"))   # always keep a quoted word: `$'time'` is no keyword and `$'2'` no descriptor of a redirection
            i = k
        else:
            out.append(c)
        i += 1
    decoded = ''.join(out)
    if locale_reason and os.name == 'nt' and locale_raises:
        raise LocaleQuote(locale_reason, decoded)
    return decoded


def join_continuations(command):
    """The command without its line continuations: a backslash and the newline after it (not an escaped backslash) are removed, as the shell does
    before it reads anything else, so before the comments, the quotes and the substitutions are looked at."""
    return re.sub(r'(?<!\\)((?:\\\\)*)\\\n', r'\1', command)


CD_TEXT = re.compile(r'(?:[A-Za-z0-9_./=:,+@%~;\t \n-]|&&)*')   # the text that a cd is read as it stands: words of these characters, blanks, new lines, `;` and `&&`; a quote, an escape, `$`, `#`, a brace, a parenthesis, a redirection, a lone `&` or `|`, `*`, `?`, `[`, `]`, `!`, a carriage return or any other character ends it


def shell_lexer(text):
    """The lexer of the words of a command: shlex, with a blank that is a space or a tab, each run of PUNCTUATION characters an operator, and no comment."""
    lex = shlex.shlex(text, posix=True, punctuation_chars=PUNCTUATION)
    lex.whitespace, lex.whitespace_split, lex.commenters = ' \t', True, ''
    return lex


def is_descriptor(text, token, end):
    """Whether the token that the lexer returned from `text` is the descriptor of the redirection after it. `end` is the position in `text` after
    the last character that the lexer read for the token: the blank or the operator that ends it (shlex pushes an operator back, but it was read).
    The digits must be the raw text right before that operator, with a blank, an operator character or the start of the text in front of them: a
    quote or an escape in the digits (`'2'>out`, `\\2>out`) and a blank between the digits and the operator (`2 > out`) make them a word."""
    if not re.fullmatch(r'[0-9]+', token) or end < 1 or text[end - 1] not in ('<', '>'):
        return False
    begin = end - 1 - len(token)
    return begin >= 0 and text[begin:end - 1] == token and (begin == 0 or text[begin - 1] in ' \t' + PUNCTUATION)


def is_unquoted_assignment_prefix(text, token, end, mask=None):
    """Whether an assignment-looking word has its name and `=` unquoted (`A=x`, `A="x y"` but not `'A=x'`, `'A'=x` or `A\\=x`): a quoted
    name or `=` is an ordinary command word in Bash, not an assignment."""
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', token, re.DOTALL):
        return False
    if mask is None:
        mask = unquoted_mask(text)
    if is_unquoted_token(text, token, end, mask):
        return True
    for end0 in (end, end - 1):
        if end0 <= 0 or end0 > len(text):
            continue
        start = end0
        while start > 0:
            ch = text[start - 1]
            if mask[start - 1] and (ch in ' \t\n' or ch in PUNCTUATION):
                break
            start -= 1
        if start == end0:
            continue
        raw = text[start:end0]
        equals = raw.find('=')
        if equals >= 0 and all(mask[start:start + equals + 1]):
            return True
    return False


def command_tokens(command, quoted=False, locale_raises=True):
    """The words and the operators of a command as the shell splits them (shlex), None for a command with a NUL character or one that cannot be
    parsed. Raises ScanIncomplete past MAX_COMMAND_CHARS or MAX_COMMAND_WORDS: a prefix would pass for the whole command."""
    if not isinstance(command, str) or '\0' in command:
        return None
    if len(command) > MAX_COMMAND_CHARS:
        raise ScanIncomplete('command too long to scan')
    command = join_continuations(command)
    tokens = None
    decoded = decode_ansi_c(command, locale_raises)
    for text in dict.fromkeys([decoded, command]):   # the command with its `$'...'` decoded first, then as written: a shell that has no such quote (dash) reads `$` and the text
        # A nested command can run under another shell, e.g. dash -c.
        if os.name == 'nt' and not quoted and text == command and decoded != command and tokens is not None:
            break   # on Windows the shell is Bash (Git Bash), which reads `$'...'` as a quote: the text as written would read the `$` in front of a drive letter (`$'C:/x'` gives `$C:/x`) as the parameter `$C`, and refuse a path that the decoded text names; only the decoded text is read there
        if not quoted:   # the text of a quoted word is not told apart from data (`echo "a #b file"`), so no comment is removed from it
            text = ENTRY.strip_comments(text)
        try:
            lex = shell_lexer(text)
            mask = unquoted_mask(text)
            found = []
            for token in lex:
                end = lex.instream.tell()   # (tell() is the end of the token: the lexer reads nothing past the character that ends it)
                if is_descriptor(text, token, end):   # (in the decoded text too: a number that a quote gives is quoted there, so it is no descriptor)
                    token = FdWord(token)
                elif (token in ('{', '}') or (token and all(c in PUNCTUATION for c in token))) and not is_unquoted_token(text, token, end, mask):
                    token = QuotedWord(token)   # a quoted or escaped word of operator or brace characters is a word, no delimiter of a scope or a pipe
                elif token in RESERVED_SYNTAX_WORDS and not is_unquoted_token(text, token, end, mask):
                    token = QuotedWord(token)   # a quoted or escaped reserved word is a command word, no keyword (`'time'` does not time a pipeline)
                elif re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', token, re.DOTALL) and not is_unquoted_assignment_prefix(text, token, end, mask):
                    token = QuotedWord(token)   # `'DUMMY=x'` runs a command of that name, not an assignment
                elif token.startswith('-') and not is_unquoted_token(text, token, end, mask):
                    token = QuotedWord(token)   # a quoted or escaped option word is the command operand of the reserved `time` (`time "-p"`)
                found.append(token)
                if len(found) > MAX_COMMAND_WORDS:
                    raise ScanIncomplete('command has too many words to scan')
        except ScanIncomplete:
            raise
        except Exception:
            if tokens is None:
                return None   # (the command that cannot be read when it is decoded is not read at all)
            continue
        if tokens is None:
            tokens = found
        else:
            tokens = tokens + [t for t in found if t not in tokens]
    return tokens


def cd_text_words(command):
    """How many words and operators that command_tokens gives the command lie in its raw text before the first character that CD_TEXT does not
    match: a cd whose operand is among them stands in text that the shell reads as it is. The last one does not count when a character that
    CD_TEXT does not match follows it directly (`cd D'x'`, `;(`): that character may go on with it."""
    text = command[:CD_TEXT.match(command).end()]
    found = list(shell_lexer(text))
    if len(text) < len(command) and not text.endswith((' ', '\t')):
        found = found[:-1]
    return len(found)


PARAMETER = re.compile(r'\$(?:(\w+)|\{(\w+)(?:(:?[-=+?]|%%?|##?)([^{}]*))?\}|\{#(\w+)\})')   # $NAME, ${NAME}, ${NAME:-word} (also -, =, :=, +, :+, ?, :?, % and %%, # and ##), ${#NAME}


def own_value(name, value):
    """The value assigned to NAME with the references to NAME itself (`PATH=dir:$PATH`) replaced by the value that the guard has, else by the
    default word, else by nothing: they name the value before the assignment, so they are no cycle."""
    return PARAMETER.sub(lambda m: (os.environ.get(name) or m.group(4) or '') if (m.group(1) or m.group(2)) == name else m.group(0), value)


def shell_pattern(pattern):
    """The pattern of a shell with its escapes put in the form fnmatch reads: a backslash and the character after it are that character as
    text (`*`, `?` and `[` as a class of their own, `[*]`), a backslash at the end stays a backslash."""
    return re.sub(r'\\([*?\[])|\\(.)', lambda m: '[' + m.group(1) + ']' if m.group(1) else m.group(2), pattern, flags=re.DOTALL)


def trimmed_values(values, operator, pattern):
    """Each value, and each cut of it that the pattern of `${NAME%pattern}`, `%%`, `#` or `##` can remove (from the end for `%`, from the start for
    `#`; the shortest and the longest are not told apart, a shell pattern is matched as fnmatch matches it, with its backslash escapes read first)."""
    found, pattern = [], shell_pattern(pattern)
    for value in values:
        found.append(value)
        for i in range(len(value) + 1):
            if operator[0] == '%' and fnmatch.fnmatchcase(value[i:], pattern):
                found.append(value[:i])
            if operator[0] == '#' and fnmatch.fnmatchcase(value[:i], pattern):
                found.append(value[i:])
    return list(dict.fromkeys(found))


BRACED = re.compile(r'\$\{[^{}]*\}')   # an innermost `${...}`


def unmodeled_expansion(text):
    """Whether the text holds a `${...}` that is none of the forms of PARAMETER once the ones inside it are taken out: a replacement
    (`${A/x/y}`, `${A//x/y}`), a change of case (`${A^}`, `${A,}`), a transformation (`${A@Q}`), an indirection (`${!A}`), a slice
    (`${A:1:2}`) or an array (`${A[0]}`). The shell makes a word of those that the scan cannot tell."""
    while True:
        m = BRACED.search(text)
        if not m:
            return False
        if not PARAMETER.fullmatch(m.group(0)):
            return True
        text = text[:m.start()] + 'x' + text[m.end():]


def parameter_variants(piece, assigned):
    """The piece filled in every way its parameters can be: `$NAME` and `${NAME}` with each value that the command assigns to NAME and the
    one that the guard has (a name that has none stays as written); `${NAME:-word}`, `-`, `:=` and `=` with those values and with the word;
    `${NAME:+word}` and `+` with the word and with nothing; `${#NAME}` with the length of each of those values; `${NAME%pattern}` and the other trimming forms with the cuts that each filled-in pattern makes. Which way the shell takes is not decided. A word that holds a parameter is filled
    in innermost first, pass after pass until a pass changes nothing (a name with no value and no word stays as written, so that is where it
    ends). A chain of parameters ends within the `$` of the word plus the names that the command assigns; a pass beyond that is a cycle
    (`A=$B B=$A`) or an expansion that does not end. More than MAX_COMMAND_PROGRAMS variants, a text longer than MAX_COMMAND_CHARS or no
    end of the passes is ScanIncomplete. A `${...}` of another form (see unmodeled_expansion) is ScanIncomplete too: the shell makes a word of it that
    is not known here."""
    if unmodeled_expansion(piece):
        raise ScanIncomplete('command has a parameter expansion that the scan does not read like a shell (a replacement, a change of case, an indirection, a slice or an array)')
    variants = [piece]
    for _ in range(piece.count('$') + len(assigned) + 2):
        grown = []
        for text in variants:
            matches = list(PARAMETER.finditer(text))
            options = []
            for m in matches:
                name, operator, word = m.group(1) or m.group(2) or m.group(5), m.group(3), m.group(4)
                values = assigned.get(name, []) + ([os.environ[name]] if name in os.environ else [])
                if m.group(5):   # ${#NAME}: the length of each value that NAME can have (a name without a value stays as written)
                    options.append(list(dict.fromkeys(str(len(v)) for v in values)) or [m.group(0)])
                elif operator in ('+', ':+'):
                    options.append([word, ''])
                elif operator in ('%', '%%', '#', '##'):
                    if "'" in word or '"' in word:   # the shell takes these as quotes and removes them (`"${A%'.py'}"`), the pattern here has them as characters: what it cuts is not known
                        raise ScanIncomplete('command has a quote in the pattern of a trimming expression, which the scan does not read like a shell')
                    patterns = parameter_variants(word, assigned) if '$' in word else [word]   # the pattern is filled in as any word is, then cuts
                    if any(PARAMETER.search(pattern) for pattern in patterns):   # a parameter that nothing gave a value to (the session has it): what the shell cuts is not known, and the outer expansion would hide it
                        raise ScanIncomplete('pattern of a trimming expression has a parameter that nothing gives a value to, so what it cuts is not known')
                    cuts = [cut for pattern in patterns for cut in trimmed_values(values, operator, pattern)]
                    options.append(list(dict.fromkeys(cuts)) or [m.group(0)])
                else:   # ${NAME?word} gives the value or ends the command: nothing is left to run, so the text stays as written
                    options.append((values + [word] if operator in ('-', ':-', '=', ':=') else values) or [m.group(0)])
            for choice in itertools.islice(itertools.product(*options), MAX_COMMAND_PROGRAMS + 1):
                parts, last = [], 0
                for m, value in zip(matches, choice):
                    parts += [text[last:m.start()], value]
                    last = m.end()
                grown.append(''.join(parts) + text[last:])
        grown = list(dict.fromkeys(grown))
        if len(grown) > MAX_COMMAND_PROGRAMS or any(len(text) > MAX_COMMAND_CHARS for text in grown):
            raise ScanIncomplete('command has too many ways to fill in its variables to scan')
        if grown == variants:
            return variants
        variants = grown
    raise ScanIncomplete('variables of the command refer to each other in a cycle or nest too deeply to scan')


BRACES = re.compile(r'(?<!\$)\{([^{}]*)\}')   # an innermost brace expression that no $ opens
BRACE_NUMBERS = re.compile(r'(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?')
BRACE_LETTERS = re.compile(r'([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?')


def brace_alternatives(body):
    """What Bash makes of the inside of a brace expression: the items of `a,b` (an empty item is an item) or the numbers or letters of a range
    `1..3`, `01..10`, `a..e`, `1..10..2`; None for anything else (`{}`, `{a}`: Bash leaves those as they are). A range of more than
    MAX_COMMAND_PROGRAMS items is ScanIncomplete."""
    if ',' in body:
        return body.split(',')
    for pattern, letters in ((BRACE_NUMBERS, False), (BRACE_LETTERS, True)):
        m = pattern.fullmatch(body)
        if m:
            first, last = (ord(m.group(1)), ord(m.group(2))) if letters else (int(m.group(1)), int(m.group(2)))
            step = abs(int(m.group(3) or 1)) or 1
            if abs(last - first) // step + 1 > MAX_COMMAND_PROGRAMS:
                raise ScanIncomplete('command has a brace range that is too long to scan')
            numbers = range(first, last + 1 if last >= first else last - 1, step if last >= first else -step)
            if letters:
                return [chr(n) for n in numbers]
            digits = [m.group(1).lstrip('-'), m.group(2).lstrip('-')]
            width = max(len(d) for d in digits) if any(len(d) > 1 and d[0] == '0' for d in digits) else 0
            return [('-' if n < 0 else '') + str(abs(n)).zfill(width) for n in numbers]
    return None


def brace_variants(piece):
    """The piece with its brace expressions expanded as Bash does (`{a,b}`, `{1..3}`, nested ones innermost first, pass after pass until a
    pass changes nothing), which happens before every other expansion; the guard does not tell whether a shell does it (zsh, sh, dash, and Bash
    in quotes do not), so the piece itself stays a candidate. More than MAX_COMMAND_PROGRAMS variants or a text longer than MAX_COMMAND_CHARS is
    ScanIncomplete."""
    variants = [piece]
    for _ in range(piece.count('{') + 1):
        grown = []
        for text in variants:
            matches = [(m, brace_alternatives(m.group(1))) for m in BRACES.finditer(text)]
            options = [alternatives if alternatives is not None else [m.group(0)] for m, alternatives in matches]
            if math.prod(len(alternatives) for alternatives in options) > MAX_COMMAND_PROGRAMS:   # counted before anything is cut: a cut product drops variants without a word (`{audit,x}{,}x13`: its first variants are all `audit`, and `x` is lost)
                raise ScanIncomplete('command has too many brace expansions to scan')
            for choice in itertools.product(*options):
                parts, last = [], 0
                for (m, _alternatives), value in zip(matches, choice):
                    parts += [text[last:m.start()], value]
                    last = m.end()
                grown.append(''.join(parts) + text[last:])
        grown = list(dict.fromkeys(grown))
        if len(grown) > MAX_COMMAND_PROGRAMS or any(len(text) > MAX_COMMAND_CHARS for text in grown):
            raise ScanIncomplete('command has too many brace expansions to scan')
        if grown == variants:
            break
        variants = grown
    return variants


def literal_pieces(word):
    """File candidates available even when expansion cannot finish."""
    pieces = [word]
    if '=' in word:
        pieces.append(word.partition('=')[2])   # --log=FILE, NAME=FILE
    if word[:1] == '-' and word[1:2] not in ('-', '') and len(word) > 2:
        pieces.append(word[2:])   # -SFILE, -oFILE: the value of a short option glued to it
    return pieces


def word_pieces(word, assigned):
    """The word, and the parts of it that can be a file name too, each also filled in with the values of its parameters (parameter_variants), a
    filled-in value also split at its blanks, and each of them also with its brace expressions expanded (brace_variants).
    `assigned`: {name: [values]} that the command assigns (NAME=value words, in any order, none expanded by another)."""
    pieces = literal_pieces(word)
    if '$' in word:
        for piece in pieces[:]:
            for variant in parameter_variants(piece, assigned):
                pieces.append(variant)
                if variant != piece:
                    pieces += variant.split()   # a value with blanks that the shell splits into words (an unquoted $NAME): each word of it is a piece too, whether or not the expansion was quoted
    for piece in pieces[:]:
        if '{' in piece:
            pieces += brace_variants(piece)   # braces before parameters in Bash, after them here: both orders give the same pieces
    return list(dict.fromkeys(pieces))


def program_names(word, assigned):
    """The names that a word can have as the program of its simple command: the word, each value that its parameters can have (parameter_variants)
    and the first word of such a value (an unquoted expansion splits it at its blanks, so that word is the program), and the brace expansion of
    each of them (brace_variants). Each name is kept as it stands as well: whether a shell expands the braces is not decided here (zsh, sh and
    Bash in quotes do not). A name with `*`, `?` or `[` stays a pattern (session_dependent matches it). ScanIncomplete when a name cannot be
    computed (the program word then becomes an UnknownProgram where it is read)."""
    names = [word]
    if '$' in word:
        for value in parameter_variants(word, assigned):
            names += [value, *value.split()[:1]]
    return list(dict.fromkeys(name for text in names for name in [text, *brace_variants(text)]))


def names_one_of(names, words):
    """Whether one of the names is one of `words`, or a pattern that a shell expands to one of them (`re?d` is the builtin read where a file
    named `read` matches it, so a pattern counts for every word it matches)."""
    return any(name in words or (any(c in name for c in '*?[') and any(fnmatch.fnmatchcase(w, shell_pattern(name)) for w in words))
               for name in names)


def entry_in(directory, entry):
    """The spellings of a relative PATH entry under a directory that the command names: the entry joined to it and normalised (`./` and `//` cut,
    the same file for the system), and, where the joined path holds a `..`, also as written. The system goes up from the directory that a link leads
    to, not from the name of the link, so a `..` cut lexically may name another directory (`cd LINK; PATH=../bin prog`, where LINK leads to
    real/sub: the program is real/bin/prog)."""
    joined = os.path.join(directory, entry)
    return [os.path.normpath(joined)] + ([joined] if '..' in joined.split(os.sep) else [])


def command_programs(command, exclude=None, depth=0, inherited=(), values=None, moved=False, defined=False, locale_raises=True, bash=True, exported_functions=(), startup_unmodeled=False):
    """The files that a shell command of a hook that is not ours may run or read, the same for every command and without knowing what any
    word means (nothing is run, nothing is expanded by a shell): every word of the command, each word that is a quoted command (it holds a
    blank: the words of an argument of -c or -S, two levels deep), the part of a word after its first `=` and the part after a short option that is glued to its value (`-SFILE`). A word with a directory part
    stands for that path, a word without one for the file of that name in the working directory of the guard and in each directory of the
    PATH of the guard, and in each directory of the PATH that holds for its simple command (a `PATH=dir` word of it, a standalone assignment or export before it: raw_dirs) (no assignment is expanded or ordered; the same words `NAME=value` of the whole command are also the values of `$NAME` and `${NAME}` in any word, and `${NAME:-word}` is both: see parameter_variants). A word without a directory part, and a relative one with a directory part (`./prog`), is also looked for in each existing directory that any word of the whole command names (`cd DIR; prog`, `env -C DIR prog`: the shell may run it from there; no command is recognised, only the words `cd`, `pushd`, `-C`, `--directory` and `--chdir`, which tell that a relative path is run from there and not from the directory of the session), also in a quoted command inside it (`env -C DIR sh -c 'prog x'`). The rule is deliberately wide:
    a word that is no program at all (an argument, an option value) is a file the guard then does not write, and no program is missed by
    not being recognised. A command with a NUL character or one that the shell cannot parse runs nothing and gives none. A command that a limit cuts
    short (more than MAX_COMMAND_CHARS characters, MAX_COMMAND_WORDS words or MAX_COMMAND_PROGRAMS files, or quoted commands nested deeper than
    two levels) raises ScanIncomplete: a prefix would pass for the whole command. A word longer than MAX_PATH_CHARS names no file and is skipped. `exclude`: a list of words that are not
    candidates, each once (the words of the entry that this guard generates, see registered_runtime_files)."""
    exclude = [] if exclude is None else exclude
    command = join_continuations(command) if depth == 0 and isinstance(command, str) else command   # (the text of a quoted word has had its continuations removed with the command around it)
    if has_substitution(command if depth > 0 else ENTRY.strip_comments(command)):   # at depth 0 a comment is no command (as in command_tokens); a quoted command is read as it is
        raise ScanIncomplete('command has a command substitution, a special parameter of the shell, an extended glob pattern, the name of a shell option that changes what a glob pattern matches or an append assignment (NAME+=value), whose result cannot be known')
    tokens = command_tokens(command, depth > 0, locale_raises)
    if tokens is None:
        if re.search(r'(?<!<)<<(?!<)', command) and '\0' not in command:
            raise ScanIncomplete('command has a here-document whose text the shell reads and the scan cannot (a quote that is not closed in it)')   # (the text of a here-document may hold a quote that the shell takes as text)
        return []   # a command with a NUL character (no process can be started with one in its arguments) or one the shell cannot parse runs nothing
    simple, words = [], []
    for token in tokens:
        if is_operator(token):   # (an empty string is a word: '')
            if '<' not in token and '>' not in token:   # the file of a redirection is a word like any other
                simple.append(words)
                words = []
        words.append(token)   # an operator is a candidate too: shlex does not tell a quoted `;` (a script operand, `python3 ';'`) from the operator, so no word is left out
    simple.append(words)
    starts, at = [], 0   # the index in tokens of the first word of each simple command
    for words in simple:
        starts.append(at)
        at += len(words)
    clean = cd_text_words(command)   # the words and operators that stand in the text before the first character that CD_TEXT does not match: a cd whose operand is among them is read as it stands
    found = []
    assigned = {n: [own_value(n, x) for x in v] for n, v in (values or {}).items()}   # the NAME=value words of the whole command (and of the command it is quoted in)
    exported_vars = set(assigned)   # the names that a child process receives in its environment (the settings, the command it is quoted in, export and declare -x, and a prefix assignment before a child shell; a plain assignment or declare does not export)
    unexported_declared = set()   # the names that a declaration builtin has set without -x (a value a child shell does not get)
    if depth == 0 and os.environ.get('BASH_ENV'):   # BASH_ENV inherited through the process environment is a startup candidate of every child Bash too
        inherited_bash_env = own_value('BASH_ENV', os.environ['BASH_ENV'])
        if inherited_bash_env not in assigned.setdefault('BASH_ENV', []):
            assigned['BASH_ENV'].append(inherited_bash_env)
        exported_vars.add('BASH_ENV')
    given_path = [os.path.expanduser(os.path.expandvars(d)) for v in assigned.get('PATH', []) for variant in parameter_variants(v, assigned) for d in path_entries(variant)]   # the PATH that settings.json gives the hook processes: the guard does not have it, the shell of the hook looks a bare word up there
    if any(mode in v for v in assigned.get('BASHOPTS', []) for mode in GLOB_MODES):   # the `env` of settings.json (and a BASHOPTS= word) gives the shell an option that changes what a pattern matches, whatever the text of the command says
        raise ScanIncomplete('BASHOPTS gives a shell option that changes what a glob pattern matches, which the scan does not model')
    settled = set(assigned)   # the names that have a value at the place that is looked at (settled_at below): the settings and the command it is quoted in, then what an assignment that stands alone (`A=x; cmd`) or after export, declare, typeset, readonly or local, and ${NAME:=word}, give from there on; an assignment in front of a command (`A=x cmd`, `env A=x cmd`) is that command's alone, but it stays a candidate for every word
    for words in simple:
        for word in words:
            name, equals, value = word.partition('=')
            if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                if own_value(name, value) not in assigned.setdefault(name, []):
                    assigned[name].append(own_value(name, value))
    for words in simple:
        for word in words:
            for m in PARAMETER.finditer(word):
                if m.group(3) in (':=', '='):   # ${NAME:=word} and ${NAME=word} assign NAME for the words that follow: the word is a value of NAME in the whole command, as an assignment is
                    if own_value(m.group(2), m.group(4)) not in assigned.setdefault(m.group(2), []):
                        assigned[m.group(2)].append(own_value(m.group(2), m.group(4)))
    heredoc = any(not isinstance(token, QuotedWord) and re.search(r'(?<!<)<<(?!<)', token) for token in tokens)   # a here-document: its text is read here as words, but the shell does not run it as the commands it looks like (a cd in it is no move, a PATH= in it is no PATH, and no assignment or declaration in it settles a name)
    heredoc_at = next((ti for ti, token in enumerate(tokens) if not isinstance(token, QuotedWord) and re.search(r'(?<!<)<<(?!<)', token)), None)   # nothing from the here-document's line on settles a name: the text of the document and what follows it are kept unknown (a conservative refusal, as the document's text is no command that runs)
    functions = defined_function_names(tokens[:heredoc_at] if heredoc_at is not None else tokens) | set(exported_functions)   # names that a function definition before the here-document, or an exported function of the caller, gives: they shadow a builtin or a wrapper of the same name
    exported_here = set(exported_functions)
    for words in simple:
        index = effective_builtin_index(words, functions, bash)
        if index is None:
            continue
        try:
            builtin_names = program_names(words[index], assigned)
        except ScanIncomplete:
            continue
        if names_one_of(builtin_names, {'export'}):
            needs = {'f'}
        elif names_one_of(builtin_names, {'declare', 'typeset'}):
            needs = {'f', 'x'}
        else:
            continue
        flags = {c for w in words[index + 1:] if (w.startswith('-') or w.startswith('+')) and w != '--' and not is_operator(w) for c in w[1:]}
        if not needs <= flags:
            continue
        redirected = redirect_words(words)
        for pos in range(index + 1, len(words)):
            w = words[pos]
            if pos in redirected or is_operator(w) or w == '--' or w.startswith('-') or w.startswith('+'):
                continue
            try:
                variants = parameter_variants(w, assigned)
            except ScanIncomplete:
                variants = [w]
            for variant in variants:
                if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', variant):
                    exported_here.add(variant)
    for words in simple:   # after the assignments of the whole command: the names that a builtin is given by name are the names it may have (a brace, a parameter or a pattern in the word included)
        run = command_word(words, functions)
        if run is not None and sets_by_name(words, run, assigned, functions, bash):
            raise ScanIncomplete('command runs a builtin that assigns to a variable it is given by name (printf -v, read, mapfile, readarray, getopts, let, declare -n), so what the variable holds cannot be known without running it')
        if unsafe_declaration(words, assigned, functions, bash):
            raise ScanIncomplete('command runs a declaration builtin with an unmodeled option (a value transform, name reference, or invalid flag), so what the variable holds cannot be known without running it')
    function_token_indices = set()
    body_closers = []
    pending_function = False
    at_command_start = True
    prefix_mode = None
    compound_closers = {'if': 'fi', 'while': 'done', 'until': 'done', 'for': 'done', 'select': 'done', 'case': 'esac', '((': '))', '(': ')', '[[': ']]'}
    for ti, token in enumerate(tokens):
        if heredoc_at is not None and ti >= heredoc_at:
            break
        quoted = isinstance(token, QuotedWord)
        if not body_closers:
            if not quoted:
                is_definition_marker = token in ('()', 'function') or (token == '(' and ti + 1 < len(tokens) and tokens[ti + 1] == ')')
                if is_definition_marker:
                    pending_function = True
                elif pending_function:
                    closer = '}' if token == '{' else compound_closers.get(token)
                    if closer is not None:
                        pending_function = False
                        body_closers.append(closer)
                        function_token_indices.add(ti)
                        at_command_start = True
                        prefix_mode = None
            continue
        function_token_indices.add(ti)
        if not quoted:
            if token in ('}', 'fi', 'done', 'esac') and at_command_start and body_closers[-1] == token:
                body_closers.pop()
                at_command_start = False
                prefix_mode = None
                continue
            if body_closers and all(c in PUNCTUATION for c in token) and ')' in token and body_closers[-1] in (')', '))'):
                if body_closers[-1] == '))' and '))' in token:
                    body_closers.pop()
                else:
                    closes = token.count(')')
                    while closes and body_closers and body_closers[-1] == ')':
                        body_closers.pop()
                        closes -= 1
            elif token == ']]' and body_closers[-1] == ']]':
                body_closers.pop()
                at_command_start = False
                prefix_mode = None
                continue
            if at_command_start:
                nested = '}' if token == '{' else compound_closers.get(token)
                if nested is not None:
                    body_closers.append(nested)
                    prefix_mode = None
                    continue
        if is_operator(token):
            if '<' not in token and '>' not in token:
                at_command_start = True
                prefix_mode = None
        elif quoted:
            at_command_start = False
            prefix_mode = None
        elif at_command_start:
            if token in SHELL_KEYWORDS:
                pass
            elif token in ('time', 'coproc'):
                prefix_mode = token
            elif prefix_mode == 'time' and not isinstance(token, QuotedWord) and token.startswith('-'):
                pass
            elif (prefix_mode == 'coproc' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', token)
                  and ti + 1 < len(tokens) and not isinstance(tokens[ti + 1], QuotedWord) and tokens[ti + 1] in COMPOUND_COMMAND_STARTS):
                prefix_mode = None
            else:
                at_command_start = False
                prefix_mode = None
    subshell_events = {}
    arith_parens = 0
    case_stack = []   # state of each open case: `word` before `in`, `pattern` expecting a pattern `)`, `body` in the commands
    at_command_start = True
    prefix_mode = None
    for ti, token in enumerate(tokens):
        if heredoc_at is not None and ti >= heredoc_at:
            break
        if not is_operator(token):
            quoted = isinstance(token, QuotedWord)
            if not quoted:
                if token == 'case' and at_command_start:
                    case_stack.append('word')
            if not quoted and token == 'case' and at_command_start:
                pass
            elif case_stack and case_stack[-1] == 'word':
                case_stack[-1] = 'subject'   # the subject word (quoted or unquoted) is not the `esac` terminator
            elif not quoted and token == 'in' and case_stack and case_stack[-1] == 'subject':
                case_stack[-1] = 'pattern'
            elif not quoted and token == 'esac' and case_stack and case_stack[-1] in ('subject', 'pattern'):
                case_stack.pop()
            if quoted:
                at_command_start = False
                prefix_mode = None
            elif at_command_start:
                if token in SHELL_KEYWORDS:
                    pass
                elif token in ('time', 'coproc'):
                    prefix_mode = token
                elif prefix_mode == 'time' and not isinstance(token, QuotedWord) and token.startswith('-'):
                    pass
                elif (prefix_mode == 'coproc' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', token)
                      and ti + 1 < len(tokens) and not isinstance(tokens[ti + 1], QuotedWord) and tokens[ti + 1] in COMPOUND_COMMAND_STARTS):
                    prefix_mode = None
                else:
                    at_command_start = False
                    prefix_mode = None
            continue
        if case_stack and case_stack[-1] == 'body' and (';;' in token or ';&' in token):
            case_stack[-1] = 'pattern'
        events = []
        j = 0
        while j < len(token):
            ch = token[j]
            if ch == '(':
                if arith_parens:
                    arith_parens += 1
                    j += 1
                elif j + 1 < len(token) and token[j + 1] == '(':
                    arith_parens += 2
                    j += 2
                else:
                    if not (case_stack and case_stack[-1] == 'pattern'):
                        events.append('open')   # a subshell or a process substitution `<(` / `>(`: the commands in it run in a shell of their own, so what they settle is gone at its `)`
                    j += 1
            elif ch == ')':
                if arith_parens:
                    arith_parens -= 1
                elif case_stack and case_stack[-1] == 'pattern':
                    case_stack[-1] = 'body'   # a case pattern terminator, not a subshell close
                else:
                    events.append('close')
                j += 1
            else:
                j += 1
        if events:
            subshell_events[ti] = events
        if '<' not in token and '>' not in token:
            at_command_start = True
            prefix_mode = None
    settled_at = []   # for each simple command, for each word and once more after the last: the names that have a value for the whole command at that place, in the order of the words (the settings, an assignment that stands alone or after export, declare, typeset, readonly or local, and ${NAME:=word} count from the word after theirs on, but only in a simple command that stands first or after `;` or a new line, that no pipe or `&` follows and that no `then`, `else`, `elif`, `do` or `case` has come before in the command, `unset NAME` takes the name away from the next command on): `"$A"; A=/x` runs the A of the session, `A=/x; "$A"` does not, and neither does `false && A=/x; "$A"` or `if false; then A=/x; fi; "$A"`. The operators around the simple command and those five words are read, no other word of control flow and no reachability: from the first of them on nothing settles a name (the branch or the body may not run, and the command does not tell where it ends), so an assignment after the `fi` or `done` that closes it counts as not made too
    unexported_at = []   # the names declared without export at each simple command
    branch = False   # set at the first `then`, `else`, `elif`, `do` or `case` that starts a simple command, and for the rest of the command: it does not tell where the branch ends
    groups = []   # for each `{` group that is not closed yet: the names that have a value before it (a group that a pipe or `&` follows runs in a subshell, so what it sets is gone after it)
    group_conditional = []   # whether each open `{` group is conditional: it stands after a pipe, `&&` or `||`, in a branch, or inside another conditional group, so no command inside it may settle a name
    subshell_groups = []
    subshell_exports = []
    subshell_unexported = []
    group_exports = []
    group_unexported = []
    readonly_names = set()
    settle_bash = bash and depth > 0   # the top-level hook command runs through POSIX sh: Bash-only builtins do not settle there until a child explicitly runs Bash
    startup_effects = settle_bash and (startup_unmodeled or any(assigned.get('BASH_ENV', [])))
    builtins_disabled = startup_effects
    alias_seen = False
    unmodeled_effects = startup_effects
    compound_scopes = []
    group_redirection_simple = group_redirection_hazards(simple)
    for k, words in enumerate(simple):
        if (heredoc_at is not None and starts[k] + len(words) > heredoc_at) or alias_seen:   # a here-document or an alias definition or what follows either: no command of it settles a name
            settled_at.append([frozenset(settled) for _ in range(len(words) + 1)])
            unexported_at.append(set(unexported_declared))
            continue
        run = command_word(words, functions)
        effective_run = effective_builtin_index(words, functions, settle_bash)
        assignment_builtin = effective_run if effective_run is not None and words[effective_run] in ASSIGNMENT_BUILTINS else None
        prefix_names = set()
        if run is not None:
            for prefix_word in words[:run]:
                name, equals, _ = prefix_word.partition('=')
                if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                    prefix_names.add(name)   # a temporary assignment in front of a declaration command is restored after it
        in_function = any(ti in function_token_indices for ti in range(starts[k], starts[k] + len(words)))
        has_redirection = bool(redirect_words(words))
        display_only = in_function or display_declaration(words, assigned, functions, bash) or local_declaration(words, assigned, functions, bash) or (assignment_builtin is not None and (has_redirection or builtins_disabled))
        branch_first = next((w for w in words if not is_operator(w)), None)
        branch = branch or (not isinstance(branch_first, QuotedWord) and branch_first in BRANCH_WORDS)
        join = (words[0] if words and is_operator(words[0]) else '').strip('\n')   # the operator in front of this simple command, and in front of the next one: an assignment is the shell's own only where the command stands first or after `;` or a new line and no pipe or `&` follows it (not after `&&` or `||`, in a subshell, in a pipeline or in the background)
        following = (simple[k + 1][0] if k + 1 < len(simple) and simple[k + 1] and is_operator(simple[k + 1][0]) else '').strip('\n')   # a multiline pipeline operator is written `|\n`, `|&\n` or `&\n`
        first = next((w for w in words if not is_operator(w)), None)
        is_coproc = compound_prefix_has_coproc(words)
        own = join in ('', ';') and following not in ('|', '|&', '&') and not branch and not (group_conditional and group_conditional[-1]) and not (compound_scopes and compound_scopes[-1][1]) and not is_coproc and k not in group_redirection_simple and not in_function and not unmodeled_effects
        if own and effective_run is not None and not display_only:
            try:
                declaration_names = program_names(words[effective_run], assigned)
            except ScanIncomplete:
                declaration_names = [words[effective_run]]
            is_export = names_one_of(declaration_names, {'export'})
            is_declare = names_one_of(declaration_names, {'declare', 'typeset'})
            if is_export or is_declare:
                pos = effective_run + 1
                flag_words = []
                while pos < len(words):
                    word = words[pos]
                    if is_operator(word):
                        break
                    if word in ('--', '-'):
                        pos += 1
                        break
                    if word.startswith('-') or word.startswith('+'):
                        flag_words.append(word)
                        pos += 1
                        continue
                    break
                add_export = remove_export = False
                if is_export and not any(w.startswith('-') and 'f' in w[1:] for w in flag_words):
                    remove_export = any(w.startswith('-') and 'n' in w[1:] for w in flag_words)
                    add_export = not remove_export
                if is_declare and not any(w.startswith('-') and 'f' in w[1:] for w in flag_words):
                    add_export = add_export or any(w.startswith('-') and 'x' in w[1:] for w in flag_words)
                    remove_export = remove_export or any(w.startswith('+') and 'x' in w[1:] for w in flag_words)
                if add_export or remove_export:
                    redirected_export = redirect_words(words)
                    for pos in range(pos, len(words)):
                        word = words[pos]
                        if pos in redirected_export or is_operator(word):
                            continue
                        name = word.partition('=')[0]
                        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                            if remove_export:
                                exported_vars.discard(name)
                                unexported_declared.add(name)
                            if add_export:
                                exported_vars.add(name)
                                unexported_declared.discard(name)
        row = []
        at_command_start = True
        prefix_mode = None
        for wi, word in enumerate(words):
            events = subshell_events.get(starts[k] + wi)
            if events:
                for kind in events:
                    if kind == 'open':
                        subshell_groups.append(set(settled))
                        subshell_exports.append(set(exported_vars))
                        subshell_unexported.append(set(unexported_declared))
                    elif subshell_groups:
                        settled = subshell_groups.pop()
                        exported_vars = subshell_exports.pop()
                        unexported_declared = subshell_unexported.pop()
            if not is_operator(word):
                quoted = isinstance(word, QuotedWord)
                if not quoted and word == '{' and at_command_start:
                    groups.append(set(settled))
                    group_exports.append(set(exported_vars))
                    group_unexported.append(set(unexported_declared))
                    group_conditional.append((not own) or is_coproc or bool((group_conditional and group_conditional[-1]) or (compound_scopes and compound_scopes[-1][1])))
                    prefix_mode = None
                elif not quoted and word == '}' and at_command_start and groups:
                    before = groups.pop()
                    exports_before = group_exports.pop()
                    unexported_before = group_unexported.pop()
                    group_conditional.pop()
                    if following in ('|', '|&', '&'):   # the group ran in a subshell: the commands after it see the names they saw before it
                        settled = before
                        exported_vars = exports_before
                        unexported_declared = unexported_before
                    at_command_start = False
                    prefix_mode = None
                elif quoted:
                    at_command_start = False
                    prefix_mode = None
                elif at_command_start:
                    if word in ('fi', 'done', 'esac') and compound_scopes and compound_scopes[-1][0] == word:
                        _, _, before, exports_before, unexported_before = compound_scopes.pop()
                        if following in ('|', '|&', '&'):   # the compound command ran in a subshell: the commands after it see the names they saw before it
                            settled = before
                            exported_vars = exports_before
                            unexported_declared = unexported_before
                        at_command_start = False
                        prefix_mode = None
                    else:
                        closer = {'if': 'fi', 'while': 'done', 'until': 'done', 'for': 'done', 'select': 'done', 'case': 'esac'}.get(word)
                        if closer is not None:
                            scope_conditional = True if word == 'case' else ((not own) or bool((group_conditional and group_conditional[-1]) or (compound_scopes and compound_scopes[-1][1])))
                            compound_scopes.append((closer, scope_conditional, set(settled), set(exported_vars), set(unexported_declared)))
                        if word in SHELL_KEYWORDS:
                            pass
                        elif word in ('time', 'coproc'):
                            prefix_mode = word
                        elif prefix_mode == 'time' and not isinstance(word, QuotedWord) and word.startswith('-'):
                            pass   # `time -p { ... }`
                        elif (prefix_mode == 'coproc' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', word)
                              and wi + 1 < len(words) and not isinstance(words[wi + 1], QuotedWord) and words[wi + 1] in COMPOUND_COMMAND_STARTS):
                            prefix_mode = None   # `coproc NAME { ... }`: the optional name stands before the compound command
                        else:
                            at_command_start = False
                            prefix_mode = None
            row.append(frozenset(settled))
            name, equals, _value = word.partition('=')
            declaration_operand = run is not None and assignment_builtin is not None and not display_only and wi > run
            if own and equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name) and name not in prefix_names and (run is None or declaration_operand) and (not isinstance(word, QuotedWord) or declaration_operand):
                if name not in readonly_names and not (name == 'PATH' and 'PATH' not in settled and any((m.group(1) or m.group(2) or m.group(5)) == 'PATH' for m in PARAMETER.finditer(_value))):   # a $PATH in the value is the PATH that the session has before this assignment: where no PATH is given before it, no PATH is known after it
                    settled.add(name)
                    if declaration_operand:
                        if name not in exported_vars:
                            unexported_declared.add(name)
                    else:
                        unexported_declared.discard(name)
            if own and not display_only:
                settled.update(m.group(2) for m in PARAMETER.finditer(word) if m.group(3) in (':=', '=') and m.group(2) not in readonly_names)
        if effective_run is not None:
            try:
                unset_names = program_names(words[effective_run], assigned)
            except ScanIncomplete:
                unset_names = [words[effective_run]]
            if names_one_of(unset_names, {'unset'}):
                redirected_unset = redirect_words(words)
                operand_names = []
                unresolved_unset = False
                for pos in range(effective_run + 1, len(words)):
                    word = words[pos]
                    if pos in redirected_unset or is_operator(word) or (word.startswith('-') and word != '-'):
                        continue
                    if not isinstance(word, QuotedWord) and 'IFS' in assigned and '$' in word:
                        unresolved_unset = True
                        break
                    try:
                        for variant in parameter_variants(word, assigned):
                            pieces = [variant] if isinstance(word, QuotedWord) else variant.split()
                            for piece in pieces:
                                for expanded in brace_variants(piece):
                                    if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', expanded):
                                        operand_names.append(expanded)
                                    elif '$' in expanded or '`' in expanded or any(c in expanded for c in '*?['):
                                        unresolved_unset = True
                    except ScanIncomplete:
                        unresolved_unset = True
                        break
                if unresolved_unset:
                    settled.clear()   # an operand name that cannot be resolved may unset any settled variable
                    exported_vars.clear()
                    unexported_declared.clear()
                else:
                    settled.difference_update(operand_names)
                    exported_vars.difference_update(operand_names)
                    unexported_declared.difference_update(operand_names)
            if names_one_of(unset_names, {'wait'}):
                redirected_wait = redirect_words(words)
                wait_p = False
                wait_words = []
                pos = effective_run + 1
                while pos < len(words):
                    word = words[pos]
                    if pos in redirected_wait or is_operator(word):
                        pos += 1
                        continue
                    if word in ('--', '-'):
                        pos += 1
                        break
                    if word.startswith('-'):
                        at = word.find('p', 1)
                        if at >= 0:   # `wait -p VAR` unsets VAR before it assigns a job status to it: no value is known after
                            wait_p = True
                            tail = word[at + 1:]
                            if tail:
                                wait_words.append(tail)
                            elif pos + 1 < len(words) and pos + 1 not in redirected_wait and not is_operator(words[pos + 1]):
                                wait_words.append(words[pos + 1])
                                pos += 1
                        pos += 1
                        continue
                    pos += 1   # job operands
                if wait_p:
                    wait_names = []
                    unresolved_wait = False
                    for word in wait_words:
                        if not isinstance(word, QuotedWord) and 'IFS' in assigned and '$' in word:
                            unresolved_wait = True
                            break
                        try:
                            for variant in parameter_variants(word, assigned):
                                pieces = [variant] if isinstance(word, QuotedWord) else variant.split()
                                for piece in pieces:
                                    for expanded in brace_variants(piece):
                                        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', expanded):
                                            wait_names.append(expanded)
                                        elif '$' in expanded or '`' in expanded or any(c in expanded for c in '*?['):
                                            unresolved_wait = True
                        except ScanIncomplete:
                            unresolved_wait = True
                            break
                    if unresolved_wait:
                        settled.clear()
                        exported_vars.clear()
                        unexported_declared.clear()
                    else:
                        settled.difference_update(wait_names)
                        exported_vars.difference_update(wait_names)
                        unexported_declared.difference_update(wait_names)
        if (run is not None and words[run] in PATH_SETTERS) or unknown_run(words) or 'PATH' in words or any('=' in w and '$' in w.partition('=')[0] for w in words):   # (a name that a parameter gives, `declare "$R=bin"`, is set too)
            settled.discard('PATH')   # what they run may give PATH a value that no word here shows, and a bare PATH word is a name that a loop or a builtin may set: after them no PATH is known
        row.append(frozenset(settled))
        settled_at.append(row)
        unexported_at.append(set(unexported_declared))
        readonly_declared = readonly_declared_names(words, assigned, functions, bash)
        if readonly_declared is None:
            unmodeled_effects = True
        else:
            readonly_names.update(readonly_declared)
        if runs_enable(words, assigned, functions, bash):
            builtins_disabled = True
        if defines_alias(words, assigned, functions, bash):
            alias_seen = True
            settled.clear()   # what follows may run aliased code or skip settlement tracking, so no earlier value stays settled
            exported_vars.clear()
            unexported_declared.clear()
        if effective_run is not None:
            try:
                run_names = program_names(words[effective_run], assigned)
            except ScanIncomplete:
                run_names = [words[effective_run]]
            if names_one_of(run_names, {'eval', 'source', '.', 'trap', 'enable', 'builtin', 'command'}):   # a parameterized dispatcher may run code or switch a builtin/declaration off: no later declaration settles a name
                builtins_disabled = True
                unmodeled_effects = True
                settled.clear()   # arbitrary shell code may assign, unset or export any name that was settled before it
                exported_vars.clear()
                unexported_declared.clear()
            if names_one_of(run_names, {'break', 'continue'}):   # a loop control transfer skips the rest of the loop condition/body
                for scope_index in range(len(compound_scopes) - 1, -1, -1):
                    if compound_scopes[scope_index][0] == 'done':
                        for nested_index in range(scope_index, len(compound_scopes)):
                            closer, _, before, exports_before, unexported_before = compound_scopes[nested_index]
                            compound_scopes[nested_index] = (closer, True, before, exports_before, unexported_before)
                        break
        if run is not None and not command_bypasses_functions(words, run):
            try:
                call_names = program_names(words[run], assigned)
            except ScanIncomplete:
                call_names = [words[run]]
            if any(name in functions for name in call_names):   # a locally defined or inherited function runs in this shell's context and may change readonly/builtin state and any settled variable
                builtins_disabled = True
                unmodeled_effects = True
                settled.clear()
                exported_vars.clear()
                unexported_declared.clear()
    code_later = defined or heredoc or any(token in ('while', 'until', 'for', 'select') for token in tokens) or any('()' in token or token in ('function', 'trap', 'alias') for token in tokens) or any(a == '(' and b == ')' for a, b in zip(tokens, tokens[1:]))   # code that the shell runs at a later point than its place in the text (a function body, a trap, an alias, a here-document's text): a bare name in such a command is looked up on a PATH that the text does not show; a loop (`while`, `until`, `for`, `select`) runs its text again, where a PATH or a directory that one pass changes is not the one of the next
    defines = code_later or any(token in DEFINERS for token in tokens) or any(unknown_run(words) for words in simple)   # a function, a trap, an alias, eval or source of the command (a `()` in a word too, `( )` as two words), or a program that the scan cannot read: one of them may cd or define a function that cds at any later point, so no cd of the command counts
    # The cd rule is an allow-list. A cd moves the directory of the scan as a known one only when every word before it is a plain simple
    # command. The boundaries allowed between them are `;`, a new line (also `;\n`, `&&\n`, which the lexer makes one token) and `&&`, and
    # `&&` only after a cd that is itself known (`cd a && cd b`); a keyword, a brace, a parenthesis, `|`, `||`, `|&` or `&` anywhere before the cd,
    # in any simple command, makes the cd unknown. The raw text of the command up to the operand of the cd must be CD_TEXT (cd_text_words, `clean`):
    # a quote, an escape, `$`, `#` or any other character before it or in the operand (`echo ';' cd D`, `echo '`' # x; cd D`, `${X:-; cd D;}`,
    # `cd "$D"`) makes the cd unknown, because the lexer may cut words there that the shell does not cut.
    plain = True   # every word so far is a plain word or an allowed boundary
    prev_known = False   # the simple command before is a cd that is known: only then may a `&&` before the next cd count
    src_dir, seen_definer, src_at = None, code_later, []   # for each simple command, `src_at`: the literal absolute directory that the shell is known to be in where a bare name that a `source` or `.` of that command runs is looked up (the one a cd right before it names, see `src_dir`), or None; `seen_definer`: a simple command before it defines code or runs a command the scan cannot read (a `defines` word or an unknown program), so the directory may be moved by it (a loop or a function in the whole command counts from the start, as `code_later`)
    def nested_cwd_moves(text, depth, known=None):
        """Absolute directories that a quoted command moves its shell to (cd, pushd, wrapper -C), up to two levels deep."""
        if depth >= 2 or not isinstance(text, str) or not re.search(r'[ \t\n]', text) or is_operator(text):
            return []
        current = {name: list(values) for name, values in (assigned if known is None else known).items()}
        try:
            try:
                found = command_tokens(text, True)
            except LocaleQuote as e:
                found = command_tokens(e.decoded, True)
        except Exception:
            return []
        simple, words = [], []
        for token in found or []:
            if is_operator(token):
                if '<' not in token and '>' not in token:
                    simple.append(words)
                    words = []
            words.append(token)
        simple.append(words)
        moves = []
        for words in simple:
            run = command_word(words)
            redirected = redirect_words(words)
            before = run if run is not None else 0
            if run is not None and words[run] in ('cd', 'pushd') and (words[run] == 'cd' or settle_bash) and not wrapper_option_blocks_execution(words, run):
                after = run + 1
                if words[run] == 'pushd':
                    if after < len(words) and after not in redirected and words[after] == '--':
                        after += 1
                    bad = after < len(words) and after not in redirected and words[after].startswith('-') and len(words[after]) > 1
                else:
                    while after < len(words) and (after in redirected or re.fullmatch(r'-[LP]+', words[after])):
                        after += 1
                    if after < len(words) and after not in redirected and words[after] == '--':
                        after += 1
                    bad = after < len(words) and after not in redirected and words[after].startswith('-') and len(words[after]) > 1
                operands = [] if bad else [i for i in range(after, len(words)) if i not in redirected and not is_operator(words[i])]
                pushd_n = words[run] == 'pushd' and any(words[i].startswith('-') and not words[i].startswith('--') and 'n' in words[i] for i in range(run + 1, len(words)) if i not in redirected)
                if len(operands) == 1 and not pushd_n:
                    target = words[operands[0]]
                    for variant in parameter_variants(target, current):
                        path = msys_drive(variant)
                        if os.path.isabs(path) and not re.search(r'[$`~{}*?[\]]', path) and os.path.isdir(path) and path not in moves:
                            moves.append(path)
            for j, w in enumerate([] if wrapper_option_blocks_execution(words, before, external_wrapper_blocks=False) else words[:before]):
                if w in CHDIR_WORDS and j + 1 < len(words):
                    target = words[j + 1]
                elif w.startswith(('--directory=', '--chdir=')):
                    target = w.partition('=')[2]
                elif w.startswith('-C') and len(w) > 2:
                    target = w[2:]
                else:
                    target = None
                if target is not None:
                    for variant in parameter_variants(target, current):
                        path = msys_drive(variant)
                        if os.path.isabs(path) and not re.search(r'[$`~{}*?[\]]', path) and os.path.isdir(path) and path not in moves:
                            moves.append(path)
            nested_current = {name: list(values) for name, values in current.items()}
            for w in words:
                name, equals, value = w.partition('=')
                if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                    try:
                        values = nested_current.setdefault(name, [])
                        own = own_value(name, value)
                        if own not in values:
                            values.append(own)
                    except Exception:
                        pass
            for word in words:
                moves.extend(nested_cwd_moves(word, depth + 1, nested_current))
            plain_words = [w for i, w in enumerate(words) if not is_operator(w) and i not in redirected]
            builtin = assignment_builtin_index(words)
            if builtin is not None:
                assignment_words = [w for i, w in enumerate(words) if i > builtin and not is_operator(w) and i not in redirected and w not in SHELL_KEYWORDS]
            else:
                assignment_words = standalone_assignment_words(plain_words)
            for w in assignment_words:
                name, equals, value = w.partition('=')
                if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                    try:
                        values = current.setdefault(name, [])
                        own = own_value(name, value)
                        if own not in values:
                            values.append(own)
                    except Exception:
                        pass
            for w in words:
                for m in PARAMETER.finditer(w):
                    if m.group(3) in (':=', '=') and m.group(2) in current:
                        try:
                            values = current.setdefault(m.group(2), [])
                            own = own_value(m.group(2), m.group(4))
                            if own not in values:
                                values.append(own)
                        except Exception:
                            pass
        return moves
    chain, moved_at, entered = (False if startup_effects else (moved and not defines)), [], []   # for each simple command: `entered`, whether the directory of the shell is known where its words are expanded (before -C, which moves only the program it runs); whether it moves its own working directory (-C, --directory, --chdir) or a cd stands before it in its chain, or the command it is quoted in moved: the shell runs a relative path from there
    moved_dirs = []   # the known absolute directories that each simple command moves to (cd, pushd, wrapper -C): later commands may name a relative operand there
    for k, words in enumerate(simple):
        cmd_moves = []
        join = (words[0] if words and is_operator(words[0]) else '').strip('\n')   # the operator in front of the simple command
        src_at.append(src_dir if join in ('', ';', '&&') and not seen_definer else None)   # the directory of the shell for a bare name that `source` or `.` runs in this simple command: only an operator that runs it after the cd (`;`, `&&`, a new line) and nothing before it that defines code
        if any(w in SHELL_KEYWORDS or w in BRANCH_WORDS or w in SHELL_GROUPING for w in words):
            plain = False   # a keyword, a group or a branch in this simple command: what follows may not run where the scan says
        if join not in ('', ';', '&&') or any(is_operator(w) and w.strip('\n') not in ('', ';', '&&') for w in words):
            plain = False   # a subshell, a pipe, `&`, `||`, `|&`, or a boundary glued to a word or cited (`)&&`, `|(`): the operator is not the one it looks like
        if join == '&&' and not prev_known:
            plain = False   # `&&` before a cd runs it only when the command before succeeded: a cd after anything but a known cd may not run
        if join not in ('', ';', '&&'):
            chain = False   # a cd before this command does not move what comes after it
        entered.append(chain)   # the directory of the shell where this command's words are expanded: before its own cd, if any, and before any -C of it
        run = command_word(words)   # only the word that the simple command runs is a cd, and only an option in front of it is the option of a wrapper (`env -C DIR prog`): after it, `--chdir` is an argument of the program
        if run is not None and words[run] in SHELL_RESETS:
            chain = False
        if run is not None and words[run] in ('cd', 'pushd') and (words[run] == 'cd' or settle_bash):
            counted = plain and not any(w in ('env', 'nohup', 'exec') for w in words[:run]) and not ('command' in words[:run] and any(re.fullmatch(r'-[A-Za-z]*[vV][A-Za-z]*', w) for w in words[:run])) and not wrapper_option_blocks_execution(words, run)   # the cd counts where the shell surely runs it: at the start of the command or after `;`, a new line or a `&&` that follows a known cd, and only while every word before it is a plain simple command (`plain`, which also refuses a keyword, a branch, a group or a redirection in any of them); not in front of env, nohup or exec (they run cd as a program), not after command -v, and not after a wrapper option that fails before it runs
            # bash and POSIX sh take the options -L and -P before the operand, and `--`; any other option fails the cd, and a word after the operand is an extra argument (`too many arguments`): either way the shell does not move, so such a cd is no known move
            after = run + 1
            if words[run] == 'pushd':
                if after < len(words) and words[after] == '--':
                    after += 1
            else:
                while after < len(words) and re.fullmatch(r'-[LP]+', words[after]):
                    after += 1
                if after < len(words) and words[after] == '--':
                    after += 1
            bad = after < len(words) and words[after].startswith('-') and len(words[after]) > 1
            operands = [after] if after < len(words) and not bad else []
            if after + 1 < len(words) and operands:
                operands = [after, after + 1]   # a second word after the operand is an extra argument: no known move
            known = len(operands) == 1 and not startup_effects and starts[k] + operands[0] < clean and is_directory(words[operands[0]], assigned) and not (words[run] == 'pushd' and any(w.startswith('-') and not w.startswith('--') and 'n' in w for w in words[run + 1:]))   # (exactly one operand, which stands in the text that is read as it is (`starts[k] + operands[0] < clean`), a directory, and not `pushd -n`, which changes no directory; startup files may shadow cd)
            chain = counted and known and not defines   # (a target that is relative, `cd child`, is run from a directory that is not known, so it moves nothing that is known; a cd after `||`, a pipe or `|&` may not run or runs in a pipe, so it counts for nothing; a cd after `&&` counts only after a known cd, as `cd a && cd b` runs the second one only when the first succeeded; one whose target only the session knows, `cd "$DIR"`, moves to a place that is not known: nothing after it, a cd before it included, tells where a relative path is run from)
            prev_known = chain   # the next `&&` counts only after this known cd
            src_dir = msys_drive(words[operands[0]]) if counted and known and os.path.isabs(msys_drive(words[operands[0]])) and not re.search(r'[$`~{}*?[\]]', words[operands[0]]) else None   # the literal absolute directory that this cd names: the shell is in it for the next simple command (a directory that a parameter, a `~` or a glob gives is not known)
            if chain and src_dir:
                cmd_moves.append(src_dir)
            redir = redirect_words(words)
            rec_after = run + 1
            if words[run] == 'pushd':
                while rec_after < len(words) and rec_after in redir:
                    rec_after += 1
                if rec_after < len(words) and rec_after not in redir and words[rec_after] == '--':
                    rec_after += 1
            else:
                while rec_after < len(words) and (rec_after in redir or re.fullmatch(r'-[LP]+', words[rec_after])):
                    rec_after += 1
                if rec_after < len(words) and rec_after not in redir and words[rec_after] == '--':
                    rec_after += 1
            rec_bad = rec_after < len(words) and rec_after not in redir and words[rec_after].startswith('-') and len(words[rec_after]) > 1
            rec_operands = [i for i in range(rec_after, len(words)) if i not in redir and not is_operator(words[i])]
            pushd_n = words[run] == 'pushd' and any(words[i].startswith('-') and not words[i].startswith('--') and 'n' in words[i] for i in range(run + 1, len(words)) if i not in redir)
            if not startup_effects and not rec_bad and len(rec_operands) == 1 and not pushd_n and not wrapper_option_blocks_execution(words, run):
                for variant in parameter_variants(words[rec_operands[0]], assigned):
                    target = msys_drive(variant)
                    if os.path.isabs(target) and not re.search(r'[$`~{}*?[\]]', target) and os.path.isdir(target) and target not in cmd_moves:
                        cmd_moves.append(target)
        else:
            prev_known = False   # any other simple command: a `&&` after it does not make a cd known
            src_dir = None
        seen_definer = seen_definer or any(w in DEFINERS for w in words) or unknown_run(words)   # what this simple command defines or runs may move the shell for the commands after it
        before = run if run is not None else 0
        stop = before
        if run is not None and any(w in SHELL_WRAPPERS for w in words[:run]):
            stop = run + 1   # (in a command that a wrapper starts, the options that follow the word the scan takes for the program are read too, while they go on: `env -u NAME -C DIR prog` takes the operand NAME of -u as no program (takes_operand), so the program is prog and -C DIR stands in front of it: it is a known move when DIR is an existing absolute directory, and no known move otherwise; the operand of the program and what follows it is an argument, `env python3 ./audit --chdir DIR`, and is not read)
            while stop < len(words) and (words[stop].startswith('-') or words[stop - 1].startswith('-')):
                stop += 1
        known_dir = unknown_dir = False   # the working-directory options of a wrapper in front of the program (`env -C DIR prog`): a target that is an existing absolute directory moves the program there; any other target, and an option that is not read (`-C/abs`, `--ch`, `--d`), moves it to a place that is not known
        wrapper_invalid = wrapper_option_blocks_execution(words, before, external_wrapper_blocks=False)
        if wrapper_invalid:
            unknown_dir = True   # an invalid or help option of the wrapper stops it before it moves or runs the program
        for j, w in enumerate([] if wrapper_invalid else words[:stop]):
            front = j < before
            rec_target = None
            if w in CHDIR_WORDS:
                if front and j + 1 < len(words):
                    rec_target = words[j + 1]
                ok = front and not startup_effects and j + 1 < len(words) and not has_unsettled(words[j + 1], settled_at[k][j + 1]) and is_directory(words[j + 1], assigned)
            elif w.startswith(('--directory=', '--chdir=')):
                if front:
                    rec_target = w.partition('=')[2]
                ok = front and not startup_effects and not has_unsettled(w, settled_at[k][j]) and is_directory(w.partition('=')[2], assigned)
            elif front and w.startswith('-C') and len(w) > 2:
                rec_target = w[2:]
                ok = False
            elif front and w.startswith('-') and ('C' in w or w.startswith(('--c', '--d'))):
                ok = False
            else:
                continue
            known_dir, unknown_dir = known_dir or ok, unknown_dir or not ok
            if not startup_effects and rec_target is not None:
                for variant in parameter_variants(rec_target, assigned):
                    expanded = msys_drive(variant)
                    if os.path.isabs(expanded) and not re.search(r'[$`~{}*?[\]]', expanded) and os.path.isdir(expanded) and expanded not in cmd_moves:
                        cmd_moves.append(expanded)
        moved_at.append(not unknown_dir and (chain or known_dir))
        if not startup_effects:
            for nested_word in words:
                cmd_moves.extend(nested_cwd_moves(nested_word, depth))
        moved_dirs.append(cmd_moves)
    named = list(inherited)   # the directories that a word of the command names (cd DIR, env -C DIR, --directory DIR) and of the command it is quoted in: the shell may run a later word from there
    for words in simple:
        for word in words:
            try:
                pieces = word_pieces(word, assigned)
            except ScanIncomplete:
                continue   # more brace expansions than the scan reads: the word names no directory here; the program loop below reads it as its program (UnknownProgram, its name cannot be computed) or as an argument (ScanIncomplete)
            for piece in pieces:
                native = os.path.expanduser(os.path.expandvars(piece))
                for directory in dict.fromkeys((msys_drive(native), native)):
                    if not directory or len(directory) > MAX_PATH_CHARS or '\0' in directory or not os.path.isdir(directory):
                        continue
                    for spelled in dict.fromkeys([directory, os.path.normpath(directory)]):   # (as written, and with its `..` cut lexically: bash does that for a cd, the system does not)
                        if spelled not in named and os.path.isdir(spelled):
                            named.append(spelled)
    for dirs in moved_dirs:
        for directory in dirs:
            if directory not in named:
                named.append(directory)
    for k, (words, here, shell) in enumerate(zip(simple, moved_at, entered)):
        run = command_word(words)
        prog = run   # the word that runs, but the argument of `-C DIR` of a wrapper (`env -C DIR PATH=x prog`) is no program: the program is the word after it that is no assignment
        while prog is not None and prog > 0 and words[prog - 1] in CHDIR_WORDS:
            prog = None if command_word(words[prog + 1:]) is None else prog + 1 + command_word(words[prog + 1:])
        head = words[:prog] if prog is not None else words   # the words in front of the operand of the program: after it `PATH=x` is an argument
        clear_at = clear_index(head)   # env -i, env -, env --ignore-environment, env -u PATH: the environment and the PATH of the settings are cleared, and a PATH= word in front of that option is cleared with them
        removed_names, env_cleared = env_removed(head)   # env -u NAME and env -i take names and the whole environment out of a child shell
        head_path = [w[5:] for w in head[clear_at + 1:] if w.startswith('PATH=')]
        path_values = head_path if clear_at >= 0 else (assigned.get('PATH', []) if 'PATH' in settled_at[k][0] else []) + head_path   # the PATH of this simple command: the one that holds for the whole command, and its own PATH= words as written (a PATH= in front of another command is not its PATH; a `$PATH` in one is the PATH before the assignment, which the session has, so session_dependent reads it as a parameter that may have no value here)
        raw_dirs = [d for v in path_values for variant in parameter_variants(v, assigned) for d in path_entries(variant)]   # the entries of that PATH, filled in with the values of its parameters
        default_at = [i + 1 for i in range(len(words) - 1) if words[i] == 'command' and re.fullmatch(r'-[A-Za-z]*p[A-Za-z]*', words[i + 1]) and (prog is None or i + 1 < prog)]   # the -p that `command` takes: directly after it and in front of the program (`time -p command audit`: that -p is time's)
        default_path = bool(default_at)   # command -p searches the default PATH, not the one given
        default_prog = prog is not None and prog - 1 in default_at   # the program word itself follows `command -p` (`command -p audit`): it is looked up in the default path only; a program behind another wrapper (`command -p env audit`) is looked up on the PATH of the command, which env uses
        operands = operand_indices(words)
        redirected = redirect_words(words)
        clears_any = any((clears_environment(w) or unsets_path(words, i)) for i, w in enumerate(words) if i not in operands and i not in redirected)   # an option of env that clears the environment or the PATH anywhere in the command, also behind a wrapper that the scan does not take for the program (`timeout 5 env -i audit`): the default path is searched too; an operand of an option (`exec -a -i`) clears nothing
        unsettled = any(unsettled_entry(d, here, settled_at[k][prog if prog is not None else 0]) for d in raw_dirs)   # an entry of the PATH that the scan cannot fill in: this is what a file of the guard may name through (named_by_path), not the default path of `command -p`
        path_unknown = default_path or code_later or unsettled or any(unreadable_entry(d) for d in raw_dirs + given_path)   # a relative entry is relative to the directory of the session unless a cd or -C named one (here); `~` is the HOME of the session; a brace in an entry is a list that the shell expands into entries the scan does not read here, so it is not known
        path_dirs = os.environ.get('PATH', os.defpath).split(os.pathsep) + [msys_drive(os.path.expanduser(os.path.expandvars(d))) for w in head if w.startswith('PATH=') for piece in word_pieces(w, assigned) if piece.startswith('PATH=') for d in piece[5:].split(os.pathsep)] + [os.path.expanduser(os.path.expandvars(d)) for d in raw_dirs] + given_path   # a PATH= word is filled in with the values of its parameters first, then split; raw_dirs: every entry of the PATH that holds for this simple command (a prefix, a standalone assignment, export, several assignments in turn, $PATH after a PATH given before it), so that a file of the guard in one of those directories is found or shadowed
        directories = [''] + path_dirs + [c for d in path_dirs if d and not os.path.isabs(d) for n in named for c in entry_in(n, d)] + named   # a PATH=dir word adds its directories for every word of the simple command; a relative PATH entry is also looked up from each directory that the command names (`cd /dir; PATH=bin prog`)
        base = ([c for d in [os.path.expanduser(os.path.expandvars(d)) for d in raw_dirs] for c in ([d] if os.path.isabs(d) else [x for n in named for x in entry_in(n, d)])] if path_values else ([] if clear_at >= 0 else process_search_dirs()))   # the entries of the PATH of this simple command in the order the shell searches them (a relative one from each directory that the command names); without a PATH of its own the PATH of this process (variant B, see session_dependent), and none after env has cleared the environment
        if default_prog:   # `command -p audit`: the program is looked up in the default path of the system only
            prog_search, op_search = system_search_dirs(), base + system_search_dirs()
        elif default_path or clears_any:   # command -p, or an option of env that may clear the PATH: the PATH of the command and the default path are both searched, and a file of the guard in either one is refused
            prog_search = op_search = base + system_search_dirs()
        else:
            prog_search = op_search = base   # a file of the guard is shadowed only in a directory before the program of its name
        wrapped = False   # whether the program word has a name that is a wrapper of OPERAND_RUNNERS (`{env,x} audit`, read as `env audit`): the words after it are then programs too, but not a redirection and its file (`{env,x} audit > out`)
        source_index = source_operand_index(words, run, redirected)   # the file name that `source` or `.` runs in this simple command, if any (see source_hits)
        for index, word in enumerate(words):
            search_dirs = prog_search if index == prog or (prog is not None and index < prog and '$' in word and '=' not in word and clears_any) else (op_search if prog is not None and index > prog and index not in redirected else [])   # the directories that a word which runs or names a file is looked up in: the program word, or an operand after it (behind a wrapper); a word in front of the program that holds a parameter may name the PATH the program is looked up on where an option of env clears the PATH (`env -u "$HOOK_VAR" audit`: HOOK_VAR may be PATH); no directory for a literal word in front of the program (`env --argv0 NAME audit`: NAME is the operand of an option) or for a redirection's target (`> out`), which the shell does not look up on the PATH
            if word in exclude:
                exclude.remove(word)   # one occurrence of a word of the generated entry is that word of the entry, not a file it names besides
                continue
            if re.search(r'[ \t\n]', word) and not is_operator(word):   # (the blanks of the lexer, and a new line inside quotes; a carriage return is a character of a word, not a blank, so a word that holds one is read as a word; a newline outside quotes is an operator: not a command to read)
                if depth >= 2:
                    raise ScanIncomplete('quoted commands nested too deeply to scan', cwd=named)
                here_names = {w.partition('=')[0] for w in (words[:prog] if prog is not None else words[:-1]) if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', w, re.DOTALL)}   # the quoted command gets what is set for the whole command and what stands in front of it in its own simple command (`env A=x sh -c '...'`), not an argument after the program
                try:
                    if prog is None:
                        child_bash = bash
                    else:
                        try:
                            parent_names = program_names(words[prog], assigned)
                        except ScanIncomplete:
                            parent_names = set()
                        resolved_parent = [name for name in parent_names if '$' not in name and '`' not in name]
                        child_bash = bool(resolved_parent) and all(re.sub(r'\.exe$', '', os.path.basename(name.replace('\\', '/')).lower()) == 'bash' for name in resolved_parent)
                    bash_startup = False
                    if prog is not None:
                        for option_word in words[prog + 1:index]:
                            if not isinstance(option_word, QuotedWord) and 'IFS' in assigned and '$' in option_word:
                                bash_startup = True
                                break
                            try:
                                flag_names = []
                                for variant in parameter_variants(option_word, assigned):
                                    pieces = [variant] if isinstance(option_word, QuotedWord) else variant.split()
                                    for piece in pieces:
                                        flag_names.extend(brace_variants(piece))
                            except ScanIncomplete:
                                bash_startup = True
                                break
                            if any('$' in flag_name or '`' in flag_name or flag_name.split('=', 1)[0] in ('--login', '--interactive', '--rcfile', '--init-file') or re.fullmatch(r'-[A-Za-z]*[il][A-Za-z]*', flag_name) for flag_name in flag_names):
                                bash_startup = True
                                break
                    found += [t for t in command_programs(word, exclude, depth + 1, named, {n: v for n, v in assigned.items() if (n in settled_at[k][index] or n in here_names) and (n not in unexported_at[k] or n in here_names) and not (n == 'PATH' and clear_at >= 0) and (n in here_names or (not env_cleared and n not in removed_names))}, here, defines, locale_raises, child_bash, exported_here if child_bash else (), (startup_unmodeled or bash_startup) if child_bash else False) if t not in found]
                except ScanIncomplete as e:
                    if type(e) in (ScanIncomplete, UnknownProgram):
                        e.cwd = list(dict.fromkeys([*e.cwd, *named]))
                    raise
            names = set()   # the names that this word can have as the program: the program word (every name of it, see program_names); a word after it that may be a program too: on a known PATH every word with no directory part and no option (an operand of a wrapper, or any argument: a stated over-approximation), and on a PATH that is not known or none, the words after a wrapper of OPERAND_RUNNERS (`{env,x} audit`); a redirection and its file are no name
            known = path_known(path_values, path_unknown, settled_at[k][index])
            operand = prog is not None and index > prog and not wrapped   # a word after the program that is no operand of a wrapper: on a known PATH it may be a name the program has (session_dependent)
            if prog is not None and index >= prog and not is_operator(word) and (index == prog or (index not in redirected and (wrapped or (known and not word.startswith('-') and os.sep not in word and not (os.altsep and os.altsep in word))))):
                try:
                    names = set(program_names(word, assigned))
                except ScanIncomplete as e:
                    raise UnknownProgram(str(e), search_dirs)
                if index == prog:
                    wrapped = any(name in OPERAND_RUNNERS for name in names)
                    operand_path = [os.path.expanduser(os.path.expandvars(d)) for w in words[prog + 1:] if w.startswith('PATH=') for d in path_entries(w[5:])]
                    if wrapped and operand_path:   # `sudo env PATH=dir audit`, `timeout 5 env PATH=dir audit`: the operand is searched on a PATH that a word after the program gives, which this command does not show as its own (the operand is not read here); its directories are searched as for a name that cannot be read, and the command is not read to its end
                        operand_unsettled = any(unsettled_entry(d, here, settled_at[k][index]) for w in words[prog + 1:] if w.startswith('PATH=') for d in path_entries(w[5:]))   # only an entry the session may fill in can be the directory of a file of the program's name (an absolute entry with no parameter is known: `sudo env PATH=/usr/bin audit` names nothing)
                        raise UnknownProgram('command runs an operand of a wrapper on a PATH given after the wrapper (`sudo env PATH=dir prog`), which the scan does not read as the PATH of the command: a file of the guard may be that program in one of its directories', [c for d in operand_path for c in ([d] if os.path.isabs(d) else [x for n in named for x in entry_in(n, d)])], [path for w in words[prog + 1:] if not w.startswith('PATH=') and not is_operator(w) for path in named_by_path(w)] if operand_unsettled else [])
            path_assignment = word.startswith('PATH=') and index not in redirected and (
                index < len(head) or (prog is not None and index > prog and words[prog] in ASSIGNMENT_BUILTINS)
            )
            try:
                word_piece_list = word_pieces(word, assigned)
            except ScanIncomplete as e:
                if type(e) is ScanIncomplete and not e.cwd:
                    e.cwd = list(named)
                raise
            for piece in word_piece_list:
                program = piece in names
                cwd_hits = source_hits(piece, src_at[k]) if index == source_index else []   # a bare name or a glob that `source` or `.` runs: the shell looks it up on the PATH and then in its working directory (see source_hits)
                if session_dependent(piece, run is not None and not is_operator(word) and (piece == word or '$' in word or index == prog or program), program, directories, named, here, shell, settled_at[k][index], path_values, path_unknown, search_dirs, operand, unsettled, path_assignment):
                    if program and path_values and has_unsettled(piece, settled_at[k][index]):   # the program is a name that only the session gives (`PATH=dir $CMD`): a file of the guard that is absent in a directory of that PATH may be it (a known name with a PATH that is not known is refused in session_dependent, as a ScanIncomplete)
                        raise UnknownProgram('command runs a program whose name only the session of the hook can give, and it may be a file the guard writes in a directory of its PATH', search_dirs, named_by_path(piece))
                    # an operand of a program with a known path (`/usr/bin/python audit.py`) is a file in the directory that a cd of the command names: the literal recovery looks it up there
                    raise UnknownProgram('command runs a file that only the session of the hook can find, and it may be a file the guard writes (a path relative to its working directory, or a program that is not on the PATH of the guard)', search_dirs, (named_by_path(piece) if (os.sep in piece or '$' in piece or unsettled) else []) + cwd_hits, name=bare_name(piece), cwd=named if prog is not None and index > prog and (os.path.isabs(words[prog]) or (here and path_values)) else [d for kk in range(len(simple)) for d in moved_dirs[kk] if os.path.isabs(d)])
                if cwd_hits and any(c in piece for c in '*?['):   # a glob that `source` or `.` runs is expanded in the working directory of the shell before the PATH is searched: a file of the guard that it matches there is refused as a bare glob is
                    raise UnknownProgram('command sources a glob that the shell expands in its working directory, and a file of the guard that it matches may be there', search_dirs, cwd_hits, name=bare_name(piece))
                for path in word_files(piece, directories, named):
                    if path not in found:
                        found.append(path)
                if len(found) > MAX_COMMAND_PROGRAMS:
                    raise ScanIncomplete('command names too many files to scan', cwd=named)
    return found


def other_commands(data, ours):
    """The commands of every command handler in settings.json (all hook events, and the status line) except the handlers `ours` (ids of
    the handlers of the hook entry of this guard)."""
    found = []
    events = data.get('hooks')
    for groups in events.values() if isinstance(events, dict) else []:
        for g in groups if isinstance(groups, list) else []:
            for h in g.get('hooks') if isinstance(g, dict) and isinstance(g.get('hooks'), list) else []:
                if isinstance(h, dict) and h.get('type') == 'command' and isinstance(h.get('command'), str) and id(h) not in ours:
                    found.append(h['command'])
    status = data.get('statusLine')
    if isinstance(status, str):   # the form before v4.5, which the installer still reads: the string is the command
        found.append(status)
    elif isinstance(status, dict) and status.get('type') == 'command' and isinstance(status.get('command'), str):
        found.append(status['command'])
    return found


LAST_SCAN = [[]]   # what every readable settings.json gave since the start: neither a file that cannot be read (a rewrite in progress, a broken edit) nor a rewrite that removes an entry lifts the protection

SCANNED = [False]   # whether settings.json was read to its end (or was not there) at least once since the start: until then nothing is known of the hooks that a session may have loaded, so nothing is written


LOG_LOOK_S = 1.0
LOG_LOOK = [None, False]   # [time.monotonic() of the last look, whether the log file was a program of a registered entry then]


def hook_log_setting():
    """hook_log_file of the configuration (the log of the hook entry), or None."""
    v = CFG.get('hook_log_file')
    return v if isinstance(v, str) and v and '\0' not in v else None


def entry_roles(command):
    """(hooks, interpreters, logs) of a hook entry that carries the marker, the format that `add` generates: the word after `-I` or `--hook`
    is the hook, the word after `exec` or `--python` the interpreter, the word after `--log` the log, in the words that shlex splits the
    command into. Read for no other command (a handler without the marker is never read this way)."""
    words = [t for t in command_tokens(command) or [] if t and not is_operator(t)]
    after = lambda *names: [words[i + 1] for i, w in enumerate(words[:-1]) if w in names]
    return after('-I', '--hook'), after('exec', '--python'), after('--log')


def literal_parameter_variants(piece, assigned, operators=True):
    """Parameter values that Windows literal recovery can fill in: every supported expansion whose names are already known (the settings
    env, the process env, or an assignment before the word), or only the plain `$NAME` and `${NAME}` forms when `operators` is false. A
    name only the session can give, or an unmodeled form, is left to the unread refusal of the scan."""
    matches = list(PARAMETER.finditer(piece))
    if not matches:
        return [piece]
    for m in matches:
        name = m.group(1) or m.group(2) or m.group(5)
        if (not operators and (m.group(3) is not None or m.group(5) is not None)) or not (name in assigned or name in os.environ):
            return [piece]
    try:
        return parameter_variants(piece, assigned)
    except ScanIncomplete:
        return [piece]


def windows_literal_entries(command, env, recovered, search=(), cwd=(), exclude=(), expand_globs=True, expand_operators=True):
    """Keep literal candidates outside the word that interrupted the scan, with bounded brace expansion of the literal pieces and
    normalization of `~` and known variables as word_files does. `cwd`: the directories that a cd of the command names, where a bare
    word or a relative path is looked up as a file too (an operand of a program, `python audit.py` or `python ./audit.py` after
    `cd DIR`, and a drive-relative `C:audit.py` against the cwd of its drive). Tokens in `exclude` (the generated words of an entry) are
    not recovered as programs of another hook. `expand_globs=False` and `expand_operators=False` keep an unread refusal from being
    turned into a collision by guessing shell pattern or trimming semantics; plain known parameters and paths still recover."""
    excluded = set(exclude)
    search = list(search) if search else process_search_dirs()
    output_paths = [path for _label, path in written_files() if path]
    # The names of the files the guard writes: output_candidate_rank tells a candidate that carries none of them and is no existing file without
    # resolving the guard's files for it (see the skip there). The sets keep a word of 600 parameter values from resolving them 600 times.
    output_basenames, output_text_basenames = set(), set()
    for path in output_paths:
        try:
            output_basenames.add(os.path.basename(os.path.normcase(os.path.normpath(path))))
            output_text_basenames.add(os.path.basename(path))
        except (TypeError, ValueError):
            pass
    cwd_dirs = list(dict.fromkeys(d for d in cwd if os.path.isabs(d)))

    assigned = {}
    for name, values in (env or {}).items():
        if not isinstance(name, str):
            continue
        items = [v for v in values if isinstance(v, str)] if isinstance(values, (list, tuple)) else ([values] if isinstance(values, str) else [])
        if items:
            assigned[name] = [own_value(name, v) for v in items]

    def token_literal_candidates(text, context=None):
        source = assigned if context is None else context
        matches = list(PARAMETER.finditer(text))
        if not matches:
            return [text], False
        snapshot = {name: list(values) for name, values in source.items()}
        for m in matches:
            name = m.group(1) or m.group(2) or m.group(5)
            if name and name not in snapshot and name in os.environ:
                try:
                    snapshot[name] = [own_value(name, os.environ[name])]
                except Exception:
                    snapshot[name] = [os.environ[name]]
        if not expand_operators and any(m.group(3) is not None or m.group(5) is not None for m in matches):
            return [text], False
        try:
            return literal_parameter_variants(text, snapshot, expand_operators), False   # fills in chains of parameters before ranking (`DIR=$ROOT`, `FILE=$NAME`)
        except ScanIncomplete:
            return [text], False

    path_dir_cache = {}

    def ranking_path_dirs(context=None):
        source = assigned if context is None else context
        values = source.get('PATH', [])
        if isinstance(values, str):
            values = [values]
        paths = tuple(value for value in values if isinstance(value, str))
        referenced = set()
        pending = list(paths)
        while pending:
            text = pending.pop()
            for m in PARAMETER.finditer(text):
                name = m.group(1) or m.group(2) or m.group(5)
                if name and name not in referenced:
                    referenced.add(name)
                    expanded = source.get(name, [])
                    pending.extend(v for v in ([expanded] if isinstance(expanded, str) else expanded if isinstance(expanded, (list, tuple)) else []) if isinstance(v, str))
        key = (paths, tuple(sorted((name, tuple(v for v in ([source[name]] if isinstance(source.get(name), str) else source.get(name, [])) if isinstance(v, str))) for name in referenced)))
        if key in path_dir_cache:
            return path_dir_cache[key]
        dirs = []
        for value in paths:
            try:
                variants = literal_parameter_variants(value, source)
            except ScanIncomplete:
                variants = [value]
            for variant in variants:
                for entry in path_entries(variant):
                    if not entry:
                        continue
                    if os.path.isabs(entry):
                        dirs.append(entry)
                    else:
                        for directory in cwd_dirs:
                            dirs.append(os.path.join(directory, entry))
        for directory in search:
            if isinstance(directory, str) and directory:
                if os.path.isabs(directory):
                    dirs.append(directory)
                else:
                    for cwd in cwd_dirs:
                        dirs.append(os.path.join(cwd, directory))
        result = list(dict.fromkeys(dirs))
        path_dir_cache[key] = result
        return result

    def output_candidate_rank(token, context=None):
        """0 for a definite configured-output path/identity/glob match, 1 for a basename-only guess, 2 otherwise."""
        text = token
        if not text:
            return 2
        resolved_candidates = []
        truncated = False
        for raw in literal_pieces(text):
            raw_candidates, raw_truncated = token_literal_candidates(raw, context)
            truncated = truncated or raw_truncated
            for resolved in raw_candidates:
                variants = [resolved]
                if resolved != raw or '$' in raw:
                    variants.extend(resolved.split())
                for variant in dict.fromkeys(variants):
                    if '{' in variant:
                        try:
                            resolved_candidates.extend(brace_variants(variant))
                        except ScanIncomplete:
                            resolved_candidates.append(variant)
                    else:
                        resolved_candidates.append(variant)
        candidates = []
        for resolved in resolved_candidates:
            candidates.append(resolved)
            if not os.path.isabs(msys_drive(resolved)):
                directories = cwd_dirs if os.path.dirname(resolved) else [*cwd_dirs, *ranking_path_dirs(context)]
                for directory in directories:
                    candidates.append(os.path.join(directory, resolved))
        basename_match = False
        for candidate in candidates:
            try:
                normalized = os.path.normcase(os.path.normpath(msys_drive(candidate)))
            except (TypeError, ValueError):
                continue
            if (not any(c in normalized for c in '*?[') and os.path.basename(normalized) not in output_basenames
                    and text not in output_text_basenames
                    and not os.path.exists(candidate) and not os.path.exists(candidate.replace('\\', '/'))):
                continue   # none of the names the guard writes and no file here: every check below would only say that too (a hard link is a file)
            for path in output_paths:
                try:
                    normalized_path = os.path.normcase(os.path.normpath(path))
                    if candidate == path or normalized == normalized_path:
                        return 0
                    if any(c in normalized for c in '*?[') and fnmatch.fnmatchcase(normalized_path, normalized):
                        return 0
                    if os.path.basename(normalized) == os.path.basename(normalized_path) or text == os.path.basename(path):
                        basename_match = True
                except (TypeError, ValueError):
                    pass
            if '/' in candidate or '\\' in candidate:
                identity_paths = list(dict.fromkeys((candidate, candidate.replace('\\', '/'))))
                if any(c in candidate for c in '*?['):
                    for pattern in identity_paths:
                        try:
                            for expanded in itertools.islice(glob.iglob(pattern), MAX_COMMAND_PROGRAMS + 1):
                                for probe in dict.fromkeys((expanded, expanded.replace('\\', '/'))):
                                    for path in output_paths:
                                        try:
                                            if same_file(probe, path):
                                                return 0
                                        except (OSError, ValueError):
                                            pass
                        except (OSError, ValueError):
                            pass
                else:
                    for probe in identity_paths:
                        for path in output_paths:
                            try:
                                if same_file(probe, path):
                                    return 0
                            except (OSError, ValueError):
                                pass
        if truncated:
            return 0
        return 1 if basename_match else 2

    def is_output_candidate(token):
        return output_candidate_rank(token) < 2

    def limited_indices(seq, limit, nested=None, base_context=None, contexts=None):
        """Indices of seq within limit, keeping definite output candidates, nested commands, assignments, and basename guesses ahead of ordinary tokens."""
        if limit <= 0:
            return []
        source = assigned if base_context is None else base_context
        context = {name: list(values) for name, values in source.items()}

        def remember_contexts(i, token, context):
            if contexts is not None and nested is not None and nested(token):
                contexts[i] = {name: list(values) for name, values in context.items()}

        def apply_assignment(token, context):
            name, equals, value = token.partition('=')
            if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                try:
                    values = context.setdefault(name, [])
                    own = own_value(name, value)
                    if own not in values:
                        values.append(own)
                except Exception:
                    pass
                return True
            return False

        if len(seq) <= limit:
            if contexts is not None and nested is not None:
                for i, token in enumerate(seq):
                    remember_contexts(i, token, context)
                    apply_assignment(token, context)
            return list(range(len(seq)))
        ranks = {}
        for i, token in enumerate(seq):
            remember_contexts(i, token, context)
            base = output_candidate_rank(token, context)
            name, equals, value = token.partition('=')
            is_assignment = bool(equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name))
            if base == 0:
                ranks[i] = 0
            elif nested is not None and nested(token):
                ranks[i] = 1
            elif is_assignment:
                ranks[i] = 2
            elif base == 1:
                ranks[i] = 3
            else:
                ranks[i] = 4
            if is_assignment:
                apply_assignment(token, context)

        picked = set()
        for desired in range(5):
            for i in range(len(seq)):
                if len(picked) >= limit:
                    break
                if ranks[i] == desired:
                    picked.add(i)
        for i in range(len(seq)):
            if len(picked) >= limit:
                break
            picked.add(i)
        return sorted(picked)

    def nested_priority(token, base_context=None):
        try:
            try:
                parts = command_tokens(token)
            except LocaleQuote as e:
                parts = command_tokens(e.decoded)
        except ScanIncomplete:
            return 2
        source = assigned if base_context is None else base_context
        context = {name: list(values) for name, values in source.items()}
        best = 2
        for part in parts or []:
            if part and not is_operator(part):
                rank = output_candidate_rank(part, context)
                if rank < best:
                    best = rank
                    if best == 0:
                        return 0
            name, equals, value = part.partition('=')
            if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                try:
                    values = context.setdefault(name, [])
                    own = own_value(name, value)
                    if own not in values:
                        values.append(own)
                except Exception:
                    pass
        return best

    def collect(text, depth, budget, base_context=None):
        """The words of text (in order) followed by those of its nested commands, at most `budget` in all. At the top level,
        256 slots are kept for nested command words past many outer operands; slots that no nested command uses go back to the
        outer words."""
        try:
            try:
                found = command_tokens(text)
            except LocaleQuote as e:
                found = command_tokens(e.decoded)
        except ScanIncomplete:
            return []
        kept = [token for token in found or [] if token not in excluded and token.strip('\'"') not in excluded]
        is_nested = lambda token: depth < 2 and re.search(r'[ \t\n]', token) and not is_operator(token)
        has_nested = any(is_nested(token) for token in kept)
        outer_budget = budget - (256 if budget > 256 else 1) if depth < 2 and has_nested and budget > 1 else budget

        def nested_has_children(token):
            if depth + 1 >= 2:
                return False
            try:
                try:
                    parts = command_tokens(token)
                except LocaleQuote as e:
                    parts = command_tokens(e.decoded)
            except ScanIncomplete:
                return False
            return any(re.search(r'[ \t\n]', part) and not is_operator(part) for part in parts or [])

        nested_contexts = {}
        selected = limited_indices(kept, outer_budget, is_nested, base_context, nested_contexts)
        words = []
        expanded = set()
        while True:
            pending = [index for index in selected if index not in expanded and is_nested(kept[index])]
            pending_needs = {index: (2 if nested_has_children(kept[index]) else 1) for index in pending}
            pending.sort(key=lambda index: (nested_priority(kept[index], nested_contexts.get(index)), -pending_needs[index], index))
            needs = [pending_needs[index] for index in pending]
            left_min = sum(needs)
            for pos, index in enumerate(pending):
                token = kept[index]
                minimum = needs[pos]
                left_min -= minimum
                room = budget - len(selected) - len(words)
                remaining = len(pending) - pos - 1
                expanded.add(index)
                if room <= 0:
                    continue
                surplus = room - minimum - left_min
                share = minimum + (surplus // (remaining + 1) if surplus > 0 else 0)
                share = min(room, share)
                words.extend(collect(token, depth + 1, max(1, share), nested_contexts.get(index)))
            # Reclaim the slots the nested commands left unused, and read any nested command the reclaimed prefix added.
            selected = limited_indices(kept, min(len(kept), budget - len(words)), is_nested, base_context, nested_contexts)
            if all(index in expanded or not is_nested(kept[index]) for index in selected):
                return [kept[index] for index in selected] + words

    def source_candidates(text, depth, known=None):
        """The files of the guard that a `source` or `.` operand may run, with the hook cwd unknown as in source_hits."""
        current = {name: list(values) for name, values in (assigned if known is None else known).items()}
        try:
            try:
                found = command_tokens(text, depth > 0)
            except LocaleQuote as e:
                found = command_tokens(e.decoded, depth > 0)
        except ScanIncomplete:
            return []
        simple, words = [], []
        for token in found or []:
            if is_operator(token):
                if '<' not in token and '>' not in token:
                    simple.append(words)
                    words = []
            words.append(token)
        simple.append(words)
        hits = []
        for words in simple:
            redirected = redirect_words(words)
            index = source_operand_index(words, command_word(words), redirected)
            if index is not None:
                for variant in literal_parameter_variants(words[index], current):
                    try:
                        expanded_variants = brace_variants(variant)
                    except ScanIncomplete:
                        expanded_variants = [variant]
                    for grown in expanded_variants:
                        hits.extend(source_hits(grown, None))
                        if re.search(r'[ \t\n]', grown):
                            for candidate in grown.split():
                                hits.extend(source_hits(candidate, None))
            nested_current = {name: list(values) for name, values in current.items()}
            for w in words:
                name, equals, value = w.partition('=')
                if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                    try:
                        values = nested_current.setdefault(name, [])
                        own = own_value(name, value)
                        if own not in values:
                            values.append(own)
                    except Exception:
                        pass
            for token in words:
                if depth < 2 and re.search(r'[ \t\n]', token) and not is_operator(token):
                    hits.extend(source_candidates(token, depth + 1, nested_current))
            plain_words = [w for i, w in enumerate(words) if not is_operator(w) and i not in redirected]
            builtin = assignment_builtin_index(words)
            if builtin is not None:
                assignment_words = [w for i, w in enumerate(words) if i > builtin and not is_operator(w) and i not in redirected and w not in SHELL_KEYWORDS]
            else:
                assignment_words = standalone_assignment_words(plain_words)
            for w in assignment_words:
                name, equals, value = w.partition('=')
                if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
                    try:
                        values = current.setdefault(name, [])
                        own = own_value(name, value)
                        if own not in values:
                            values.append(own)
                    except Exception:
                        pass
            for w in words:
                for m in PARAMETER.finditer(w):
                    if m.group(3) in (':=', '=') and m.group(2) in current:
                        try:
                            values = current.setdefault(m.group(2), [])
                            own = own_value(m.group(2), m.group(4))
                            if own not in values:
                                values.append(own)
                        except Exception:
                            pass
        return list(dict.fromkeys(hits))

    tokens = collect(command, 0, MAX_COMMAND_WORDS)
    # Spend the recovery budget on explicit paths before speculative PATH joins.
    if len(recovered) >= MAX_COMMAND_PROGRAMS:
        return
    for path in source_candidates(command, 0):
        if path not in recovered:
            recovered.add(path)
            yield OTHER_PROGRAM, path
            if len(recovered) >= MAX_COMMAND_PROGRAMS:
                return
    pieces = []
    seen_pieces = set()
    literal_paths = set()
    def parameter_snapshot(piece):
        """The values of the parameters that the piece (and the values they expand to) names, as they stand now."""
        names, seen_names, pending = [], set(), [piece]
        while pending:
            text = pending.pop()
            for m in PARAMETER.finditer(text):
                name = m.group(1) or m.group(2) or m.group(5)
                if name and name not in seen_names:
                    seen_names.add(name)
                    names.append(name)
                    values = assigned.get(name, []) + ([os.environ[name]] if name in os.environ else [])
                    pending.extend(v for v in values if '$' in v)
                if m.group(4) and '$' in m.group(4):
                    pending.append(m.group(4))
        return {n: list(assigned[n]) for n in names if n in assigned}

    param_candidates = []
    seen_param_keys = set()
    for token in tokens:
        for m in PARAMETER.finditer(token):   # ${NAME:=word} and ${NAME=word} assign a settled NAME for the words that follow
            if m.group(3) in (':=', '=') and m.group(2) in assigned:
                try:
                    values = assigned.setdefault(m.group(2), [])
                    own = own_value(m.group(2), m.group(4))
                    if own not in values:
                        values.append(own)
                except Exception:
                    pass
        for piece in literal_pieces(token):
            if piece not in seen_pieces:
                seen_pieces.add(piece)
                pieces.append(piece)
                literal_paths.add(piece)
            if '$' in piece:
                # A parameter sees only the assignments that stand before it in the shell (and the environment): a
                # value assigned after its use is not what the command runs, so it stays as written (unread).
                snapshot = parameter_snapshot(piece)
                key = (piece, tuple((n, tuple(v)) for n, v in sorted(snapshot.items())))
                if key not in seen_param_keys:
                    seen_param_keys.add(key)
                    param_candidates.append((piece, snapshot))
        name, equals, value = token.partition('=')
        if equals and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name):
            try:
                values = assigned.setdefault(name, [])
                own = own_value(name, value)
                if own not in values:
                    values.append(own)
            except Exception:
                pass

    def param_rank(piece):
        template = PARAMETER.sub('', piece).strip('\'"')
        if not template:
            return 0
        if '/' in template or '\\' in template or template.startswith('~') or re.match(r'^[A-Za-z]:', template):
            return 1
        return 2

    def variant_output_rank(variant):
        best = output_candidate_rank(variant)
        if best == 0:
            return 0
        for word in variant.split():
            best = min(best, output_candidate_rank(word))
            if best == 0:
                return 0
        return best

    def param_output_priority(piece, snapshot):
        """Best output rank of a parameter substitution, without spending the shared variant budget."""
        matches = list(PARAMETER.finditer(piece))
        if not matches:
            return 2
        if any(m.group(3) is not None or m.group(5) is not None for m in matches):
            if not expand_operators:
                return 2
            try:
                candidates = literal_parameter_variants(piece, snapshot, expand_operators)
            except ScanIncomplete:
                return 2
        else:
            candidates = [piece]
            for m in matches:
                values = snapshot.get(m.group(1) or m.group(2), [])
                if not values:
                    return 2
                token = m.group(0)
                grown = []
                for base in candidates:
                    for value in values:
                        if len(grown) >= MAX_COMMAND_PROGRAMS:
                            return 0   # the list is cut: the expansion it holds back may name an output
                        grown.append(base.replace(token, value, 1))
                candidates = grown
        best = 2
        for candidate in candidates:
            for word in dict.fromkeys((candidate, *candidate.split())):
                best = min(best, output_candidate_rank(word))
                if best == 0:
                    return 0
        return best

    param_budget = MAX_COMMAND_PROGRAMS
    for piece, at in sorted(param_candidates, key=lambda candidate: (param_output_priority(candidate[0], candidate[1]), param_rank(candidate[0]))):
        if param_budget <= 0:
            break
        variants = list(literal_parameter_variants(piece, at, expand_operators))
        variants.sort(key=variant_output_rank)
        for variant in variants:
            if param_budget <= 0:
                break
            if variant != piece and variant not in seen_pieces:
                seen_pieces.add(variant)
                pieces.append(variant)
                param_budget -= 1
            if variant == piece or param_budget <= 0:
                continue
            split_words = variant.split()
            split_words.sort(key=output_candidate_rank)
            for word in split_words:
                if word not in seen_pieces:
                    seen_pieces.add(word)
                    pieces.append(word)
                    param_budget -= 1
                    if param_budget <= 0:
                        break
    expanded = list(pieces)
    seen = set(expanded)
    brace_entries = []
    for piece in pieces:
        if '{' not in piece:
            continue
        try:
            variants = brace_variants(piece)
        except ScanIncomplete:
            continue
        priority = min((output_candidate_rank(variant) for variant in variants), default=2)
        brace_entries.append((priority, piece, variants))
    brace_budget = MAX_COMMAND_PROGRAMS
    for _priority, piece, variants in sorted(brace_entries, key=lambda entry: entry[0]):
        if brace_budget <= 0:
            break
        for variant in variants:
            if variant in seen:
                continue
            if brace_budget <= 0:
                break
            seen.add(variant)
            expanded.append(variant)
            if piece in literal_paths:
                literal_paths.add(variant)
            brace_budget -= 1
    words = list(dict.fromkeys([w for w in expanded if w in literal_paths] + [w for w in expanded if w not in literal_paths]))

    def glob_paths(path):
        """The path and, when it is a shell pattern, the existing files that glob.iglob expands it to, bounded as word_files bounds one."""
        yield path
        if not expand_globs or not any(c in path for c in '*?['):
            return
        try:
            yield from itertools.islice(glob.iglob(path), MAX_COMMAND_PROGRAMS + 1)
        except (OSError, ValueError):
            pass

    def path_forms(word):
        expanded = os.path.expanduser(os.path.expandvars(word))
        return dict.fromkeys((msys_drive(expanded), expanded, msys_drive(word), word))

    def resolved_path_entries(value):
        out = []
        for d in path_entries(value):
            if os.path.isabs(d):
                out.append(d)
            elif d:
                for c in cwd_dirs:
                    out.append(os.path.join(c, d))
        return out

    early_path_dirs = []
    early_path_values = env.get('PATH', [])
    for value in ([early_path_values] if isinstance(early_path_values, str) else early_path_values if isinstance(early_path_values, (list, tuple)) else []):
        if isinstance(value, str):
            early_path_dirs.extend(resolved_path_entries(value))
    for value in assigned.get('PATH', []):
        if isinstance(value, str):
            for variant in literal_parameter_variants(value, assigned):
                early_path_dirs.extend(resolved_path_entries(variant))
    for directory in search:
        if isinstance(directory, str) and directory:
            if os.path.isabs(directory):
                early_path_dirs.append(directory)
            else:
                for c in cwd_dirs:
                    early_path_dirs.append(os.path.join(c, directory))
    early_path_dirs = list(dict.fromkeys(early_path_dirs))
    outputs = {}
    for _label, out in written_files():
        try:
            outputs[os.path.normcase(os.path.normpath(out))] = out
        except (TypeError, ValueError):
            pass
    existing_outputs = []
    for out in outputs.values():
        try:
            if out not in existing_outputs and os.path.exists(out):
                existing_outputs.append(out)
        except (OSError, ValueError):
            pass

    def output_matches(key, path=None):
        if key in outputs:
            return [outputs[key]]
        if expand_globs and any(c in key for c in '*?['):
            matches = [out for out_key, out in outputs.items() if fnmatch.fnmatchcase(out_key, key)]
            if existing_outputs and path and os.path.isabs(path):
                try:
                    for candidate in itertools.islice(glob.iglob(path), MAX_COMMAND_PROGRAMS + 1):
                        for probe_path in dict.fromkeys((candidate, candidate.replace('\\', '/'))):
                            for out in existing_outputs:
                                if out not in matches and same_file(probe_path, out):
                                    matches.append(out)
                except (OSError, ValueError):
                    pass
            return matches
        if existing_outputs and path and os.path.isabs(path) and not any(c in path for c in '*?['):
            try:
                probes = list(dict.fromkeys((path, path.replace('\\', '/'))))
                if any(os.path.exists(probe) for probe in probes):
                    return [out for out in existing_outputs if any(same_file(probe, out) for probe in probes)]
            except (OSError, ValueError):
                pass
        return []

    for word in words:
        for path in path_forms(word):
            try:
                key = os.path.normcase(os.path.normpath(path))
            except (TypeError, ValueError):
                continue
            for out in output_matches(key, path):
                if out in recovered:
                    continue
                recovered.add(out)
                yield OTHER_PROGRAM, out
                if len(recovered) >= MAX_COMMAND_PROGRAMS:
                    return

    for word in words:
        if not word or is_operator(word):
            continue
        for path in path_forms(word):
            if not path or is_operator(path):
                continue
            drive_relative = DRIVE_RELATIVE.fullmatch(path) if os.name == 'nt' else None
            rooted = os.name == 'nt' and not os.path.splitdrive(path)[0] and path[:1] in ('/', '\\')
            if drive_relative:
                directories = [d for d in cwd_dirs if os.path.splitdrive(d)[0].lower().endswith(drive_relative.group(1).lower() + ':')]
                relative = drive_relative.group(2)
            elif rooted:
                directories = cwd_dirs
                relative = path
            else:
                if os.path.isabs(path) or path.startswith('-') or ':' in path:
                    continue
                directories = list(dict.fromkeys([*cwd_dirs, *early_path_dirs])) if not os.path.dirname(path) else cwd_dirs
                relative = path
            for directory in directories:
                joined = os.path.join(directory, relative)
                for base in dict.fromkeys((os.path.normpath(joined), joined)):
                    try:
                        key = os.path.normcase(os.path.normpath(base))
                    except (TypeError, ValueError):
                        continue
                    for out in output_matches(key, base):
                        if out in recovered:
                            continue
                        recovered.add(out)
                        yield OTHER_PROGRAM, out
                        if len(recovered) >= MAX_COMMAND_PROGRAMS:
                            return

    for word in words:
        for path in path_forms(word):
            if not os.path.isabs(path):
                continue
            for candidate in glob_paths(path):
                if candidate in recovered:
                    continue
                recovered.add(candidate)
                yield OTHER_PROGRAM, candidate
                if len(recovered) >= MAX_COMMAND_PROGRAMS:
                    return
    for word in words:
        if not word or is_operator(word):
            continue
        for path in path_forms(word):
            if not path or is_operator(path):
                continue
            drive_relative = DRIVE_RELATIVE.fullmatch(path) if os.name == 'nt' else None
            rooted = os.name == 'nt' and not os.path.splitdrive(path)[0] and path[:1] in ('/', '\\')
            if drive_relative:
                drive = drive_relative.group(1).lower() + ':'
                directories = [d for d in cwd_dirs if os.path.splitdrive(d)[0].lower().endswith(drive)]
                relative = drive_relative.group(2)
            elif rooted:
                directories = cwd_dirs
                relative = path
            else:
                if os.path.isabs(path) or path.startswith('-') or ':' in path or not os.path.dirname(path):
                    continue
                directories = cwd_dirs
                relative = path
            for directory in directories:
                joined = os.path.join(directory, relative)
                for base in dict.fromkeys((os.path.normpath(joined), joined)):
                    for candidate in glob_paths(base):
                        if candidate in recovered:
                            continue
                        recovered.add(candidate)
                        yield OTHER_PROGRAM, candidate
                        if len(recovered) >= MAX_COMMAND_PROGRAMS:
                            return
    directories = dict.fromkeys(search)
    path_values = env.get('PATH', [])
    for value in ([path_values] if isinstance(path_values, str) else path_values if isinstance(path_values, (list, tuple)) else []):
        if isinstance(value, str):
            directories.update(dict.fromkeys(resolved_path_entries(value)))
    for value in assigned.get('PATH', []):
        if isinstance(value, str):
            for variant in literal_parameter_variants(value, assigned):
                directories.update(dict.fromkeys(resolved_path_entries(variant)))
    directories.update(dict.fromkeys(cwd_dirs))
    # Check output joins directly: unrelated arguments can consume the entire
    # budget before the script name is reached in the Cartesian product.
    bare = {os.path.normcase(w) for w in words if w and not os.path.dirname(w) and not is_operator(w)}
    bare_globs = [w for w in bare if expand_globs and any(c in w for c in '*?[')]
    roots = {os.path.normcase(os.path.normpath(d)) for d in directories}
    for _, path in written_files():
        directory, name = os.path.split(os.path.normcase(os.path.normpath(path)))
        if (name in bare or any(fnmatch.fnmatchcase(name, pattern) for pattern in bare_globs)) and directory in roots and path not in recovered:
            recovered.add(path)
            yield OTHER_PROGRAM, path
            if len(recovered) >= MAX_COMMAND_PROGRAMS:
                return
    # Every bare word joined with every PATH directory is yielded whether or not a file of that name exists: a file of the guard that does not exist
    # yet is refused as a collision after an incomplete scan (the Windows hook collision tests), so its name must stay in the result. The cost is
    # bounded by the PATH directories times the words and by MAX_COMMAND_PROGRAMS; each name costs one same_file call per guard file on every check
    # that refuse_program_overwrite makes while the command is unread (log_is_program does not cache that look).
    for word in words:
        if word and not os.path.dirname(word) and not is_operator(word):
            for directory in directories:
                path = os.path.join(directory, word)
                for candidate in glob_paths(path):
                    if candidate in recovered:
                        continue
                    recovered.add(candidate)
                    yield OTHER_PROGRAM, candidate
                    if len(recovered) >= MAX_COMMAND_PROGRAMS:
                        return


def registered_runtime_files():
    """The files that the hook entry in settings.json names besides the ones the guard generates itself (an entry written with `--hook`,
    `--python` or `--hook-log` of other paths: ENTRY_FILE, which may not be a file of the guard), the hook script and the interpreter
    the guard generates for it, and the programs that the commands of every other hook and of the status line run (command_programs: a hook
    of another tool is as much a file the guard must not replace as ours). The entry is not analysed: every word of its command that
    the generated entry does not have is a file it may name. Best effort: the programs found by every scan since the start stay in
    the list (the unreadable file gives only those): a rewrite in progress or a broken edit does not open them to a write, and a
    session that loaded an entry keeps running its program after a rewrite removed it, until it is restarted; hook_check says that the
    file cannot be read."""
    found = []   # the files of the entries first: a collision is reported with the label of the entry
    try:
        with open(SETTINGS or default_settings(), encoding='utf-8') as f:
            data = load_json(f)
        entries = command_hooks(data.get('hooks', {}).get('PreToolUse', []))
        settings_env = hook_env(data.get('env'))   # the top-level env of settings.json reaches the hook processes, not this one: its values are values of the parameters of the commands
        inherited_functions = sorted(environment_functions(data.get('env')) | environment_functions(os.environ))   # environment-exported Bash functions shadow builtins and wrappers in a Bash hook shell and in a child Bash
        SCANNED[0] = True   # the document was read and has the shape of a settings file: what the scan below finds is what it holds
        generated = [t for t in command_tokens(ENTRY.entry_command(PAUSE_FILE, BUNDLED_HOOK, sys.executable, hook_log_setting())) if not is_operator(t)]
        generated_set = set(generated)
        own_text = lambda command: ' '.join(w for w in re.findall(r'\S+', command) if w.strip('\'"') not in generated)   # the entry without the words the guard generates: its own paths name no file that the session may run

        def rescan_handler(handler, decoded, env, hooks, interpreters, logs):
            """On Windows, rescan the decoded command of an entry: (words, extra found records)."""
            if os.name != 'nt':
                return [], []
            exclude = generated_set | set(hooks) | set(interpreters) | set(logs) | {'--log'}
            extra = []
            try:
                words = command_programs(decoded, list(generated) + [t for t in logs if os.path.isabs(t)], values=env, locale_raises=False, exported_functions=inherited_functions)
            except ShadowedGuardFile as err:
                words = []
                extra += [(UNSCANNED, f'{err}: {handler["command"][:60]}')] + [(SHADOWED, path) for path in dict.fromkeys([err.path, *absent_in(err.search)])]
            except UnknownProgram as err:
                extra += unknown_entries(f'{err}: {handler["command"][:60]}', err)
                words = [path for _role, path in windows_literal_entries(decoded, env, set(), err.search, err.cwd, exclude)]
            except ScanIncomplete as err:
                expand_globs = 'too many files to scan' not in str(err) and not any(m in handler['command'] for m in GLOB_MODES) and not any(s in handler['command'] for s in EXTGLOB_STARTS)
                expand_operators = 'trimming expression' not in str(err)
                words = [path for _role, path in windows_literal_entries(decoded, env, set(), cwd=err.cwd, exclude=exclude, expand_globs=expand_globs, expand_operators=expand_operators)]
            except Exception:
                words = [path for _role, path in windows_literal_entries(decoded, env, set(), exclude=exclude)]
            return words, extra

        if entries:
            found += [('registered hook', BUNDLED_HOOK), ('registered interpreter', sys.executable)]
        recorded_handlers = set()
        for (_group, handler), env in hook_scans(entries, settings_env):
            try:   # one handler that cannot be read must not hide the ones after it
                marked = ENTRY.has_marker(handler['command'])   # the roles of three words are read in the entry that `add` writes, not in a command found by its exact path
                hooks, interpreters, logs = entry_roles(handler['command']) if marked else ([], [], [])
                handler_exclude = generated_set | set(hooks) | set(interpreters) | set(logs) | {'--log'}
                try:
                    words = command_programs(handler['command'], list(generated) + [t for t in logs if os.path.isabs(t)], values=env, exported_functions=inherited_functions)   # the log is a file of its own below, so no other word of the entry may be it
                except ShadowedGuardFile as e:
                    words = []
                    found += [(UNSCANNED, f'{e}: {handler["command"][:60]}')] + [(SHADOWED, path) for path in dict.fromkeys([e.path, *absent_in(e.search)])]
                except UnknownProgram as e:
                    words = []
                    found += unknown_entries(f'{e}: {handler["command"][:60]}', e)
                    if os.name == 'nt':
                        words = [path for _role, path in windows_literal_entries(handler['command'], env, set(), e.search, e.cwd, handler_exclude)]
                except LocaleQuote as e:
                    words = []
                    found += unread_entries(f'{e}: {handler["command"][:60]}', own_text(handler["command"]))
                    decoded = GETTEXT_QUOTE.sub('"', decode_ansi_c(handler['command'], locale_raises=False))
                    words, extra_found = rescan_handler(handler, decoded, env, hooks, interpreters, logs)
                    found += extra_found
                except ScanIncomplete as e:
                    words = []
                    found += unread_entries(f'{e}: {handler["command"][:60]}', own_text(handler["command"]))
                    expand_globs = 'too many files to scan' not in str(e) and not any(m in handler['command'] for m in GLOB_MODES) and not any(s in handler['command'] for s in EXTGLOB_STARTS)
                    expand_operators = 'trimming expression' not in str(e)
                    words = [path for _role, path in windows_literal_entries(handler['command'], env, set(), cwd=e.cwd, exclude=handler_exclude, expand_globs=expand_globs, expand_operators=expand_operators)]
                found += [(ENTRY_FILE, t) for t in words]
                if marked and id(handler) not in recorded_handlers:   # also where the command is not read to its end: its hook, interpreter and log stay protected
                    recorded_handlers.add(id(handler))
                    found += [('registered hook', t) for t in hooks] + [('registered interpreter', t) for t in interpreters] + [(ENTRY_LOG, t) for t in logs if os.path.isabs(t)]
            except LocaleQuote as e:
                decoded = GETTEXT_QUOTE.sub('"', decode_ansi_c(handler['command'], locale_raises=False))
                found += unread_entries(f'{e}: {handler["command"][:60]}', own_text(handler["command"]))
                hooks, interpreters, logs = ([], [], [])
                if marked:
                    try:
                        hooks, interpreters, logs = entry_roles(decoded)
                    except Exception:
                        pass
                if os.name == 'nt':
                    words, extra_found = rescan_handler(handler, decoded, env, hooks, interpreters, logs)
                    found += extra_found
                    found += [(ENTRY_FILE, path) for path in words]
                if marked and id(handler) not in recorded_handlers:
                    recorded_handlers.add(id(handler))
                    found += [('registered hook', t) for t in hooks] + [('registered interpreter', t) for t in interpreters] + [(ENTRY_LOG, t) for t in logs if os.path.isabs(t)]
            except ScanIncomplete as e:
                found += unread_entries(f'{e}: {handler["command"][:60]}', own_text(handler["command"]))
            except Exception:
                pass
        ours = {id(h) for _g, h in entries}
        for command, env in hook_scans(other_commands(data, ours), settings_env):
            scan_text = command
            recovered = set()
            try:
                try:
                    found += [(OTHER_PROGRAM, t) for t in command_programs(command, values=env, exported_functions=inherited_functions)]
                except LocaleQuote as e:
                    # Keep the unread record for other locales, but also scan
                    # the untranslated gettext or UTF-8 Unicode interpretation.
                    found += unread_entries(f'{e}: {command[:60]}', command)
                    decoded = decode_ansi_c(command, locale_raises=False)
                    # The whole command is scanned again with its gettext and Unicode quotes read as plain or decoded text, so that a
                    # nested `bash -c` holding one does not hide the words of the command around it, and the scan computes the cwd of a cd
                    # before a relative operand (e.decoded is the inner command only, when the quote is nested). The cwd-aware recovery runs
                    # before the speculative literal recovery, so that its paths keep the recovery budget.
                    scan_text = GETTEXT_QUOTE.sub('"', decoded)
                    found += [(OTHER_PROGRAM, t) for t in command_programs(scan_text, values=env, locale_raises=False, exported_functions=inherited_functions)]
                    found.extend(windows_literal_entries(decoded, env, recovered))
            except ShadowedGuardFile as e:
                found += [(UNSCANNED, f'{e}: {command[:60]}')] + [(SHADOWED, path) for path in dict.fromkeys([e.path, *absent_in(e.search)])]
            except UnknownProgram as e:
                found += unknown_entries(f'{e}: {command[:60]}', e)
                if os.name == 'nt':
                    # An ambiguous stream (e.g. Python -W ignore::Category)
                    # does not make literal script paths elsewhere unknown.
                    found.extend(windows_literal_entries(scan_text, env, recovered, e.search, e.cwd))
            except ScanIncomplete as e:
                found += unread_entries(f'{e}: {command[:60]}', command)
                expand_globs = 'too many files to scan' not in str(e) and not any(m in command for m in GLOB_MODES) and not any(s in command for s in EXTGLOB_STARTS)
                expand_operators = 'trimming expression' not in str(e)
                found.extend(windows_literal_entries(scan_text, env, recovered, process_search_dirs(), cwd=e.cwd, expand_globs=expand_globs, expand_operators=expand_operators))
            except Exception:
                continue   # one command that cannot be read must not hide the others
    except Exception as e:
        SCANNED[0] = SCANNED[0] or isinstance(e, FileNotFoundError)   # no settings.json is a file without hooks; one that cannot be read is not known
        return list(LAST_SCAN[0])
    if any(x not in LAST_SCAN[0] for x in found):
        LOG_LOOK[0] = None   # a program that no earlier scan found: the look at the log, made before and kept for a second, did not know it
    LAST_SCAN[0] = found + [x for x in LAST_SCAN[0] if x not in found]   # the programs of this scan first: a collision is reported with their label
    return list(LAST_SCAN[0])


def configured_files():
    """Every file the guard reads, writes or runs by its own configuration: the one list for the start check and for the wiring check."""
    return [('configuration file', A.config), *own_files(), ('pause_file', PAUSE_FILE), ('state_file', STATE), ('state_file lock', STATE + '.lock' if STATE else ''),
            ('usage_cache', CACHE), ('usage_cache lock', CACHE + '.lock'), ('log_file', LOG), ('settings_file', SETTINGS or default_settings()),
            ('pause_file lock', PAUSE_FILE + '.lock')]


def written_files():
    """[(label, path)]: the files the guard writes (a write replaces whatever else is there)."""
    return [(label, path) for label, path in (('pause_file', PAUSE_FILE), ('state_file', STATE), ('log_file', LOG), ('lock of the pause file', PAUSE_FILE + '.lock'),
                                               ('lock of the state file', STATE + '.lock' if STATE else '')) if path]


def absent_in(directories):
    """[path]: the files that the guard writes and that do not exist yet, in one of the PATH directories of a command whose program is not
    known (UnknownProgram): the program may be a name of any of them, so none of those files is written."""
    keys = set()
    for directory in directories:
        try:
            keys.add(path_key(directory))
        except (OSError, ValueError):   # (a NUL character: no file is in that directory)
            pass
    return [path for _label, path in written_files() if not os.path.lexists(path) and path_key(os.path.dirname(path)) in keys]


def process_search_dirs():
    """The directories that a program is looked up in when its command gives no PATH of its own: the PATH of this process (variant B). An entry
    that cannot be made absolute (the working directory was removed) is kept as it is, so this never raises."""
    out = []
    for d in os.environ.get('PATH', os.defpath).split(os.pathsep):
        try:
            out.append(os.path.abspath(d))
        except (OSError, ValueError):   # (a removed working directory, a NUL character)
            out.append(d)
    return out


def system_search_dirs():
    """The default path of the system: CS_PATH where confstr gives it (what `command -p` and the C library search when PATH is unset), with the
    entries of os.defpath and /usr/local/bin, /usr/bin and /bin added, so that the list does not depend on what the platform's confstr says. Where
    confstr is missing (Windows), fails or gives no text, the PATH of this process is added too. It never raises: a command that cannot be read
    to its end is an UNSCANNED entry in any case."""
    dirs = []
    try:
        value = os.confstr('CS_PATH')
    except (AttributeError, ValueError, OSError, TypeError):   # (Windows has no confstr)
        value = None
    if isinstance(value, str):
        dirs += value.split(os.pathsep)
    else:
        dirs += os.environ.get('PATH', '').split(os.pathsep)
    dirs += (os.defpath or '').split(os.pathsep) + ['/usr/local/bin', '/usr/bin', '/bin']
    out = []
    for d in dirs:
        if d:
            try:
                out.append(os.path.abspath(d))
            except (OSError, ValueError):
                pass
    return list(dict.fromkeys(out))


def key_name(text):
    """A name as the scan compares it: case is not kept on Darwin."""
    return os.path.normcase(text).lower() if sys.platform == 'darwin' else os.path.normcase(text)


def named_by_path(piece):
    """The files of the guard that do not exist yet and that a word `piece`, which the scan cannot read to its end, may be by its last part
    (`$DIR/audit`, `${DIR}audit`, `./audit` after a cd that is not known): the files whose name ends with the fixed text after the last
    parameter of that part (a parameter before the text stands for any text, so `${DIR}audit` names every file that ends in audit), or with the
    whole part when it has no parameter. The text is taken as written, not expanded: the values the guard has for its parameters are candidates,
    not the values of the hook. A last part that ends with a parameter (`"$AUDIT"`, `$DIR/au$SUFFIX`) has no fixed text after it, so no file is
    named by it here: that word keeps the refusal of the command as not read to its end (UNSCANNED)."""
    tail = re.split(r'[\\/]', piece)[-1]
    found = list(PARAMETER.finditer(tail))
    rest = tail[found[-1].end():] if found else tail   # the fixed text after the last parameter (the whole part when it has none)
    if not rest:   # the last part ends with a parameter: no file of the guard is named by it
        return []
    pattern = ('*' if found else '') + rest
    return [path for _label, path in written_files() if not os.path.lexists(path) and os.path.basename(path) and fnmatch.fnmatchcase(key_name(os.path.basename(path)), key_name(pattern))]


def unread_entries(message, command):
    """The entries of a command that is not read to its end: UNSCANNED, and UNRESOLVED_PATH for each file of the guard that does not exist yet
    when its name is in the text of the command (a substitution, or a path or name that the scan does not read), or when it lies in a directory
    of the PATH of this process or of the default path of the system (a program of that name may run from there). It never raises: where the
    directories cannot be read, the entry is UNSCANNED alone."""
    try:
        names = [path for _label, path in written_files() if not os.path.lexists(path) and os.path.basename(path) and key_name(os.path.basename(path)) in key_name(command)]
        dirs = absent_in(process_search_dirs() + system_search_dirs())
        return [(UNSCANNED, message)] + [(UNRESOLVED_PATH, path) for path in dict.fromkeys(names + dirs)]
    except Exception:
        return [(UNSCANNED, message)]


def unknown_entries(text, e):
    """The entries of a command whose program or path the scan cannot name (UnknownProgram): UNSCANNED, SHADOWED for the files of the guard that
    do not exist yet in the directories the program is looked up in, and UNRESOLVED_PATH for the files that the path of the word may be. A
    program with a known name shadows nothing unless a file of the guard of that name is absent in those directories (a lock of another name
    or a file of the guard with another name is no program of that name)."""
    shadowed = absent_in(e.search)
    if e.name is not None and not any(fnmatch.fnmatchcase(key_name(os.path.basename(path)), key_name(e.name)) for path in shadowed):
        shadowed = []
    return [(UNSCANNED, text)] + [(SHADOWED, path) for path in shadowed] + [(UNRESOLVED_PATH, path) for path in e.paths]


def name_key(text):
    """A file name in the case rules of the platform (macOS volumes are mostly case-insensitive)."""
    return os.path.normcase(text).lower() if sys.platform == 'darwin' else os.path.normcase(text)


def source_operand_index(words, run, redirected):
    """The index of the file name that the builtin `source` or `.` runs in a simple command, or None: the first word after it that is no
    redirection and no `--`. `builtin source` is the same builtin."""
    if run is None or run >= len(words):
        return None
    if words[run] == 'builtin' and run + 1 < len(words):
        run += 1
    if words[run] not in ('source', '.'):
        return None
    for i in range(run + 1, len(words)):
        if i in redirected or words[i] == '--':
            continue
        return None if is_operator(words[i]) else i
    return None


def source_hits(piece, shell_dir):
    """The files of the guard that a word without a directory part (`audit`, `audit?`) may be when `source` or `.` runs it: bash looks a name up
    on the PATH first and then in the working directory of the shell, and expands a glob in that directory before the PATH is read at all. A
    PATH entry that holds a file of that name is the caller's business (the collision and shadow rules). The working directory is known only
    where a cd right before the command named it (shell_dir: a literal absolute directory, see command_programs): there a file of the guard that
    matches the name and does not exist yet is refused, as a bare glob is (cwd_glob); where that directory is not known, every file of the guard
    that matches the name is refused, whether it exists or not."""
    if not piece or '$' in piece or os.sep in piece or (os.altsep and os.altsep in piece):
        return []   # (a directory part or a parameter is read by the rules of the path and of the parameter)
    known = {path_key(shell_dir)} if shell_dir else set()
    pattern = shell_pattern(name_key(piece))
    return [out for _label, out in written_files()
            if (not known or (not os.path.lexists(out) and os.path.dirname(path_key(out)) in known))
            and fnmatch.fnmatchcase(os.path.basename(path_key(out)), pattern)]


def bare_name(piece):
    """The name of a word that has no directory part and no parameter (a name the program or an operand may have), or None."""
    return None if '$' in piece or os.sep in piece or (os.altsep and os.altsep in piece) else piece


def program_collisions():
    """[(label of the program, path, file of the guard)]: a hook, interpreter or launcher that the registered entries name and that is
    a file the guard writes (a settings rewrite after the start can put it there), or a program of another hook entry that is one. A write
    would replace the program."""
    return [(label, path, out_label) for label, path in registered_runtime_files() if label in PROTECTED_LABELS
            for out_label, out in written_files() if same_file(path, out)]


def own_files():
    """The scripts of the guard itself: what no log, state or pause file may be."""
    return [('guard script', os.path.abspath(__file__)), ('hook script', os.path.join(HERE, HOOK_NAME)),
            ('settings tool script', os.path.join(HERE, 'five-hour-guard-settings.py')), ('entry module', os.path.join(HERE, 'five_hour_guard_entry.py'))]

check_distinct([*configured_files(), *registered_runtime_files(),
                ('hook_log_file', CFG.get('hook_log_file') if isinstance(CFG.get('hook_log_file'), str) and '\0' not in CFG['hook_log_file'] else '')])
check_writable_dir(PAUSE_FILE, 'pause_file')
if STATE:
    check_writable_dir(STATE, 'state_file')
for _label, _path in (('pause_file', PAUSE_FILE), ('state_file', STATE)):
    # both are replaced atomically: a directory (or another kind of file) there would fail only when a pause is due
    if _path and os.path.exists(_path) and not os.path.isfile(_path):
        fail(f'"{_label}" ({_path}) is not a regular file')


MAX_EXCLUDE_BYTES = 65536   # the pause document holds the list: it stays far under the 1 MiB that the hook reads


def parse_exclude():
    raw = A.exclude if A.exclude is not None else CFG.get('exclude', [])
    if isinstance(raw, str):
        raw = raw.split(',')
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        fail('"exclude" must be a list of session id prefixes (or one comma separated string)')
    if len(json.dumps(raw)) > MAX_EXCLUDE_BYTES:
        fail(f'"exclude" is longer than {MAX_EXCLUDE_BYTES} bytes: the hook reads no pause file larger than 1 MiB')
    return [x for x in raw if x]


EXCLUDE = parse_exclude()


def parse_pause_command():
    """The `pause_command` of the configuration: [] when it is not set, else the program (an absolute path of an executable file) and its
    arguments. No word of it may be a file the guard writes, except the pause file, which the command may read."""
    raw = CFG.get('pause_command')
    if raw in (None, []):
        return []
    if not isinstance(raw, list) or not all(isinstance(x, str) and x and '\0' not in x for x in raw):
        fail('"pause_command" must be a list of strings: the absolute path of a program, then its arguments')
    if not (os.path.isabs(raw[0]) and ENTRY.can_run(raw[0])):
        fail(f'the program of "pause_command" ({raw[0]}) is not the absolute path of an executable file')
    for word in raw:
        for label, path in written_files():
            if label != 'pause_file' and same_file(word, path):
                fail(f'"pause_command" names {word}, which is the {label} of this guard: a write of the guard would replace or change it')
    return raw


PAUSE_COMMAND = parse_pause_command()
ONLY = [x for x in A.test_only.split(',') if x]


def default_resume_below(threshold):
    """The early-resume cutoff when --resume-below is not given: 10 percent under the threshold, but at least half of it. A cutoff of 0 or less
    (a threshold of 10 or less) can never be undercut by a percentage (0 to 100), so a pause could not end early; half of any allowed threshold
    is above 0 and below the threshold (`or`: a threshold so small that half of it rounds to 0 resumes below the threshold itself)."""
    return max(threshold - 10, threshold / 2) or threshold


RESUME_BELOW = A.resume_below if A.resume_below is not None else default_resume_below(A.threshold)


def module_option(cli, key, check):
    """(value, explicit) of a module option: the command line wins over the configuration file; explicit tells whether it
    was set anywhere (the credits rule turns a not explicitly set pause into a warning when the usage cache shows credits).
    check(key, value) must hold for every value that is set, else the guard exits 2."""
    v = cli if cli is not None else CFG.get(key)
    if v is None:
        return None, False
    check(key, v)
    return v, True


def check_percent(key, v):
    if isinstance(v, bool) or type(v) not in (int, float) or not math.isfinite(v):
        fail(f'"{key}" must be a percentage (a finite number), not {v!r}')


def check_action(key, v):
    if v not in ('pause', 'warn'):
        fail(f'"{key}" must be "pause" or "warn", not {v!r}')


def check_bool(key, v):
    if type(v) is not bool:
        fail(f'"{key}" must be a boolean, not {v!r}')


WEEKLY_ENABLED = bool(module_option(A.weekly_pause, 'weekly_pause', check_bool)[0])
WEEKLY_THRESHOLD, _WEEKLY_THRESHOLD_EXPLICIT = module_option(A.weekly_threshold, 'weekly_threshold', check_percent)
WEEKLY_RESUME_BELOW, _WEEKLY_RESUME_EXPLICIT = module_option(A.weekly_resume_below, 'weekly_resume_below', check_percent)
WEEKLY_ACTION, WEEKLY_ACTION_EXPLICIT = module_option(A.weekly_action, 'weekly_action', check_action)
MODEL_WEEKLY_ENABLED = bool(module_option(A.model_weekly_pause, 'model_weekly_pause', check_bool)[0])
MODEL_WEEKLY_THRESHOLD, _MODEL_THRESHOLD_EXPLICIT = module_option(A.model_weekly_threshold, 'model_weekly_threshold', check_percent)
MODEL_WEEKLY_RESUME_BELOW, _MODEL_RESUME_EXPLICIT = module_option(A.model_weekly_resume_below, 'model_weekly_resume_below', check_percent)
MODEL_WEEKLY_ACTION, MODEL_WEEKLY_ACTION_EXPLICIT = module_option(A.model_weekly_action, 'model_weekly_action', check_action)

if WEEKLY_ENABLED and WEEKLY_THRESHOLD is None:
    WEEKLY_THRESHOLD = DEFAULT_WEEKLY_THRESHOLD
if MODEL_WEEKLY_ENABLED and MODEL_WEEKLY_THRESHOLD is None:
    MODEL_WEEKLY_THRESHOLD = DEFAULT_WEEKLY_THRESHOLD
for _name, _th, _rb, _action, _enabled in (('weekly', WEEKLY_THRESHOLD, WEEKLY_RESUME_BELOW, WEEKLY_ACTION, WEEKLY_ENABLED),
                                           ('model_weekly', MODEL_WEEKLY_THRESHOLD, MODEL_WEEKLY_RESUME_BELOW, MODEL_WEEKLY_ACTION, MODEL_WEEKLY_ENABLED)):
    if _th is not None and not 0 < _th <= 100:
        fail(f'{_name}_threshold must be greater than 0 and at most 100 percent, not {_th:g}')
    if _rb is not None and not 0 <= _rb <= (_th if _th is not None else DEFAULT_WEEKLY_THRESHOLD):
        fail(f'{_name}_resume_below must be between 0 and the {_name} threshold ({(_th if _th is not None else DEFAULT_WEEKLY_THRESHOLD):g}) percent, not {_rb:g}')
    if _action is not None and _action not in ('pause', 'warn'):
        fail(f'{_name}_action must be "pause" or "warn", not {_action!r}')
# the early resume cutoff of each module, when the module is on and none is set: as for the five-hour pause
WEEKLY_RESUME_BELOW = WEEKLY_RESUME_BELOW if WEEKLY_RESUME_BELOW is not None else (default_resume_below(WEEKLY_THRESHOLD) if WEEKLY_ENABLED and WEEKLY_THRESHOLD is not None else None)
MODEL_WEEKLY_RESUME_BELOW = MODEL_WEEKLY_RESUME_BELOW if MODEL_WEEKLY_RESUME_BELOW is not None else (default_resume_below(MODEL_WEEKLY_THRESHOLD) if MODEL_WEEKLY_ENABLED and MODEL_WEEKLY_THRESHOLD is not None else None)
STOP = False


def ts(t=None):
    try:
        return datetime.datetime.fromtimestamp(t if t is not None else time.time()).strftime('%Y-%m-%d %H:%M:%S')
    except (OverflowError, OSError, ValueError):
        return f'(time {t!r} out of range)'


def append_line(path, text):
    """Append to a log without following a link at the final component and without opening anything but a regular file: a link
    that somebody else put in a shared directory must not make this process write into the file it points to. Where os has no O_NOFOLLOW
    (Windows) a link or reparse point at the path is refused before the open."""
    if not hasattr(os, 'O_NOFOLLOW'):
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            st = None
        if st is not None and (stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            raise OSError(f'{path} is a link: nothing is appended to it')
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0), 0o644)
    try:
        if stat.S_ISREG(os.fstat(fd).st_mode):
            os.write(fd, text.encode('utf-8', 'replace'))
    finally:
        os.close(fd)


def log_is_program():
    """Whether log_file is a hook, interpreter or launcher that a registered entry names, or a program that a command of another hook runs
    (settings.json can be rewritten after the start): nothing is appended to a program. settings.json is read once per tick (safe_tick
    forgets the look) and at most once a second outside a tick, not for every line; a scan that finds a program no earlier scan found
    forgets the look too (registered_runtime_files). While a command is not read to its end, a look that lets the line through is not
    kept: it rests on what the log holds at that moment, so the next line looks again. The notice goes to stdout only, never through
    log()."""
    now = time.monotonic()
    if LOG_LOOK[0] is None or now - LOG_LOOK[0] >= LOG_LOOK_S:
        try:
            refuse_program_overwrite(LOG)
            blocked = False
        except OSError:
            blocked = True
        except Exception:
            blocked = False   # a look that fails never costs the log
        unread = any(label == UNSCANNED for label, _ in LAST_SCAN[0])
        LOG_LOOK[:] = [None if unread and not blocked else now, blocked]
        if blocked:
            print(f'{ts()} the log file {LOG} is a program that a command in {SETTINGS or default_settings()} runs: nothing is appended to it (change "log_file", or run five-hour-guard-settings.py add again for a hook entry of this guard; while a command there is not read to its end, a log file that holds other text than the lines of this guard counts as such a program; a file of the guard that a PATH directory of a command comes before the program of its name in, existing or not, is one that the command would run)', flush=True)
    return LOG_LOOK[1]


def log(msg):
    line = f'{ts()} {msg}'
    print(line, flush=True)
    if LOG and not A.dry_run:
        try:
            if not log_is_program():
                append_line(LOG, line + '\n')
        except Exception:
            pass


def fix_hint(label):
    return 'check the configured paths' if label == OTHER_PROGRAM else 'run five-hour-guard-settings.py add again'


OWN_LOG_LINE = re.compile(rb'\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ')   # how every line that log() writes starts


def holds_own_output(path):
    """Whether a write to the pause file, the state file or the log at `path` destroys nothing of somebody else: nothing is there, or a regular
    file (not a link) that is empty or holds what this guard writes there: a pause document, a stored state, log lines. A file that cannot be
    looked at counts as somebody else's."""
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode):
            return False
        if st.st_size == 0:
            return True
        if path == PAUSE_FILE:
            return is_guard_pause(path)
        with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)), 'rb') as f:
            if path == LOG:
                return OWN_LOG_LINE.match(f.read(20)) is not None
            doc = load_json(f)
    except FileNotFoundError:
        return True
    except (OSError, ValueError):
        return False
    return (path == STATE and isinstance(doc, dict) and type(doc.get('paused')) is bool
            and all(doc.get(k) is None or type(doc.get(k)) in (int, float) for k in ('since', 'resume_at')))


def refuse_program_overwrite(*paths):
    """A hook, interpreter or launcher that a registered entry names, or a program that another hook entry runs, is never replaced by a
    write of the guard: settings.json can be rewritten at any moment, so this is looked at at every write (the entry into a pause, each
    renewal and the end of a pause). One look at settings.json serves all the paths of one write. A command that is not read to its end does
    not stop a pause: what it names is not known, so while one is there a path is written only where that destroys nothing of somebody else
    (holds_own_output)."""
    scanned = registered_runtime_files()
    if not SCANNED[0]:   # a session that loaded settings.json before it was damaged still runs its hooks, and none of them is known
        raise OSError(f'{SETTINGS or default_settings()} cannot be read and no earlier read of it succeeded, so the guard cannot tell whether a hook of it runs {paths[0] if paths else "a file of the guard"}: nothing is written until it can be read')
    for label, shadowed in scanned:   # a file of this guard that a command runs from a PATH directory before the program of its name: the session would run it once it is there
        if label == SHADOWED and any(same_file(shadowed, path) for path in paths):
            raise OSError(f"{shadowed} is a file of this guard in a directory of the PATH of a command in {SETTINGS or default_settings()} that comes before the program of its name: nothing is written there (change the path of the guard file, or the PATH of that command)")
        if label == UNRESOLVED_PATH and any(same_file(shadowed, path) for path in paths):
            raise OSError(f"{shadowed} is a file of this guard that a command in {SETTINGS or default_settings()} cannot be read to its end and may name (by a path that only the session knows, by its name in a PATH directory, or in its text): nothing is written there (change the path of the guard file, or the command of that hook)")
    unread = next((text for label, text in scanned if label == UNSCANNED), None)
    if unread is not None:   # what the command names is not known, so a file of the guard that holds something else may be among it
        for path in paths:
            if not holds_own_output(path):
                raise OSError(f'{unread}... in {SETTINGS or default_settings()} is not read to its end and {path} holds something else than what this guard writes there, so the guard cannot tell whether '
                              f'it names {path}: nothing is written (shorten the command, remove the hook or give the guard files of its own)')
    programs = [(label, program) for label, program in scanned if label in PROTECTED_LABELS]
    for path in paths:
        for label, program in programs:
            if same_file(program, path):
                raise OSError(f'the {label} {program} is {path}, a file this guard writes: it is not replaced ({fix_hint(label)})')


def file_identity(st):
    return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)


REPLACE_TRIES = 5   # Windows refuses to replace or rename a file that another process holds open, as the hook does for the moment it reads the pause file
REPLACE_RETRY_S = 0.05


def while_held_open(step):
    """Run a rename or a replace, again a few times while it is refused with PermissionError (Windows: the file is open in another process)."""
    for attempt in range(REPLACE_TRIES):
        try:
            return step()
        except PermissionError:
            if attempt == REPLACE_TRIES - 1:
                raise
            time.sleep(REPLACE_RETRY_S)


def take_away(path, identity, what):
    """Remove the file at `path` only while it has `identity`: the path is moved aside in one step, to a name that is new every time (a rename must not
    replace a file that was kept under one), and what was moved is compared with `identity`. A file that took the place in the instant between the
    look and the removal is put back by a hard link (nothing is overwritten; where links are not supported, or another file is at the path again, it is
    kept under its new name and the log says so, `what` being what it is not). True when the file was removed, False when it was another one;
    FileNotFoundError when there was none."""
    gone = f'{path}.{os.getpid()}.{os.urandom(6).hex()}.gone'
    while_held_open(lambda: os.rename(path, gone))
    if file_identity(os.lstat(gone)) == identity:
        os.unlink(gone)
        return True
    try:
        os.link(gone, path)
    except OSError:   # FileExistsError: another file is there again; any other error: no hard links on this file system. A rename would put the file back too, and replace one that comes in that very instant, so there is none
        log(f'the file that was at {path} is not {what} and is kept as {gone}')   # the one that was moved aside is kept under its new name, and the log says so
    else:
        os.unlink(gone)
    return False


def exchange(first, second):
    """Make two paths change places in one step (Linux `renameat2` with RENAME_EXCHANGE): True when done; False, with nothing changed, where
    the system, the C library or the file system has no such call."""
    try:
        return ctypes.CDLL(None).renameat2(-100, os.fsencode(first), -100, os.fsencode(second), 2) == 0   # (AT_FDCWD, RENAME_EXCHANGE)
    except Exception:
        return False


class KeptAside(OSError):
    """A file that is not ours stays under the temporary name of write_json, which does not remove it."""


def swap_in(tmp, path, expected, mine):
    """Put the file `tmp` (identity `mine`) in place of the file at `path` that has the identity `expected`, and never destroy another file: the two
    paths are exchanged and what came out is looked at. The expected file is removed. Another file (it came in after the look) is put back by an
    exchange again, and what comes out of that is removed only when it is the new file; another one (a second arrival) stays under the temporary
    name (KeptAside, naming it). When the exchange back itself fails, the new file stays at the path (it is never empty) and the file that came in
    stays under the temporary name (KeptAside, naming both). Where the two paths cannot be exchanged the file is looked at once more and replaced by a plain replace, when it
    still has the identity `expected`, and not replaced (OSError) when it has not; a replace that Windows refuses while the file is open
    in another process is tried again, each time after a new look."""
    if not exchange(tmp, path):   # this system or its file system cannot exchange two paths (macOS, Windows), or nothing is at the path any more: a plain replace, after one more look at the file that is expected
        def replace_expected():
            try:
                unchanged = file_identity(os.lstat(path)) == expected
            except FileNotFoundError:
                unchanged = False
            if not unchanged:
                raise OSError(f'the file {path} cannot be put in place: it changed since it was validated, or is gone, and is not replaced')
            os.replace(tmp, path)   # atomic for one file; a file that comes in between the look and this call is replaced, a window of microseconds that exists only where there is no exchange
        while_held_open(replace_expected)
        return
    try:   # what was at the path is under the temporary name now: whatever fails from here on, it is not removed with the new file
        if file_identity(os.lstat(tmp)) == expected:
            os.unlink(tmp)   # the file that was looked at, replaced
            return
        back = exchange(tmp, path)   # another file came in after the look: it goes back
        ours = back and file_identity(os.lstat(tmp)) == mine   # what came out of that is the new file, or another file that came in meanwhile
        if ours:
            os.unlink(tmp)
    except Exception as e:
        raise KeptAside(f'the file {path} changed since it was validated and is not replaced; the file under {tmp} is kept ({e!r})') from e
    if ours:
        raise OSError(f'the file {path} changed since it was validated and is not replaced')
    if not back:   # the new file is in place and the file that came in stays under the temporary name: nothing is destroyed, the path is never empty, and the error says both
        raise KeptAside(f'the file {path} changed since it was validated and the exchange back failed: the file that came in is kept as {tmp}, and the new file is in place at {path}')
    raise KeptAside(f'the file {path} changed since it was validated and is not replaced; the file that came in is kept as {tmp}')


def write_json(path, obj, no_clobber=False, replaces=None):
    """Write atomically. no_clobber: a file that appears at the path meanwhile is kept and the write fails (a hard link is created
    instead of a rename; where links are not supported the destination is reserved exclusively first). replaces: the lstat result of the
    file that this write renews; a file that is not that one any more when the file is put in place (somebody replaced the path since
    the validation) is kept and the write fails; a file that is gone is written like a first publication (no_clobber), so a file that comes in meanwhile is kept. A renewal and the replacing of the reservation (see
    swap_in) put the new file in place by exchanging it with the file at the path; where two paths cannot be exchanged they look at the file once more and
    replace it with a plain replace. The path is never empty (the hook reads no pause file as no pause), and with the exchange a file that came in after the validation is put back, not destroyed. A write
    with neither (the state file) renews the file that is at the path when the write starts, or is a first publication where there is none: it is
    exchanged like the pause file, so where the exchange works no file that comes in after the check of the settings is destroyed."""
    if A.dry_run:
        return
    tmp = f'{path}.{os.getpid()}.{os.urandom(8).hex()}.tmp'   # a name that no other process can have made: nothing is removed to make room for it
    if not no_clobber and replaces is None:   # a plain write (the state file) renews the file that is at the path before the settings are checked, or is a first publication where there is none: a file that comes in after the check is kept
        try:
            replaces = os.lstat(path)
        except FileNotFoundError:
            no_clobber = True
    refuse_program_overwrite(path)
    # exclusive and without following links: another account that can write to the directory cannot redirect the write
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o644)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f)
        mine = file_identity(os.lstat(tmp))   # the new file, before anything is exchanged with it
        if no_clobber:
            try:
                os.link(tmp, path)
            except FileExistsError:
                raise OSError(f'the file {path} appeared meanwhile and is not replaced')
            except OSError:
                # no hard links on this file system: the destination is reserved exclusively (a file that is there is kept and the write
                # fails) and the rename goes over the reservation
                try:
                    reservation = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o644)
                except FileExistsError:
                    raise OSError(f'the file {path} appeared meanwhile and is not replaced')
                try:
                    reserved = file_identity(os.fstat(reservation))
                finally:
                    os.close(reservation)
                try:   # whoever may write to the directory can remove the reservation and put another file at the path: nothing but the reservation is replaced
                    try:
                        if file_identity(os.lstat(path)) != reserved:
                            raise OSError(f'the file {path} appeared meanwhile and is not replaced')
                    except FileNotFoundError:
                        pass   # nothing is there any more: the exchange below fails
                    swap_in(tmp, path, reserved, mine)
                except BaseException:
                    try:
                        if file_identity(os.lstat(path)) == reserved:
                            take_away(path, reserved, 'the reservation')   # the reservation as far as the look tells; what is moved aside is compared again
                    except OSError:
                        pass
                    raise
            else:
                os.unlink(tmp)
        else:
            if replaces is not None:
                try:
                    now = os.lstat(path)
                except FileNotFoundError:
                    now = None
                if now is not None and file_identity(now) != file_identity(replaces):
                    raise OSError(f'the file {path} changed since it was validated and is not replaced')
                if now is None:   # the file is gone: the pause is written the way a first publication is, so a file that comes in now is kept
                    os.unlink(tmp)
                    return write_json(path, obj, no_clobber=True)
                swap_in(tmp, path, file_identity(replaces), mine)
    except KeptAside:
        raise   # the file under the temporary name is not ours
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_state():
    """The stored state, or a fresh one when the file is missing or does not have the shape this guard writes. Every
    pause kind is validated on its own (a weekly reset time can sit seven days ahead; the five-hour one not) and is kept
    only when it has the shape this guard writes. The entry lines of pauses not announced yet are kept the same way while the pause they name is in force in the loaded state too; a line of a pause the state does not hold (a leftover of an older build that kept the line past its pause) is dropped at the load, so a later pause of the same kind announces no line of a pause that never blocked calls."""
    try:
        with open(STATE, encoding='utf-8') as f:
            st = load_json(f)
        now = time.time()
        out = {'paused': False}

        def times_ok(d, max_ahead):
            """(since, resume_at) of a stored pause the guard could have written."""
            if not all(type(d.get(k)) in (int, float) and math.isfinite(d[k]) and 0 < d[k] <= now + max_ahead for k in ('since', 'resume_at')):
                return None
            # enter_*() stamps `since` with the clock of that moment and resume_at lies after it
            if d['since'] <= now + FUTURE_SKEW_S and d['since'] <= d['resume_at']:
                return d['since'], d['resume_at']
            return None

        if st.get('paused') is True:
            ok = times_ok(st, STATE_MAX_AHEAD_S)
            if ok:
                out.update(paused=True, since=ok[0], resume_at=ok[1])
        weekly = st.get('weekly')
        if isinstance(weekly, dict):
            ok = times_ok(weekly, STATE_WEEK_MAX_AHEAD_S)
            if ok:
                out['weekly'] = {'since': ok[0], 'resume_at': ok[1], 'percent': weekly.get('percent') if type(weekly.get('percent')) in (int, float) and not isinstance(weekly.get('percent'), bool) and math.isfinite(weekly.get('percent')) else None}
        model = st.get('model_weekly')
        if isinstance(model, dict):
            kept = {}
            for bid, b in model.items():
                if not isinstance(b, dict) or not bid:   # a bucket without an id is contained in every model id: no pause of this guard
                    continue
                ok = times_ok(b, STATE_WEEK_MAX_AHEAD_S)
                if ok:
                    family = b.get('family')
                    kept[str(bid)] = {'since': ok[0], 'resume_at': ok[1], 'family': family if isinstance(family, str) and family else str(bid), 'percent': b.get('percent') if type(b.get('percent')) in (int, float) and not isinstance(b.get('percent'), bool) and math.isfinite(b.get('percent')) else None}
            if kept:
                out['model_weekly'] = kept
        if st.get('unlink_pending') is True:
            out['unlink_pending'] = True   # a removal that failed: the next tick (and a restart) tries it again
        pending = st.get('threshold_pending')
        if isinstance(pending, list):
            kept = []
            for entry in pending:
                if not (isinstance(entry, dict) and entry.get('kind') in ('five_hour', 'weekly', 'model_weekly')
                        and isinstance(entry.get('line'), str) and entry['line']):
                    continue
                kept_entry = {'kind': entry['kind'], 'line': entry['line']}
                since = entry.get('since')
                if type(since) in (int, float) and not isinstance(since, bool) and math.isfinite(since):
                    kept_entry['since'] = since   # the identity of the pause the line belongs to: a leave announces the line only for the entry of this pause in the document (an entry without it, from a state of a guard before this field, is proved at the leave through the since of its pause in the same state, or by an old document with no per-pause since either)
                if entry['kind'] == 'model_weekly':
                    if not isinstance(entry.get('id'), str) or not entry['id']:
                        continue
                    kept_entry['id'] = entry['id']
                if not pending_in_force(out, kept_entry):
                    continue   # a line whose pause the loaded state does not hold is a leftover of an older build that kept it past its pause: no pause of this guard backs it, and the kind-and-id look a retry announces by would take it for the line of a later pause of the same kind
                kept.append(kept_entry)
            if kept:
                out['threshold_pending'] = kept   # the entry lines of the stored pauses still in force, not announced yet: the first publish announces them
        return out
    except Exception:
        pass
    return {'paused': False}


NEEDS = ('the guard needs the OMC status line showing rate limits, or a running `omc wait`, to keep that file fresh '
         'and a Claude subscription (OAuth) account; see README.md, "Input"')
WARNED = {}   # kind of problem -> time.monotonic() of its last WARNING


def warn_data(kind, text):
    """Loud, but at most once per --warn-every seconds for each kind of problem, so a permanent one does not flood the log."""
    now = time.monotonic()
    last = WARNED.get(kind)
    if last is not None and now - last < A.warn_every:
        return
    WARNED[kind] = now
    log(f'WARNING ({kind}): {text}')


def warn_unread():
    """A command of settings.json that the scan cannot read to its end does not stop the guard (see refuse_program_overwrite), but it is said,
    at most once per --warn-every seconds."""
    unread = [text for label, text in registered_runtime_files() if label == UNSCANNED]
    if unread:
        warn_data('hook-unread', f'{len(unread)} command(s) in {SETTINGS or default_settings()} are not read to their end, so the guard cannot tell whether they name a file of the guard: '
                  f'it writes its pause file, state file and log only where nothing, an empty file or its own earlier output is. First: {unread[0]}...')


CACHE_READ_TRIES = 5     # OMC refreshes the cache by truncating it in place and writing it again: a read in between sees an empty or half-written document
CACHE_RETRY_S = 0.1


def load_cache():
    """The cache document. A document that cannot be decoded is read again a few times (the writer is done within a moment); the last
    failure is raised. A file that is missing or cannot be opened is not repeated."""
    for attempt in range(CACHE_READ_TRIES):
        try:
            with open(CACHE, encoding='utf-8') as f:
                return load_json(f)
        except ValueError:
            if attempt == CACHE_READ_TRIES - 1:
                raise
            time.sleep(CACHE_RETRY_S)


def percent_of(v):
    """A JSON number 0-100, else None ("99" and true are not percentages: invalid, not coerced)."""
    if isinstance(v, bool) or type(v) not in (int, float):
        return None
    return float(v) if math.isfinite(v) and 0 <= v <= 100 else None


def reset_epoch_of(v):
    """ISO 8601 reset time as epoch seconds, None when absent or not a readable ISO string."""
    if not isinstance(v, str) or not v:
        return None
    try:
        return datetime.datetime.fromisoformat(v.replace('Z', '+00:00')).timestamp()
    except Exception:
        return None


def read_usage():
    """Every field the guard reads from one reading of the usage cache, at the age rules of the five-hour reading.

    Returns a dict: age, problem (the five-hour cache problems, as read_cache gave them; None when the cache is fresh and
    ours), five (percent, reset_epoch), weekly (percent, reset_epoch), sonnet and opus (percent, reset_epoch each),
    buckets ([{id, family, percent, reset}] of the weekly model buckets: Sonnet and Opus when the cache shows them, and
    every scopedWeeklyBuckets entry), credits (whether the cache shows extra usage or enterprise credits), raw (the
    document itself, for the usage snapshot) and fresh (whether the weekly modules may act on this reading: the cache
    is ours and its age is neither in the future nor too old, whatever the five-hour percentage says). Never raises."""
    try:
        d = load_cache()
        copy_of_old_data = bool(d.get('error') or d.get('rateLimited'))
        seen_ms = d.get('lastSuccessAt') if copy_of_old_data else d.get('timestamp')
        age = time.time() - (seen_ms / 1000 if type(seen_ms) in (int, float) and math.isfinite(seen_ms) else 0)   # text, a boolean or infinity is not a time: the entry is stale
        x = d.get('data') or {}
        five_pct_raw = x.get('fiveHourPercent')
        five_pct = float(five_pct_raw) if type(five_pct_raw) in (int, float) and not isinstance(five_pct_raw, bool) else (float('nan') if five_pct_raw is not None else None)   # "99" and true are not percentages: invalid, not coerced
        five_reset = reset_epoch_of(x.get('fiveHourResetsAt'))
    except FileNotFoundError:
        return {'age': 1e9, 'problem': ('cache-missing', f'the usage cache {CACHE} does not exist: {NEEDS}'), 'five': (None, None), 'weekly': (None, None), 'sonnet': (None, None), 'opus': (None, None), 'buckets': [], 'credits': False, 'raw': None, 'fresh': False}
    except Exception as e:
        return {'age': 1e9, 'problem': ('cache-unreadable', f'cannot read the usage cache {CACHE}: {e!r}'), 'five': (None, None), 'weekly': (None, None), 'sonnet': (None, None), 'opus': (None, None), 'buckets': [], 'credits': False, 'raw': None, 'fresh': False}
    problem = None
    source = d.get('source')
    if source is not None and source != 'anthropic':   # OMC writes the provider next to the data: another provider's cache is not this account's window
        return {'age': age, 'problem': ('cache-source', f'the usage cache {CACHE} has the source {source!r}, not "anthropic" (a cache of another provider?): it is not acted on, check "usage_cache"'), 'five': (None, None), 'weekly': (None, None), 'sonnet': (None, None), 'opus': (None, None), 'buckets': [], 'credits': False, 'raw': d, 'fresh': False}
    five_problem = None
    if five_pct is None:
        five_problem = ('cache-no-percent', f'the usage cache {CACHE} has no fiveHourPercent (no five-hour window on this account?): {NEEDS}')
    elif not math.isfinite(five_pct) or not 0 <= five_pct <= 100:   # OMC clamps the field to 0-100 when it writes it
        five_pct = None
        five_problem = ('cache-invalid-percent', f'the usage cache {CACHE} has a fiveHourPercent that is not a percentage (not a number, not finite, below 0 or above 100): it is not acted on')
    elif age < -FUTURE_SKEW_S:
        five_pct = None
        five_problem = ('cache-future', f'the usage data is stamped {-age:.0f} s in the future (the clock of the writer is not this one, or the file is not OMC\'s): it is not acted on')
    elif not age <= A.max_age:   # not "age > max": a timestamp that is not a number gives an age that is neither
        five_problem = ('cache-stale', f'the usage data is {age:.0f} s old, older than --max-age ({A.max_age:g} s), so it is not acted on: {NEEDS}')
    # the weekly and model bucket fields of the same reading, at the same age rules
    weekly_pct = percent_of(x.get('weeklyPercent'))
    weekly_reset = reset_epoch_of(x.get('weeklyResetsAt'))
    sonnet_pct, sonnet_reset = percent_of(x.get('sonnetWeeklyPercent')), reset_epoch_of(x.get('sonnetWeeklyResetsAt'))
    opus_pct, opus_reset = percent_of(x.get('opusWeeklyPercent')), reset_epoch_of(x.get('opusWeeklyResetsAt'))
    buckets = []
    for label, p, r in (('sonnet', sonnet_pct, sonnet_reset), ('opus', opus_pct, opus_reset)):
        if p is not None:
            buckets.append({'id': label, 'family': label, 'percent': p, 'reset': r})
    for b in x.get('scopedWeeklyBuckets') if isinstance(x.get('scopedWeeklyBuckets'), list) else []:
        if not isinstance(b, dict):
            continue
        bid = b.get('id')
        pct_b = percent_of(b.get('percent'))
        if not isinstance(bid, str) or not bid or pct_b is None:
            continue
        family = b.get('label')
        buckets.append({'id': bid, 'family': family if isinstance(family, str) and family else bid, 'percent': pct_b, 'reset': reset_epoch_of(b.get('resetsAt'))})
    credits = any(isinstance(x.get(k), (int, float)) and not isinstance(x.get(k), bool) or isinstance(x.get(k), str) and x.get(k) for k in (
        'extraUsageSpentUsd', 'extraUsageLimitUsd', 'extraUsagePercent', 'extraUsageResetsAt',
        'enterpriseSpentUsd', 'enterpriseLimitUsd', 'enterpriseUtilization', 'enterpriseCurrency', 'enterpriseDecimalPlaces')) or x.get('enterpriseCurrency') is not None
    # whether the weekly modules may act on the reading: the cache is ours and its age is neither in the future nor too old. A missing
    # five-hour percentage (a plan without a five-hour window) says nothing against it; one that is not a percentage is a document not as
    # OMC writes it, and the five-hour problem of a timestamp in the future is judged by the age itself
    fresh = (five_problem is None or five_problem[0] != 'cache-invalid-percent') and not age < -FUTURE_SKEW_S and age <= A.max_age
    return {'age': age, 'problem': five_problem, 'five': (five_pct, five_reset), 'weekly': (weekly_pct, weekly_reset),
            'sonnet': (sonnet_pct, sonnet_reset), 'opus': (opus_pct, opus_reset), 'buckets': buckets, 'credits': bool(credits), 'raw': d, 'fresh': fresh}


LAST_WIRING_CHECK = [None]   # time.monotonic() of the last hook_check
HOLD_CAP = [None]   # the smallest timeout of the hook entries the wiring check last saw; None: the entry module's minimum


def hold_cap():
    """How long the hook may hold one call, written into the version 3 pause document: the smallest timeout of the hook
    entries in settings.json (the wiring check reads it), or the minimum timeout the settings tool writes when no entry
    carries a usable one."""
    return HOLD_CAP[0] if HOLD_CAP[0] else ENTRY.MIN_TIMEOUT_S


def hook_check(where):
    """A pause with no registered hook holds nothing: say so loudly (a later settings rewrite could drop the entry). Advice only: a
    check that fails on an entry it did not expect is reported and never keeps the guard from starting or from entering a pause."""
    try:
        check_wiring(where)
    except Exception as e:
        log(f'WARNING ({where}): the check of the hook entry failed ({e!r}): the guard goes on, the entry in {SETTINGS or default_settings()} was not checked')


def check_wiring(where):
    if not SETTINGS:
        return
    LAST_WIRING_CHECK[0] = time.monotonic()
    try:
        with open(SETTINGS, encoding='utf-8') as f:
            data = load_json(f)
        groups = data.get('hooks', {}).get('PreToolUse', [])
        entries = command_hooks(groups)
        ours = [h['command'] for _g, h in entries]
        matchers = [g.get('matcher') for g, _h in entries]
        handlers = [h for _g, h in entries]
    except Exception as e:
        log(f'WARNING ({where}): cannot read the hook entries of {SETTINGS}: {e!r}')
        return
    if not ours:
        log(f'WARNING ({where}): hook {HOOK_NAME} is NOT registered in {SETTINGS}: a pause would hold no session. Run five-hour-guard-settings.py add')
    if ours and not any(m in (None, '', '*') for m in matchers):
        log(f'WARNING ({where}): the hook entry in {SETTINGS} has the matcher {matchers[0]!r}, which does not cover every tool: calls of other tools would go on during a pause. Run five-hour-guard-settings.py add again')
    for handler in handlers:
        for problem in ENTRY.handler_problems(handler) + ENTRY.file_problems(handler['command']):
            log(f'WARNING ({where}): the hook entry in {SETTINGS}: {problem}. Run five-hour-guard-settings.py add again')
    timeouts = [ENTRY.handler_timeout(h) for h in handlers]
    timeouts = [t for t in timeouts if t]
    HOLD_CAP[0] = min(timeouts) if timeouts else None
    runtime = configured_files()
    registered = registered_runtime_files()
    for la, pa, lb, pb in collisions(runtime + registered):
        if not ({la, lb} & (PROTECTED_LABELS | {ENTRY_LOG})):
            continue   # two configured files were refused at the start
        program, other = ((la, pa), (lb, pb)) if la in PROTECTED_LABELS | {ENTRY_LOG} and lb not in PROTECTED_LABELS | {ENTRY_LOG} else ((lb, pb), (la, pa))
        if program[0] == OTHER_PROGRAM:
            log(f'WARNING ({where}): the {program[0]} {program[1]} (run by a command in {SETTINGS}) is the {other[0]} of this guard ({other[1]}): every write of the guard to that file is refused, so the guard stores no pause (check the configured paths)')
        elif program[0] in (ENTRY_FILE, ENTRY_LOG):
            log(f'WARNING ({where}): the hook entry in {SETTINGS} names {program[1]}, which is the {other[0]} of this guard ({other[1]}): the hook would append to it or a write of the guard would replace it, so a pause would hold no session. Run five-hour-guard-settings.py add again')
        else:
            log(f'WARNING ({where}): the {program[0]} {program[1]} is the {other[0]} of this guard ({other[1]}): a write of the guard would replace the program, so a pause would hold no session. Run five-hour-guard-settings.py add again')
    expected = ENTRY.entry_command(PAUSE_FILE, BUNDLED_HOOK, sys.executable, hook_log_setting())
    for command in ours:
        if command != expected:   # one rule instead of a check per field: whatever differs from the generated entry may let calls through
            log(f'WARNING ({where}): the hook entry in {SETTINGS} is not the entry this guard generates for its pause file {PAUSE_FILE}; a difference can let every call through during a pause. Replace its command with this one (or run five-hour-guard-settings.py add): {expected}')


def live_owner():
    """Where no lock names the owner of the pause file (LOCKING is false), the pid of another running process whose document there has a
    current heartbeat; None otherwise (also whenever a lock is held: the lock is then the proof, a live pid proves nothing)."""
    if LOCKING:
        return None
    try:
        with open(PAUSE_FILE, encoding='utf-8') as f:
            doc = load_json(f)
        owner, valid_until = doc.get('pid'), doc.get('valid_until') or 0
        return owner if owner != os.getpid() and valid_until > time.time() and pid_alive(owner) else None
    except Exception:
        return None


def hook_log_collisions():
    """[(file named by the hook entry, label, path)]: a file that the registered entry names (its hook log, hook or interpreter: a settings
    rewrite after the start can make it that) and that is a file of the guard or a program. For every call it holds the hook appends a
    line to its log, which would end a pause (the pause file stops being one), destroy the state or the usage cache, or corrupt the
    program. The start refuses these pairs (check_distinct); this is the same look after the start."""
    found = []
    for la, pa, lb, pb in collisions(configured_files() + registered_runtime_files()):
        if la in (ENTRY_FILE, ENTRY_LOG):
            found.append((pa, lb, pb))
        elif lb in (ENTRY_FILE, ENTRY_LOG):
            found.append((pb, la, pa))
    return found


def check_pause_path():
    """Never publish over a file that is not a pause of this guard: something else may have created it after the start check (a shared or
    mistyped path). Returns the lstat result of the file that exists, None when there is none: the caller acts on this one look (a second
    look could find a file that appeared in between and take it for the pause it may replace) and gives the result to write_json, which
    renews exactly that file. Nothing is published either while the hook log of a registered entry is a file of the guard or a program
    (hook_log_collisions): it is every publication, the entry into a pause and each renewal."""
    if not keep_locks():
        raise OSError('a lock file of this guard was removed or replaced and another guard holds the new one: no pause is published or renewed')
    for log_path, label, _path in hook_log_collisions()[:1]:
        if LAST_WIRING_CHECK[0] is None or time.monotonic() - LAST_WIRING_CHECK[0] >= A.warn_every:
            hook_check('pause refused')   # the wiring check names every file the hook log is, as it does when a pause begins
        raise OSError(f'the hook entry in {SETTINGS or default_settings()} names {log_path}, which is the {label} of this guard: the hook would append its log lines to it or a write would replace it, so no pause is published or renewed (run five-hour-guard-settings.py add again)')
    try:
        seen = os.lstat(PAUSE_FILE)
    except (OSError, ValueError):
        return None
    if not is_guard_pause(PAUSE_FILE):
        raise OSError(f'the file {PAUSE_FILE} is not a pause file of this guard: it is left untouched and no pause is published (check "pause_file")')
    owner = live_owner()
    if owner is not None:   # with no lock the shape of the document says nothing about whose it is: a second guard would renew it with its own pid
        raise OSError(f'the pause file {PAUSE_FILE} belongs to the running process {owner}: another guard uses it, so no pause is published (two guards must not share one pause_file)')
    return seen


def publish(state, pct=None, only=None):
    """(Re)write the pause file the hook reads. Atomic; called every tick while any pause is in force. The document is
    version 2 (today's exact shape) while only the five-hour pause is in force, and version 3 with a pauses list (one
    entry per pause: five_hour, weekly, model_weekly with id and family, each with the since of its entry) and the hold cap of the hook entry while a
    weekly or model weekly pause is in force too. The top-level resume_at stays the latest resume time of the pauses
    that hold every session (what pause_command reads; with buckets only it is the latest bucket resume time)."""
    now = time.time()
    if state.get('weekly') or state.get('model_weekly'):
        doc = v3_document(state, pct, now)
    else:
        doc = {'v': 2, 'paused': True, 'since': state['since'], 'resume_at': state['resume_at'],
               'valid_until': now + A.heartbeat, 'exclude': EXCLUDE, 'percent': pct, 'pid': os.getpid()}
        if only:
            doc['only'] = only
    seen = check_pause_path()
    write_json(PAUSE_FILE, doc, no_clobber=seen is None, replaces=seen)


def v3_document(state, pct5, now):
    """The version 3 pause document: the same outer fields plus a pauses list and hold_cap. Every pause names its own
    `since` (the moment of its entry, which never changes while the pause lasts): a leave that says the kept line of a
    pause matches that `since` against the document, so an entry a document still holds for a pause that has left is
    no proof for a later pause of the same kind and id."""
    pauses, everyone = [], []
    if state.get('paused'):
        pauses.append({'kind': 'five_hour', 'since': state['since'], 'resume_at': state['resume_at'], 'percent': pct5})
        everyone.append(state['resume_at'])
    weekly = state.get('weekly')
    if weekly:
        pauses.append({'kind': 'weekly', 'since': weekly['since'], 'resume_at': weekly['resume_at'], 'percent': weekly.get('percent')})
        everyone.append(weekly['resume_at'])
    buckets = state.get('model_weekly') or {}
    bucket_resumes = []
    for bid, st in sorted(buckets.items()):
        pauses.append({'kind': 'model_weekly', 'id': bid, 'family': st.get('family') or bid, 'since': st['since'], 'resume_at': st['resume_at'], 'percent': st.get('percent')})
        bucket_resumes.append(st['resume_at'])
    since = min([st['since'] for st in (state.get('paused') and [state] or []) + ([weekly] if weekly else []) + list(buckets.values())] or [now])
    return {'v': 3, 'paused': True,
            'since': since,
            'resume_at': max(everyone) if everyone else (max(bucket_resumes) if bucket_resumes else now),
            'valid_until': now + A.heartbeat, 'exclude': EXCLUDE, 'percent': pct5, 'pid': os.getpid(),
            'pauses': pauses, 'hold_cap': hold_cap()}


def unpublish(strict=False):
    """Remove the pause file. False when it could not be removed (logged), so that a caller can keep its state and try again.
    The file is looked at again right before it is removed: one that is not a regular pause document of this guard any more
    (somebody created or replaced it since the last check) is never removed; strict makes that a configuration error (exit 2).
    The path is then moved aside in one step and what was moved is compared with what was looked at: a file that took the place in the
    instant between is put back by a hard link (nothing is overwritten; where links are not supported, or another file is at the path again, it is kept under its new name and the log says so), so the removal can only hit the file that was looked at."""
    if A.dry_run:
        return True
    try:
        before = os.lstat(PAUSE_FILE)
        ours = stat.S_ISREG(before.st_mode) and is_guard_pause(PAUSE_FILE)
        after = os.lstat(PAUSE_FILE)
        ours = ours and (before.st_ino, before.st_mtime_ns, before.st_size) == (after.st_ino, after.st_mtime_ns, after.st_size)
    except FileNotFoundError:
        return True
    except Exception as e:
        log(f'cannot remove pause file: {e!r}')
        return False
    owner = live_owner() if ours else None   # no lock: the shape does not say whose pause it is, a live process with a current heartbeat that is not this one published it
    if owner is not None:
        log(f'the pause file {PAUSE_FILE} belongs to the running process {owner}: left alone')
        return True
    if ours:
        try:
            ours = take_away(PAUSE_FILE, file_identity(before), 'a pause file of this guard')
        except FileNotFoundError:
            pass
        except Exception as e:
            log(f'cannot remove pause file: {e!r}')
            return False
    if not ours:
        if strict:
            fail(f'the file {PAUSE_FILE} is not a pause file of this guard (it changed since the start check): it is left untouched; check "pause_file", or remove the file yourself')
        log(f'the file {PAUSE_FILE} is not a pause file of this guard any more: left alone')
    return True


PAUSE_PROCESS = [None]   # the pause_command (subprocess.Popen) of the pause in force
PAUSE_COMMAND_GRACE_S = 5   # the time pause_command has to end after its standard input is closed, and again after it is terminated
PAUSE_COMMAND_LOGGED = [None]   # `since` of the pause for which a start of pause_command was logged


def run_pause_command(since):
    """Keep pause_command running while the pause that began at `since` lasts: it is started when the pause begins, and again at a later
    tick when it has ended. Its standard input is a pipe that only the guard holds, so it reads the end of it when the pause is over and
    also when the guard dies in any way. The first start of a pause is logged; a later one in the same pause is a warning, so a command
    that ends at once does not write a line at every tick. A command that cannot be run is a warning: the pause goes on."""
    process = PAUSE_PROCESS[0]
    if not PAUSE_COMMAND or A.dry_run or (process is not None and process.poll() is None):
        return
    if process is not None:
        warn_data('pause-command-ended', f'pause_command ended with status {process.returncode} while the pause lasts: it is run again')
    import subprocess   # imported here and in end_pause_command: only a guard with a pause_command needs it
    try:
        PAUSE_PROCESS[0] = subprocess.Popen(PAUSE_COMMAND, stdin=subprocess.PIPE)
    except (OSError, ValueError) as e:
        PAUSE_PROCESS[0] = None
        warn_data('pause-command', f'cannot run pause_command ({e!r}): the pause goes on without it')
        return
    if PAUSE_COMMAND_LOGGED[0] == since:
        warn_data('pause-command-started', f'pause_command started again (pid {PAUSE_PROCESS[0].pid})')
    else:
        PAUSE_COMMAND_LOGGED[0] = since
        log(f'pause_command started (pid {PAUSE_PROCESS[0].pid})')


def end_pause_command():
    """End the pause_command of a pause that is over: its standard input is closed; when it goes on, it is terminated, then killed (only this
    child of the guard, never another process)."""
    process, PAUSE_PROCESS[0] = PAUSE_PROCESS[0], None
    if process is None:
        return
    import subprocess
    try:
        process.stdin.close()
    except OSError:
        pass
    for push in (None, process.terminate, process.kill):
        if push:
            push()
        try:
            process.wait(timeout=PAUSE_COMMAND_GRACE_S)
        except subprocess.TimeoutExpired:
            continue
        log(f'pause_command ended (status {process.returncode})')
        return
    log(f'ERROR: pause_command (pid {process.pid}) did not end')


def enter_pause(state, pct, reset_ts):
    if not A.dry_run:
        check_pause_path()   # before anything is stored: a pause that cannot be published must not be remembered
        for label, path, out_label in program_collisions():
            raise OSError(f'the {label} {path} is the {out_label} of this guard: a pause would replace the program, so none is stored ({fix_hint(label)})')
        refuse_program_overwrite(*[x for x in (STATE, PAUSE_FILE) if x])   # also, beside a command that is not read to its end, a file that holds something else: no pause is remembered that cannot be written
    state.update(paused=True, since=time.time(), resume_at=reset_ts + A.margin)
    threshold = f'THRESHOLD: 5h {pct} %, reset {ts(reset_ts)}; pause until {ts(state["resume_at"])}'
    if A.dry_run:
        log(threshold)   # in a dry run nothing is written: the line says what would happen, no pause file backs it
        hook_check('pause start')
        return
    hook_check('pause start')   # before anything is written: the warnings come before a pause exists, and the hold cap of a version 3 pause file is the one of this check
    state.setdefault('threshold_pending', []).append({'kind': 'five_hour', 'since': state['since'], 'line': threshold})   # the line survives a write that fails: whichever tick first stores and publishes the pause announces it (the since names this pause, so a leave announces it by no entry of an older pause of the same kind)
    write_json(STATE, state)   # the durable state first: a pause file with no stored pause behind it would be removed as a leftover after a crash
    publish(state, pct)   # the pause file precedes its THRESHOLD line: whoever reads the line (a supervisor that relays it) sees a pause already in force
    log(threshold)
    run_pause_command(state['since'])   # started before the acknowledgement is persisted: the command waits for no write (the write that fails here is the next tick's to store)
    if announced(state, 'five_hour'):
        persist_announced(state)   # the cleared marker is persisted too: a restart (or --once) never announces the entry line twice


def leave_pause(state, why):
    """Leave the five-hour pause: the state is written first, then the pause file is renewed for the pauses that stay
    (a weekly or model weekly pause in force keeps the file in force, version 3) or removed when none stays. When the
    state write fails the pause stays as it is (in memory, on disk and as a file) and the next tick tries again. When the
    file cannot be renewed and no other pause stays, the removal is retried at the next tick. Where no lock names the
    owner, a pause file of a live process that is not this one is its pause (see live_owner): the state is not written
    then and the file is left alone. The locks are looked at again first, right before anything is written or removed. The
    entry line kept for this pause (threshold_pending) is dropped with it: a pause that has left before any publication
    succeeded is announced by no line, and one the pause file holds says its THRESHOLD line first (a run killed
    between the publication and the announcement at the entry leaves the line kept with a pause that blocked calls).
    The saying comes before the write that drops the lines: a stop in the gap after that write could never say them,
    and a stop after the saying leaves the line stored, so the next leave says it again (a threshold is said twice
    rather than missed)."""
    if not keep_locks():
        raise OSError('a lock file of this guard was removed or replaced and another guard holds the new one: no state is written and no pause is removed')
    owner = live_owner()
    if owner is not None:
        state.update(paused=False, since=None, resume_at=None)   # this guard has no five-hour pause to keep any more
        state.pop('unlink_pending', None)
        discard_gone_pending(state)   # the line kept for this pause goes with it: no later pause of the same kind announces it
        log(f'the pause file {PAUSE_FILE} belongs to the running process {owner}: the state is left as it is and the pause is left alone')
        if not (state.get('weekly') or state.get('paused')):
            end_pause_command()
        return
    try:
        out = {**{k: v for k, v in state.items() if k != 'unlink_pending'}, 'paused': False, 'since': None, 'resume_at': None}
        gone = gone_pending(out)   # the five-hour entries the leave drops: their lines come out below when the pause was published
        discard_gone_pending(out)   # the pause that leaves is announced by no line: the line kept for a write that failed does not survive it on disk
        announce_gone_pending(gone, {('five_hour', None): state.get('since')})   # said before the write drops the lines from the state (a stop in the gap after the write could never say them, a stop after the saying says them again at the next leave); the state still holds the since of the pause that leaves here, and the since proves a line a guard before per-pause identity kept
        write_json(STATE, out)
    except Exception:
        end_pause_command()   # the failed tick does not renew the pause file: the sessions are released when it lapses
        raise
    state.update(paused=False, since=None, resume_at=None)
    discard_gone_pending(state)
    if state.get('weekly') or state.get('model_weekly'):
        publish(state)   # the pause file is renewed for the pauses that stay
        log(f'RESUMED ({why}); the pause file stays in force for the remaining pause(s)')
        if not state.get('weekly'):
            end_pause_command()   # only model buckets stay, and they never run pause_command
        return
    removed = unpublish()   # the waiting calls first, then pause_command, which may take a moment to end
    end_pause_command()
    if not removed:
        state['unlink_pending'] = True
        raise OSError(f'the pause file {PAUSE_FILE} could not be removed: the removal is tried again at the next tick')
    state.pop('unlink_pending', None)
    log(f'RESUMED ({why}): pause file removed, waiting tool calls continue')


def latest_resume(state):
    """The latest resume time of the pauses in force, None when none is: the start names it, also when only model
    buckets are in force (their resume time, not the hour of the start)."""
    pauses = [st for st in [state.get('paused') and state, state.get('weekly')] + list((state.get('model_weekly') or {}).values()) if st]
    return max(st['resume_at'] for st in pauses) if pauses else None


def usage_line(usage):
    """One log line with the weekly and model bucket values of a reading (the trace the README promises), None when the
    reading has none of them."""
    parts = []
    if usage['weekly'][0] is not None:
        parts.append(f'weekly {usage["weekly"][0]:g} % (reset {ts(usage["weekly"][1]) if usage["weekly"][1] else "unknown"})')
    for b in usage['buckets']:
        parts.append(f'{b["family"]} {b["percent"]:g} % (reset {ts(b["reset"]) if b["reset"] else "unknown"})')
    if usage['credits']:
        parts.append('credits visible')
    return 'USAGE: ' + ', '.join(parts) if parts else None


def read_values(usage, fresh):
    """The weekly and bucket values of a reading, for the RESUMED lines of the weekly modules (the trace the README
    promises): the values themselves, with a note when the cache is not fresh; '' when the reading has none."""
    line = usage_line(usage)
    return f'; read: {line[len("USAGE: "):]}' + ('' if fresh else ' (cache not fresh)') if line else ''


IDENTITY_KEY = re.compile(r'(?i)(credential|identity|token|secret|api[._-]?key|auth|profile)')


def strip_identity(obj):
    """The document without the fields that identify the credentials (credentialIdentity, the token hash and the like):
    the usage snapshot keeps no field whose name matches."""
    if isinstance(obj, dict):
        return {k: strip_identity(v) for k, v in obj.items() if not IDENTITY_KEY.match(str(k))}
    if isinstance(obj, list):
        return [strip_identity(x) for x in obj]
    return obj


def snapshot_usage(doc):
    """Write a copy of the usage cache read at the moment a weekly or model pause begins, next to the log (or next to the
    state file where no log is set), rotated: at most USAGE_SNAPSHOT_MAX_FILES files, the oldest deleted. Nothing is
    written where neither a log nor a state file names a writable directory, and a failure is logged, not raised."""
    if A.dry_run or not isinstance(doc, dict):
        return
    anchor = LOG or STATE
    if not anchor:
        return
    directory = os.path.dirname(os.path.abspath(anchor))
    try:
        os.makedirs(directory, exist_ok=True)
        text = json.dumps(strip_identity(doc), indent=2)
        name = f'usage-snapshot-{time.strftime("%Y%m%d-%H%M%S")}-{os.getpid()}-{os.urandom(4).hex()}'
        tmp = f'{directory}/{name}.tmp'
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644), 'w', encoding='utf-8') as f:
            f.write(text)
        os.replace(tmp, f'{directory}/{name}.json')
        snapshots = sorted(glob.glob(f'{directory}/usage-snapshot-*.json'))
        for old in snapshots[:-USAGE_SNAPSHOT_MAX_FILES] if len(snapshots) > USAGE_SNAPSHOT_MAX_FILES else []:
            try:
                os.unlink(old)
            except OSError:
                pass
    except Exception as e:
        log(f'WARNING (usage snapshot): cannot write the usage snapshot next to {anchor}: {e!r}')


def pending_in_force(state, entry):
    """Whether the pause a pending entry line belongs to is in force: the kind decides, and for a bucket pause the id."""
    return state.get('paused') if entry['kind'] == 'five_hour' else state.get('weekly') if entry['kind'] == 'weekly' else entry.get('id') in (state.get('model_weekly') or {})


def discard_gone_pending(state):
    """Drop the pending entry lines whose pause is no longer in force: a pause that has left before any publication
    succeeded is announced by no line (announce_gone_pending says the lines of the ones the file holds, before the
    RESUMED line), and a line kept for a pause that left must not survive the leave, where the kind-and-id look of
    announce_pending would one day take it for the line of a later pause of the same kind and both lines would come out.
    True when entries were dropped (the caller then writes the state, so the drop does not stay in memory only)."""
    entries = state.get('threshold_pending')
    if not entries:
        return False
    kept = [entry for entry in entries if pending_in_force(state, entry)]
    if len(kept) == len(entries):
        return False
    if kept:
        state['threshold_pending'] = kept
    else:
        del state['threshold_pending']
    return True


def gone_pending(state):
    """The pending entry lines the state drops at a leave (the pauses no longer in force there), read before
    discard_gone_pending drops them: the leave announces the ones the pause file holds."""
    entries = state.get('threshold_pending')
    return [entry for entry in entries if not pending_in_force(state, entry)] if entries else []


def document_pauses(doc):
    """The (kind, id, since) triples of the pauses a guard pause document holds: version 2 is the five-hour pause alone
    (its since at the top level), version 3 names every pause in its pauses list (a bucket by its id, every pause with
    the since of its entry). The since tells one pause of a kind from a later one of the same kind and id: an entry a
    document still holds for a pause that has left is no proof for the line of the later pause."""
    if doc.get('v') == 3:
        return {(p['kind'], p.get('id'), p.get('since')) for p in doc['pauses']}
    return {('five_hour', None, doc.get('since'))}


def pause_document_in_force():
    """The pause document the file holds while it holds a pause of this guard and no live other process owns it, None
    otherwise (not a regular file in the shape publish writes, or a live other owner): the pending lines a leave drops
    are announced only while this document holds their pause (the pause blocked calls, so a supervisor must see its
    THRESHOLD line). A pause whose publication never succeeded is in no document: while another pause holds the file,
    a leave announces its kept line by no line either."""
    try:
        if not stat.S_ISREG(os.lstat(PAUSE_FILE).st_mode):
            return None
        fd = os.open(PAUSE_FILE, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        with os.fdopen(fd, encoding='utf-8') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            if not hasattr(os, 'O_NOFOLLOW') and not stat.S_ISREG(os.lstat(PAUSE_FILE).st_mode):
                return None   # Windows: a link that replaced the file since the look is seen here
            doc = guard_pause_document(load_json(f))
    except (OSError, ValueError):
        return None
    return None if doc is None or live_owner() is not None else doc


def announce_gone_pending(entries, pause_since=None):
    """The THRESHOLD lines of the pauses a leave drops, announced while the pause file is in force and holds the pause of
    the line: a run killed between the publication at the entry and the announcement there has left such a line stored
    with a pause that blocked calls, and the leave (the first tick after the restart, or the stop) says the threshold
    before it says the resume. The leave calls this before the write that drops the lines: a notice stays stored until it
    has been said, so a stop cannot fall between the state write and the saying and lose it (a stop after the saying
    leaves the line stored, and the next leave says it again). The lines of a pause that never published come out at no
    leave: the document then holds another pause (or none), and the leave drops the line in silence. The document proves
    a line's pause by the identity of the pause instance (the kind, the id of a bucket, and the since of its entry): a
    document that still holds the entry of a pause of the same kind and id that has left (its leave could not renew the
    file) is no proof for the line of the later pause, which never blocked calls. A line that a guard before per-pause
    identity kept (an entry without a since) is proved through the since that its pause carries in the state the leave
    drops it from (pause_since: the leaving pauses by kind and bucket id; a version 2 file names it at the top level and
    a version 3 entry names it), and by the kind and the id alone when the document is from that time too (its entry has
    no since)."""
    if not entries:
        return
    doc = pause_document_in_force()
    if doc is None:
        return
    held = document_pauses(doc)
    for entry in entries:
        key = (entry['kind'], entry.get('id'))
        since = entry.get('since')
        if since is not None:
            if key + (since,) in held:
                log(entry['line'])
        elif key + ((pause_since or {}).get(key),) in held or key + (None,) in held:
            log(entry['line'])

def announce_pending(state):
    """The THRESHOLD lines of pauses entered but not announced yet (threshold_pending: an entry whose state or pause file
    could not be written kept the line with the pause in the state): whichever path first publishes the pause logs the
    line, so a supervisor never misses the threshold of a pause the file holds. A pause that has left before any
    publication succeeded is announced by no line: the leave drops its line (discard_gone_pending), and a line left over
    from before that drop is dropped here. True when entries were dropped (the caller then writes the state, so the
    marker does not survive on disk)."""
    entries = state.pop('threshold_pending', None)
    if not entries:
        return False
    for entry in entries:
        if pending_in_force(state, entry):
            log(entry['line'])
    return True


def announced(state, kind, bid=None):
    """The THRESHOLD line of a pause has come out at its entry: the line kept for a write that fails is dropped again.
    True when an entry was dropped (the caller then writes the state, so the marker does not survive on disk)."""
    pending = state.get('threshold_pending')
    if not pending:
        return False
    rest = [entry for entry in pending if not (entry['kind'] == kind and entry.get('id') == bid)]
    if len(rest) == len(pending):
        return False
    if rest:
        state['threshold_pending'] = rest
    else:
        del state['threshold_pending']
    return True


ACK_WRITE_TRIES = 5    # the write that clears an announced line from the disk is tried again: a run that gives up on it leaves the marker stored and the next run announces the line again
ACK_WRITE_RETRY_S = 0.1


def persist_announced(state):
    """Persist the state right after an announcement dropped its marker (`announced` or `announce_pending` returned True),
    tried a few times: between the drop in memory and this write the marker is still on the disk, so a run that gives up
    here (a transient failure in a --once run, a daemon stopped right after the announcement) leaves the marker stored, and
    the next run loads it and announces the same entry line again. The last failure is raised like any state write that
    fails: the daemon then writes the state from the memory that no longer holds the marker at its next tick."""
    for attempt in range(ACK_WRITE_TRIES):
        try:
            write_json(STATE, state)
            return
        except Exception:
            if attempt == ACK_WRITE_TRIES - 1:
                raise
            time.sleep(ACK_WRITE_RETRY_S)


def weekly_enter(state, pct, reset_ts, raw_doc=None):
    """Enter the weekly pause, in the same order as the five-hour one: the checks of the pause path and of the programs
    of the settings, the hook entry (its hold cap goes into the pause file), the state file, the pause file (and the
    usage snapshot), the THRESHOLD line, pause_command. The pause file precedes its THRESHOLD line: whoever reads the
    line (a supervisor that relays it) sees a pause already in force."""
    if not A.dry_run:
        check_pause_path()   # before anything is stored: a pause that cannot be published must not be remembered
        for label, path, out_label in program_collisions():
            raise OSError(f'the {label} {path} is the {out_label} of this guard: a pause would replace the program, so none is stored ({fix_hint(label)})')
        refuse_program_overwrite(*[x for x in (STATE, PAUSE_FILE) if x])
    state['weekly'] = {'since': time.time(), 'resume_at': reset_ts + A.margin, 'percent': pct}
    threshold = f'THRESHOLD: weekly {pct:g} %, reset {ts(reset_ts)}; pause until {ts(state["weekly"]["resume_at"])}'
    if A.dry_run:
        log(threshold)   # in a dry run nothing is written: the line says what would happen, no pause file backs it
        hook_check('pause start')
        return
    hook_check('pause start')   # before anything is written: the warnings come before a pause exists, and the hold cap of the pause file is the one of this check
    state.setdefault('threshold_pending', []).append({'kind': 'weekly', 'since': state['weekly']['since'], 'line': threshold})   # the line survives a write that fails: whichever tick first stores and publishes the pause announces it (the since names this pause, so a leave announces it by no entry of an older pause of the same kind)
    write_json(STATE, state)   # the durable state first
    publish(state)   # the pause file precedes its THRESHOLD line: whoever reads the line (a supervisor that relays it) sees a pause already in force
    snapshot_usage(raw_doc)
    log(threshold)
    run_pause_command(state['weekly']['since'])   # started before the acknowledgement is persisted: the command waits for no write (the write that fails here is the next tick's to store)
    if announced(state, 'weekly'):
        persist_announced(state)   # the cleared marker is persisted too: a restart (or --once) never announces the entry line twice


def weekly_leave(state, why, read=''):
    """End the weekly pause: the state is written first (weekly: null), then the pause file is renewed for the pauses
    that stay (the five-hour pause, the model buckets) or removed when none stays. pause_command keeps running while a
    pause that holds every session (the five-hour one) stays in force; it ends when none does. `read` (the values of
    the reading the leave is based on, see read_values) ends each RESUMED line. The entry line kept for the weekly pause
    is dropped with it: a pause the pause file holds says its THRESHOLD line first (a run killed between the
    publication and the announcement at the entry leaves the line kept with a pause that blocked calls). The saying
    comes before the write that drops the line: a stop in the gap after that write could never say it, and a stop after
    the saying leaves it stored, so the next leave says it again (a threshold is said twice rather than missed)."""
    if not keep_locks():
        raise OSError('a lock file of this guard was removed or replaced and another guard holds the new one: no state is written and no pause is removed')
    kept = state.get('weekly')
    state.pop('weekly', None)
    try:
        out = {**{k: v for k, v in state.items() if k != 'unlink_pending'}, 'weekly': None}
        gone = gone_pending(out)   # the weekly entries the leave drops: their lines come out below when the pause was published
        discard_gone_pending(out)   # the pause that leaves is announced by no line: the line kept for a write that failed does not survive it on disk
        announce_gone_pending(gone, {('weekly', None): (kept or {}).get('since')})   # said before the write drops the lines from the state (a stop in the gap after the write could never say them, a stop after the saying says them again at the next leave); kept is the weekly pause that leaves as the state holds it, and its since proves a line a guard before per-pause identity kept
        write_json(STATE, out)
    except Exception:
        if kept is not None:
            state['weekly'] = kept
        raise
    discard_gone_pending(state)
    if state.get('paused') or state.get('model_weekly'):
        publish(state)
        log(f'RESUMED (weekly {why}); the pause file stays in force for the remaining pause(s){read}')
        if not state.get('paused'):
            end_pause_command()   # only model buckets stay, and they never run pause_command
        return
    removed = unpublish()
    end_pause_command()
    if not removed:
        state['unlink_pending'] = True
        raise OSError(f'the pause file {PAUSE_FILE} could not be removed: the removal is tried again at the next tick')
    state.pop('unlink_pending', None)
    log(f'RESUMED (weekly {why}): pause file removed, waiting tool calls continue{read}')


def weekly_leave_buckets(state, why):
    """End every model bucket pause at once (the guard stops): the state is written first, then the pause file is renewed
    for the pauses that stay or removed when none stays. The entry lines kept for the buckets are dropped with them: a
    bucket the pause file holds says its THRESHOLD line first (a run killed between the publication and the
    announcement at the entry leaves the line kept with a pause that blocked calls). The saying comes before the write
    that drops the lines: a stop in the gap after that write could never say them, and a stop after the saying leaves
    them stored, so the next leave says them again (a threshold is said twice rather than missed)."""
    if not keep_locks():
        raise OSError('a lock file of this guard was removed or replaced and another guard holds the new one: no state is written and no pause is removed')
    kept = state.get('model_weekly')
    state.pop('model_weekly', None)
    try:
        out = {**{k: v for k, v in state.items() if k != 'unlink_pending'}, 'model_weekly': None}
        gone = gone_pending(out)   # the entries of the buckets that leave: their lines come out below when the file was in force
        discard_gone_pending(out)   # the pauses that leave are announced by no line: the lines kept for a write that failed do not survive them on disk
        announce_gone_pending(gone, {('model_weekly', bid): st.get('since') for bid, st in (kept or {}).items()})   # said before the write drops the lines from the state (a stop in the gap after the write could never say them, a stop after the saying says them again at the next leave); kept is the state's own map of the bucket pauses that leave, and its sinces prove lines a guard before per-pause identity kept
        write_json(STATE, out)
    except Exception:
        if kept is not None:
            state['model_weekly'] = kept
        raise
    discard_gone_pending(state)
    if state.get('paused') or state.get('weekly'):
        publish(state)
        log(f'RESUMED ({why}): the pause file stays in force for the remaining pause(s)')
        return
    removed = unpublish()
    end_pause_command()
    if not removed:
        state['unlink_pending'] = True
        raise OSError(f'the pause file {PAUSE_FILE} could not be removed: the removal is tried again at the next tick')
    state.pop('unlink_pending', None)
    log(f'RESUMED ({why}): pause file removed, waiting tool calls continue')


def weekly_tick(state, usage):
    """The weekly limit module (off unless enabled): the same rules as the five-hour pause, on the weekly percentage and
    reset time of a fresh cache, with a reset time accepted up to a week plus the margin ahead. At its threshold it
    pauses (holding every session, with pause_command) or only warns, and when the usage cache shows credits and the
    action was not set explicitly it warns instead of pausing, saying why. A stale cache ends the pause (fail-open). A
    pause stored while the module was on, or while the action was set, ends the usual way when the module is off or
    only warns: switched off, set to "warn", or (the action not set explicitly) credits shown by a fresh cache."""
    st = state.get('weekly')
    if st and (not WEEKLY_ENABLED or WEEKLY_ACTION == 'warn'):
        # the state first, then the pause file: the module was switched off or set to warn to let the sessions go, also across a restart
        weekly_leave(state, 'module off' if not WEEKLY_ENABLED else 'weekly_action is "warn"')
        return
    if not WEEKLY_ENABLED:
        return
    now = time.time()
    pct, reset_ts = usage['weekly']
    fresh = usage['fresh']
    read = read_values(usage, fresh)   # the values of this reading end the RESUMED lines
    if st:
        if fresh and usage['credits'] and not WEEKLY_ACTION_EXPLICIT:
            weekly_leave(state, 'credits visible in the usage cache and the action was not set explicitly: the module warns only', read)
            return
        if fresh and pct is not None and pct < WEEKLY_RESUME_BELOW:
            weekly_leave(state, f'week reset seen early: weekly {pct:g} %', read)
            return
        if now >= st['resume_at']:
            if fresh and pct is not None and pct >= WEEKLY_THRESHOLD and reset_ts and now < reset_ts <= now + WEEK_MAX_RESET_AHEAD_S and reset_ts + A.margin > st['resume_at']:
                st['resume_at'] = reset_ts + A.margin
                st['percent'] = pct
                log(f'weekly reset slipped: weekly still {pct:g} %, new resume time {ts(st["resume_at"])}{read}')
            else:
                weekly_leave(state, 'reset time reached' + ('' if fresh else ' (cache stale, fail-open)'), read)
            return
        return   # in force and not over yet: nothing else happens at this tick, the pause is not entered again
    if not fresh or pct is None:
        if fresh and pct is None and not st:
            warn_data('weekly-no-data', 'the usage cache has no weekly percentage (no weekly limit on this account, an API key, another plan or provider?): the weekly pause module does nothing')
        return
    if reset_ts is None or reset_ts <= now:
        if pct >= WEEKLY_THRESHOLD:   # at the threshold with nothing to pause on: said once per --warn-every seconds
            if reset_ts is None:
                warn_data('weekly-reset-missing', f'weekly {pct:g} %, but the usage cache has no weekly reset time: no pause')
            else:
                warn_data('weekly-reset-past', f'weekly {pct:g} %, but the weekly reset time {ts(reset_ts)} lies in the past (the week that just ended, or a cache not refreshed yet): no pause')
        return   # a reset time in the past is the week that just ended: never pause on it
    if reset_ts > now + WEEK_MAX_RESET_AHEAD_S:
        warn_data('weekly-reset-too-far', f'weekly {pct:g} %, but the reset time {ts(reset_ts)} is more than {WEEK_MAX_RESET_AHEAD_S // 86400} days ahead (a week plus the margin): the data is not believed, no pause')
        return
    if pct >= WEEKLY_THRESHOLD:
        if WEEKLY_ACTION == 'warn':
            warn_data('weekly-threshold', f'weekly {pct:g} % at or above the threshold {WEEKLY_THRESHOLD:g} %: warning only (weekly_action is "warn")')
        elif usage['credits'] and not WEEKLY_ACTION_EXPLICIT:
            warn_data('weekly-credits', f'weekly {pct:g} % at or above the threshold {WEEKLY_THRESHOLD:g} %, but the usage cache shows credits (extra usage or enterprise billing): warning instead of pausing; '
                      'set "weekly_action": "pause" to pause anyway')
        else:
            if A.dry_run:
                log(f'[dry run] weekly {pct:g} %, reset {ts(reset_ts)}: would pause every session until {ts(reset_ts + A.margin)}')
            else:
                weekly_enter(state, pct, reset_ts, usage['raw'])


def model_weekly_tick(state, usage):
    """The weekly model buckets module (off unless enabled): the weekly percentage of Sonnet, of Opus and of every scoped
    bucket, each pausing independently. A bucket pause holds only the sessions whose current model belongs to the bucket
    (the hook decides per call, from the model of the last assistant entry of the transcript); it does not run
    pause_command, and while only bucket pauses are in force the top-level resume_at of the pause file is the latest
    bucket resume time (a pause that holds every session sets it whenever one is in force). Same threshold, resume and
    reset rules as the weekly pause, and the same ends of a stored pause: the module off, set to "warn", or (the action
    not set explicitly) credits shown by a fresh cache."""
    active = state.get('model_weekly') or {}
    if active and (not MODEL_WEEKLY_ENABLED or MODEL_WEEKLY_ACTION == 'warn'):
        weekly_leave_buckets(state, 'model buckets module off' if not MODEL_WEEKLY_ENABLED else 'model_weekly_action is "warn"')
        return
    if not MODEL_WEEKLY_ENABLED:
        return
    now = time.time()
    fresh = usage['fresh']
    read = read_values(usage, fresh)   # the values of this reading end the RESUMED lines
    # what the reading does, decided first and applied below (after the checks of the pause path): the pauses that end,
    # the extensions, and the buckets whose pause begins
    leaves = []   # [(id, the stored pause, why it ends)]
    entering = []   # the buckets whose pause begins at this reading
    for bid, st in list(active.items()):
        current = next((b for b in usage['buckets'] if b['id'] == bid or (st.get('family') and b['family'].lower() == st['family'].lower())), None)
        if fresh and usage['credits'] and not MODEL_WEEKLY_ACTION_EXPLICIT:
            leaves.append((bid, st, 'credits visible in the usage cache and the action was not set explicitly: the module warns only'))
        elif now >= st['resume_at']:
            if fresh and current and current['percent'] >= MODEL_WEEKLY_THRESHOLD and current['reset'] and now < current['reset'] <= now + WEEK_MAX_RESET_AHEAD_S and current['reset'] + A.margin > st['resume_at']:
                st['resume_at'] = current['reset'] + A.margin
                st['percent'] = current['percent']
                log(f'model bucket {st["family"]} reset slipped: still {current["percent"]:g} %, new resume time {ts(st["resume_at"])}{read}')
            else:
                leaves.append((bid, st, 'reset time reached' + ('' if fresh else ' (cache stale, fail-open)')))
        elif fresh and current and current['percent'] < MODEL_WEEKLY_RESUME_BELOW:
            leaves.append((bid, st, f'week reset seen early: {current["percent"]:g} %'))
    ending = {bid for bid, _st, _why in leaves}
    # the enters, per bucket, each on its own
    if fresh and not usage['buckets'] and not active:
        warn_data('model-weekly-no-data', 'the usage cache has no weekly model buckets (no weekly limit on this account, an API key, another plan or provider?): the model buckets module does nothing')
    for b in usage['buckets']:
        if b['id'] in active and b['id'] not in ending:
            continue
        if fresh and b['percent'] >= MODEL_WEEKLY_THRESHOLD and b['reset'] and now < b['reset'] <= now + WEEK_MAX_RESET_AHEAD_S:
            if MODEL_WEEKLY_ACTION == 'warn':
                warn_data('model-weekly-threshold', f'model bucket {b["family"]} {b["percent"]:g} % at or above the threshold {MODEL_WEEKLY_THRESHOLD:g} %: warning only (model_weekly_action is "warn")')
            elif usage['credits'] and not MODEL_WEEKLY_ACTION_EXPLICIT:
                warn_data('model-weekly-credits', f'model bucket {b["family"]} {b["percent"]:g} % at or above the threshold {MODEL_WEEKLY_THRESHOLD:g} %, but the usage cache shows credits (extra usage or enterprise billing): warning instead of pausing; '
                          'set "model_weekly_action": "pause" to pause anyway')
            elif A.dry_run:
                log(f'[dry run] model bucket {b["family"]} {b["percent"]:g} %, reset {ts(b["reset"])}: would pause the sessions on that model until {ts(b["reset"] + A.margin)}')
            else:
                entering.append(b)
        elif fresh and b['percent'] >= MODEL_WEEKLY_THRESHOLD:
            # at the threshold with nothing to pause on: said once per --warn-every seconds, like the weekly one
            if not b['reset']:
                warn_data('model-weekly-reset-missing', f'model bucket {b["family"]} {b["percent"]:g} %, but the usage cache has no reset time for it: no pause')
            elif b['reset'] <= now:
                warn_data('model-weekly-reset-past', f'model bucket {b["family"]} {b["percent"]:g} %, but the reset time {ts(b["reset"])} lies in the past (the week that just ended, or a cache not refreshed yet): no pause')
            else:
                warn_data('model-weekly-reset-too-far', f'model bucket {b["family"]} {b["percent"]:g} %, but the reset time {ts(b["reset"])} is more than {WEEK_MAX_RESET_AHEAD_S // 86400} days ahead (a week plus the margin): the data is not believed, no pause')
    if entering and not A.dry_run:
        hook_check('pause start')   # before anything is written: the warnings come before a pause exists, and the hold cap of the pause file is the one of this check
        # before anything is stored, the same checks as for the two other pauses: a pause that cannot be published must not be remembered
        check_pause_path()
        for label, path, out_label in program_collisions():
            raise OSError(f'the {label} {path} is the {out_label} of this guard: a pause would replace the program, so none is stored ({fix_hint(label)})')
        refuse_program_overwrite(*[x for x in (STATE, PAUSE_FILE) if x])
    for bid, _st, _why in leaves:
        del active[bid]
    for b in entering:
        active[b['id']] = {'since': now, 'resume_at': b['reset'] + A.margin, 'family': b['family'], 'percent': b['percent']}
        snapshot_usage(usage['raw'])   # before the fallible writes: the retry that publishes a bucket whose first write or publish failed still has the snapshot of its entry reading
        state.setdefault('threshold_pending', []).append({'kind': 'model_weekly', 'id': b['id'], 'since': now, 'line': f'THRESHOLD: model bucket {b["family"]} {b["percent"]:g} %, reset {ts(b["reset"])}; pause until {ts(b["reset"] + A.margin)}'})   # the line survives a write that fails: whichever tick first stores and publishes the pause announces it (the since names this pause, so a leave announces it by no entry of an older pause of the same id)
    if leaves or entering:
        if active:
            state['model_weekly'] = active
        else:
            state.pop('model_weekly', None)
        gone = gone_pending(state)   # the entries of the buckets that left: their lines come out below when the file was in force
        discard_gone_pending(state)   # the buckets that left are announced by no line: the lines kept for a write that failed do not survive them
        announce_gone_pending(gone, {('model_weekly', bid): st.get('since') for bid, st, _why in leaves})   # said before the write drops the lines from the state (a stop in the gap after the write could never say them), before the THRESHOLD lines of the entering buckets and the RESUMED lines of the leaves; the leaves still carry the stored pause of every bucket that leaves, and its since proves a line a guard before per-pause identity kept
        write_json(STATE, state)
    stays = bool(state.get('paused') or state.get('weekly') or active)   # whether the pause file stays in force after the leaves
    if active:
        publish(state)   # the pause file precedes its THRESHOLD lines: whoever reads one (a supervisor that relays it) sees the pauses already in force
        dropped = False
        for b in entering:
            log(f'THRESHOLD: model bucket {b["family"]} {b["percent"]:g} %, reset {ts(b["reset"])}; pause until {ts(active[b["id"]]["resume_at"])}')
            dropped = announced(state, 'model_weekly', b['id']) or dropped
        if dropped:
            persist_announced(state)   # the cleared markers are persisted too: a restart (or --once) never announces the entry lines twice
    elif leaves and not any_active(state):
        removed = unpublish()   # the waiting calls first, then pause_command, as in the two other paths
        end_pause_command()
        if not removed:
            state['unlink_pending'] = True
            raise OSError(f'the pause file {PAUSE_FILE} could not be removed: the removal is tried again at the next tick')
        state.pop('unlink_pending', None)
    end_line = '; the pause file stays in force for the remaining pause(s)' if stays else ': pause file removed, waiting tool calls continue'
    for _bid, st, why in leaves:
        log(f'RESUMED (model bucket {st["family"]}, {why}){end_line}' + read)


def tick(state):
    if state.get('unlink_pending'):
        if not unpublish():
            raise OSError(f'the pause file {PAUSE_FILE} could not be removed: the removal is at the next tick tried again')
        state.pop('unlink_pending', None)
        log('RESUMED (pause file removed on retry): waiting tool calls continue')
    usage = read_usage()
    pct, reset_ts, age = usage['five'][0], usage['five'][1], usage['age']
    problem = usage['problem']
    if problem:
        warn_data(*problem)
    fresh = pct is not None and age <= A.max_age
    now = time.time()
    if not state.get('paused'):
        if fresh and pct >= A.threshold:
            # reset_ts in the past = the cache still shows the window that just ended (not refreshed yet): never re-pause on it
            if reset_ts and now < reset_ts <= now + MAX_RESET_AHEAD_S:
                enter_pause(state, pct, reset_ts)
                return
            if not reset_ts:
                warn_data('reset-missing', f'5h {pct} %, but the usage cache has no reset time (the API sent none, or an invalid one): no pause. {NEEDS}')
            if reset_ts and reset_ts > now:
                warn_data('reset-too-far', f'5h {pct} %, but the reset time {ts(reset_ts)} is more than {MAX_RESET_AHEAD_S // 60} minutes ahead '
                          f'(a window is 5 hours): the data is not believed, no pause')
        if A.dry_run:
            log(f'[dry run] 5h {pct} %, cache age {age:.0f} s: no action')
            weekly_tick(state, usage)   # in a dry run the weekly modules only say what they would do
            model_weekly_tick(state, usage)
            return
    else:
        # paused: the hook, its interpreter or the settings entry can be removed while a pause lasts for hours
        if LAST_WIRING_CHECK[0] is None or time.monotonic() - LAST_WIRING_CHECK[0] >= A.warn_every:
            hook_check('pause')
        if fresh and pct < RESUME_BELOW:
            leave_pause(state, f'window reset seen early: 5h {pct} %')
            return
        if now >= state['resume_at']:
            if fresh and pct >= A.threshold and reset_ts and reset_ts <= now + MAX_RESET_AHEAD_S and reset_ts + A.margin > now:
                state['resume_at'] = reset_ts + A.margin
                log(f'reset slipped: 5h still {pct} %, new resume time {ts(state["resume_at"])}')
                if state['resume_at'] - state['since'] > ENTRY.MIN_TIMEOUT_S:
                    warn_data('pause-beyond-timeout', f'the pause now lasts {state["resume_at"] - state["since"]:.0f} s, longer than the {ENTRY.MIN_TIMEOUT_S} s minimum timeout of the hook entry: '
                              f'Claude Code releases a call that has been waiting longer than the timeout of the entry, calls that arrive later are still held. Raise the timeout with five-hour-guard-settings.py add --timeout')
            else:
                leave_pause(state, 'reset time reached' + ('' if fresh else ' (cache stale, fail-open)'))
                return
    weekly_tick(state, usage)
    model_weekly_tick(state, usage)
    if any_active(state):
        write_json(STATE, state)   # also here: a first write that failed has not stored the pause yet
        publish(state, pct)
        dropped = announce_pending(state)   # the entry lines of pauses that could not be written when they began: the pause file published above announces them
        if state.get('paused') or state.get('weekly'):
            run_pause_command(state['since'] if state.get('paused') else state['weekly']['since'])   # started before the acknowledgement is persisted: the command waits for no write
        if dropped:
            persist_announced(state)   # the dropped entries are persisted too: a restart (or --once) never announces them again


def any_active(state):
    """Whether any pause (five-hour, weekly or a model bucket) is in force: the pause file is published while one is."""
    return bool(state.get('paused')) or bool(state.get('weekly')) or bool(state.get('model_weekly'))


def safe_tick(state):
    """One tick that never ends the process: a write that fails (the directory of the pause file is gone, the disk is full)
    is logged and the next tick tries again, with the state kept in memory."""
    global STOP
    LOG_LOOK[0] = None   # settings.json may have been rewritten since the last tick: the log is looked at again
    try:
        if not keep_locks():   # another guard holds the lock of that name now: this one leaves the pause file to its heartbeat and stops, the service manager starts it again
            log('ERROR: a lock file of this guard was removed or replaced and another guard holds the new one: stopping, the pause file is left alone')
            STOP = True
            return False
        warn_unread()
        tick(state)
        return True
    except Exception as e:
        log(f'ERROR: tick failed, trying again at the next tick: {e!r}')
        return False


def pid_alive(pid):
    if os.name != 'posix' or type(pid) is not int or pid <= 0:
        return False   # (os.kill with signal 0 is not a probe on Windows)
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except (OSError, OverflowError, ValueError):   # also a pid no process can have: the pause file is not to be trusted
        return False
    return True


def guard_pause_document(d):
    """The document when it has the shape publish() writes, version 2 (the five-hour pause alone) or version 3 (the
    pauses list), None otherwise: anything else is somebody else's document."""
    if not (isinstance(d, dict) and d.get('paused') is True and type(d.get('pid')) is int
            and type(d.get('v')) is int
            and all(type(d.get(k)) in (int, float) and math.isfinite(d[k]) for k in ('since', 'valid_until'))):
        return None
    if d['v'] == 2:
        return d if type(d.get('resume_at')) in (int, float) and math.isfinite(d['resume_at']) else None
    if d['v'] == 3:
        pauses = d.get('pauses')
        # document_pauses keeps the id and the since of every entry in a set: an entry with any other value would raise in a leave
        return d if isinstance(pauses, list) and bool(pauses) and all(
            isinstance(p, dict) and isinstance(p.get('kind'), str) and p.get('kind') and
            type(p.get('resume_at')) in (int, float) and math.isfinite(p['resume_at']) and
            (p.get('id') is None or (isinstance(p.get('id'), str) and p['id'] != '')) and
            (p.get('since') is None or (type(p.get('since')) in (int, float) and math.isfinite(p['since'])))
            for p in pauses) else None
    return None


def is_guard_pause(path):
    """True when the file is a regular file (not a link, whatever it points to) whose document has the shape publish()
    writes (guard_pause_document). Anything else is somebody else's file. The file is opened without following a link and
    the opened descriptor is checked, so a regular file that is swapped for a link after the first look is not read
    through the link."""
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode):
            return False
        fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        with os.fdopen(fd, encoding='utf-8') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return False
            if not hasattr(os, 'O_NOFOLLOW') and not stat.S_ISREG(os.lstat(path).st_mode):
                return False   # Windows: a link that replaced the file since the look is seen here
            return guard_pause_document(load_json(f)) is not None
    except Exception:
        return False


def drop_leftover_pause():
    """A pause file with no state behind it is a leftover of a dead guard: remove it (main has checked that it is a pause file
    of this guard and that no live process owns it). False when it could not be removed."""
    return unpublish(strict=True)


LOCK_FDS = []   # [descriptor, path] of every lock file held
LOCK_LOST = [False]


def take_lock(path):
    """The descriptor of the lock file at `path` with an exclusive lock held on it; None when another process holds the lock; OSError
    when the file cannot be opened."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)   # never through a link put there
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)   # one byte at the start of the empty file; released when the process ends
    except OSError:
        os.close(fd)
        return None
    return fd


def lock_one(path, what):
    """Hold an exclusive flock on a sibling file for the whole life of the process."""
    try:
        fd = take_lock(path)
    except OSError as e:
        fail(f'cannot open the lock file {path}: {e!r}')
    if fd is None:
        fail(f'another guard holds {path}: one guard per {what}')
    LOCK_FDS.append([fd, path])   # held until the process ends


def keep_locks():
    """True when every lock file still is the file this guard holds the lock on. Cleanup or another process can remove or replace one
    while the guard runs; the lock then excludes nobody, so the file now at the path is locked again. False (and LOCK_LOST) when another
    guard holds it: this one must stop and publish or remove no pause. Every lock is looked at, also after one that cannot be looked at;
    OSError when one could not be and no other guard holds another (its directory is gone): the caller fails like a write that fails, and the
    next tick tries again."""
    failure = None
    for entry in LOCK_FDS:
        fd, path = entry
        try:
            try:
                held, named = os.fstat(fd), os.lstat(path)
                if (held.st_dev, held.st_ino) == (named.st_dev, named.st_ino):
                    continue
            except FileNotFoundError:
                pass
            fresh = take_lock(path)
        except OSError as e:   # this lock cannot be looked at: the others are still looked at, one of them may be another guard's
            failure = failure or e
            continue
        if fresh is None:
            LOCK_LOST[0] = True
            return False
        os.close(fd)
        entry[0] = fresh
    if failure is not None:
        raise failure
    return True


def lock_state():
    """One guard per state file and one per pause file. flock on a sibling file: the state file itself is replaced on every
    write, so every write would give it a new inode and a new lock; two guards with different state files but one pause
    file would otherwise overwrite each other's pause and remove it on stop."""
    if not LOCKING or A.dry_run or A.test_pause:
        return
    lock_one(STATE + '.lock', 'state file')
    lock_one(PAUSE_FILE + '.lock', 'pause file')


def on_signal(signum, _frame):
    global STOP
    STOP = True


def test_pause():
    if os.path.lexists(PAUSE_FILE):
        fail(f'--test-pause refused: {PAUSE_FILE} exists (a pause is in force or a test is running); the test would overwrite it and remove it at the end')
    now = time.time()
    st = {'since': now, 'resume_at': now + A.test_pause}
    A.heartbeat = A.test_pause + 5
    publish(st, only=ONLY)
    log(f'test pause: pause file written for {A.test_pause:.0f} s (exclude {EXCLUDE}, only {ONLY or "all sessions"})')
    end = now + A.test_pause
    status = 0
    try:
        while not STOP and time.time() < end:
            time.sleep(0.5)
    finally:
        try:
            with open(PAUSE_FILE, encoding='utf-8') as f:
                ours = load_json(f).get('pid') == os.getpid()
        except Exception:
            ours = False
        if ours:
            for attempt in range(5):   # an early stop of a long test must not leave the sessions held for the rest of it
                if unpublish():
                    log('test pause over: pause file removed')
                    break
                time.sleep(1)
            else:
                log(f'ERROR: test pause over, but the pause file {PAUSE_FILE} could not be removed: the sessions it holds are released when it lapses (valid_until), at the latest {A.heartbeat:.0f} s after it was written')
                status = 1
        else:
            log('test pause over: the pause file is gone or no longer ours (a real pause may have started), left alone')
    return status


def main():
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    if A.test_pause:
        return test_pause()
    for label, shadowed in registered_runtime_files():
        if label == SHADOWED:
            fail(f"{shadowed} is a file of this guard, and a command in {SETTINGS or default_settings()} runs a program of that name from a PATH directory that comes before the program itself: the session would run the file of the guard once it is there, so the guard does not start (change the path of the guard file, or the PATH of that command)")
        if label == UNRESOLVED_PATH:
            fail(f"{shadowed} is a file of this guard that a command in {SETTINGS or default_settings()} cannot be read to its end and may name (by a path that only the session knows, by its name in a PATH directory, or in its text): the guard does not start while it does not exist (change the path of the guard file, or the command of that hook)")
    unread = [text for label, text in registered_runtime_files() if label == UNSCANNED]
    for label, path in (('state_file', STATE), ('pause_file', PAUSE_FILE)) if unread else ():
        if not holds_own_output(path):   # no pause could ever be written: say it now, not at the threshold
            fail(f'{unread[0]}... in {SETTINGS or default_settings()} is not read to its end, and "{label}" ({path}) holds something else than what this guard writes there, so that command may run it: '
                 'give the guard files of its own, or shorten the command or remove the hook')
    if os.path.lexists(PAUSE_FILE) and not is_guard_pause(PAUSE_FILE):   # lexists: a dangling link is somebody's path too
        # the start would remove it as a leftover: never remove a file that is not a pause of this guard (a mistyped path)
        fail(f'the file {PAUSE_FILE} exists and is not a pause file of this guard: it is left untouched; check "pause_file", or remove the file yourself')
    lock_state()   # one guard per pause file: a pid in the file proves nothing (it may be reused after a crash), the lock does
    if os.path.lexists(PAUSE_FILE) and not is_guard_pause(PAUSE_FILE):   # again, now that no other guard can be changing it
        fail(f'the file {PAUSE_FILE} appeared or changed since the start check and is not a pause file of this guard: it is left untouched')
    owner = live_owner()
    if owner is not None:
        fail(f'the pause file {PAUSE_FILE} belongs to the running process {owner}: another guard uses it; two guards must not share one pause_file')
    state = load_state()
    if state.get('paused'):
        if state.get('resume_at') and time.time() < state['resume_at']:
            log(f'start during a pause, resume at {ts(state["resume_at"])}')
            hook_check('start')   # the restored pause is republished on every tick: say so when no hook would observe it
        else:
            try:
                leave_pause(state, 'stored pause already over at start')
            except Exception as e:   # the pause file stays (the state keeps the pause, the next tick tries again) or the state file cannot be written
                log(f'ERROR: cannot leave the stored pause cleanly at start, the next tick tries again: {e!r}')
    else:
        log(f'guard start (threshold {A.threshold:g} %, margin {A.margin:.0f} s, exclude {EXCLUDE})')
        if WEEKLY_ENABLED or MODEL_WEEKLY_ENABLED:
            line = usage_line(read_usage())
            if line:
                log(line)   # the trace the README promises: the weekly and bucket values at the start
        hook_check('start')
        if any_active(state):   # a weekly or model pause in force across the restart: the pause file stays
            log(f'start during a pause (weekly or model buckets), resume at {ts(latest_resume(state))}')
        elif not drop_leftover_pause():   # a leftover pause file without state must not hold anything
            log(f'ERROR: cannot remove the leftover pause file {PAUSE_FILE}: stopping, the service manager starts the guard again')
            return 1
    try:
        while not STOP:
            started = time.monotonic()
            ok = safe_tick(state)
            if A.once or A.dry_run:
                return 0 if ok else 1
            end = started + A.interval   # monotonic: a step of the wall clock must not stretch or cut the wait
            while not STOP and time.monotonic() < end:
                time.sleep(min(1.0, max(0.0, end - time.monotonic())))
    finally:
        if not (A.once or A.dry_run or LOCK_LOST[0]):
            try:
                if not keep_locks():   # a signal can arrive before the next tick has looked: the lock files may be another guard's now, and its pause is not removed
                    log('ERROR: a lock file of this guard was removed or replaced and another guard holds the new one: stopping, the pause file is left alone')
            except OSError:
                pass   # the directory of a lock file is gone: cleanup goes on as it did, a write that fails is logged
        if not (A.once or A.dry_run or LOCK_LOST[0]) and (any_active(state) or state.get('unlink_pending')):
            # orderly exit never leaves sessions waiting; a restart re-enters each pause from the first fresh reading of the cache
            try:
                if state.get('paused'):
                    leave_pause(state, 'guard stopping')
                if state.get('weekly'):
                    weekly_leave(state, 'guard stopping')
                if state.get('model_weekly'):
                    weekly_leave_buckets(state, 'guard stopping')
                if not any_active(state) and state.get('unlink_pending'):
                    # the state is already unpaused and only the removal of the file is pending: one last try (a pause that left
                    # cleanly above removed its file and said so: no second line then)
                    if unpublish():
                        state.pop('unlink_pending', None)
                        log('RESUMED (guard stopping): pause file removed')
            except Exception as e:
                log(f'ERROR: cannot clean up on exit: {e!r}')
            if (any_active(state) or state.get('unlink_pending')) and not LOCK_LOST[0] and unpublish():
                # the unpaused state could not be written, or the first removal failed: the sessions are still released (a restart
                # reads a stored pause and keeps it only while it lasts)
                log('RESUMED (guard stopping, state not saved): pause file removed' if any_active(state) else 'RESUMED (guard stopping, second try): pause file removed')
        end_pause_command()   # also on an exit that leaves the pause file (--once, a lost lock): the command of this guard ends with it
    return 1 if LOCK_LOST[0] else 0


if __name__ == '__main__':
    sys.exit(main())
