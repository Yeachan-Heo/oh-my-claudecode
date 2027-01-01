/**
 * Session recovery records (OMC_RECOVER=1). The hooks write them; `omc recover` (src/features/session-recovery) reads them
 * to find the sessions a restart interrupted and to resume them. Both sides share the paths below, so keep them here.
 *
 * - <globalRoot>/recover/projects.jsonl: one row per project state root, {projectRoot, omcRoot, ts}, without duplicates.
 * - <omcRoot>/state/sessions/<sid>/recover.json: where the session ran and how it was started.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { homedir, hostname, uptime } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { maskSecrets } from './jev-mask.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';

/** The saved question is kept in this many bytes; the context block that shows it on resume is capped below. */
export const PENDING_ASK_MAX_BYTES = 4000;
export const PENDING_QUESTION_MAX_BYTES = 1500;

export function recoverEnabled(env = process.env) {
  return env.OMC_RECOVER === '1';
}

/** The machine-wide state root: OMC_STATE_DIR when set, else ~/.omc. Per-project roots sit under it or in the repository. */
export function globalStateRoot(env = process.env) {
  return env.OMC_STATE_DIR ? resolve(env.OMC_STATE_DIR) : join(homedir(), '.omc');
}

/** Seconds since the epoch at which the machine booted. A change between two readings means a restart. */
export function bootTimeNow() {
  return Math.round(Date.now() / 1000 - uptime());
}

export function isSafeSessionId(sid) {
  return typeof sid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sid);
}

export function sessionDir(omcRoot, sid) {
  return join(omcRoot, 'state', 'sessions', sid);
}

export function recoverRecordPath(omcRoot, sid) {
  return join(sessionDir(omcRoot, sid), 'recover.json');
}

export function pendingAskPath(omcRoot, sid) {
  return join(sessionDir(omcRoot, sid), 'pending-ask.json');
}

export function recoverIndexPath(globalRoot = globalStateRoot()) {
  return join(globalRoot, 'recover', 'projects.jsonl');
}

export function resumeLogPath(globalRoot = globalStateRoot()) {
  return join(globalRoot, 'recover', 'resumes.jsonl');
}

/** Rows of a JSONL file; a missing file and unparsable lines give no rows. */
export function readJsonLinesFile(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function appendJsonLine(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8');
}

/** Adds the project to the index unless the same project and state root are already there. */
export function recordProject(globalRoot, { projectRoot, omcRoot, ts }) {
  const path = recoverIndexPath(globalRoot);
  const known = readJsonLinesFile(path).some((row) => row.projectRoot === projectRoot && row.omcRoot === omcRoot);
  if (known) return;
  appendJsonLine(path, { projectRoot, omcRoot, ts });
}

export function readRecoverRecord(omcRoot, sid) {
  if (!isSafeSessionId(sid)) return null;
  try {
    const parsed = JSON.parse(readFileSync(recoverRecordPath(omcRoot, sid), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** How many ancestors of the hook are searched for the claude host process. */
const HOST_SEARCH_DEPTH = 8;

/** A start time that differs by at most this many seconds is the same process: `ps` rounds, and a clock step moves it. */
const HOST_START_TOLERANCE_SECONDS = 5;

/**
 * The most the detached Windows host reader may wait for PowerShell. No hook waits for it: the SessionStart hook writes the record
 * as unreadable and returns. A read that times out leaves the record unreadable.
 */
const WINDOWS_HOST_READER_TIMEOUT_MS = 8000;

/** The most output the process table may take. execFileSync's default is 1 MB, which a busy machine's command lines exceed. */
const WINDOWS_PROCESS_TABLE_MAX_BYTES = 32 * 1024 * 1024;

/** A boot time that differs by more than this many seconds from the recorded one means the machine restarted. */
export const BOOT_CHANGE_TOLERANCE_SECONDS = 120;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The environment of the `ps` call: a fixed locale and the UTC zone, so the start time reads the same whatever the
 * hook or the CLI was started with.
 */
export function psEnvironment(env = process.env) {
  return { ...env, LANG: 'C', LC_ALL: 'C', TZ: 'UTC' };
}

/**
 * The process with this pid: parent pid, start time (UTC, as `ps` prints it under psEnvironment; from Win32_Process on Windows), and command line. Null
 * when no such process exists. Throws when the process table cannot be read, so the caller can tell "gone" from "unknown".
 */
export function processInfo(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error && error.code === 'ESRCH') return null;
    // EPERM: the process belongs to another user. Its command line is still in the process table, so ps reads it.
    if (!error || error.code !== 'EPERM') throw error;
  }
  if (process.platform === 'win32') return windowsProcessInfo(pid);
  // -ww: the whole command line, whatever COLUMNS says (ps cuts it to COLUMNS when its output is not a terminal).
  const out = execFileSync('ps', ['-ww', '-o', 'ppid=,lstart=,args=', '-p', String(pid)], {
    encoding: 'utf8',
    env: psEnvironment(),
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
  });
  const match = out.trim().match(/^(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]+\s+\d{4})\s+(.*)$/);
  if (!match) throw new Error(`unexpected ps output for pid ${pid}`);
  return { ppid: Number(match[1]), start: match[2].replace(/\s+/g, ' '), args: match[3] };
}

/** The full path of Windows PowerShell. A bare `powershell` is searched in the working directory first, and the hook runs in the project. */
function windowsPowerShell() {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * The process `pid` and its ancestors (up to `depth`), read from Win32_Process in ONE PowerShell call: parent pid, start time (UTC,
 * in the form `ps` prints, so a record reads the same on every platform) and command line. A pid that is not in the table has no
 * entry. Throws when PowerShell cannot answer, so the caller can tell "gone" from "unknown".
 */
function windowsChain(pid, depth, timeout) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`no Windows process ${pid}`);
  // UTF-8 output, so a command line with non-ASCII text reads back intact (the console code page is OEM otherwise).
  const script = [
    'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
    `$rows = @(); $id = ${pid}`,
    `for ($i = 0; $i -lt ${depth} -and $id -gt 1; $i++) { $p = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $id) -ErrorAction Stop; if ($null -eq $p) { break }; $start = ''; if ($null -ne $p.CreationDate) { $start = $p.CreationDate.ToUniversalTime().ToString('ddd MMM d HH:mm:ss yyyy', [System.Globalization.CultureInfo]::InvariantCulture) }; $rows += [pscustomobject]@{ pid = [uint32]$id; ppid = [uint32]$p.ParentProcessId; start = $start; args = [string]$p.CommandLine }; $id = [uint32]$p.ParentProcessId }`,
    'ConvertTo-Json -InputObject @($rows) -Compress',
  ].join('; ');
  const out = execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
    windowsHide: true,
  });
  return parseWin32Rows(out, `pid ${pid}`);
}

/** The pid table of the JSON rows a Win32_Process script prints. Throws on a row without the expected fields. */
function parseWin32Rows(out, label) {
  const table = new Map();
  for (const row of [].concat(JSON.parse(out.trim() || '[]'))) {
    if (!Number.isInteger(row?.pid) || !Number.isInteger(row.ppid) || typeof row.start !== 'string' || typeof row.args !== 'string') {
      throw new Error(`unexpected Win32_Process row for ${label}`);
    }
    table.set(row.pid, { ppid: row.ppid, start: row.start, args: row.args });
  }
  return table;
}

/**
 * Every process of the table, from Win32_Process in ONE PowerShell call. Only the detached host reader calls it, never a hook.
 * Throws when PowerShell cannot answer or the table has no row for the reader's own process: such a table cannot be trusted.
 */
function windowsProcessTable(timeout) {
  const script = [
    'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
    `$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { $start = ''; if ($null -ne $_.CreationDate) { $start = $_.CreationDate.ToUniversalTime().ToString('ddd MMM d HH:mm:ss yyyy', [System.Globalization.CultureInfo]::InvariantCulture) }; [pscustomobject]@{ pid = [uint32]$_.ProcessId; ppid = [uint32]$_.ParentProcessId; start = $start; args = [string]$_.CommandLine } })`,
    'ConvertTo-Json -InputObject @($rows) -Compress',
  ].join('; ');
  const out = execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
    maxBuffer: WINDOWS_PROCESS_TABLE_MAX_BYTES,
    windowsHide: true,
  });
  const table = parseWin32Rows(out, 'the process table');
  if (!table.has(process.pid)) throw new Error('process table has no row for this process');
  return table;
}

/** processInfo on Windows: the same answer as the `ps` path, one Win32_Process row. Null when the table has no such process; throws when PowerShell cannot answer. */
export function windowsProcessInfo(pid, timeout = 8000) {
  return windowsChain(pid, 1, timeout).get(pid) ?? null;
}

/**
 * The processInfo-style lookup of the ancestor chain from `startPid`, as hostProcess searches it. On Windows the whole chain is read in ONE
 * PowerShell call bounded by `timeout`, where a lookup per link would start PowerShell once per link. Throws when PowerShell cannot answer.
 */
export function windowsChainLookup(startPid, timeout = 8000) {
  const table = windowsChain(startPid, HOST_SEARCH_DEPTH, timeout);
  return (pid) => table.get(pid) ?? null;
}

/** Epoch seconds of a start time as processInfo prints it (`Tue Dec 22 09:00:00 2026`, UTC). Null for any other text. */
function startEpochSeconds(text) {
  const match = String(text).match(/^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/);
  const month = match ? MONTHS.indexOf(match[1]) : -1;
  if (month < 0) return null;
  return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) / 1000;
}

/**
 * A command line of the claude host: `claude` itself; node or bun running claude-code's cli.js; the app's binary under
 * ~/.claude/remote/ccd-cli/<version>; the native install under ~/.local/share/claude/versions/<version>. Shells, MCP
 * servers and the remote server (~/.claude/remote/srv/<hash>/server) never match. Windows spellings (claude.exe, quoted
 * paths, backslashes) match the same way.
 */
const CLAUDE_VERSIONED_BINARY = /(^|\/)(\.claude\/remote\/ccd-cli|\.local\/share\/claude\/versions)\/\d+\.\d+\.\d+(-[0-9a-f]+)?$/;

/** claude-code's entry script in the command line tail; a quoted Windows path may hold spaces, so the match is on the whole tail. */
const CLAUDE_CLI_SCRIPT = /(^|["\s])([^"]*\/)?claude-code\/cli\.js(?=["\s]|$)/;

export function isClaudeHost(args) {
  // Backslashes become slashes, so a Windows path reads like a POSIX one. The program is the first token, or the quoted text.
  const text = String(args).trim().replace(/\\/g, '/');
  const quoted = /^"([^"]*)"/.exec(text);
  const program = quoted ? quoted[1] : text.split(/\s/, 1)[0];
  const tail = text.slice(quoted ? quoted[0].length : program.length);
  if (CLAUDE_VERSIONED_BINARY.test(program)) return true;
  const name = program.split('/').pop();
  if (name === 'claude' || name === 'claude.exe') return true;
  return (name === 'node' || name === 'node.exe' || name === 'bun' || name === 'bun.exe') && CLAUDE_CLI_SCRIPT.test(tail);
}

/** A link of the process chain is missing: the process is gone, its pid now belongs to another process, or the start pid is no process. */
class HostChainBroken extends Error {}

/**
 * The claude host of the hook: the first ancestor of `startPid` whose command isClaudeHost names. Null when the chain reaches its root,
 * or the search depth, without one. Throws HostChainBroken when a link is missing: the host may exist and cannot be seen, so null would
 * claim a complete search that did not happen.
 */
export function hostProcess(startPid = process.ppid, lookup = processInfo) {
  let pid = startPid;
  let child = null;
  for (let depth = 0; depth < HOST_SEARCH_DEPTH; depth += 1) {
    if (pid <= 1) {
      if (child === null) throw new HostChainBroken(`no process chain from pid ${startPid}`);
      return null;
    }
    const info = lookup(pid);
    if (!info) throw new HostChainBroken(`pid ${pid} is not in the process table`);
    if (child && !parentLinkHolds(child, info)) throw new HostChainBroken(`pid ${pid} does not hold the link to its child`);
    if (isClaudeHost(info.args)) return { pid, start: info.start };
    child = info;
    pid = info.ppid;
  }
  return null;
}

/**
 * Windows does not reparent an orphan to init, so its ppid can name a process that started after it. The link to the parent
 * holds there only when both start times read and the child is not older than the parent. Elsewhere it always holds.
 */
function parentLinkHolds(child, parent) {
  if (process.platform !== 'win32') return true;
  const childStart = startEpochSeconds(child.start);
  const parentStart = startEpochSeconds(parent.start);
  return childStart !== null && parentStart !== null && parentStart <= childStart;
}

/**
 * The claude host of the hook, searched with `lookup` (processInfo unless a test injects one). `unreadable` is set on Windows when the
 * process table could not be read: such a session is shown as unknown, not as one without a host. A Windows hook does not come here
 * without a lookup (see recordSessionForRecovery), so no hook reads the Windows table on its own.
 */
function readHost(lookup) {
  try {
    return { host: hostProcess(process.ppid, lookup ?? processInfo), unreadable: false };
  } catch {
    return { host: null, unreadable: process.platform === 'win32' };
  }
}

/** The turn of a session: `started` from its UserPromptSubmit, `ended` from its Stop. A started turn with a gone host was interrupted. */
export function turnStatePath(omcRoot, sid) {
  return join(sessionDir(omcRoot, sid), 'turn.json');
}

/** The state of the session's turn: 'started', 'ended', or null when none is recorded. */
export function readTurnState(omcRoot, sid) {
  if (!isSafeSessionId(sid)) return null;
  try {
    const parsed = JSON.parse(readFileSync(turnStatePath(omcRoot, sid), 'utf8'));
    return typeof parsed?.state === 'string' ? parsed.state : null;
  } catch {
    return null;
  }
}

/** Writes the turn state through a temporary file and a rename, so a reader never sees a partial file. Never throws: a failed write leaves the hook as it was. */
function writeTurnState(omcRoot, sid, state) {
  if (!recoverEnabled() || !isSafeSessionId(sid)) return;
  try {
    mkdirSync(sessionDir(omcRoot, sid), { recursive: true });
    const path = turnStatePath(omcRoot, sid);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ state, ts: new Date().toISOString() })}\n`, 'utf8');
    renameSync(tmp, path);
  } catch {
    // Advisory: a turn record never blocks a prompt or a stop.
  }
}

/** The Stop hook writes the turn end only when it runs. With it switched off (DISABLE_OMC, OMC_SKIP_HOOKS) a started turn would never end. */
function stopHookRuns(env = process.env) {
  if (env.DISABLE_OMC === '1' || env.DISABLE_OMC === 'true') return false;
  const skipped = (env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  return !skipped.includes('persistent-mode') && !skipped.includes('stop-continuation');
}

/** UserPromptSubmit: the turn of this session starts. Off without OMC_RECOVER=1 and while the Stop hook is switched off. */
export function recordTurnStart(omcRoot, sid) {
  if (stopHookRuns()) writeTurnState(omcRoot, sid, 'started');
}

/** Whether the recorded turn started after `endedAt`. A missing, unreadable or undated record is not newer. */
function turnStartedAfter(omcRoot, sid, endedAt) {
  try {
    const parsed = JSON.parse(readFileSync(turnStatePath(omcRoot, sid), 'utf8'));
    return parsed?.state === 'started' && Date.parse(parsed.ts) > endedAt;
  } catch {
    return false;
  }
}

/**
 * Stop: the turn of this session has ended normally. Off without OMC_RECOVER=1. With `endedAt` (ms since the epoch, when the
 * end began), a turn that started later is left open: a late SessionEnd of a resumed session must not close it.
 */
export function recordTurnEnd(omcRoot, sid, endedAt) {
  if (typeof endedAt === 'number' && turnStartedAfter(omcRoot, sid, endedAt)) return;
  writeTurnState(omcRoot, sid, 'ended');
}

function writeRecoverRecord(omcRoot, sid, record) {
  writeFileSync(recoverRecordPath(omcRoot, sid), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

/**
 * Whether the claude host recorded for a session still runs. False is proof that it does not: the process is gone, or its
 * pid now belongs to another process (a start time that differs beyond the tolerance). A claude host at the recorded pid
 * is never false on Unix; on Windows its start time must match too. Null when no host was recorded, the record has no machine id or host name, or comes from another machine or pid namespace, the process table cannot be read, or a start time does not read.
 */
export function hostAlive(record, lookup = processInfo) {
  if (!Number.isInteger(record?.hostPid) || typeof record.hostStart !== 'string') return null;
  if (foreignHost(record)) return null;
  let info;
  try {
    info = lookup(record.hostPid);
  } catch {
    return null;
  }
  if (!info) return false;
  const recorded = startEpochSeconds(record.hostStart);
  const current = startEpochSeconds(info.start);
  const sameStart = recorded !== null && current !== null && Math.abs(current - recorded) <= HOST_START_TOLERANCE_SECONDS;
  // On Windows the start time decides once both read: a pid reused by another claude.exe (Claude Desktop) is gone, not alive.
  if (process.platform === 'win32' && recorded !== null && current !== null) return sameStart;
  if (isClaudeHost(info.args)) return true;
  if (recorded === null || current === null) return null;
  return sameStart;
}

/** The machine id once it was read: it does not change while a process runs, but a later read of it can fail. */
let knownMachineId = null;

/**
 * The machine id: /etc/machine-id, else the dbus copy, else the host name. A file that exists but cannot be read does not stop the
 * next one; the first such error is thrown only when no file gives an id.
 */
export function readMachineId() {
  if (knownMachineId) return knownMachineId;
  let failure = null;
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    let id = '';
    try {
      id = readFileSync(file, 'utf8').trim();
    } catch (error) {
      if (error?.code !== 'ENOENT') failure ??= error;
    }
    if (id) {
      knownMachineId = id;
      return id;
    }
  }
  if (failure) throw failure;
  return hostname();
}

/** readMachineId(), or the host name where that fails. Never null. */
export function machineIdNow() {
  try {
    return readMachineId();
  } catch {
    return hostname();
  }
}

/** The host name of this process. With the machine id it names the machine a record comes from. */
export function hostnameNow() {
  return hostname();
}

/** The pid namespace of this process (Linux). A container has its own: its pids name other processes outside it. Null elsewhere. */
export function pidNamespaceNow() {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

/**
 * A record that may come from another machine or pid namespace: its host pid says nothing about this process table. A record
 * without a machine id or host name, or with another one of either, is one too. After a restart (same machine id and host name, other boot time) a container may have a new pid namespace,
 * so the namespace is not compared then, and the host start time decides.
 */
export function foreignHost(record) {
  if (typeof record.machineId !== 'string' || record.machineId !== machineIdNow()) return true;
  if (typeof record.hostname !== 'string' || record.hostname !== hostnameNow()) return true;
  if (bootChanged(record)) return false;
  const namespace = pidNamespaceNow();
  return typeof record.pidNamespace === 'string' && namespace !== null && record.pidNamespace !== namespace;
}

/** The record names a boot time that differs from this one by more than the tolerance: the machine restarted after it was written. */
function bootChanged(record) {
  return typeof record.bootTime === 'number' && Math.abs(bootTimeNow() - record.bootTime) > BOOT_CHANGE_TOLERANCE_SECONDS;
}

/** The config directory a transcript lives in: the part of its path before its last `/projects/` (a project folder name has no slash). Null when there is no such part. */
function configDirOfTranscript(transcriptPath) {
  if (typeof transcriptPath !== 'string') return null;
  const at = transcriptPath.lastIndexOf('/projects/');
  return at > 0 ? transcriptPath.slice(0, at) : null;
}

/**
 * The config directory saved for a resume: CLAUDE_CONFIG_DIR as set, else OMC_CLAUDE_CONFIG_DIR or the transcript's directory. A derived
 * directory that is ~/.claude is not saved: a resume that sets CLAUDE_CONFIG_DIR to it would read .claude.json from another place.
 */
function configDirToSave(env, transcriptPath) {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  const derived = env.OMC_CLAUDE_CONFIG_DIR || configDirOfTranscript(transcriptPath);
  if (!derived || sameDir(derived, join(homedir(), '.claude'))) return null;
  return derived;
}

/** The path with its links resolved; a path that does not exist is only resolved. */
function realOrResolved(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Two paths name the same directory when their links resolve to the same path. */
function sameDir(a, b) {
  return realOrResolved(a) === realOrResolved(b);
}

/**
 * With the switch off an existing record keeps its files but loses its host, so the session is not listed until a start with the
 * switch on records one again. A missing record stays missing: nothing is written.
 */
function forgetHostOfRecord(omcRoot, sid) {
  const record = readRecoverRecord(omcRoot, sid);
  if (!record) return;
  writeRecoverRecord(omcRoot, sid, {
    ...record,
    hostPid: null,
    hostStart: null,
    hostUnreadable: false,
    machineId: null,
    machineIdUnreadable: false,
    hostname: null,
    pidNamespace: null,
  });
}

/**
 * SessionStart: index the project and write where this session runs and which claude host runs it. Without OMC_RECOVER=1 it only forgets the host of an existing record.
 * A team worker (OMC_TEAM_WORKER or OMX_TEAM_WORKER set) writes nothing: its team's leader is the session to resume, and a worker recorded here would be opened a second time. An existing record keeps its files but loses its host, so a live worker started with an old host identity is not listed.
 */
export function recordSessionForRecovery({ omcRoot, directory, data, sessionId, env = process.env, lookup }) {
  if (env.OMC_TEAM_WORKER?.trim() || env.OMX_TEAM_WORKER?.trim()) {
    forgetHostOfRecord(omcRoot, sessionId);
    return;
  }
  if (!isSafeSessionId(sessionId)) return;
  if (!recoverEnabled(env)) {
    forgetHostOfRecord(omcRoot, sessionId);
    return;
  }
  recordProject(globalStateRoot(env), { projectRoot: directory, omcRoot, ts: new Date().toISOString() });
  mkdirSync(sessionDir(omcRoot, sessionId), { recursive: true });
  let machineId = null;
  try {
    machineId = readMachineId();
  } catch {
    // Recorded as unreadable, not as the host name: a host name is no machine id, and it would look foreign once the id reads.
  }
  const fields = {
    cwd: data.cwd || directory,
    transcript_path: data.transcript_path ?? null,
    bootTime: bootTimeNow(),
    permission_mode: data.permission_mode ?? null,
    model: data.model ?? null,
    pluginRoot: env.CLAUDE_PLUGIN_ROOT || null,
    configDir: configDirToSave(env, data.transcript_path),
    machineId,
    machineIdUnreadable: machineId === null,
    hostname: hostnameNow(),
    pidNamespace: pidNamespaceNow(),
  };
  if (process.platform === 'win32' && lookup === undefined) {
    // The hook never waits for PowerShell here. The record says the host is unread, and a detached reader writes it; the token ties
    // that write to this start only.
    const startToken = randomUUID();
    const writtenAt = Date.now();
    writeRecoverRecord(omcRoot, sessionId, { ...fields, startToken, hostPid: null, hostStart: null, hostUnreadable: true });
    spawnHostReader([omcRoot, sessionId, startToken, String(process.pid), String(runnerParentPid(env) ?? 0), String(writtenAt)]);
    return;
  }
  // The host is read before the one write, so a hook stopped during the read keeps the host of the earlier record.
  const { host, unreadable } = readHost(lookup);
  writeRecoverRecord(omcRoot, sessionId, { ...fields, hostPid: host?.pid ?? null, hostStart: host?.start ?? null, hostUnreadable: unreadable });
}

/** The pid of the process that started the hook runner (run.cjs passes it down on every hook spawn). Internal, not a user setting. */
function runnerParentPid(env) {
  const pid = Number(env.OMC_HOOK_RUNNER_PARENT_PID);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

/** Starts the Windows host reader detached and hidden. The hook does not wait for it, and its output goes nowhere. */
function spawnHostReader(args) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./session-recover-host.mjs', import.meta.url)), ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

/**
 * The Windows host reader (run by scripts/lib/session-recover-host.mjs). It reads the process table once and writes the claude host
 * into the record, but only while that record still carries this start's token. The search starts at the runner's parent, which
 * outlives the hook, and falls back to the hook's own ancestors. A start pid that started after the record was written (`writtenAt`,
 * epoch milliseconds) is a reused pid, not the process the hook saw, so it counts as missing. A broken chain (a missing link,
 * a failed read, a broken table) leaves the record unreadable; a complete chain with no claude host records no host.
 */
export function readHostIntoRecord({ omcRoot, sid, startToken, hookPid, runnerParent, writtenAt }) {
  if (!Number.isFinite(writtenAt)) return;
  let table;
  try {
    table = windowsProcessTable(WINDOWS_HOST_READER_TIMEOUT_MS);
  } catch {
    return;
  }
  const writtenBy = writtenAt / 1000 + HOST_START_TOLERANCE_SECONDS;
  const lookup = (pid) => {
    const info = table.get(pid) ?? null;
    if (!info || (pid !== runnerParent && pid !== hookPid)) return info;
    const start = startEpochSeconds(info.start);
    return start !== null && start <= writtenBy ? info : null;
  };
  let host;
  try {
    host = hostProcess(runnerParent, lookup);
  } catch {
    // The runner's chain is broken (a link missing or reused): the hook's own ancestors are the next try.
    try {
      host = hostProcess(hookPid, lookup);
    } catch {
      // Both chains are broken: the record keeps hostUnreadable.
      return;
    }
  }
  const record = readRecoverRecord(omcRoot, sid);
  if (!record || record.startToken !== startToken || record.hostUnreadable !== true) return;
  writeRecoverRecord(omcRoot, sid, { ...record, hostPid: host?.pid ?? null, hostStart: host?.start ?? null, hostUnreadable: false });
}

export function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length <= maxBytes ? text : bytes.subarray(0, maxBytes).toString('utf8');
}

function readPendingAsk(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** PreToolUse on AskUserQuestion: keep the questions (masked, capped) until they are answered, interrupted, or shown. */
export function savePendingAsk(omcRoot, sid, { toolUseId, transcriptPath, questions }, env = process.env) {
  if (!recoverEnabled(env) || !isSafeSessionId(sid)) return;
  if (!Array.isArray(questions) || questions.length === 0) return;
  mkdirSync(sessionDir(omcRoot, sid), { recursive: true });
  writeFileSync(pendingAskPath(omcRoot, sid), `${JSON.stringify({
    tool_use_id: toolUseId ?? null,
    transcript_path: transcriptPath ?? null,
    ts: new Date().toISOString(),
    questions: truncateUtf8(maskSecrets(JSON.stringify(questions)), PENDING_ASK_MAX_BYTES),
  })}\n`, 'utf8');
}

/** The question and option labels as plain lines; the raw masked text when it no longer parses (it was cut). */
function renderPendingQuestions(field) {
  if (typeof field !== 'string') return '';
  let questions;
  try {
    questions = JSON.parse(field);
  } catch {
    return field;
  }
  if (!Array.isArray(questions)) return field;
  return questions.map((item) => {
    const text = typeof item?.question === 'string' ? item.question : '';
    const labels = Array.isArray(item?.options)
      ? item.options.map((option) => (typeof option?.label === 'string' ? option.label : '')).filter(Boolean)
      : [];
    return `- ${text}${labels.length > 0 ? `\n  options: ${labels.join(', ')}` : ''}`;
  }).join('\n');
}

/**
 * SessionStart on a resume: the question the session had open, as a context block, and the saved copy is removed so it
 * is shown once. Null when the switch is off or nothing is saved.
 */
export function pendingQuestionBlock(omcRoot, sid, env = process.env) {
  if (!recoverEnabled(env) || !isSafeSessionId(sid)) return null;
  const path = pendingAskPath(omcRoot, sid);
  if (!existsSync(path)) return null;
  const pending = readPendingAsk(path);
  rmSync(path, { force: true });
  if (!pending) return null;
  const text = [
    'The question below was open when the session stopped, and its answer was not saved.',
    'If the next user message does not settle it, ask it again.',
    renderPendingQuestions(pending.questions),
  ].join('\n');
  return `<pending-question>\n${truncateUtf8(text, PENDING_QUESTION_MAX_BYTES - 2)}\n</pending-question>`;
}

/** Removes the saved question of a session: the copy whose tool use id matches, or any copy for an interrupt. */
export function clearPendingAsk(omcRoot, sid, toolUseId) {
  if (!isSafeSessionId(sid)) return;
  const path = pendingAskPath(omcRoot, sid);
  if (toolUseId !== undefined && readPendingAsk(path)?.tool_use_id !== toolUseId) return;
  rmSync(path, { force: true });
}

/** Hook entry for PostToolUse / PostToolUseFailure (a tool use id) and Interrupt (`interrupt: true`). */
export async function clearPendingAskForHook(data, { interrupt = false, env = process.env } = {}) {
  if (!recoverEnabled(env)) return;
  const sid = data?.session_id || data?.sessionId || '';
  if (!isSafeSessionId(sid)) return;
  const toolUseId = data?.tool_use_id ?? data?.toolUseID;
  if (!interrupt && typeof toolUseId !== 'string') return;
  const omcRoot = await resolveOmcStateRoot(data?.cwd || data?.directory || process.cwd());
  clearPendingAsk(omcRoot, sid, interrupt ? undefined : toolUseId);
}
