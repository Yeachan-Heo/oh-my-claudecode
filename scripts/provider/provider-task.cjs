#!/usr/bin/env node
'use strict';
// provider-task: lifecycle of one provider task on top of `omc team`. A task is a team of one worker of the
// `executor` role started through provider-team; the worker runs on the provider of the profile.
// Subcommands: doctor | start | status | result | kill | list (and the internal `_start`).
//
// doctor: a smoke test of the provider executor: `claude -p "Reply with just: ok" --output-format json` with
// the settings of a provider worker (the provider env block without the key in the file, the Bash guard, the
// shims, the subagent model, no MCP). The model and effort come from the profile (worker.model, worker.effort).
// Exit codes: 0 the answer came from the expected model (the id of that model in the profile, with or without
// the suffix [1m]); 4 quota exhausted (failure class quota: a pause, not a configuration error); 3 no key;
// 2 bad configuration (bad model or effort, bad base URL, an answer from another model); 127 no usable claude
// binary; 1 any other failure of the executor (also a plain 429, class throttle). The key is never printed.
//
// Task model. The id is 8 characters [0-9a-f] (the start of a random UUID); the team name comes from the task text
// through slugifyTask (a copy of the function of the `omc team` command); the task text starts with `ptask-<id> `.
// The task file is <stateDir>/tasks/<id>.json. Every read, change and write of it goes under the lock
// <id>.json.lock: a dead owner is taken over, retries every 50 ms up to 10 s, the write is atomic (temp file in the
// same directory and rename) and owner-only (mode 0600), the lock is removed in finally only when it holds this pid. A lock with unreadable
// content has its age from the mtime of the lock file and is taken over after 60 s.
// Exit codes of the lifecycle subcommands: 0 ok; 2 bad configuration, bad arguments or usage; 3 no free session
// slot; 4 quota gate refusal; 1 a failed run (also a lock held longer than the limit).
//
// start [--cwd DIR] [--brief FILE] [--max-tool-calls N] [--] TEXT: quota gate (refusal: exit 4), a check of a free
// session slot without taking it (none: exit 3), the task file, then a detached `_start` process; prints the id at
// once. Once `_start` holds the start lock and the cwd is a git repository, the task file records start_sha (HEAD at
// that moment) as the journal's fallback diff base after a worker branch merge (the worktree metadata baseCommit wins
// when present). `_start` takes the start lock <stateDir>/locks/start-<sha1(realpath cwd)>.lock (starts in one directory do
// not run in parallel), records omc_started_at, runs provider-team with `1:claude:executor --no-decompose TEXT`,
// confirms the real team name from the team state directory (a state that appears after the name poll is looked up
// again after provider-team ends: the record and the self-removal of a cancelled task use its actual name). The
// predicted directory is this task's only when its task text (config.json, else manifest.json, see ownedState) proves
// it: a predicted directory whose task text proves another task's team, or does not decide yet, loses to a suffixed
// state of this task (a foreign team claimed the predicted name in the allocation window, and the runtime resolved a
// suffixed name for this task), and an undecided one does not end the name poll. `_start`
// records start_exit_code and start_error (the last
// stderr line through the redaction; null on exit code 0). The start lock limit is counted from the ts of the owner
// in the lock (a change of the owner restarts the count); a live owner over the limit does not start a parallel
// start: start_exit_code 1 and start_error "start lock: process <pid> held the lock for more than <N> s".
// status ID: JSON { id, team, ..., status, worker, task }. The order: killed; the OMC task found (also with
// start_exit_code != 0); a failed `omc team api` call is not a missing task (in_progress with a message on stderr);
// start_exit_code other than 0 and null: start_failed at once; otherwise the missing-task evaluation of the result
// module (queue, grace, a dead _start, the queue ceiling) gives pending or start_failed.
// result ID: the evaluation of the result module with the facts of the task journal and the heartbeat of the worker;
// the verdict is written to the task file BEFORE it is printed and without overwriting a verdict of a parallel
// process (one verdict per task); in_progress is not a verdict. A rejected record is terminal input: the verdict is
// `rejected` (the leader's decision is not overwritten by worker data, also when the shutdown of the rejection was
// preserved and the OMC task still exists), and a reject after a saved verdict wins in the printed status.
// kill ID: records killed in the task file, then `omc team shutdown <team> --force`; a recorded name that would hit the wrong team (see wrongTeamTarget) is not shut down (exit 1, nothing written).
// The model of one task. start --model NAME records NAME in the task file (`model`); a name with a bad shape ends the
// start with code 2 before any file is written (the same syntax as worker.model of the profile, no allowlist). `_start`
// passes the value to provider-team as OMC_PROVIDER_TASK_MODEL; provider-team forwards every OMC_PROVIDER_* variable
// into the worker env passthrough, so the pane gets it, and the worker prefers it over worker.model of the profile
// (the worker also recovers the value from the task record when the pane environment lost it, see provider-worker.cjs).
// `_start` also saves the value into the team state (<teamStateDir>/<team>/provider-task-model.json): a recovered pane
// has neither OMC_PROVIDER_TASK_MODEL nor a state directory override in its environment, and provider-worker.cjs reads
// the file there when the record is not reachable (the removal of the team removes the file with the state).
// status ID shows the value in the `model` field. Without --model nothing is recorded and nothing is set.
// Cleanup of finished tasks. reject ID: the leader's rejection (`rejected` written before the shutdown call, idempotent,
// then the same shutdown as kill; exit 0 removed, 5 preserved, 1 failed, 2 usage). A launcher queued on the start lock
// cancels on `rejected` (as on `killed` or a verdict): the rejection ends a task that has not started a team yet. sweep [--tak] [--age-h H]: dead
// tasks (a finished record without a live signal) older than H hours (default 24) the same way; without --tak a dry
// run of the plan. status/result/list end with an opportunistic sweep (diagnostics to tasks/sweep.log, the output
// command never change; one record that cannot be read is reported and the scan goes on). Live signals keep a task: a
// live launcher (start_pid with a matching start_pid_starttime, and no end written by the launcher yet), a
// worker heartbeat with a live pid, a team state `starting`/`active` without heartbeat files (not provably dead). A
// verdict that waits for the leader (status blocked or worker_dead) is kept by every
// automatic path, the removal by a launcher after its team started included (only killed, rejected or a start_failed
// verdict cancel a started team); only reject decides it (kill alone does not). The stamps in the task file: `rejected`, `cleaned` (only after a shutdown with a zero exit whose
// team state is really gone afterwards; a shutdown that keeps the state or the worktrees leaves the record untouched
// and reports the reason). The stamp is a fact about the team state: it holds only while the absence of a team state
// of the task is proven (cleanedStampState). A stamp that the reject of a starting task wrote (its shutdown ended 0
// because no state existed yet) does not hold once the team appears: sweep and reject then judge the team like any
// other (a live signal keeps it, a dead one is removed), even when the launcher died before it could answer the
// cancellation; a repeated reject does not end at the rejection fast path over such a team either, and a rejection
// whose shutdown was preserved takes the shutdown again (0 removed, 5 preserved, 1 failed). A lookup of the state
// that cannot decide (permissions, I/O, a file in the place of the state root) is unknown: it never holds a stamp -
// sweep reports the task as kept with reason team_state_unavailable instead of skipping it as already_cleaned, and
// the rejection fast path does not run over an unknown (the row answers honestly: skipped, or the outcome of a shutdown). The same
// goes for the listing of the names under the state root (a suffixed name of this task next to the recorded one): a
// failed listing is unknown, never an empty set - the recorded name alone then decides nothing (sweep keeps the task,
// reject and kill shut nothing down by that name, a removal of the recorded name does not stamp). The
// launcher also clears such a stamp when its own removal after provider-team does not remove (preserved or failed).
// Shutdowns never act on a recorded name that would hit the wrong team (its state carries a different task text, or
// the predicted name does not prove this task's ownership while a state of this task exists under another name, see
// wrongTeamTarget): reject records the decision and reports shutdown.outcome skipped, kill refuses before the
// `killed` stamp, removeTeam (the sweep and the launcher's self-removal) reports the removal as skipped. A state of the
// task that is found under a suffixed name is judged like the recorded one (lifecycle and heartbeats): a live one keeps
// the task, one that cannot be decided is team_state_unavailable. The sweep asks wrongTeamTarget before it plans a
// removal, so the dry run and --tak decide alike: a task whose removal would be refused by name is kept in both, with
// reason wrong_team_target (exit 5), never planned for removal and then refused.
// A task directory that cannot be enumerated (permissions, I/O) is a failed sweep or a failed list (exit 1); a
// missing directory stays an empty task set. A single record that cannot be read is a failed row of sweep and list
// (exit 1, the other records are still processed). A task file that exists but is not JSON (also an empty one) or not a
// task record is reported the same way and ends status, result, kill, reject and _start with exit 1 naming the task
// (TaskFileError); it is never taken for a missing file and never repaired or removed. Only a file that is missing
// (a race with another cleanup) is skipped quietly.
// list [--refresh]: all task files with their status.
//
// Test variables (loopback and fakes only): OMC_PROVIDER_TASK_OMC_BIN (fake omc), OMC_PROVIDER_TASK_TEAM_BIN (fake
// provider-team), OMC_PROVIDER_TASK_RESULT_MODULE and OMC_PROVIDER_TASK_LOG_MODULE (injected modules),
// OMC_PROVIDER_TASK_LOCK_LIMIT_MS (lock limit), OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS (start lock limit),
// OMC_PROVIDER_TASK_POLL_MS (poll of the team name in _start), OMC_PROVIDER_TASK_NOW (clock of the grace period in
// status and result, ms or ISO), OMC_PROVIDER_CLAUDE_BIN (real or fake claude for doctor).
const { existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, closeSync, writeFileSync, writeSync, unlinkSync, statSync, realpathSync, chmodSync } = require('node:fs');
const { spawnSync, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { dirname, join, resolve } = require('node:path');
const { ProfileError, loadProfile, statePath } = require('./lib/profile.cjs');
const { executorEnv, isForeignProvider } = require('./lib/env.cjs');
const { mask, maskSpecific } = require('./lib/redact.cjs');
const settingsLib = require('./lib/settings.cjs');
const { resolveEndpoint } = require('./lib/proxy-state.cjs');
const { gate } = require('./lib/quota.cjs');
const { SLOT_MAX_AGE_MS, namesAnotherLife, pauseInForce, startIdentities } = require('./lib/slots.cjs');
const { failureClass } = require('./lib/failure-class.cjs');
const { CAUSES, EXIT, FAILURE_CLASSES, STATUSES, taskSubject } = require('./lib/vocab.cjs');
const { resolveOmcStateRoot } = require('../lib/state-root.cjs');
const localService = require('./lib/local-service.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const { loadUserSwitches } = require('./lib/user-switches.cjs');

// The switches of the user's settings.json go into the environment before the first read of process.env.
loadUserSwitches(process.env);

const fail = (code, text) => { console.error(`provider-task: ${mask(text)}`); process.exit(code); }; // messages go through the redaction
const argv = process.argv.slice(2);
const self = realpathSync(process.argv[1]);
const env = process.env;
const helperPath = join(__dirname, 'provider-key-helper.cjs');
// Shape of a model name (the same check the profile applies to worker.model and the doctor to its alias): no allowlist,
// any model name of the provider is allowed, it just has to be a plain name.
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/;

// The profile is loaded when a subcommand needs it (after its own argument checks).
let loaded = null;
const profileOf = () => {
  if (loaded) return loaded.profile;
  try { loaded = loadProfile(env); } catch (e) {
    if (e instanceof ProfileError) fail(e.exit, e.message);
    throw e;
  }
  return loaded.profile;
};
const tasksDir = () => statePath(profileOf(), env, 'tasks');
const taskPath = (id) => join(tasksDir(), `${id}.json`);

// All calls of omc go through one function; the binary comes from the environment (tests).
function callOmc(e, args, options = {}) {
  let invocation;
  try { invocation = settingsLib.starterCommand(e.OMC_PROVIDER_TASK_OMC_BIN || 'omc', args); } catch (error) { return { error, status: null, signal: null, stdout: '', stderr: '' }; }
  return spawnSync(invocation.file, invocation.args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options });
}
// The command that starts a team: the fake of the tests, otherwise provider-team next to this script.
const teamCommand = (e) => (e.OMC_PROVIDER_TASK_TEAM_BIN ? [e.OMC_PROVIDER_TASK_TEAM_BIN] : [process.execPath, join(__dirname, 'provider-team.cjs')]);
// Clock injected by OMC_PROVIDER_TASK_NOW (ms or ISO): the grace period of a missing OMC task in status and result
// can be tested without sleeping. Without the variable, or with a bad value, Date.now().
const nowMs = (e) => {
  const t = e.OMC_PROVIDER_TASK_NOW;
  if (t === undefined || t === '') return Date.now();
  const n = Number(t);
  if (Number.isFinite(n) && String(t).trim() !== '') return n;
  const p = Date.parse(t);
  return Number.isFinite(p) ? p : Date.now();
};
// The OMC task of a provider task: its subject is `ptask-<id>` or starts with `ptask-<id> `.
const matchTask = (id, list) => (Array.isArray(list) ? list : []).find((t) => t && typeof t.subject === 'string' && (t.subject === taskSubject(id) || t.subject.startsWith(`${taskSubject(id)} `)));

// Team name: a copy of slugifyTask of src/cli/commands/team.ts (CommonJS cannot import TypeScript without a build).
// Mirrors src/cli/commands/team.ts
function slugifyTask(task) {
  const compact = task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return compact.slice(0, 30).replace(/^-|-$/g, '') || 'team-task';
}
// Directory with the team states: <omc root>/state/team (the omc root from resolveOmcStateRoot, as getOmcRoot in the team command).
async function teamStateDir(cwd) {
  return join(await resolveOmcStateRoot(cwd), 'state', 'team');
}
const teamRootOf = (z) => teamStateDir(z.cwd || process.cwd());
// The names under the team state directory, three results: { root, entries } (a missing root lists as no names: no
// state can live under it), or { unknown: true } when the root cannot be resolved or the listing fails with anything
// but its absence (permissions, I/O, a file in its place). An unknown listing is never an empty set: callers that
// need the names of a task's states (a suffixed name next to the recorded one) must treat it as undecided.
async function listTeamStates(z) {
  let root;
  try { root = await teamRootOf(z); } catch { return { unknown: true }; }
  try { return { root, entries: readdirSync(root) }; } catch (err) { return err && err.code === 'ENOENT' ? { root, entries: [] } : { unknown: true }; }
}
// Free team name: the pattern of resolveAvailableTeamName of src/cli/commands/team.ts over the team state directory;
// the first free candidate: the base slug, then the base with -2..-99 appended; null when the listing is unknown (no name
// can be proven free, so the caller starts nothing). Mirrors src/cli/commands/team.ts
async function freeTeamName(text, cwd) {
  const base = slugifyTask(text);
  const states = await listTeamStates({ cwd });
  if (states.unknown) return null;
  const taken = new Set();
  for (const name of states.entries) if (/^[a-z0-9][a-z0-9-]*$/.test(name)) taken.add(name);
  if (!taken.has(base)) return base;
  for (let s = 2; s <= 99; s++) {
    const ending = `-${s}`;
    const candidate = `${base.slice(0, 30 - ending.length).replace(/-$/g, '')}${ending}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 30).replace(/-$/g, '')}-99`;
}
// Ownership of a team state directory by its task text, read the way the team runtime reads the state
// (readTeamConfig, src/team/monitor.ts): the task field of config.json, and when config.json is absent or has no
// task field, the task field of manifest.json (a manifest-only state is a shape the runtime recovers, task text
// included). The text of a provider task starts with `ptask-<id> `. true: this task's state; false: another
// task's (a foreign team can claim the predicted name after the free-name lookup of start, and the runtime
// then resolves a suffixed name for this task, so the directory name alone proves nothing); null: the state
// does not decide (no state file yet, a broken config.json - the runtime rejects that state as invalid - or no
// task field in either file).
const ownedState = (dir, subject) => {
  const read = (file) => {
    try { return { doc: JSON.parse(readFileSync(join(dir, file), 'utf8')) }; } catch (err) { return { broken: !(err && err.code === 'ENOENT') }; }
  };
  const taskOf = (s) => (s.doc && typeof s.doc.task === 'string' ? s.doc.task : null);
  const config = read('config.json');
  if (config.broken) return null;
  const t = taskOf(config) ?? taskOf(read('manifest.json'));
  if (t === null) return null;
  return t === subject || t.startsWith(`${subject} `);
};
// Names of the team states of one task: the predicted name and the suffixed names the runtime resolves for it.
const taskTeamPattern = (id) => new RegExp(`^ptask-${id}(?:-|$)`);
// Names under the state root that may hold a team of this task, other than the recorded one: the task pattern, and a
// state whose task text proves another task is no state of this task (a foreign team can take the predicted name). An
// undecided state counts only while the record carries the predicted name, as before the suffixed-name check.
const taskStateNames = (z, states) => {
  const re = taskTeamPattern(z.id);
  const subject = taskSubject(z.id);
  const predicted = typeof z.text === 'string' && z.team === slugifyTask(z.text);
  return states.entries.filter((w) => {
    if (w === z.team || !re.test(w)) return false;
    const owner = ownedState(join(states.root, w), subject);
    return owner === true || (owner === null && predicted);
  });
};
// Why a shutdown by the recorded name would hit the wrong team, or null when it would not: the state under that
// name provably belongs to another task, or the record still carries the predicted name, its state does not prove
// this task's ownership (absent, or undecided) and a state of this task exists under another name (the runtime
// resolves another name only when the predicted one was taken, so that name is the team of this task). The
// launcher corrects the record to the actual name as soon as that state exists (the name poll and the final write
// of _start), so a refusal here is a window, not a dead end.
const wrongTeamTarget = async (z) => {
  let root;
  try { root = await teamRootOf(z); } catch { return `the team states of this task cannot be read; the recorded name ${z.team} does not prove this task's ownership`; }
  const own = ownedState(join(root, z.team), taskSubject(z.id));
  if (own === false) return `the state of ${z.team} carries the task text of another task`;
  const other = await suffixedTeamState(z, own);
  if (!other) return null;
  if (other.unknown) return `the team states of this task cannot be listed; the recorded name ${z.team} does not prove this task's ownership`;
  return `the state of this task is ${other.names[0]}; the recorded name ${z.team} does not prove this task's ownership`;
};
// A state of this task under another name than the recorded one, for a record whose own state does not prove this task's
// ownership (`own` is not true): { root, names } when one is there, null when none is (or the record has no task text),
// with every such name in `names` and the state root in `root`,
// { unknown: true } when the names cannot be listed - the
// absence of a suffixed state is not proven, so no caller may read it as none (listTeamStates).
async function suffixedTeamState(z, own) {
  // A recorded name that already carries a suffix is checked too: its own state may be absent while another suffixed state of this task stands.
  if (own === true || typeof z.text !== 'string') return null;
  const states = await listTeamStates(z);
  if (states.unknown) return { unknown: true };
  const names = taskStateNames(z, states);
  return names.length > 0 ? { root: states.root, names } : null;
}

// Lock of the task file (see the header). The limit of the lock and of the team-name poll can be shortened by test variables.
const LOCK_MAX_AGE_MS = 60_000;
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); } };
// Start time of a process from /proc/<pid>/stat (field 22; after the last ')' the fields count from the state = field 3,
// so the start time has index 19); null when the process is missing or the read fails. Stored as start_pid_starttime
// (task records, judged by the same reader in the evaluation); slot files are judged by startIdentities of the slot
// module, which also names a start on hosts without procfs.
const readStarttime = (pid) => {
  try {
    const t = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(t.slice(t.lastIndexOf(')') + 2).split(' ')[19]);
  } catch { return null; }
};
// Start lock limit from the environment, 300 s by default. A literal copy of START_LOCK_LIMIT_MS of lib/task-result.cjs: this script must not
// require the evaluation module before it checks that the module is available.
const startLockLimitMs = (e) => (Number(e.OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS) > 0 ? Number(e.OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS) : 300_000);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function underLock(file, e, fn) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const limitMs = Number(e.OMC_PROVIDER_TASK_LOCK_LIMIT_MS) > 0 ? Number(e.OMC_PROVIDER_TASK_LOCK_LIMIT_MS) : 10000;
  const begin = Date.now();
  for (;;) {
    let fd = null;
    try { fd = openSync(lock, 'wx'); } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let m = null;
      try { m = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* empty or corrupt: the age comes from the mtime */ }
      // Unreadable content (the gap between openSync(wx) and writeSync) is not a dead lock: the age comes from the mtime of the lock file;
      // a fresh one waits as for a live owner, an old one (over 60 s) is taken over.
      if (!m) {
        const fresh = (() => { try { return Date.now() - statSync(lock).mtimeMs <= LOCK_MAX_AGE_MS; } catch { return false; } })();
        if (fresh) { if (Date.now() - begin > limitMs) throw new Error(`lock ${lock} held longer than the limit of ${limitMs} ms`); pause(50); continue; }
        try { unlinkSync(lock); } catch { /* taken over by another process */ }
        continue;
      }
      if (!isAlive(m.pid) || Date.now() - m.ts > LOCK_MAX_AGE_MS) { try { unlinkSync(lock); } catch { /* taken over by another process */ } }
      if (Date.now() - begin > limitMs) throw new Error(`lock ${lock} held longer than the limit of ${limitMs} ms`);
      pause(50);
      continue;
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      return fn();
    } finally {
      try { closeSync(fd); } catch { /* already closed */ }
      let m = null;
      try { m = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* another process took it over and removed it: not removed here */ }
      if (m && m.pid === process.pid) { try { unlinkSync(lock); } catch { /* race */ } }
    }
  }
}
// A task file that exists but cannot be used: not JSON (also an empty file) or JSON that is not a task record (every
// record carries a string `id`, start writes it first). It is never treated as a missing file: a missing file is a race
// with another cleanup, a corrupt one may hide a team that still runs. The file is left as it is.
class TaskFileError extends Error {}
const parseTaskFile = (id, text) => {
  let data;
  try { data = JSON.parse(text); } catch (err) { throw new TaskFileError(`task ${id}: the task file is corrupt (${mask(String((err && err.message) || err))}); it is left as it is`); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.id !== 'string') throw new TaskFileError(`task ${id}: the task file is not a task record (no string id); it is left as it is`);
  return data;
};
// Text of the task file, or null when it is missing (ENOENT, also when it vanishes between the check and the read).
const readTaskText = (file) => {
  try { return readFileSync(file, 'utf8'); } catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
};
// Read of the task file under the lock; null only when the file is missing. A corrupt file throws TaskFileError.
function readTask(id, e) {
  const file = taskPath(id);
  if (!existsSync(file)) return null;
  return underLock(file, e, () => {
    const text = readTaskText(file);
    return text === null ? null : parseTaskFile(id, text);
  });
}
// The task file can carry a saved report, so it is private to its owner: the temp file is written with mode 0600 and
// chmodded after the write (a stricter umask of the caller cannot make it unreadable for its owner), also when the state
// directory is traversable by other local users.
const writeTaskFile = (file, data) => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
};
// Write of the task file under the lock: read, change(data) returns the new object (or null for no write), atomic write
// (temp file and rename) with all keys kept. Returns the written object, or null when nothing was written (also when a
// parallel process had already written the verdict), so that `result` can recognize being overtaken.
function changeTask(id, e, change) {
  const file = taskPath(id);
  let result = null;
  underLock(file, e, () => {
    // A missing file starts a new record; a corrupt one is never overwritten with a stub (TaskFileError).
    const text = readTaskText(file);
    const data = text === null ? {} : parseTaskFile(id, text);
    result = change(data);
    if (!result) return null;
    writeTaskFile(file, result);
  });
  return result;
}
// Writes that only complete an existing task do not create the file or the directory: a missing file means no lock and no
// directory, and null is returned; under the lock an object without an id gives null without a write. A late _start after the
// task file or the state directory was removed does not recreate a stub task file.
function completeTask(id, e, change) {
  const file = taskPath(id);
  if (!existsSync(file)) return null;
  let result = null;
  underLock(file, e, () => {
    let data = null;
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { data = null; }
    if (!data || typeof data !== 'object' || !data.id) return null;
    result = change(data);
    if (!result) return null;
    writeTaskFile(file, result);
  });
  return result;
}

// Check of a free session slot WITHOUT taking one (read only): live slots are counted by the rules of the slot module in
// <stateDir>/slots (dead and corrupt ones are ignored, not removed), and a live pause of another process counts as no
// free slot too: the same marker state the slot module refuses a take on (tryAcquireSlot), so a start cannot slip past
// the check while the pool is held but not yet refilled by the holder; the limit is limits.maxSessions of the profile;
// none free: exit 3.
function liveSlots() {
  const profile = profileOf();
  const limit = profile.limits.maxSessions;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1024) fail(EXIT.CONFIG, 'limits.maxSessions has a value that is not allowed (an integer from 1 to 1024)');
  const dir = statePath(profile, env, 'slots');
  const live = [];
  let entries = [];
  try { entries = readdirSync(dir); } catch { return { live: [], limit, pausedBy: null }; }
  const slots = [];
  for (const f of entries) {
    if (!/^slot-/.test(f)) continue;
    let d = null;
    try { d = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
    if (!d || typeof d.pid !== 'number' || !isAlive(d.pid) || d.pid === process.pid) continue;
    slots.push(d);
  }
  // A slot that names the start of its owner belongs to the process at that pid only while no start read there names
  // another life (namesAnotherLife and startIdentities of the slot module, the same reader and the same rule that
  // judge the slot in a take, all identities from one probe): a recycled pid frees the capacity again, an identity
  // this reader cannot read frees nothing. Such a slot of a process that still lives in that life stays counted
  // however old it is, like the slot module judges it (the pool of a holder of a pause of weeks); only a slot that
  // names no identity is judged by its age.
  const ids = startIdentities(slots.filter((d) => d.start != null).map((d) => d.pid));
  for (const d of slots) {
    if ((d.start == null && Date.now() - (d.ts || 0) > SLOT_MAX_AGE_MS) || namesAnotherLife(d, ids.get(d.pid) ?? null)) continue;
    live.push(d);
  }
  const pausedBy = pauseInForce(dir).find((h) => h.pid !== process.pid) || null;
  return { live, limit, pausedBy };
}
function checkSlot() {
  const { live, limit, pausedBy } = liveSlots();
  if (pausedBy) fail(EXIT.MISSING, `the provider session pool is paused by holder pid ${pausedBy.pid} (limit ${limit}, live ${live.length}); start refused without taking a slot`);
  if (live.length >= limit) fail(EXIT.MISSING, `no free provider session slot (limit ${limit}, live ${live.length}); start refused without taking a slot`);
  return { count: live.length, limit };
}

// Read of the OMC task through `omc team api`: list-tasks, the choice of the task by subject (matchTask), then read-task for the
// full object. Returns { task, error }: a non-null error is a failure of the omc call (exit code != 0, empty output, bad JSON) and
// is NOT a missing task (the callers show in_progress with a message on stderr, not start_failed); a null error with a null task means
// no matching task. A failure of read-task for a found task keeps the row of list-tasks (not an error).
function readOmcTask(z, e) {
  const cwd = z.cwd || process.cwd();
  const failed = (text) => ({ task: null, error: text });
  const r = callOmc(e, ['team', 'api', 'list-tasks', '--input', JSON.stringify({ team_name: z.team }), '--json'], { cwd });
  if (r.status !== 0) return failed(`list-tasks ended with exit code ${r.status ?? 'not started'}`);
  if (!r.stdout) return failed('list-tasks: empty output');
  let d = null;
  try { d = JSON.parse(r.stdout); } catch { return failed('list-tasks: the output is not JSON'); }
  const list = d && d.ok && d.data && Array.isArray(d.data.tasks) ? d.data.tasks : [];
  const task = matchTask(z.id, list);
  if (!task) return { task: null, error: null };
  const r2 = callOmc(e, ['team', 'api', 'read-task', '--input', JSON.stringify({ team_name: z.team, task_id: task.id }), '--json'], { cwd });
  if (r2.status !== 0 || !r2.stdout) return { task, error: null };
  let answer2 = null;
  try { answer2 = JSON.parse(r2.stdout); } catch { return { task, error: null }; }
  return { task: (answer2 && answer2.ok && answer2.data && answer2.data.task) ? answer2.data.task : task, error: null };
}

// Modules next to the script: the result module (evaluation) and the task journal module; tests inject their own through
// OMC_PROVIDER_TASK_RESULT_MODULE and OMC_PROVIDER_TASK_LOG_MODULE. A module that is missing or throws does not stop the
// command (a message on stderr, the output without that field).
function moduleFile(kind, e) {
  if (kind === 'result') return e.OMC_PROVIDER_TASK_RESULT_MODULE || join(__dirname, 'lib', 'task-result.cjs');
  return e.OMC_PROVIDER_TASK_LOG_MODULE || join(__dirname, 'provider-task-log.cjs');
}

// ===== doctor =====
// Alias of the worker model -> the id of the profile (with the context suffix), or the value itself.
const modelId = (profile, alias) => (profile.models[alias] && profile.models[alias].id) || alias;
async function doctor() {
  const profile = profileOf();
  const alias = profile.worker.model;
  const effort = profile.worker.effort;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/.test(alias) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) fail(EXIT.CONFIG, 'worker.model or worker.effort of the profile has a value that is not allowed; the smoke test is aborted');
  // The model the answer must come from: the id of the worker model in the profile without a context suffix, which may be present or absent in the answer (the suffix [1m] is accepted).
  const expected = modelId(profile, alias).replace(/\[\d+[mk]\]$/, '');
  const accepted = new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\[1m\\])?$`);
  const real = settingsLib.resolveClaudeBinary(profile, env, self);
  if (!real) fail(EXIT.NO_BINARY, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');
  const read = settingsLib.readKey(profile, env, helperPath);
  if (read.error) fail(EXIT.MISSING, read.error);
  // The endpoint and the token the workers use: the worker gateway when one runs, else worker.baseUrl, else the interactive endpoint.
  const endpoint = resolveEndpoint(profile, env, 'worker');
  const file = join(statePath(profile, env, 'worker-settings'), `doctor-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  // The context window is read from the built settings.
  let window = String(profile.contextWindow);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    settingsLib.sweepCopies(dirname(file));
    const shimEnv = { ...env, OMC_PROVIDER_SHIM_DIR: env.OMC_PROVIDER_SHIM_DIR || settingsLib.shimDir(profile, env, 'worker') };
    const settings = settingsLib.addProvider({}, {
      profile,
      baseUrl: endpoint.baseUrl,
      proxyPort: endpoint.viaProxy ? new URL(endpoint.baseUrl).port : undefined,
      helperPath,
      env: shimEnv,
      file,
      target: join(__dirname, 'provider-worker.cjs'),
      guardPath: join(__dirname, 'provider-bash-guard.cjs'),
      keyInProcessEnv: true,
      executor: true,
    });
    // Subagents of the executor run on the subagent model of the profile, and without Jev unless the profile keeps it on.
    const aliasId = (name) => (profile.models[name] && profile.models[name].id) || null;
    const subagent = profile.subagentModel ? (aliasId(profile.subagentModel) || profile.subagentModel) : aliasId(profile.models.haiku ? 'haiku' : profile.models.default);
    Object.assign(settings.env, { ...(subagent ? { CLAUDE_CODE_SUBAGENT_MODEL: subagent } : {}), ...(profile.worker.disableJev ? { OMC_JEV: 'off' } : {}) });
    writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
    window = (settings.env && settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || window;
  } catch (e) { fail(EXIT.CONFIG, `cannot prepare the provider settings (${e.message}); the smoke test is aborted`); }
  // The environment of the child is built from the allow-list of the executor; the key goes in explicitly: a process with the provider key does not get the rest of the environment of the lead.
  const childEnv = executorEnv(env, { explicit: { ANTHROPIC_AUTH_TOKEN: endpoint.viaProxy ? endpoint.clientToken : read.key }, profile });
  // The smoke test loads the user settings source only, as the worker does: the hooks and settings of this directory do not run with the provider token.
  const args = ['-p', 'Reply with just: ok', '--output-format', 'json', '--model', alias, '--effort', effort, '--setting-sources', 'user', '--settings', file, '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  // The managed local model service of the profile must answer before claude starts, as in provider-launch and the provider worker: the lease
  // is given back once claude has ended, or before the doctor fails on the service.
  let leased = false;
  if (profile.localService) {
    const service = await localService.acquire(profile, env);
    if (!service.ok) {
      localService.release(profile, env);
      fail(EXIT.FAILURE, `${service.reason}; the smoke test is aborted`);
    }
    leased = true;
  }
  const begin = Date.now();
  // An npm .cmd claude on Windows runs its package script through node (settings.cjs starterCommand).
  let invocation;
  try { invocation = settingsLib.starterCommand(real, args); } catch (error) { if (leased) localService.release(profile, env); fail(EXIT.NO_BINARY, error.message); }
  const w = spawnSync(invocation.file, invocation.args, { encoding: 'utf8', env: childEnv, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  if (leased) localService.release(profile, env);
  const took = ((Date.now() - begin) / 1000).toFixed(1);
  const output = `${w.stdout || ''}\n${w.stderr || ''}`;
  if (w.error) fail(EXIT.NO_BINARY, `cannot start claude: ${w.error.code || w.error.message}`);
  if (w.status !== 0) {
    const cls = failureClass({ text: output }, profile);
    if (cls === FAILURE_CLASSES.QUOTA) console.log(`provider-task doctor: QUOTA (pause): the provider quota is exhausted after ${took}s; this is a pause, not a configuration error`);
    else console.log(`provider-task doctor: FAILURE (${cls}) after ${took}s; exit code of the executor ${w.status}`);
    process.exit(cls === FAILURE_CLASSES.QUOTA ? EXIT.QUOTA_REFUSED : EXIT.FAILURE);
  }
  // The JSON of `claude -p --output-format json` has no model field at the top level: the model is a key of the modelUsage object.
  // The model is answer.model, otherwise the first key of modelUsage; the "not JSON" message appears only when JSON.parse fails,
  // valid JSON without a model has its own message.
  let answer = null;
  let badJson = false;
  try { answer = JSON.parse(w.stdout); } catch { badJson = true; }
  const model = (() => {
    if (answer && typeof answer.model === 'string' && answer.model) return answer.model;
    const usage = answer && answer.modelUsage;
    if (usage && typeof usage === 'object' && !Array.isArray(usage)) return Object.keys(usage)[0] || '';
    return '';
  })();
  if (accepted.test(model)) {
    console.log(`provider-task doctor: OK: model ${model} (context window ${window}) in ${took}s`);
    process.exit(EXIT.OK);
  }
  if (model) fail(EXIT.CONFIG, `the executor answered with another model (${model}), expected ${expected}; check worker.model and the provider env of the profile`);
  if (badJson) fail(EXIT.CONFIG, `the executor did not answer with valid JSON with a model field (output ${w.stdout ? 'present, not JSON' : 'empty'}); check the provider configuration`);
  fail(EXIT.CONFIG, 'the executor answered with valid JSON without a model (no model field and no modelUsage keys); check the provider configuration');
}

// ===== start =====
// start [--cwd DIR] [--brief FILE] [--max-tool-calls N] [--model NAME] [--] TEXT
function parseStart(rest) {
  const o = { cwd: null, brief: null, maxToolCalls: null, model: null, text: [] };
  let afterDashes = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (afterDashes) { o.text.push(a); continue; }
    if (a === '--') { afterDashes = true; continue; }
    if (a === '--cwd' || a === '--brief' || a === '--max-tool-calls' || a === '--model') {
      const v = rest[++i];
      if (v === undefined) fail(EXIT.CONFIG, `start: ${a} needs a value`);
      if (a === '--cwd') o.cwd = v;
      else if (a === '--brief') o.brief = v;
      else if (a === '--model') o.model = v; // the model of this one task
      else o.maxToolCalls = v;
      continue;
    }
    if (a.startsWith('--')) fail(EXIT.CONFIG, `start: unknown flag ${a}`);
    o.text.push(a);
  }
  const text = o.text.join(' ').trim();
  if (!text && !o.brief) fail(EXIT.CONFIG, 'Usage: provider-task start [--cwd <dir>] [--brief <file>] [--max-tool-calls N] [--model <name>] [--] <task text>');
  return {
    cwd: resolve(o.cwd || process.cwd()),
    brief: o.brief ? resolve(o.brief) : null,
    maxToolCalls: o.maxToolCalls,
    model: o.model,
    text,
  };
}

async function startCommand(rest) {
  const o = parseStart(rest);
  if (!existsSync(o.cwd) || !statSync(o.cwd).isDirectory()) fail(EXIT.CONFIG, `start: the --cwd directory does not exist: ${o.cwd}`);
  if (o.brief && !existsSync(o.brief)) fail(EXIT.CONFIG, `start: the --brief file does not exist: ${o.brief}`);
  if (o.maxToolCalls !== null && (!/^\d+$/.test(String(o.maxToolCalls)) || Number(o.maxToolCalls) < 1)) fail(EXIT.CONFIG, 'start: --max-tool-calls needs an integer of at least 1');
  // The model of this one task. The name passes the same syntax check as worker.model of the profile (no allowlist: any
  // model name of the provider may be chosen); a bad name ends the start with code 2 before any file is written (the
  // check runs before the state directory and the task file exist).
  if (o.model !== null && !MODEL_SHAPE.test(String(o.model))) fail(EXIT.CONFIG, 'start: --model needs a model name with the same syntax as worker.model of the profile (letters, digits, dot, dash, underscore, brackets; no spaces)');
  const maxToolCalls = o.maxToolCalls !== null ? Number(o.maxToolCalls) : null;
  if (env.OMC_PROVIDER || isForeignProvider(env)) fail(EXIT.CONFIG, 'a process with a foreign provider address, or a provider session, does not start a team; run from the session of the lead (Claude)');
  const profile = profileOf();
  // The task team is one worker with the fixed role executor (`1:claude:executor` in _start): the wrapper runs
  // only the roles of profile.roles on the provider, so a profile without the executor role would start that
  // worker on Claude (provider variables stripped, no provider settings) and the task model would be silently
  // ignored. Refuse before any file is written, like the checks above (the OMC_PROVIDER_ROLES override is
  // already applied by the loaded profile).
  if (!profile.roles.includes('executor')) fail(EXIT.CONFIG, 'start: the profile roles do not include executor; a task team runs one worker with the fixed role executor, so the worker would start on Claude and the task model would be ignored (add executor to the roles of the profile)');
  const dir = tasksDir();
  mkdirSync(dir, { recursive: true });
  const id = randomUUID().replace(/-/g, '').slice(0, 8);
  const fullText = `${taskSubject(id)} ${o.brief ? `Read ${o.brief} in full and carry it out.` : o.text}`;
  // Quota gate as in provider-team: the key from the helper next to this script (no key lets the gate pass); a refusal: exit 4 and a message on stderr, provider-team does not start.
  let gateKey = null;
  try { const r = settingsLib.readKey(profile, env, helperPath); if (r.key) gateKey = r.key; } catch { /* no helper: the gate passes */ }
  const verdict = await gate(profile, env, gateKey);
  if (verdict.refuse) fail(verdict.code, verdict.message);
  // Check of a free slot without taking it (read only); none: exit 3.
  checkSlot();
  // The team field is the real team name: start derives it with slugifyTask and a numeric suffix over the team state directory, and _start
  // confirms it from that directory after the start (poll OMC_PROVIDER_TASK_POLL_MS, 2000 ms by default).
  const team = await freeTeamName(fullText, o.cwd);
  if (!team) fail(EXIT.FAILURE, `start: the team states under ${o.cwd} cannot be listed, so no free team name can be proven; nothing started`);
  const startIso = new Date().toISOString();
  changeTask(id, env, (d) => ({ ...d, id, team, start: startIso, cwd: o.cwd, brief: o.brief, text: fullText, max_tool_calls: maxToolCalls, ...(o.model ? { model: String(o.model) } : {}) }));
  // Detached process: the internal `_start` runs provider-team, confirms the team name and after provider-team ends records start_exit_code and start_error.
  const log = openSync(join(dir, `${id}.log`), 'a');
  const child = spawn(process.execPath, [self, '_start', id], { detached: true, stdio: ['ignore', log, log], env: { ...env }, cwd: o.cwd });
  child.unref();
  closeSync(log);
  // The pid of the child and its start time from /proc (field 22) are added under the lock of the task file; the grace period of a missing
  // OMC task counts from omc_started_at (written by _start after the start lock), and without it from the actual _start, not from the start entry.
  // A failed /proc read gives null. A failure of the task file lock: a message on stderr, the id is returned as usual and the evaluation
  // without start_pid uses the grace period from the start field.
  let starttime = null;
  try { starttime = readStarttime(child.pid); } catch { /* no /proc: null */ }
  try { completeTask(id, env, (d) => ({ ...d, start_pid: child.pid, start_pid_starttime: starttime })); } catch (e) { console.error(`provider-task: writing start_pid failed (${e.message}); the grace period counts from start`); }
  console.log(id);
}

// Internal subcommand `_start <id>`: runs provider-team 1:claude:executor --no-decompose "<text>" (one worker gets the whole text
// as the subject `ptask-<id> ...`, owner worker-1), confirms the real team name from the team state directory while it runs (poll up to
// OMC_PROVIDER_TASK_POLL_MS, 2000 ms by default), and after provider-team ends records start_exit_code (a number) and start_error (the last
// stderr line through the redaction).
async function startInternal(id) {
  const dir = tasksDir();
  const z = readTask(id, env);
  if (!z || !z.team || !z.text) fail(EXIT.CONFIG, `_start: no task file ${id} or no team/text fields (start writes the task file first)`);
  // The model of this one task goes to provider-team through the environment (OMC_PROVIDER_TASK_MODEL); provider-team
  // forwards every OMC_PROVIDER_* variable into the worker env passthrough, so the pane gets it. The task record is the
  // only source here, so a restarted launcher starts the same model; an ambient OMC_PROVIDER_TASK_MODEL of the
  // caller is removed from the child environment when the record has none. A value with a bad shape (a hand-edited record)
  // ends the launcher before the team is started, without a start and with the reason in the task file.
  let taskModel = null;
  if (z.model !== undefined && z.model !== null) {
    const value = String(z.model).trim();
    if (!MODEL_SHAPE.test(value)) {
      try { completeTask(id, env, (d) => ({ ...d, start_exit_code: EXIT.CONFIG, start_error: 'the task model in the record has a value that is not allowed; no team started' })); } catch { /* the lock is busy: the evaluation uses start_pid */ }
      process.exit(0);
    }
    taskModel = value;
  }
  const cwd = z.cwd || process.cwd();
  // Serialization of starts per --cwd directory by the start lock <stateDir>/locks/start-<sha1(realpath cwd)>.lock before provider-team runs,
  // released after the child ends. A dead owner: taken over. Unreadable content (an empty file or the gap between openSync(wx) and writeSync):
  // waits as for a live owner, and after 60 s from the mtime taken over. A live owner: waits while it holds the lock for less than the limit
  // (OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS, 300 s by default) counted from the ts of the owner in the lock, not from the begin of this wait; a change of the owner
  // restarts the count, so a long queue with progress does not fail. A live owner over the limit (hung): no parallel start - start_exit_code 1 and
  // start_error "start lock: process <pid> held the lock for more than <N> s", the end of _start without a start.
  const startLock = join(statePath(profileOf(), env, 'locks'), `start-${createHash('sha1').update(realpathSync(cwd)).digest('hex')}.lock`);
  mkdirSync(dirname(startLock), { recursive: true });
  const lockLimit = startLockLimitMs(env);
  const pollMs = Number(env.OMC_PROVIDER_TASK_POLL_MS) > 0 ? Number(env.OMC_PROVIDER_TASK_POLL_MS) : 2000;
  // (the child is spawned after the start lock loop)
  let lockFd = null;
  let gaveUp = null; // { pid, limitS } when a live owner holds the lock over the limit: the end without a start
  // queue_ts (ISO) is the last progress of the start lock queue, written under the lock of the task file at the first read of the owner and at every
  // observed change of the owner (key pid:ts, or unreadable:mtime). The queue ceiling of the missing-task evaluation counts from max(start, queue_ts).
  // A failed write (a busy task file lock): a message on stderr, the wait goes on.
  let lastKey = null;
  const queueProgress = (key) => {
    if (key === lastKey) return;
    lastKey = key;
    try { completeTask(id, env, (d) => ({ ...d, queue_ts: new Date().toISOString() })); }
    catch (e4) { console.error(`_start: writing queue_ts failed (${e4.message}); the queue ceiling counts from the previous write`); }
  };
  while (lockFd === null && !gaveUp) {
    let fd = null;
    try { fd = openSync(startLock, 'wx'); } catch (err2) {
      if (!err2 || err2.code !== 'EEXIST') throw err2;
      let m = null;
      try { const x = JSON.parse(readFileSync(startLock, 'utf8')); if (x && typeof x.pid === 'number' && typeof x.ts === 'number') m = x; } catch { /* unreadable content */ }
      // Every observed change of the owner (pid or ts in the content) is queue progress; so is the takeover of a dead lock.
      if (m) queueProgress(`${m.pid}:${m.ts}`);
      if (m && !isAlive(m.pid)) { try { unlinkSync(startLock); } catch { /* taken over by another process */ } continue; }
      if (!m) {
        // Unreadable content: the age from the mtime of the lock file; a fresh one waits as for a live owner, after 60 s it is taken over.
        let age = null;
        let mtime = null;
        try { mtime = statSync(startLock).mtimeMs; age = Date.now() - mtime; } catch { /* the lock vanished: try again */ continue; }
        queueProgress(`unreadable:${mtime}`);
        if (age < LOCK_MAX_AGE_MS) { pause(200); continue; }
        try { unlinkSync(startLock); } catch { /* taken over by another process */ }
        continue;
      }
      // A live owner: wait while it holds the lock for less than the limit from the ts in the lock.
      if (Date.now() - m.ts > lockLimit) { gaveUp = { pid: m.pid, limitS: Math.round(lockLimit / 1000) }; break; }
      pause(200);
      continue;
    }
    writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    lockFd = fd;
  }
  if (gaveUp) {
    // A parallel start never happens: start_exit_code is written and _start ends without provider-team.
    const lockError = mask(`start lock: process ${gaveUp.pid} held the lock for more than ${gaveUp.limitS} s`);
    try { completeTask(id, env, (d) => ({ ...d, start_exit_code: 1, start_error: lockError })); } catch { /* the task file lock is busy: the evaluation uses start_pid */ }
    process.exit(0);
  }
  // Release of the start lock: removed only when it holds this pid.
  const releaseStartLock = () => {
    if (lockFd === null) return;
    try { closeSync(lockFd); } catch { /* already closed */ }
    let m2 = null;
    try { m2 = JSON.parse(readFileSync(startLock, 'utf8')); } catch { /* another process took it over and removed it: not removed here */ }
    if (m2 && m2.pid === process.pid) { try { unlinkSync(startLock); } catch { /* race */ } }
  };
  // The moment of the actual start is taking the start lock: omc_started_at (ISO) goes under the lock of the task file BEFORE provider-team
  // runs - the grace period of a missing OMC task counts from it, not from the start entry. The same write checks cancellation (one critical
  // section): a task that was killed (`kill`), rejected (`reject`), or already has a verdict (a `result` call, e.g. a start_failed of the queue ceiling), while
  // this launcher waited for the start lock must not start a team. `kill` and `reject` shut down a team that does not exist yet (omc answers
  // "No team state found"), so nothing else would stop them; `kill` records killed before the shutdown call, `reject` the rejection,
  // `result` the verdict before it is printed. A preserved rejection still carries `rejected`, so the check does not hang on the `cleaned` stamp.
// The handshake does not end here: a cancel that runs while provider-team creates the state is answered after the
// child ended (the launcher removes the team it started, see the check below).
  const isCancelled = (d) => Boolean(d && (d.killed || d.rejected || d.verdict));
  // After the team exists only a decision that ends the task (kill, reject) or a verdict that invalidates the start itself
  // (start_failed) takes the started team away. Any other saved verdict is a report about a team that runs, and a verdict
  // that waits for the leader (blocked, worker_dead) is exactly the state the leader may still want to recover.
  const cancelsStartedTeam = (d) => Boolean(d && (d.killed || d.rejected || (d.verdict && d.verdict.status === 'start_failed')));
  // HEAD of the task cwd now that the start lock is held, so a task queued behind another start does not record a stale
  // base (the worker branch is created from the then-current HEAD). The journal diffs the branch against it when the
  // branch is already merged into HEAD. Null outside a git repository.
  let startSha = null;
  try {
    const r = spawnSync(env.OMC_PROVIDER_TASK_GIT_BIN || 'git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, encoding: 'utf8', env });
    const out = r.status === 0 ? String(r.stdout || '').trim() : '';
    if (/^[0-9a-f]{40,}$/.test(out)) startSha = out;
  } catch { /* no git: the journal falls back to the merge-base */ }
  let cancelled = false;
  try {
    completeTask(id, env, (d) => {
      if (isCancelled(d)) { cancelled = true; return { ...d, start_error: 'cancelled before the team was started' }; }
      return { ...d, omc_started_at: new Date().toISOString(), ...(startSha ? { start_sha: startSha } : {}) };
    });
  } catch (e3) {
    console.error(`_start: writing omc_started_at failed (${e3.message}); the grace period is evaluated from start_pid`);
    // The task file lock stayed busy, so the check above did not run: read the file without the lock rather than start a team for a task that may be
    // cancelled (writes are a temp file and a rename, so a lock-free read never sees half a file). Unreadable: the start goes on.
    try { cancelled = isCancelled(JSON.parse(readFileSync(taskPath(id), 'utf8'))); } catch { /* unreadable: not treated as cancelled */ }
  }
  if (cancelled) { releaseStartLock(); process.exit(0); }
  // Resolved before the spawn: an `error` event of the child (e.g. ENOENT) must not fire while no listener is registered yet.
  const teamDir = await teamStateDir(cwd);
  const out = openSync(join(dir, `${id}.log`), 'a');
  const err = openSync(join(dir, `${id}.err.log`), 'a');
  const [command, ...commandArgs] = teamCommand(env);
  const childEnvironment = { ...env };
  if (taskModel) childEnvironment.OMC_PROVIDER_TASK_MODEL = taskModel;
  else delete childEnvironment.OMC_PROVIDER_TASK_MODEL; // the ambient value of the caller must not start an unrecorded model
  const child = spawn(command, [...commandArgs, '1:claude:executor', '--no-decompose', z.text], { stdio: ['ignore', out, err], cwd, env: childEnvironment });
  closeSync(out);
  closeSync(err);
  // Poll of the team name (up to pollMs, every 200 ms): a directory equal to the base confirms it when its task text proves this task's (see
  // ownedState); a state directory matching /^ptask-<id>(?:-|$)/ and different from the base corrects the team field when the base does not prove
  // it (a foreign team can claim the predicted name in the allocation window, and the runtime then resolves a suffixed name for this task); a base
  // whose ownership is not decided yet does not end the poll. After the limit the name from slugifyTask stays. Errors of the task file lock in the
  // poll are ignored.
  const re = taskTeamPattern(id);
  const pollEnd = Date.now() + pollMs;
  let correction = null;
  // Ownership of a state directory by its content (see ownedState): only a base that proves this task's ownership confirms the predicted name.
  const ownership = (name) => ownedState(join(teamDir, name), taskSubject(id));
  while (Date.now() < pollEnd) {
    let hit = null;
    let entries = [];
    try { entries = readdirSync(teamDir); } catch { entries = []; }
    if (entries.includes(z.team) && ownership(z.team) === true) hit = 'confirmed';
    else {
      const suffixed = entries.find((w) => re.test(w) && w !== z.team);
      if (suffixed) hit = suffixed;
    }
    if (hit) {
      correction = hit === 'confirmed' ? null : hit;
      break;
    }
    pause(200);
  }
  if (correction) { try { completeTask(id, env, (d) => ({ ...d, team: correction })); } catch { /* the lock is busy: the name from slugifyTask stays */ } }
  // The name of the team state: the predicted one when its task text proves this task's; else a suffixed directory of this task (the runtime
  // resolves a suffixed name only when the predicted one was taken in the meantime, so an undecided or foreign base loses to it); else the
  // predicted one when its directory exists and its ownership is not decided (a team that is still starting), else null. The poll above ends
  // after pollMs, so a state that appears later is found here and once more after the child ended.
  const stateTeamName = () => {
    let entries = [];
    try { entries = readdirSync(teamDir); } catch { entries = []; }
    const own = entries.includes(z.team) ? ownership(z.team) : false;
    if (own === true) return z.team;
    const suffixed = entries.find((w) => re.test(w) && w !== z.team);
    if (suffixed) return suffixed;
    return own === null ? z.team : null;
  };
  // The resolved model of the task goes into the team state as well (next to config.json, without creating the
  // directory: where no team started there is nothing to save). A recovered pane has neither OMC_PROVIDER_TASK_MODEL
  // nor the state directory override in its environment (the recovery env of omc is an allow-list without both), so
  // the record lookup of the worker reads the default state directory and misses the task; provider-worker.cjs reads
  // this file then. The removal of the team removes the file with the state.
  if (taskModel) {
    const persist = () => {
      // The team state name is looked up again on every attempt (the poll above gives up after pollMs): a state that
      // appears late can carry the corrected name `ptask-<id>-<text>` although the record still says z.team. The late
      // name goes into the record too (best effort: a busy task file lock is not retried here, the final write of
      // _start carries it as well), so status, result, reject and sweep target the team that really runs.
      const name = stateTeamName();
      if (!name) return false;
      if (name !== z.team) { try { completeTask(id, env, (d) => ({ ...d, team: name })); } catch { /* the lock is busy: the final write below carries the name */ } }
      try { writeFileSync(join(teamDir, name, 'provider-task-model.json'), `${JSON.stringify({ model: taskModel })}\n`, { encoding: 'utf8', mode: 0o600 }); return true; }
      catch { return false; } // a failed write is retried below
    };
    if (!persist()) {
      // provider-team can create the state later than the poll watched (its quota request can wait): the write is
      // retried every second until the state exists or the child ends, and once more right after it ended. Without the
      // file a recovered pane would run on profile.worker.model.
      const retry = setInterval(() => { if (persist()) clearInterval(retry); }, 1000);
      const finish = () => { clearInterval(retry); persist(); };
      child.once('close', finish);
      child.once('error', finish);
    }
  }
  // The child cannot be started (e.g. ENOENT): start_exit_code 127 and start_error from e.code, instead of an uncaught exception and a start that looks pending.
  let startError = null;
  const code = await new Promise((done) => {
    let settled = false;
    child.once('close', (c) => { if (!settled) { settled = true; done(c ?? 1); } });
    child.once('error', (e) => { if (!settled) { settled = true; startError = String(e.code || e.message); done(127); } });
  });
  // The cancel handshake does not end at the spawn: a `reject` (or `kill`, or a verdict of `result`) that ran while
  // provider-team created the state shut down a team that did not exist yet (a zero exit, the record got the `cleaned`
  // stamp) and the team starts afterwards. One check after the child ended, for every exit code (a lock-free read of
  // the record, writes are a temp file and a rename): cancelled - the launcher removes the team it started itself,
  // under the team name the state directory shows then (the correction of the poll, or a state that appeared after
  // the poll gave up). A nonzero exit is no proof of a missing team: a start can record startup failures (exit code 1)
  // while the runtime has already persisted an active lifecycle state, so skipping the check would leave the partial
  // team state behind and every later sweep would ignore it as already_cleaned. The lookup of the state after the
  // child ended also finds a state the poll missed; with the final write below it corrects the record to that name.
  let selfRemoval = null;
  let latest = null;
  try { latest = JSON.parse(readFileSync(taskPath(id), 'utf8')); } catch { /* unreadable: nothing decided */ }
  const lateName = stateTeamName();
  const cleanupTeam = lateName || correction || z.team;
  if (cancelsStartedTeam(latest)) {
    const r = await removeTeam({ ...z, team: cleanupTeam }, env);
    selfRemoval = r.outcome;
    console.error(`_start: the task was cancelled while the team was starting (${r.outcome === 'removed' ? 'the started team was removed' : `the removal ended with ${r.outcome}${r.detail ? `: ${r.detail}` : ''}`})`);
    // When this removal did not remove, the team exists and the `cleaned` stamp of the earlier shutdown (the reject
    // of a task whose state was not created yet: exit 0, nothing to remove) is stale: it would make every later
    // sweep skip the live team for good (already_cleaned) and no reject or sweep could retry it. Clear the stamp,
    // so the sweep can retry the removal when the team is dead. Best effort: a busy task file lock keeps the stamp
    // with this message on stderr.
    if (r.outcome !== 'removed') {
      try { completeTask(id, env, (d) => { if (!d.cleaned) return null; const next = { ...d }; delete next.cleaned; return next; }); }
      catch (e5) { console.error(`_start: clearing the stale cleaned stamp failed (${e5.message}); the sweep keeps skipping the team as already_cleaned`); }
    }
  }
  // After provider-team ends: start_exit_code goes to the task file. start_error only on a non-zero code (the last stderr line through the
  // redaction, or the message of the start error); on exit code 0 it is null: a field called "error" on a successful start would mislead, and stderr stays in <id>.err.log.
  let lastLine = null;
  if (code !== 0) {
    if (startError) lastLine = mask(startError);
    else {
      try {
        const t = readFileSync(join(dir, `${id}.err.log`), 'utf8').trim();
        if (t) lastLine = mask(t.split('\n').at(-1));
      } catch { /* no file or empty: null */ }
    }
  }
  // The final write only completes the task: a missing task file (removed while _start ran) ends quietly with exit code 0, without a stub file.
  completeTask(id, env, (d) => ({ ...d, ...(lateName && d.team !== lateName ? { team: lateName } : {}), start_exit_code: code, start_error: lastLine || (selfRemoval ? 'cancelled while the team was starting' : null) }));
  // Release of the start lock after the child ends.
  releaseStartLock();
  process.exit(0);
}

// ===== status =====
// status <id>: the task file, the OMC task through omc team api (list-tasks and read-task); prints one JSON line { id, team, status, worker, ... }.
function statusCommand(rest) {
  const id = rest[0];
  if (!id) fail(EXIT.CONFIG, 'Usage: provider-task status <id>');
  const z = readTask(id, env);
  if (!z) fail(EXIT.CONFIG, `status: no task file ${id} in ${tasksDir()}`);
  const out = { id: z.id || id, team: z.team, start: z.start ?? null, cwd: z.cwd ?? null, brief: z.brief ?? null, start_exit_code: z.start_exit_code ?? null, start_error: z.start_error ?? null, max_tool_calls: z.max_tool_calls ?? null, model: z.model ?? null, verdict_ts: z.verdict_ts ?? null, status: STATUSES.UNKNOWN, worker: null, task: null };
  if (z.rejected) out.status = 'rejected';
  else if (z.killed) out.status = 'killed';
  else if (z.verdict) out.status = z.verdict.status || STATUSES.UNKNOWN;
  else {
    const { task, error } = readOmcTask(z, env);
    if (task) {
      // An OMC task that was found wins over start_exit_code (omc team may end with exit code 1 for tasks that ran).
      out.status = task.status ?? STATUSES.UNKNOWN;
      out.worker = task.owner ?? null;
      out.task = task;
    } else if (error) {
      // A failure of the omc call is not a missing task: in_progress with a message on stderr.
      out.status = STATUSES.IN_PROGRESS;
      console.error(`provider-task: ${error}; showing in_progress instead of start_failed`);
    } else if (z.start_exit_code != null && z.start_exit_code !== 0) {
      out.status = 'start_failed';
    } else {
      // The start-lock queue and the grace period are evaluated in one function of the result module: the queue and the grace period give
      // pending, start_failed (a dead _start, the queue ceiling, the grace period after 60 s) gives start_failed.
      const evaluation = missingTaskEvaluation(z, env);
      out.status = evaluation.verdict ? 'start_failed' : 'pending';
    }
    // omc team status <team> --json (the flag may be ignored and the output is text): the name of the worker from the line worker=,
    // only for no matching OMC task (with an error omc failed, with a task the owner of the task is enough).
    if (!out.worker && !task && !error) {
      const st = callOmc(env, ['team', 'status', z.team, '--json'], { cwd: z.cwd || process.cwd() });
      const row = (st.stdout || '').split('\n').find((l) => l.startsWith('worker='));
      if (row) out.worker = row.slice('worker='.length).split(' ')[0] || null;
    }
  }
  console.log(JSON.stringify(out));
  fireOpportunisticSweep(env);
  process.exit(EXIT.OK);
}

// Heartbeat of the worker from omc team api read-worker-heartbeat (data.heartbeat; null when there is no file); a failed call, no owner or bad JSON gives null.
// The worker is the owner of the OMC task; the call runs in the cwd of the task.
function readHeartbeat(z, worker, e) {
  if (!worker) return null;
  const r = callOmc(e, ['team', 'api', 'read-worker-heartbeat', '--input', JSON.stringify({ team_name: z.team, worker }), '--json'], { cwd: z.cwd || process.cwd() });
  if (r.status !== 0 || !r.stdout) return null;
  try { const d = JSON.parse(r.stdout); return d && d.ok && d.data ? (d.data.heartbeat ?? null) : null; } catch { return null; }
}

// Status of the worker from omc team api read-worker-status (data.status; the team state files go through omc team api),
// in the cwd of the task. A failed spawn or bad JSON gives null.
function readWorkerStatus(z, worker, e) {
  if (!worker) return null;
  const r = callOmc(e, ['team', 'api', 'read-worker-status', '--input', JSON.stringify({ team_name: z.team, worker }), '--json'], { cwd: z.cwd || process.cwd() });
  if (r.status !== 0 || !r.stdout) return null;
  try { const d = JSON.parse(r.stdout); return d && d.ok && d.data ? (d.data.status ?? null) : null; } catch { return null; }
}

// Facts for the evaluation from the task journal module (taskRow); an error of the module (also its absence, or a null row) does not stop the
// command: null (a message on stderr). The facts are taken BEFORE the verdict is written (the state before the evaluation), the header AFTER it.
function evaluationFacts(id, e) {
  try {
    const journal = require(moduleFile('log', e));
    return journal.taskRow(id, { env: e, profile: profileOf() }) || null;
  } catch (e2) { console.error(`provider-task: the task journal is unavailable (${e2.message})`); return null; }
}
// Header from the task journal: resultHeader(taskRow(id)); null without a row; an error of the module does not stop the command.
// A fresh read after the verdict is written: the header shows the status of the verdict of this call, not `?`.
function taskHeader(id, e) {
  try {
    const journal = require(moduleFile('log', e));
    const row = journal.taskRow(id, { env: e, profile: profileOf() });
    return row ? journal.resultHeader(row) : null;
  } catch (e2) { console.error(`provider-task: the task journal is unavailable (${e2.message})`); return null; }
}
// Evaluation of a missing OMC task by evaluateMissingTask of the result module (one function for status and result).
// Without the module, or without that function: the fallback rule, a grace period of 60 s from the start field.
function missingTaskEvaluation(z, e) {
  const file = moduleFile('result', e);
  if (existsSync(file)) {
    try {
      const m = require(file);
      if (typeof m.evaluateMissingTask === 'function') return m.evaluateMissingTask(z, { now: nowMs(e), startLockLimitMs: startLockLimitMs(e) });
    } catch (e2) { console.error(`provider-task: the missing-task evaluation is unavailable (${e2.message}); fallback grace period of 60 s from start`); }
  }
  const sinceStart = (nowMs(e) - Date.parse(z.start)) / 1000;
  const afterGrace = Number.isFinite(sinceStart) && sinceStart > 60; // fallback: a constant 60 s (START_GRACE_MS of the result module)
  return { state: afterGrace ? 'start_failed' : 'grace',
    verdict: afterGrace ? { status: 'start_failed', cause: CAUSES.ENVIRONMENT, handoff: true, errors: [`OMC task ${taskSubject(z.id)} not found in team ${z.team}`] } : null };
}

// Verdict for killed and for a non-zero start_exit_code without an OMC task: the evaluation of the result module with the task file (it handles both),
// and without the module the full shape of the evaluation (killed without a handoff, exit code 4 = quota, other codes = environment with a handoff).
function verdictWithoutTask(z, e) {
  const file = moduleFile('result', e);
  if (existsSync(file)) {
    try { return require(file).evaluateResult({ task: null, workerStatus: null, taskFile: z, facts: null, heartbeat: null }, { now: nowMs(e) }); }
    catch (e2) { console.error(`provider-task: the evaluation is unavailable (${e2.message}); fallback verdict without the result module`); }
  }
  const full = { status: STATUSES.UNKNOWN, cause: null, gaps: null, required: null, unverified: null, evidence: null, points: null, escalation: null, heartbeat_age_s: null, handoff: false, errors: [] };
  if (z.rejected) full.status = 'rejected';
  else if (z.killed) full.status = 'killed';
  else if (typeof z.start_exit_code === 'number' && z.start_exit_code !== 0) {
    full.status = 'start_failed';
    full.cause = z.start_exit_code === EXIT.QUOTA_REFUSED ? CAUSES.QUOTA : CAUSES.ENVIRONMENT;
    full.handoff = true;
  } else { full.errors.push('no decision: the task is in progress or there is no input data'); full.handoff = true; }
  return full;
}

// A task killed or rejected after its verdict prints the human decision (killed, rejected; the same precedence as
// status and list) as the status, with the status of the saved verdict in verdict_status; an integrity rejection
// stays visible as the printed status: failed, the verdict that a reader must not miss.
const hasIntegrityError = (verdict) => Array.isArray(verdict && verdict.errors) && verdict.errors.some((m) => typeof m === 'string' && m.startsWith('integrity:'));
function humanOutput(out, z, verdict) {
  if (!z.rejected && !z.killed) return out;
  out.verdict_status = (verdict && verdict.status) ?? null;
  if (!hasIntegrityError(verdict)) out.status = z.rejected ? 'rejected' : 'killed';
  return out;
}

// The report of a result is kept in the task file next to the verdict (result_saved, never inside the verdict): the opportunistic sweep that follows the first
// result removes the OMC task with its result, and a repeated result prints the report from here. Masked with the credential patterns (maskSpecific: a commit
// SHA or an identifier stays readable), capped at SAVED_REPORT_CHARS code points; a cut report is marked (result_saved_truncated).
const SAVED_REPORT_CHARS = 262144;
const savedReport = (text) => {
  if (typeof text !== 'string') return { result_saved: null };
  const masked = maskSpecific(text);
  if (masked.length <= SAVED_REPORT_CHARS) return { result_saved: masked };
  // Array.from counts code points: the cut never splits a surrogate pair.
  const chars = Array.from(masked);
  if (chars.length <= SAVED_REPORT_CHARS) return { result_saved: masked };
  return { result_saved: chars.slice(0, SAVED_REPORT_CHARS).join(''), result_saved_truncated: true };
};

// The result line is written to fd 1 synchronously and the process ends after it: process.exit right after a large console.log to a pipe cuts the line short
// (219264 characters on Linux), and a cut result line is not JSON. A full pipe (EAGAIN) is waited out.
const PIPE_WAIT = new Int32Array(new SharedArrayBuffer(4));
const exitWithLine = (value) => {
  const buf = Buffer.from(`${JSON.stringify(value)}\n`);
  for (let off = 0; off < buf.length;) {
    try { off += writeSync(1, buf, off, buf.length - off); } catch (err) { if (err.code !== 'EAGAIN') break; Atomics.wait(PIPE_WAIT, 0, 0, 2); } // a reader that is gone ends the write
  }
  process.exit(EXIT.OK);
};

// Printing of the saved verdict (the saved one wins: a second result call after a parallel one does not evaluate again).
// result_raw comes from the OMC task while it exists, else from the report kept in the task file; header from the task journal; killed after the verdict wins in the output.
function printSavedVerdict(z, id, e) {
  if (!z) { console.log(JSON.stringify({ id, team: null, status: STATUSES.UNKNOWN, errors: ['the task file vanished'] })); process.exit(EXIT.OK); }
  const { task } = readOmcTask(z, e);
  const header = taskHeader(id, e);
  const live = (task && task.result) ?? null;
  const out = { id, team: z.team, ...z.verdict, result_raw: live ?? z.result_saved ?? null };
  if (live === null && z.result_saved_truncated) out.result_saved_truncated = true;
  humanOutput(out, z, z.verdict);
  if (header) out.header = header;
  fireOpportunisticSweep(e);
  exitWithLine(out);
}

// A saved verdict is final, with one exception: an integrity failure of the worker that became known only after the verdict was written (the worker posts its
// result before claude exits, and the wrapper checks .git when it exits) turns a verdict that is not failed or killed into failed with a handoff, once (also when
// the task was killed after the verdict). Without
// the journal facts (module missing, no integrity class) the verdict stays as saved.
function upgradeSavedVerdict(id, z, e) {
  const status = z.verdict && z.verdict.status;
  if (!status || status === STATUSES.FAILED || status === 'killed' || status === 'rejected') return z; // a task killed or rejected after the verdict is corrected in the output only: the human decision is not re-evaluated
  const facts = evaluationFacts(id, e);
  if (!facts || facts.class !== FAILURE_CLASSES.INTEGRITY) return z;
  const next = { ...z.verdict, errors: Array.isArray(z.verdict.errors) ? [...z.verdict.errors] : [] };
  const resultModule = moduleFile('result', e);
  let reject = null;
  try { if (existsSync(resultModule)) reject = require(resultModule).rejectIntegrity; } catch { reject = null; }
  if (typeof reject === 'function') reject(next);
  else { next.status = STATUSES.FAILED; next.handoff = true; next.errors.push('integrity: the shared part of .git (config, hooks, info) changed during the task, fail closed, the result is not accepted'); }
  changeTask(id, e, (d) => (d.verdict && d.verdict.status !== STATUSES.FAILED && d.verdict.status !== 'killed' ? { ...d, verdict: next, verdict_ts: new Date().toISOString() } : null));
  return readTask(id, e) || z;
}

// ===== result =====
// result <id>: reads the OMC task (omc team api), the worker status (read-worker-status), the task file and the heartbeat of the worker; with the
// result module available (lib/task-result.cjs, or OMC_PROVIDER_TASK_RESULT_MODULE) calls evaluateResult({ task, workerStatus, taskFile, facts,
// heartbeat }, { now }) and prints JSON { id, team, ...evaluation, result_raw } (plus header from the task journal when available); without the module it
// prints { id, team, status: <OMC status>, result_raw }. verdict and verdict_ts are written to the task file BEFORE printing.
// The order of the state: (a) rejected or killed: the terminal verdict at once; (b) the OMC task found: the state and evaluation come from the task, also
// with start_exit_code != 0; (c) not found and start_exit_code other than 0: start_failed with the cause from the code at once, without a grace period;
// (d) not found and the code 0/null: the missing-task evaluation (queue, grace period, dead _start); a failed omc call is not a missing task:
// in_progress with a message on stderr. A write of the verdict does not overwrite a parallel one (d.verdict ? null : ...); when overtaken, result prints the saved one.
// Every terminal exit of result (a written verdict, also through the no-task paths below) fires the opportunistic sweep, like status and list.
function resultCommand(rest) {
  const id = rest[0];
  if (!id) fail(EXIT.CONFIG, 'Usage: provider-task result <id>');
  const z = readTask(id, env);
  if (!z) fail(EXIT.CONFIG, `result: no task file ${id} in ${tasksDir()}`);
  // A saved verdict: printed without a new evaluation and without a write (one evaluation per task); killed or rejected after the verdict wins in the output.
  if (z.verdict) printSavedVerdict(upgradeSavedVerdict(id, z, env), id, env);
  const { task, error } = readOmcTask(z, env);
  if (!task) {
    if (z.rejected || z.killed || (typeof z.start_exit_code === 'number' && z.start_exit_code !== 0)) {
      const verdict = verdictWithoutTask(z, env);
      const written = changeTask(id, env, (d) => (d.verdict ? null : { ...d, verdict, verdict_ts: new Date().toISOString() }));
      if (written === null) printSavedVerdict(readTask(id, env), id, env); // overtaken by a parallel result call
      const out = { id, team: z.team, ...verdict, result_raw: null };
      const header = taskHeader(id, env); // the header AFTER the write: the status of the verdict of this call
      if (header) out.header = header;
      fireOpportunisticSweep(env);
      exitWithLine(out);
    }
    if (error) {
      console.error(`provider-task: ${error}; evaluation deferred, state in_progress`);
      console.log(JSON.stringify({ id, team: z.team, status: STATUSES.IN_PROGRESS, cause: null, handoff: false, errors: [] }));
      process.exit(EXIT.OK);
    }
    // (d) The start-lock queue and the grace period: in_progress is printed without a write and with exit code 0;
    // start_failed (dead _start, queue ceiling, grace period over) is written without overwriting (a parallel verdict) with the header after the write.
    const startState = missingTaskEvaluation(z, env);
    if (startState.verdict) {
      const verdict = startState.verdict;
      const written = changeTask(id, env, (d) => (d.verdict ? null : { ...d, verdict: startState.verdict, verdict_ts: new Date().toISOString() }));
      if (written === null) printSavedVerdict(readTask(id, env), id, env);
      const out = { id, team: z.team, ...verdict, result_raw: null };
      const header = taskHeader(id, env);
      if (header) out.header = header;
      fireOpportunisticSweep(env);
      exitWithLine(out);
    }
    console.log(JSON.stringify({ id, team: z.team, status: STATUSES.IN_PROGRESS, cause: null, handoff: false, errors: [] }));
    process.exit(EXIT.OK);
  }
  const worker = (task && task.owner) || null;
  // The heartbeat of the worker (a failed call, no owner or bad JSON: null).
  const heartbeat = readHeartbeat(z, worker, env);
  // The worker status from omc team api read-worker-status (data.status).
  const workerStatus = readWorkerStatus(z, worker, env);
  // Facts from the task journal BEFORE the evaluation; an error of the module does not stop the command (stderr).
  const facts = evaluationFacts(id, env);
  let out = { id, team: z.team, status: (task && task.status) ?? null, result_raw: (task && task.result) ?? null };
  const resultModule = moduleFile('result', env);
  if (existsSync(resultModule)) {
    try {
      const evaluation = require(resultModule).evaluateResult({ task, workerStatus, taskFile: z, facts, heartbeat }, { now: nowMs(env) });
      out = { id, team: z.team, ...evaluation, result_raw: (task && task.result) ?? null };
    } catch (e) { console.error(`provider-task: the evaluation is unavailable (${e.message}); the result without an evaluation`); }
  }
  // in_progress from the evaluation is not a verdict: no write, the output and exit code 0 as for a task in progress.
  const inProgress = out.status === STATUSES.IN_PROGRESS;
  const evaluated = { ...out };
  delete evaluated.result_raw;
  // The write only when a parallel result call has not written a verdict earlier; when overtaken, the saved one is printed (not this one).
  const written = !inProgress ? changeTask(id, env, (d) => (d.verdict ? null : { ...d, verdict: evaluated, verdict_ts: new Date().toISOString(), ...savedReport(out.result_raw) })) : null;
  if (written === null && !inProgress) printSavedVerdict(readTask(id, env), id, env);
  if (written !== null) humanOutput(out, written, evaluated); // a kill or reject after the evaluation wins in the output (a fresh object from under the lock), see humanOutput
  const header = taskHeader(id, env); // the header AFTER the write (with in_progress without a write the status in the file is still absent: `?`)
  if (header) out.header = header;
  fireOpportunisticSweep(env);
  exitWithLine(out);
}

// ===== kill =====
// kill <id>: killed (ISO) is written to the task file BEFORE `omc team shutdown <team> --force`; the process tree of the worker pane is closed by omc, here only the call; the exit code is that of omc (127 when it cannot be started).
// A recorded name that would hit the wrong team (its state carries a different task text, or the predicted name is
// undecided while this task's state has another name, see wrongTeamTarget) is not shut down: nothing is written, the
// failure is reported (exit 1). Async: a throw (the task file lock held over
// its limit) is reported by the dispatcher (`kill failed: ...`) instead of ending as an unhandled rejection.
async function killCommand(rest) {
  const id = rest[0];
  if (!id) fail(EXIT.CONFIG, 'Usage: provider-task kill <id>');
  const z = readTask(id, env);
  if (!z || !z.team) fail(EXIT.CONFIG, `kill: no task file ${id} or no team field`);
  const wrong = await wrongTeamTarget(z);
  if (wrong) fail(EXIT.FAILURE, `kill: ${wrong}; nothing shut down by that name`);
  changeTask(id, env, (d) => ({ ...d, killed: new Date().toISOString() }));
  const r = callOmc(env, ['team', 'shutdown', z.team, '--force'], { cwd: z.cwd || process.cwd() });
  process.exit(r.status ?? (r.error ? EXIT.NO_BINARY : EXIT.FAILURE));
}

// ===== list =====
// list [--refresh]: all task files with id, team, start and the status from the file (killed -> killed, start_exit_code != 0 -> start_failed, otherwise unknown),
// without calling omc for each task; --refresh calls omc team api list-tasks for the refreshable rows (a terminal
// decision of the file, rejected or killed, is not refreshed: the OMC task of a preserved or failed shutdown could
// only hide the decision) and replaces the status with the status of the OMC task. A missing task directory lists
// nothing; a directory that cannot be read (permissions, I/O) is a failed run (exit 1), not an empty list. A record
// that cannot be read (its task file lock held over the limit) does not end the list: its row carries status unknown
// and the error, the remaining records are still listed, the JSON is printed and the run ends with exit 1.
function listCommand(rest) {
  const refresh = rest.includes('--refresh');
  const dir = tasksDir();
  let entries;
  try { entries = readdirSync(dir); } catch (e) {
    if (e && e.code === 'ENOENT') entries = [];
    else fail(EXIT.FAILURE, `list: the task directory cannot be read (${(e && e.message) || e})`);
  }
  const out = [];
  let failedRows = 0;
  for (const f of entries.filter((name) => /^([0-9a-f]{8})\.json$/.test(name)).sort()) {
    const id = f.slice(0, 8);
    let z;
    try { z = readTask(id, env); } catch (err) {
      const detail = mask(String((err && err.message) || err));
      failedRows += 1;
      out.push({ id, team: null, start: null, status: STATUSES.UNKNOWN, error: detail });
      console.error(`provider-task: list of ${id}: failed: ${detail}`);
      continue;
    }
    if (!z) continue;
    const row = { id: z.id || id, team: z.team ?? null, start: z.start ?? null, status: STATUSES.UNKNOWN };
    if (z.rejected) row.status = 'rejected';
    else if (z.killed) row.status = 'killed';
    else if (z.start_exit_code != null && z.start_exit_code !== 0) row.status = 'start_failed';
    // A terminal decision of the file (rejected, killed) is authoritative, as in status: the row is not refreshed at
    // all, so the OMC task of a preserved or failed shutdown (still listed, for example in_progress) cannot hide the
    // decision behind its own status.
    if (refresh && !z.rejected && !z.killed) {
      // An OMC task that was found wins over start_exit_code; a failed omc call is not a missing task: in_progress with a message on stderr;
      // without a match the status from the file stays (start_failed).
      const { task, error } = readOmcTask(z, env);
      if (task) row.status = task.status ?? STATUSES.UNKNOWN;
      else if (error) { row.status = STATUSES.IN_PROGRESS; console.error(`provider-task: ${error}; showing in_progress`); }
    }
    out.push(row);
  }
  console.log(JSON.stringify(out));
  fireOpportunisticSweep(env);
  process.exit(failedRows > 0 ? EXIT.FAILURE : EXIT.OK);
}

// ===== cleanup of finished tasks =====
// Automatic cleanup of finished tasks (a saved verdict, a kill or a rejection in the record): `reject` (the leader's
// rejection, cleanup right after the stamp), `sweep` (dead tasks older than an age threshold), and an opportunistic
// sweep at the end of status/result/list (guarded, stderr only, the command's stdout and exit code never change).
// Removal is always `omc team shutdown <team> --force`: it verifies the worker panes before anything is touched and
// preserves dirty worktrees, unmerged commits and unreadable metadata with named reasons (git-worktree.ts). Nothing is
// archived before removal, because the removal cannot lose a commit. The task file carries the stamps `rejected`
// (written by reject before the shutdown call) and `cleaned` (written only after a shutdown that reports `cleaned`).
// Every command prints one JSON line. Exit codes of reject and sweep: 0 done, 5 something was kept (preserved, a live
// signal, or a verdict that waits for the leader), 1 a failed run, 2 usage.
// Live signals (the task is never touched): the launcher process alive (`start_pid` with a matching
// `start_pid_starttime`), a worker heartbeat with a live pid (`workers/*/heartbeat.json` of the team state), and a team
// state whose lifecycle is `starting`/`active` (a legacy config without a lifecycle counts as active, the team runtime
// defaults it) without heartbeat files (a pane that has not heartbeated yet is not
// provably dead). Verdicts that wait for the leader (status `blocked` or `worker_dead`) are kept by every
// automatic path (sweep, the opportunistic sweep, the removal by a launcher); only reject decides them (kill alone does not).
const SWEEP_AGE_DEFAULT_H = 24;
const SWEEP_AGE_MS = 3600_000;
// Verdict that needs a leader decision: unfinished work after a dead worker, or a decision to be made. The evaluator
// (lib/task-result.cjs) gives a dead worker the status `worker_dead` with a null cause (a worker cannot declare that
// cause: it is outside the vocabulary of a DoneClaim), and a `blocked` status waits whatever its cause. A rejected task
// no longer waits (the leader decided).
const waitsForLeader = (z) => Boolean(z && !z.rejected && z.verdict && (z.verdict.status === STATUSES.BLOCKED || z.verdict.status === CAUSES.WORKER_DEAD));
// End time of a finished task in ms, for the sweep age threshold: verdict_ts, then killed, then rejected; the mtime of
// the task file as the last resort (the record was last written at its end). NaN when nothing is readable.
const endTimeMs = (z, id) => {
  for (const t of [z.verdict_ts, z.killed, z.rejected]) {
    if (typeof t === 'string') { const p = Date.parse(t); if (Number.isFinite(p)) return p; }
  }
  try { return statSync(taskPath(id)).mtimeMs; } catch { return NaN; }
};
// The launcher is alive when the pid is alive and the recorded /proc start time still matches (a recycled pid is not
// the launcher). Without a recorded start time the bare pid decides (older records).
// Alive for the liveness signals: the process exists (signal 0; EPERM counts as alive) and, when /proc exists, is not a
// zombie (state Z of /proc/<pid>/stat: a zombie launcher or heartbeat owner will never run again, signal 0 alone still
// succeeds for it). Without /proc the signal 0 result decides.
const isRunning = (pid) => {
  try { process.kill(pid, 0); } catch (e) { return Boolean(e && e.code === 'EPERM'); }
  try {
    const t = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return t.slice(t.lastIndexOf(')') + 2).charAt(0) !== 'Z';
  } catch { return true; }
};
// The launcher is alive when the pid is alive and the recorded /proc start time still matches (a recycled pid is not
// the launcher). A launcher that wrote its end into the record (start_exit_code, or the start_error of a launcher that
// was cancelled before it started a team: both are its last writes before it exits) is never alive, whatever process
// holds its pid now: without /proc (macOS) no start time is recorded, and the bare pid would let any later process
// that reuses it keep the finished task forever. Without a recorded start time and without that end, the bare pid
// decides (a launcher still queued on the start lock, older records).
const launcherAlive = (z) => {
  if (typeof z.start_pid !== 'number') return false;
  if (typeof z.start_exit_code === 'number' || typeof z.start_error === 'string') return false;
  if (!isRunning(z.start_pid)) return false;
  if (z.start_pid_starttime === undefined || z.start_pid_starttime === null) return true;
  return readStarttime(z.start_pid) === z.start_pid_starttime;
};
// Heartbeats of the team state: 'alive' when a heartbeat pid is alive, 'dead' when heartbeat files exist and none is
// alive (the panes heartbeated, so their death is proven), 'none' when there are no readable heartbeat files.
const heartbeatSignal = (dir) => {
  let seen = false;
  let workers = [];
  try { workers = readdirSync(join(dir, 'workers')); } catch { workers = []; }
  for (const w of workers) {
    let hb = null;
    try { hb = JSON.parse(readFileSync(join(dir, 'workers', w, 'heartbeat.json'), 'utf8')); } catch { continue; }
    if (hb && typeof hb.pid === 'number') {
      seen = true;
      if (isRunning(hb.pid)) return 'alive';
    }
  }
  return seen ? 'dead' : 'none';
};
// Live signals of the team, from the team state files only (no omc call): the lifecycle of config.json and the worker
// heartbeat pids. A manifest-only state (config.json absent, manifest.json present) is a recoverable shape
// (readTeamConfig, src/team/monitor.ts): the team can still be starting, so the heartbeats decide there as well. An
// unreadable config.json leaves the lifecycle undecidable: without a live heartbeat the signal is unavailable (kept).
// Returns { unavailable: true } when the state cannot be resolved or decided (the cwd may be gone: nothing can be
// decided), { live: null } when there is no live signal, else { live: reason }.
async function recordedTeamSignal(z) {
  if (!z.team) return { live: null };
  let dir;
  try { dir = join(await teamStateDir(z.cwd || process.cwd()), z.team); } catch { return { unavailable: true }; }
  return stateSignal(dir);
}
// The signal of one team state directory (the recorded name or a suffixed one: the same judgment for every state that is found).
function stateSignal(dir) {
  let config = null;
  let configState = 'absent';
  try { config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')); configState = 'read'; } catch (e) { if (e && e.code !== 'ENOENT') configState = 'unreadable'; }
  const lifecycle = config && typeof config.lifecycle_state === 'string' ? config.lifecycle_state : null;
  // A state that can still hold live panes: a starting or active lifecycle, a missing lifecycle on a readable config
  // (a legacy shape: the team runtime defaults the missing lifecycle to active, readTeamConfig in src/team/monitor.ts
  // and the reconcile read in src/team/runtime-v2.ts), a manifest-only shape (recoverable), or a config that cannot be
  // read (the lifecycle is unknown). A finished lifecycle (shutting_down, stopped), or no state shape at all, has no signal.
  const liveCapable = configState === 'read' ? (lifecycle === null || lifecycle === 'starting' || lifecycle === 'active') : (existsSync(join(dir, 'manifest.json')) || configState === 'unreadable');
  if (!liveCapable) return { live: null };
  const heartbeat = heartbeatSignal(dir);
  if (heartbeat === 'alive') return { live: 'team_alive_heartbeat' };
  if (heartbeat === 'dead') return { live: null }; // panes that heartbeated and died: provably dead
  if (configState === 'read') return { live: 'team_state_active' }; // starting, active, or legacy-active (missing lifecycle) without heartbeat files: a pane that has not heartbeated yet is not provably dead
  return configState === 'unreadable' ? { unavailable: true } : { live: 'team_state_active' }; // a broken config is undecided, a manifest-only state can still be starting
}
// The signal of the recorded name is not the whole picture: a late team can hold a suffixed name of this task (the
// recorded name is corrected only later). A suffixed state that is found is judged like the recorded one (lifecycle
// and heartbeats, stateSignal): a live one is the signal of the task, one that cannot be decided leaves the task
// undecided. A failed listing of the names leaves it undecided as well. No live signal over an undecided listing or
// state is unavailable, never "no signal" (the sweep keeps the task, team_state_unavailable).
async function teamLiveSignal(z) {
  const signal = await recordedTeamSignal(z);
  if (!z.team || signal.unavailable || signal.live) return signal;
  let own;
  try { own = ownedState(join(await teamRootOf(z), z.team), taskSubject(z.id)); } catch { return { unavailable: true }; }
  const other = await suffixedTeamState(z, own);
  if (!other) return signal;
  if (other.unknown) return { unavailable: true };
  let undecided = false;
  for (const name of other.names) {
    const s = stateSignal(join(other.root, name));
    if (s.live) return s;
    if (s.unavailable) undecided = true;
  }
  return undecided ? { unavailable: true } : signal;
}
// A team state of this task is on disk: the recorded name unless its state carries another task's text, or a state
// under a suffixed name of this task. Three results: true (a state is there), false (provably none: no entry matches,
// or the state root is missing outright - no state can live under a missing root), null (unknown: the root cannot be
// resolved, or listing it fails with something other than its absence - permissions, I/O, a file in its place). An
// unknown never holds a stamp and never ends a fast path; the task stays judged by the live signal instead.
async function taskTeamStatePresent(z, id) {
  const states = await listTeamStates(z);
  if (states.unknown) return null;
  const subject = taskSubject(id);
  const re = taskTeamPattern(id);
  return states.entries.some((w) => (w === z.team ? ownedState(join(states.root, w), subject) !== false : re.test(w)));
}
// The `cleaned` stamp is a fact about the team state, not a verdict of its own: it holds only while the absence of a
// team state of the task is proven. A stamp written while the team was still starting (the shutdown of a reject ended
// 0 because no state existed yet) does not hold once the team appears, so a sweep or a reject sees a running team the
// stamp would hide. A lookup that cannot decide (permissions, I/O, a file in the place of the state root) is unknown
// and never holds the stamp either: sweep reports the task as kept with reason team_state_unavailable instead of
// skipping it silently as already_cleaned. The stamp is judged in three results (cleanedStampState): 'holds' (absence
// proven), 'void' (a state is there), 'unknown' (the lookup cannot decide); the caller keeps the unknown apart from 'void'.
async function cleanedStampState(z, id) {
  if (!z.cleaned) return 'none';
  const present = await taskTeamStatePresent(z, id);
  return present === false ? 'holds' : present === null ? 'unknown' : 'void';
}
// Candidate of the automatic cleanup: a finished task (verdict, kill or rejection) that waits for no leader decision,
// carries no cleanup stamp and shows no live signal. sweep adds the age threshold. Returns { candidate: true } or
// { candidate: false, reason }.
async function cleanupCandidate(z, id, e, { ageMs = null } = {}) {
  if (!z || !z.team) return { candidate: false, reason: 'no_team' };
  const stamp = await cleanedStampState(z, id);
  if (stamp === 'holds') return { candidate: false, reason: 'already_cleaned' };
  if (!(z.verdict || z.killed || z.rejected)) return { candidate: false, reason: 'not_terminal' };
  if (waitsForLeader(z)) return { candidate: false, reason: 'waiting_for_leader' };
  if (launcherAlive(z)) return { candidate: false, reason: 'launcher_alive' };
  const team = await teamLiveSignal(z);
  if (team.live) return { candidate: false, reason: team.live };
  if (team.unavailable || stamp === 'unknown') return { candidate: false, reason: 'team_state_unavailable' }; // an unknown stamp lookup is no proof of absence: kept, never a candidate
  if (ageMs !== null) {
    const end = endTimeMs(z, id);
    if (!Number.isFinite(end)) return { candidate: false, reason: 'no_end_time' };
    if (nowMs(e) - end < ageMs) return { candidate: false, reason: 'below_age' };
  }
  // The removal would be refused by name (removeTeam asks the same question): the dry run and --tak decide alike, so
  // a task that would be refused is kept here, never planned for removal.
  const wrong = await wrongTeamTarget(z);
  if (wrong) return { candidate: false, reason: 'wrong_team_target', detail: wrong };
  return { candidate: true };
}
// True only when the team state directory is provably absent (ENOENT): a real removal deletes the state root, and a
// team without state has nothing to remove. False when the state is there, or when nothing is provable: the state
// root cannot be resolved or read (permissions, I/O), or a file stands in its place - an unknown never stamps a
// record (an unreadable root is not a removal). The state decides, not the exit code: `omc team shutdown` ends with 0
// also for a team without state ("No team state found") and for a persisted legacy config without a valid instance id
// ("has no valid instance ID; no shutdown needed"), where the state and the worktrees remain (src/cli/commands/team.ts).
async function teamStateGone(z) {
  let root;
  try { root = await teamRootOf(z); } catch { return false; }
  try { statSync(join(root, z.team)); return false; } catch (err) { if (!(err && err.code === 'ENOENT')) return false; }
  // The recorded name is gone, but that proves the removal only while the names under the state root can be listed and
  // none of them is a suffixed state of this task: a late team may hold such a name, and a failed listing cannot rule it
  // out (an unknown is never a removal).
  const states = await listTeamStates(z);
  if (states.unknown) return false;
  return taskStateNames(z, states).length === 0;
}
// Removal of one team. A shutdown whose team state is gone afterwards stamps the task file `cleaned`; anything else
// (preserved worktrees, unconfirmed panes, a failed cleanup, a zero exit with the state still there) leaves the record
// untouched and is reported: the reason is visible, nothing is guessed. A recorded name that would hit the wrong team
// (its state carries a different task text, or the predicted name is undecided while this task's state has another
// name, see wrongTeamTarget) is never shut down; reported as `skipped` (the sweep lists the record as failed, the
// launcher's self-removal as a removal that did not remove).
async function removeTeam(z, e) {
  const wrong = await wrongTeamTarget(z);
  if (wrong) return { outcome: 'skipped', detail: `${wrong}; nothing removed` };
  const r = callOmc(e, ['team', 'shutdown', z.team, '--force'], { cwd: z.cwd || process.cwd() });
  if (r.error) return { outcome: 'failed', detail: `omc could not be started (${r.error.code || r.error.message})` };
  if ((r.status ?? 1) !== 0) {
    const last = `${r.stderr || ''}`.trim().split('\n').at(-1) || '';
    if (/^Team shutdown preserved/.test(last)) return { outcome: 'preserved', detail: mask(last) };
    return { outcome: 'failed', detail: mask(last || `omc team shutdown ended with exit code ${r.status}`) };
  }
  // A zero exit is a removal only when the team state is gone afterwards (see teamStateGone): a `cleaned` stamp on a
  // team that still exists would make every future sweep skip it for good.
  if (!(await teamStateGone(z))) {
    const last = `${r.stdout || ''}`.trim().split('\n').at(-1) || '';
    return { outcome: 'failed', detail: mask(last || `omc team shutdown ended with exit code 0 but the state of ${z.team} is still there`) };
  }
  try { changeTask(z.id, e, (d) => ({ ...d, cleaned: d.cleaned || new Date().toISOString() })); }
  catch (err) { console.error(`provider-task: writing the cleaned stamp failed (${err.message}); the team is removed, the next sweep stamps the record`); }
  return { outcome: 'removed' };
}
// Task files of the state directory, sorted by id. A missing directory is an empty task set; another error of
// the scan (permissions, I/O, a file in the place of the directory) is thrown: a sweep that treated an
// unscannable directory as an empty task set would report a successful cleanup without having looked at any
// record. Callers decide: the sweep reports a failed run, the opportunistic sweep only logs.
const taskIds = () => {
  let entries;
  try { entries = readdirSync(tasksDir()); } catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
  return entries.filter((name) => /^([0-9a-f]{8})\.json$/.test(name)).sort().map((name) => name.slice(0, 8));
};
// The opportunistic sweep at the end of status/result/list: candidates need a leader event (a rejection, or a worker
// branch fully merged into the leader HEAD, or no worker branch left), everything else would remove work a reviewer may
// still want. stderr only; a failure of the whole sweep is reported and never fails the command. A failure of one record
// (its task file lock held over the limit, for example) is reported for that record and the scan goes on, as in sweep:
// one stuck record must not keep every later task out of every opportunistic cleanup.
async function opportunisticSweep(e) {
  let ids;
  try { ids = taskIds(); } catch (err) { console.error(`provider-task: auto cleanup skipped (${err && err.message})`); return; }
  for (const id of ids) {
    try {
      const z = readTask(id, e);
      if (!z) continue;
      const c = await cleanupCandidate(z, id, e);
      if (!c.candidate) {
        if (z.team && c.reason !== 'already_cleaned' && (z.verdict || z.killed || z.rejected)) console.error(`provider-task: auto cleanup of ${id}: kept (${c.reason})`);
        continue;
      }
      // Leader event: an explicit rejection, or the worker work merged (every worker branch tip an ancestor of HEAD, or
      // no worker branch left). An unreadable repository keeps the task (nothing is decided).
      let leaderEvent = Boolean(z.rejected);
      if (!leaderEvent) {
        const cwd = z.cwd || process.cwd();
        const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
        if (top.status !== 0 || !top.stdout) { console.error(`provider-task: auto cleanup of ${id}: kept (repo_unavailable)`); continue; }
        const repoRoot = top.stdout.trim();
        const branches = spawnSync('git', ['branch', '--list', `omc-team/${z.team}/*`, '--format=%(refname:short)'], { cwd: repoRoot, encoding: 'utf8' });
        if (branches.status !== 0) { console.error(`provider-task: auto cleanup of ${id}: kept (repo_unavailable)`); continue; }
        const names = (branches.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
        let merged = true;
        for (const name of names) {
          const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', name, 'HEAD'], { cwd: repoRoot });
          if (ancestor.status !== 0) { merged = false; break; }
        }
        if (!merged) { console.error(`provider-task: auto cleanup of ${id}: kept (not_merged)`); continue; }
        leaderEvent = true;
      }
      if (!leaderEvent) continue;
      const r = await removeTeam(z, e);
      if (r.outcome === 'removed') console.error(`provider-task: auto cleanup of ${id}: removed ${z.team}`);
      else console.error(`provider-task: auto cleanup of ${id}: kept (${r.outcome === 'preserved' ? 'shutdown_preserved' : r.outcome === 'skipped' ? 'wrong_team_target' : 'shutdown_failed'})${r.detail ? `: ${r.detail}` : ''}`);
    } catch (err) { console.error(`provider-task: auto cleanup of ${id}: failed (${mask(String((err && err.message) || err))})`); }
  }
}
// The opportunistic sweep fired at the end of status/result/list as a detached `_sweep` child: the control flow, the
// stdout and the exit code of the command stay exactly as without the sweep (the callers of printSavedVerdict rely on
// its synchronous exit) and the sweep never fails the command. Diagnostics go to <tasksDir>/sweep.log, not to the
// inherited stderr: a caller that captures stderr (spawnSync, execFile) would otherwise not see EOF until the whole
// sweep ended (it scans every task and may run omc team shutdown). A sweep of a parallel command is harmless: the
// shutdown is idempotent and the cleaned stamp is written once.
function fireOpportunisticSweep(e) {
  try {
    mkdirSync(tasksDir(), { recursive: true });
    const sweepErr = openSync(join(tasksDir(), 'sweep.log'), 'a');
    const child = spawn(process.execPath, [self, '_sweep'], { detached: true, stdio: ['ignore', 'ignore', sweepErr], env: { ...e } });
    child.unref();
    closeSync(sweepErr);
  } catch { /* no sweep: the command stays untouched */ }
}
function sweepInternal() {
  opportunisticSweep(env).catch(() => { }).finally(() => process.exit(EXIT.OK));
}

// ===== reject =====
// reject <id>: the leader's rejection. `rejected` (ISO) is written to the task file BEFORE the shutdown call, so a
// parallel result/status sees the decision; then `omc team shutdown <team> --force` removes the team like kill, with
// the same preservation rules. Idempotent: a task that is already rejected with no team state of the task on disk
// prints its row and ends with 0; a rejected task whose team state exists (the team outlived the stamp of the start
// window, or the shutdown of the first rejection was preserved) takes the shutdown below and the row reports its
// outcome; a task that is already cleaned (the automatic sweep removed it after a verdict) records the decision and
// prints its row without a shutdown call - the row reports the timestamp the record really carries, never a fresh one
// that no record holds. A recorded name that would hit the wrong team (its state carries a different task text, or the
// predicted name is undecided while this task's state has another name, see wrongTeamTarget) records the decision
// but shuts nothing down: the row reports shutdown.outcome skipped (exit 1), and the launcher corrects the record to
// this task's actual name as soon as that state exists (a launcher that is still running removes it as cancelled).
// Exit codes: 0 removed (or nothing to do), 5 the shutdown kept the team (preserved), 1 a failed run,
// 2 usage; the exit code is that of omc when it ends with another code (127 when it cannot be started).
// a failure of the task file lock (held longer than its limit) is reported by the caller of the command
// (`reject failed: ...` on stderr, exit 1) instead of ending as an unhandled rejection without a result.
async function rejectCommand(rest) {
  const id = rest[0];
  if (!id) fail(EXIT.CONFIG, 'Usage: provider-task reject <id>');
  const z = readTask(id, env);
  if (!z || !z.team) fail(EXIT.CONFIG, `reject: no task file ${id} or no team field`);
  const out = { id, team: z.team, rejected: z.rejected || null, cleaned: Boolean(z.cleaned) };
  // Every fast path over a saved stamp first asks the current team state: the stamp and the completeness of the
  // rejection hold only while the absence of a team state of the task is proven. A stamp that the reject of a starting
  // task wrote does not hold once the team appears (a launcher that died before it answered the cancellation included),
  // and a rejection whose shutdown was preserved left the team behind. A lookup that cannot decide (permissions, I/O,
  // a file in the place of the state root) is unknown: the fast path does not run either - the stamp does not hold in
  // the row, and the row below answers honestly (skipped when the recorded name cannot be vouched for, else the outcome of the shutdown: 0 removed, 5 preserved, 1 failed).
  const stateGone = (await taskTeamStatePresent(z, id)) === false; // proven absence only; an unknown never ends the fast path
  if (!stateGone && z.cleaned) out.cleaned = false; // a stamp over a state that exists: the shutdown below runs
  if (z.rejected && stateGone) { console.log(JSON.stringify(out)); process.exit(EXIT.OK); } // the rejection is persisted and no team state of the task exists: nothing left to do
  const stamp = new Date().toISOString();
  if (out.cleaned) {
    // A record that an automatic cleanup already finished (verdict saved, team state gone): nothing left to shut
    // down, but the decision itself goes into the task file before the row.
    changeTask(id, env, (d) => ({ ...d, rejected: stamp }));
    out.rejected = stamp;
    console.log(JSON.stringify(out));
    process.exit(EXIT.OK);
  }
  const wrong = await wrongTeamTarget(z);
  if (wrong) {
    // The recorded name would hit the wrong team: the decision is recorded, nothing is shut down by that name.
    changeTask(id, env, (d) => ({ ...d, rejected: stamp }));
    out.rejected = stamp;
    out.shutdown = { outcome: 'skipped', detail: `${wrong}; nothing shut down by that name` };
    console.log(JSON.stringify(out));
    process.exit(EXIT.FAILURE);
  }
  out.rejected = stamp;
  changeTask(id, env, (d) => ({ ...d, rejected: stamp }));
  const r = callOmc(env, ['team', 'shutdown', z.team, '--force'], { cwd: z.cwd || process.cwd() });
  if (r.error) { out.shutdown = { outcome: 'failed', detail: `omc could not be started (${r.error.code || r.error.message})` }; console.log(JSON.stringify(out)); process.exit(EXIT.NO_BINARY); }
  const code = r.status ?? EXIT.FAILURE;
  // A zero exit stamps `cleaned` only when the team state is gone afterwards (see teamStateGone): omc ends with 0
  // also for a legacy config without a valid instance id ("no shutdown needed"), where the state and the worktrees remain.
  if (code === 0 && (await teamStateGone(z))) {
    out.cleaned = true;
    try { changeTask(id, env, (d) => ({ ...d, cleaned: d.cleaned || new Date().toISOString() })); } catch { /* the lock is busy: the team is removed, the next sweep stamps the record */ }
    console.log(JSON.stringify(out));
    process.exit(EXIT.OK);
  }
  if (code === 0) {
    const lastOut = `${r.stdout || ''}`.trim().split('\n').at(-1) || '';
    out.shutdown = { outcome: 'failed', detail: mask(lastOut || `omc team shutdown ended with exit code 0 but the state of ${z.team} is still there`) };
    console.log(JSON.stringify(out));
    process.exit(EXIT.FAILURE);
  }
  const last = `${r.stderr || ''}`.trim().split('\n').at(-1) || '';
  if (/^Team shutdown preserved/.test(last)) { out.shutdown = { outcome: 'preserved', detail: mask(last) }; console.log(JSON.stringify(out)); process.exit(5); }
  out.shutdown = { outcome: 'failed', detail: mask(last || `omc team shutdown ended with exit code ${code}`) };
  console.log(JSON.stringify(out));
  process.exit(code === EXIT.NO_BINARY ? code : EXIT.FAILURE);
}

// ===== sweep =====
// sweep [--tak] [--age-h H]: dead tasks (a finished record without a live signal) older than H hours (default 24) are
// removed the same way as reject. Without --tak a dry run: one JSON line with the plan (candidates with their age and
// verdict, kept tasks with the reason), no call of omc, no write; exit 0, or 5 when a task is kept for a reason that
// may need the leader (waiting_for_leader, a live signal, team_state_unavailable). With --tak every candidate is
// removed like reject; exit 0 when all went, 5 when something was preserved, 1 when something failed (also a record
// that cannot be read: it lands in `failed`, the remaining tasks are still processed, and so does a task directory
// that cannot be enumerated - a missing directory stays an empty task set).
function sweepCommand(rest) {
  let tak = false;
  let ageH = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--tak') { tak = true; continue; }
    if (a === '--age-h') {
      const v = rest[++i];
      const n = v === undefined ? NaN : Number(v);
      if (!Number.isFinite(n) || n <= 0) fail(EXIT.CONFIG, 'sweep: --age-h needs a positive number');
      ageH = n;
      continue;
    }
    if (a.startsWith('--')) fail(EXIT.CONFIG, `sweep: unknown flag ${a} (expected --tak and --age-h)`);
    fail(EXIT.CONFIG, 'sweep: no positional arguments (flags only)');
  }
  const ageMs = (ageH === null ? SWEEP_AGE_DEFAULT_H : ageH) * SWEEP_AGE_MS;
  const verdictOf = (z) => (z.verdict && z.verdict.status) || (z.killed ? 'killed' : null) || null;
  const run = async () => {
    const plan = [];
    const removed = [];
    const preserved = [];
    const failed = [];
    let keptAttention = false;
    let ids = [];
    try { ids = taskIds(); }
    catch (err) {
      // The task set itself cannot be scanned (permissions, I/O): a failed run, not an empty one - a cleanup
      // reported as successful without any record examined would mislead the caller. The JSON result is still
      // printed (exit 1 through the failed count below).
      const detail = mask(String((err && err.message) || err));
      failed.push({ id: null, team: null, verdict: null, end: null, action: 'failed', detail });
      console.error(`provider-task: sweep failed: ${detail}`);
    }
    for (const id of ids) {
      // One unreadable or undecidable record must not kill the sweep: a failure anywhere in the per-record flow (the
      // read under the task file lock held over its limit, for example) lands in `failed`, the remaining tasks are
      // still processed, and the JSON result is still printed (exit 1 through the failed count below).
      try {
        const z = readTask(id, env);
        if (!z) continue;
        const row = { id, team: z.team ?? null, verdict: verdictOf(z), end: (() => { const t = endTimeMs(z, id); return Number.isFinite(t) ? new Date(t).toISOString() : null; })() };
        const c = await cleanupCandidate(z, id, env, { ageMs });
        if (!c.candidate) {
          const interesting = Boolean(z.team && c.reason !== 'already_cleaned' && (z.verdict || z.killed || z.rejected));
          if (interesting && (c.reason === 'waiting_for_leader' || c.reason === 'launcher_alive' || c.reason === 'team_alive_heartbeat' || c.reason === 'team_state_active' || c.reason === 'team_state_unavailable' || c.reason === 'wrong_team_target')) keptAttention = true;
          if (interesting) plan.push({ ...row, action: 'kept', reason: c.reason, ...(c.detail ? { detail: c.detail } : {}) });
          continue;
        }
        if (!tak) { plan.push({ ...row, action: 'would_remove', age_h: Number(((nowMs(env) - endTimeMs(z, id)) / SWEEP_AGE_MS).toFixed(1)) }); continue; }
        const r = await removeTeam(z, env);
        if (r.outcome === 'removed') { removed.push({ ...row, action: 'removed' }); console.error(`provider-task: sweep of ${id}: removed ${z.team}`); }
        else if (r.outcome === 'preserved') { preserved.push({ ...row, action: 'preserved', detail: r.detail }); console.error(`provider-task: sweep of ${id}: kept (shutdown_preserved)${r.detail ? `: ${r.detail}` : ''}`); }
        else { failed.push({ ...row, action: 'failed', detail: r.detail }); console.error(`provider-task: sweep of ${id}: failed${r.detail ? `: ${r.detail}` : ''}`); }
      } catch (err) {
        const detail = mask(String((err && err.message) || err));
        failed.push({ id, team: null, verdict: null, end: null, action: 'failed', detail });
        console.error(`provider-task: sweep of ${id}: failed: ${detail}`);
      }
    }
    console.log(JSON.stringify({ dry: !tak, age_h: ageH === null ? SWEEP_AGE_DEFAULT_H : ageH, plan, removed, preserved, failed }));
    if (failed.length > 0) process.exit(EXIT.FAILURE);
    if (preserved.length > 0 || keptAttention) process.exit(5); // kept tasks need the leader's attention (also with --tak, as in the dry run)
    process.exit(EXIT.OK);
  };
  // The promise is caught as well: nothing above is expected to reject any more (every per-record step is guarded), and
  // a rejection must not end as an unhandled one (on the supported Node 20+ runtimes that would end the sweep without
  // the JSON result and without a report).
  run().catch((err) => { console.error(`provider-task: sweep failed: ${mask(String((err && err.message) || err))}`); process.exit(EXIT.FAILURE); });
}

const USAGE = `Usage: provider-task <subcommand>
  doctor   - smoke test of the provider executor (claude -p with the settings of a provider worker)
  start [--cwd <dir>] [--brief <file>] [--max-tool-calls N] [--model <name>] [--] <task text> - starts a task (a team of one worker); prints the id at once
  status <id>    - status of the task as JSON
  result <id>    - evaluation of the result as JSON (lib/task-result.cjs, or the injected module)
  kill <id>      - ends the team of the task (omc team shutdown --force; killed is written first)
  reject <id>    - the leader's rejection (rejected is written first, then the same shutdown; exit 0/5/1/2)
  sweep [--tak] [--age-h H] - remove dead tasks (a finished record, no live signal) older than H hours (default 24) the same way;
                  a task that waits for the leader (verdict blocked or worker_dead) is kept (waiting_for_leader); without --tak a dry run
  list [--refresh] - tasks from the state files (statuses from the files; --refresh asks omc)`;
// A corrupt task file ends the command that needed it as a failed run (exit 1) that names the task; the file stays.
const taskFileFailure = (err) => { if (err instanceof TaskFileError) fail(EXIT.FAILURE, err.message); throw err; };
switch (argv[0]) {
  case 'doctor': doctor().catch((err) => fail(EXIT.FAILURE, `doctor failed: ${(err && err.message) || err}`)); break;
  case 'start': startCommand(argv.slice(1)); break;
  case '_start': startInternal(argv[1]).catch(taskFileFailure); break;
  case '_sweep': sweepInternal(); break;
  case 'status': try { statusCommand(argv.slice(1)); } catch (err) { taskFileFailure(err); } break;
  case 'result': try { resultCommand(argv.slice(1)); } catch (err) { taskFileFailure(err); } break;
  // killCommand and rejectCommand are async: a throw inside them (the task file lock held over its limit) would
  // end as an unhandled rejection (on the supported Node 20+ runtimes that exits without a result); reported like
  // the sweep backstop.
  case 'kill': killCommand(argv.slice(1)).catch((err) => fail(EXIT.FAILURE, `kill failed: ${(err && err.message) || err}`)); break;
  case 'reject': rejectCommand(argv.slice(1)).catch((err) => fail(EXIT.FAILURE, `reject failed: ${(err && err.message) || err}`)); break;
  case 'sweep': sweepCommand(argv.slice(1)); break;
  case 'list': listCommand(argv.slice(1)); break;
  default: fail(EXIT.CONFIG, USAGE);
}
