/**
 * `omc mcp share|unshare|shared` - runs a user-scope stdio MCP server once for every open Claude session.
 *
 * Share replaces the server's entry with a bridge (`omc-mcp-shared connect <name>`) and keeps the original entry in
 * shared-mcp.json, so unshare can put it back. The first bridge that connects starts the shared process; these commands
 * start nothing. A process is signalled only when its pid record still has the start time it was recorded with, and only
 * when its socket answers for the server name. Shared servers need Unix sockets: on Windows every command refuses.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import type { Command } from 'commander';
import {
  getClaudeMcpConfigPath,
  getUnifiedMcpRegistryEntry,
  normalizeRegistryEntry,
  readSyncedServerDigests,
  removeUnifiedMcpRegistryEntryKeepingClaude,
  replaceClaudeMcpEntry,
  type SyncedServerDigests,
  type UnifiedMcpRegistryEntry,
  writeSyncedServerDigests,
} from '../../installer/mcp-registry.js';
import { findExecutable } from '../../lib/find-executable.js';
import { stableStringify } from '../../lib/stable-hash.js';
import {
  MCP_SHARED_PROTOCOL_VERSION,
  WINDOWS_UNSUPPORTED_MESSAGE,
  readSharedStatus,
  resolveSharedPaths,
  type SharedStatus,
} from '../../mcp/shared/host.js';
import { assertSocketOwner } from '../../tools/lsp/daemon/ensure.js';
import { readPidRecord } from '../../tools/lsp/daemon/server.js';
import { isProcessAlive } from '../../tools/python-repl/session-lock.js';
import { getGlobalOmcConfigRoot, getGlobalOmcStatePath } from '../../utils/paths.js';
import { writeMcpServer } from './mcp-registry.js';
import { findStaleSessions } from './mcp-stale.js';

const BRIDGE_COMMAND = 'omc-mcp-shared';
const SHARED_FILE = 'shared-mcp.json';
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** ${CLAUDE_PROJECT_DIR}, with or without a ${VAR:-default} fallback; the fallback syntax matches expandVariables. */
const PROJECT_DIR_REFERENCE = /\$\{CLAUDE_PROJECT_DIR(:-[^}]*)?\}/;
/** The fields the OMC registry keeps for a server. A Claude copy of a registry server with any other field cannot be shared. */
const REGISTRY_ENTRY_FIELDS: ReadonlySet<string> = new Set(['command', 'args', 'env', 'headers', 'url', 'type', 'timeout']);
/** Fields that move to the original entry; the bridge entry keeps every other field. */
const LAUNCH_FIELDS: ReadonlySet<string> = new Set(['command', 'args', 'env', 'cwd']);
const CHANGED_OUTSIDE = 'The entry was changed outside omc; it was left as it is.';
const PROBE_TIMEOUT_MS = 5_000;
const STOP_GRACE_MS = 5_000;
const STOP_POLL_MS = 100;
const NOT_ANSWERING_MS = 2 * 60_000;

type SharedPlace = 'registry' | 'claude';

const SHARED_PLACES: readonly SharedPlace[] = ['registry', 'claude'];

/** What shared-mcp.json keeps per server: the original entry of each place it came from, and the places themselves. */
interface SharedRecord {
  original: Partial<Record<SharedPlace, Record<string, unknown>>>;
  places: SharedPlace[];
  pass_env: string[];
  /** The digests the last sync recorded for this server before share; absent when none were recorded. Unshare sets them back. */
  synced?: SyncedServerDigests;
}

interface ShareSource {
  /** The entry the bridge is built from: the registry entry when the server is in the registry, else the Claude entry. */
  entry: Record<string, unknown>;
  /** The original entry of each place the server is in. */
  original: SharedRecord['original'];
}

/** A live shared process that serves one server name, with the pid record it was started with. */
interface SharedOwner {
  socketPath: string;
  pidPath: string;
  pid: number;
  startTime: number;
}

interface SharedRow {
  name: string | null;
  state: 'running' | 'starting' | 'stopped';
  pid: number | null;
  sessions: number | null;
  oldest_call_at: number | null;
  log: string | null;
}

export interface McpShareOptions {
  passEnv?: string[];
  yes?: boolean;
}

export interface McpShareIo {
  confirm?: (question: string) => Promise<boolean>;
}

export interface McpSharedOptions {
  json?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Prints the fixed refusal and returns true on Windows, where shared servers need Unix sockets. */
function refusedOnWindows(): boolean {
  if (process.platform !== 'win32') return false;
  console.error(WINDOWS_UNSUPPORTED_MESSAGE);
  return true;
}

function checkName(name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`"${name}" is not a valid name: use letters, digits, "_" and "-", up to 64 characters.`);
  }
}

function ownEntry(map: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(map, name) ? map[name] : undefined;
}

function sameJson(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && stableStringify(left) === stableStringify(right);
}

/** The entry fields the registry does not keep, such as oauth or cwd. */
function unlistedFields(entry: unknown): Record<string, unknown> {
  if (!isRecord(entry)) return {};
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !REGISTRY_ENTRY_FIELDS.has(key) && key !== 'dormant'));
}

/**
 * Whether two entries of one place are the same. Both go through the registry normalization, so an empty `headers` object
 * or `dormant: false` is no difference. Every other field is compared as it is.
 */
function sameEntry(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return false;
  return sameJson(normalizeRegistryEntry(left) ?? left, normalizeRegistryEntry(right) ?? right)
    && sameJson(unlistedFields(left), unlistedFields(right));
}

function parseJsonObject(file: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; nothing was changed.`);
  }
  if (!isRecord(parsed)) throw new Error(`${file} must hold a JSON object; nothing was changed.`);
  return parsed;
}

function sharedFile(): string {
  return path.join(getGlobalOmcConfigRoot(), SHARED_FILE);
}

function readSharedServers(): Record<string, SharedRecord> {
  const file = sharedFile();
  if (!fs.existsSync(file)) return {};
  const parsed = parseJsonObject(file, fs.readFileSync(file, 'utf8'));
  if (!isRecord(parsed.servers)) throw new Error(`${file} has no servers object.`);
  return parsed.servers as Record<string, SharedRecord>;
}

/** Writes shared-mcp.json atomically; the temporary file is created 0600, so the definitions never sit in a wider file. */
function writeSharedServers(servers: Record<string, SharedRecord>): void {
  const file = sharedFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, servers }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function withoutServer(servers: Record<string, SharedRecord>, name: string): Record<string, SharedRecord> {
  const rest = { ...servers };
  delete rest[name];
  return rest;
}

function recordOf(servers: Record<string, SharedRecord>, name: string): SharedRecord {
  if (!Object.hasOwn(servers, name)) throw new Error(`"${name}" is not shared.`);
  return servers[name];
}

/** The Claude MCP servers (user scope) of the Claude config; an empty or missing file holds none. */
function claudeServers(): Record<string, unknown> {
  const file = getClaudeMcpConfigPath();
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (text.trim() === '') return {};
  const servers = parseJsonObject(file, text).mcpServers;
  return isRecord(servers) ? servers : {};
}

function isBridgeEntry(entry: unknown, name: string): boolean {
  if (!isRecord(entry) || entry.command !== BRIDGE_COMMAND) return false;
  const args = entry.args;
  return Array.isArray(args) && args.length === 2 && args[0] === 'connect' && args[1] === name;
}

/** The entry that replaces the original: every field except the launch fields, plus the bridge command. */
function bridgeOf(name: string, entry: Record<string, unknown>): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(entry).filter(([key]) => !LAUNCH_FIELDS.has(key)));
  return { ...kept, command: BRIDGE_COMMAND, args: ['connect', name] };
}

/** The original entry of every place the server is in: the registry, and the Claude config when it has its own copy there. */
function sourceOf(name: string): ShareSource {
  const registry = getUnifiedMcpRegistryEntry(name);
  const claude = ownEntry(claudeServers(), name);
  if (registry !== undefined) {
    if (registry.dormant === true) {
      throw new Error(`"${name}" is dormant in the OMC MCP registry; only an active server can be shared.`);
    }
    if (isRecord(claude)) {
      const field = Object.keys(claude).find((key) => !REGISTRY_ENTRY_FIELDS.has(key));
      if (field !== undefined) {
        throw new Error(`"${name}" has the field "${field}", which the OMC registry cannot keep. Remove the field or the registry entry first.`);
      }
    }
    const original: SharedRecord['original'] = { registry: { ...registry } };
    if (isRecord(claude)) original.claude = claude;
    return { entry: { ...registry }, original };
  }
  if (isRecord(claude)) return { entry: claude, original: { claude } };
  throw new Error('Only user-scope servers can be shared.');
}

function checkShareable(name: string, entry: Record<string, unknown>): void {
  if (isBridgeEntry(entry, name)) throw new Error(`"${name}" already starts the shared bridge.`);
  if ('url' in entry || typeof entry.command !== 'string') throw new Error('Only stdio servers can be shared.');
  if (PROJECT_DIR_REFERENCE.test(JSON.stringify(entry))) {
    throw new Error(`"${name}" uses \${CLAUDE_PROJECT_DIR}, which resolves only in its own project; it cannot be shared.`);
  }
}

function bridgeWritten(place: SharedPlace, name: string): boolean {
  if (place === 'registry') return isBridgeEntry(getUnifiedMcpRegistryEntry(name), name);
  return isBridgeEntry(ownEntry(claudeServers(), name), name);
}

function shareQuestion(name: string): string {
  return `"${name}" will run once for all sessions. Do not share a server that keeps per-session state, such as a browser or a REPL. Continue? [y/N] `;
}

function askConfirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve(false);
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** Prints the sessions whose MCP server list differs from the list they started with, or says why none can be compared. */
async function reportOpenSessions(): Promise<void> {
  const result = await findStaleSessions(process.env);
  if (result.host === 'recording-off') {
    console.log('Open sessions: their MCP server lists cannot be compared, because OMC_MCP_LIST_RECORD is not 1.');
    return;
  }
  if (result.host !== 'ok') {
    console.log('Open sessions: Claude Code did not list them, so their MCP server lists were not compared.');
    return;
  }
  const stale = result.sessions.filter((session) => session.state === 'stale');
  if (stale.length === 0) return;
  const ids = stale.map((session) => `${session.session_id.slice(0, 4)}...`).join(', ');
  const verb = stale.length === 1 ? 'keeps' : 'keep';
  const pronoun = stale.length === 1 ? 'it' : 'them';
  console.log(`${stale.length} open session(s) ${verb} the MCP server list from before this change (${ids}); restart ${pronoun} to use it.`);
}

/** The shared-mcp.json state and the entry share takes from a server; throws when the server cannot be shared now. */
function shareTarget(name: string): { servers: Record<string, SharedRecord>; source: ShareSource } {
  const servers = readSharedServers();
  if (Object.hasOwn(servers, name)) throw new Error(`"${name}" is already shared. Run omc mcp unshare ${name} first.`);
  const source = sourceOf(name);
  checkShareable(name, source.entry);
  return { servers, source };
}

export async function runMcpShare(name: string, options: McpShareOptions, io: McpShareIo = {}): Promise<number> {
  if (refusedOnWindows()) return 1;
  try {
    checkName(name);
    const passEnv = options.passEnv ?? [];
    for (const variable of passEnv) {
      if (!VARIABLE_NAME.test(variable)) throw new Error(`"${variable}" is not a variable name, so it cannot be passed.`);
    }
    shareTarget(name);
    if (findExecutable(BRIDGE_COMMAND, homedir(), process.env.PATH) === null) {
      throw new Error(`${BRIDGE_COMMAND} was not found on PATH.`);
    }
    if (!options.yes && !(await (io.confirm ?? askConfirm)(shareQuestion(name)))) {
      console.log('Not shared.');
      return 1;
    }
    // The question may have stayed open: another omc command can have shared a server or changed the entry meanwhile, so the state is read again.
    const { servers, source } = shareTarget(name);

    const bridge = bridgeOf(name, source.entry);
    const places = SHARED_PLACES.filter((place) => source.original[place] !== undefined);
    // The registry write also rewrites the Claude copy through the sync, so the Claude copy is written here only without a registry entry.
    const primary: SharedPlace = source.original.registry !== undefined ? 'registry' : 'claude';
    // Read before the first write: the sync below changes the digests, and unshare must put back the ones recorded now.
    const synced = readSyncedServerDigests(name);
    writeSharedServers({ ...servers, [name]: { original: source.original, places, pass_env: passEnv, synced } });
    try {
      if (primary === 'registry') {
        console.log(await writeMcpServer('user', name, bridge as unknown as UnifiedMcpRegistryEntry, true));
      } else {
        if (replaceClaudeMcpEntry(name, source.entry, bridge) === 'changed') throw new Error(CHANGED_OUTSIDE);
        console.log(`Shared ${name}: its entry in ${getClaudeMcpConfigPath()} now starts the shared bridge.`);
      }
    } catch (error) {
      // Nothing was written: the definition goes back. A partial sync keeps it, so unshare can restore the places.
      if (!bridgeWritten(primary, name)) writeSharedServers(servers);
      throw error;
    }
    await reportOpenSessions();
    return 0;
  } catch (error) {
    console.error(chalk.red(`Error: ${errorMessage(error)}`));
    return 1;
  }
}

function placeLabel(place: SharedPlace, name: string): string {
  return place === 'registry' ? `${name} in the OMC MCP registry` : `${name} in ${getClaudeMcpConfigPath()}`;
}

/** The entry share writes in a place: the bridge built from the entry the server was shared with. */
function bridgeOfRecord(name: string, record: SharedRecord): Record<string, unknown> {
  const source = record.original.registry ?? record.original.claude;
  if (source === undefined) throw new Error(`${sharedFile()} has no original entry for "${name}".`);
  return bridgeOf(name, source);
}

/** Whether an entry of a place is what share left there: the whole bridge, or the original entry when the share did not reach it. */
function isOurEntry(place: SharedPlace, name: string, record: SharedRecord, current: unknown): boolean {
  const original = record.original[place];
  return sameEntry(current, bridgeOfRecord(name, record)) || (original !== undefined && sameEntry(current, original));
}

function placeHoldsOurs(place: SharedPlace, name: string, record: SharedRecord): boolean {
  const current = place === 'registry' ? getUnifiedMcpRegistryEntry(name) : ownEntry(claudeServers(), name);
  return isOurEntry(place, name, record, current);
}

/**
 * Restores one place to its original entry. Returns the problem when the place was not restored; an entry that is neither the bridge
 * nor the original is left as it is. The registry comes first: its write syncs the Claude copy, so the Claude entry is restored
 * after it, from the entry the Claude config holds then.
 */
async function restorePlace(place: SharedPlace, name: string, record: SharedRecord): Promise<string | undefined> {
  const original = record.original[place];
  if (original === undefined) return `${name}: no original entry for ${place} in ${sharedFile()}.`;
  try {
    if (place === 'registry') {
      await writeMcpServer('user', name, original as unknown as UnifiedMcpRegistryEntry, true);
      return undefined;
    }
    // Read now, not at the check in runMcpUnshare, so an edit made since then is seen here. The registry restore above writes its
    // entry into the Claude config through the sync, so that entry counts as ours too.
    const current = ownEntry(claudeServers(), name);
    if (current === undefined || !(isOurEntry(place, name, record, current) || sameEntry(current, record.original.registry))) {
      return `${placeLabel(place, name)}: ${CHANGED_OUTSIDE}`;
    }
    if (sameJson(current, original)) return undefined;
    return replaceClaudeMcpEntry(name, current, original) === 'written' ? undefined : `${placeLabel(place, name)}: ${CHANGED_OUTSIDE}`;
  } catch (error) {
    return errorMessage(error);
  }
}

export async function runMcpUnshare(name: string): Promise<number> {
  if (refusedOnWindows()) return 1;
  try {
    checkName(name);
    const servers = readSharedServers();
    const record = recordOf(servers, name);
    // Nothing is written while a place holds neither the whole bridge nor its original entry: a change made outside omc stays.
    const changed = record.places.filter((place) => !placeHoldsOurs(place, name, record));
    if (changed.length > 0) {
      for (const place of changed) console.error(chalk.red(`${placeLabel(place, name)}: ${CHANGED_OUTSIDE}`));
      return 1;
    }
    const owners = await liveOwnersOf(name);
    // A bridge that reached the OMC registry from a place share did not record is removed first. The Claude copy of that bridge
    // stays, and the Claude place is restored from its original below.
    if (!record.places.includes('registry') && isBridgeEntry(getUnifiedMcpRegistryEntry(name), name)) {
      removeUnifiedMcpRegistryEntryKeepingClaude(name);
      console.log(`Removed the shared bridge of ${name} from the OMC MCP registry; it was not a place share recorded.`);
    }

    const remaining: SharedPlace[] = [];
    const messages: string[] = [];
    for (const place of record.places) {
      const problem = await restorePlace(place, name, record);
      if (problem !== undefined) {
        remaining.push(place);
        messages.push(problem);
      }
    }
    // The sync that restored the registry recorded the restored values; the digests from before share go back in their place.
    writeSyncedServerDigests(name, record.synced);
    if (remaining.length > 0) {
      const original: SharedRecord['original'] = {};
      for (const place of remaining) original[place] = record.original[place];
      writeSharedServers({ ...servers, [name]: { original, places: remaining, pass_env: record.pass_env, synced: record.synced } });
      for (const message of messages) console.error(chalk.red(message));
      return 1;
    }

    writeSharedServers(withoutServer(servers, name));
    await stopOwners(owners, false);
    console.log(`Unshared ${name}: its original entry is back. Stopped ${owners.length} shared process(es).`);
    await reportOpenSessions();
    return 0;
  } catch (error) {
    console.error(chalk.red(`Error: ${errorMessage(error)}`));
    return 1;
  }
}

/** The shared process directory of this user. Every process path has the same directory: each hash is 12 hex characters. */
function sharedDirectory(): string {
  return resolveSharedPaths('0'.repeat(12)).dir;
}

/** The sockets of this user's shared processes. A socket owned by another user is never touched. */
function ownedSocketPaths(): string[] {
  const dir = sharedDirectory();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.sock'))
    .map((file) => path.join(dir, file))
    .filter((socketPath) => {
      try {
        assertSocketOwner(socketPath);
        return true;
      } catch {
        return false;
      }
    });
}

function pidPathOf(socketPath: string): string {
  return socketPath.replace(/\.sock$/, '.pid');
}

function logPathOf(name: string): string {
  return getGlobalOmcStatePath('mcp-shared', `${name}.log`);
}

function isOkLine(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) && value.ok === true;
  } catch {
    return false;
  }
}

/**
 * Asks the shared process on this socket whether it serves `name`. The handshake is the one a bridge sends: a match opens a
 * session, which closes at once; any other name gets a refusal and no session. Resolves false when nothing answers in time.
 */
function servesName(socketPath: string, name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let received = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (serves: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(serves);
    };
    timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ omc_shared: MCP_SHARED_PROTOCOL_VERSION, server: name })}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('utf8');
      const newline = received.indexOf('\n');
      if (newline !== -1) finish(isOkLine(received.slice(0, newline)));
    });
  });
}

async function nameOf(socketPath: string, names: readonly string[]): Promise<string | null> {
  for (const name of names) {
    if (await servesName(socketPath, name)) return name;
  }
  return null;
}

/** The name a shared process reports in its status. Another process's text is used only when it is a valid name, as every name is. */
function reportedNameOf(status: SharedStatus | null): string | null {
  const name = status?.name;
  return name !== undefined && NAME_PATTERN.test(name) ? name : null;
}

async function statusOf(socketPath: string): Promise<SharedStatus | null> {
  try {
    return await readSharedStatus({ dir: path.dirname(socketPath), parents: [], socketPath, pidPath: pidPathOf(socketPath) });
  } catch {
    return null;
  }
}

function isAlive(owner: SharedOwner): Promise<boolean> {
  return isProcessAlive(owner.pid, owner.startTime);
}

/** The live shared processes of this server name. A pid record without a start time is never trusted to name a process. */
async function liveOwnersOf(name: string): Promise<SharedOwner[]> {
  const owners: SharedOwner[] = [];
  for (const socketPath of ownedSocketPaths()) {
    if (!(await servesName(socketPath, name))) continue;
    const pidPath = pidPathOf(socketPath);
    const record = readPidRecord(pidPath);
    if (record === null || record.startTime === undefined) continue;
    const owner: SharedOwner = { socketPath, pidPath, pid: record.pid, startTime: record.startTime };
    if (await isAlive(owner)) owners.push(owner);
  }
  return owners;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

/** SIGTERM to each owner. With escalate, an owner still alive after the grace period gets SIGKILL to its process group. */
async function stopOwners(owners: SharedOwner[], escalate: boolean): Promise<void> {
  for (const owner of owners) signal(owner.pid, 'SIGTERM');
  if (!escalate) return;
  const deadline = Date.now() + STOP_GRACE_MS;
  for (const owner of owners) {
    while (Date.now() < deadline && (await isAlive(owner))) await sleep(STOP_POLL_MS);
    if (!(await isAlive(owner))) continue;
    signal(-owner.pid, 'SIGKILL');
    fs.rmSync(owner.socketPath, { force: true });
    fs.rmSync(owner.pidPath, { force: true });
  }
}

export async function runMcpSharedRestart(name: string): Promise<number> {
  if (refusedOnWindows()) return 1;
  try {
    checkName(name);
    recordOf(readSharedServers(), name);
    const owners = await liveOwnersOf(name);
    if (owners.length === 0) {
      console.log(`${name} is not running; its bridges start it on the next call.`);
      return 0;
    }
    await stopOwners(owners, true);
    console.log(
      `Restarted ${name}: stopped ${owners.length} shared process(es). Calls in progress get error -32001; the bridges connect again by themselves. Reconnect in /mcp restarts only the bridge.`,
    );
    return 0;
  } catch (error) {
    console.error(chalk.red(`Error: ${errorMessage(error)}`));
    return 1;
  }
}

function printRows(rows: readonly SharedRow[]): void {
  if (rows.length === 0) {
    console.log('No shared MCP server is configured.');
    return;
  }
  for (const row of rows) {
    const age = row.oldest_call_at === null ? '-' : `${Math.max(0, Math.round((Date.now() - row.oldest_call_at) / 1000))} s`;
    console.log(`${row.name ?? '-'}  ${row.state}  pid ${row.pid ?? '-'}  sessions ${row.sessions ?? '-'}  oldest call ${age}  log ${row.log ?? '-'}`);
    if (row.name !== null && row.oldest_call_at !== null && Date.now() - row.oldest_call_at > NOT_ANSWERING_MS) {
      console.log(`  not answering? run omc mcp shared restart ${row.name}`);
    }
  }
}

export async function runMcpSharedList(options: McpSharedOptions): Promise<number> {
  if (refusedOnWindows()) return 1;
  try {
    const names = Object.keys(readSharedServers());
    const rows: SharedRow[] = [];
    const named = new Set<string>();
    for (const socketPath of ownedSocketPaths()) {
      const record = readPidRecord(pidPathOf(socketPath));
      const live = record !== null && record.startTime !== undefined && (await isProcessAlive(record.pid, record.startTime));
      const status = await statusOf(socketPath);
      if (!live && status === null) continue;
      const name = (await nameOf(socketPath, names)) ?? reportedNameOf(status);
      if (name !== null) named.add(name);
      rows.push({
        name,
        state: status === null ? 'starting' : 'running',
        pid: status?.pid ?? record?.pid ?? null,
        sessions: status?.sessions ?? null,
        oldest_call_at: status?.oldest_call_at ?? null,
        log: name === null ? null : logPathOf(name),
      });
    }
    for (const name of names) {
      if (!named.has(name)) rows.push({ name, state: 'stopped', pid: null, sessions: null, oldest_call_at: null, log: logPathOf(name) });
    }
    if (options.json) console.log(JSON.stringify(rows, null, 2));
    else printRows(rows);
    return 0;
  } catch (error) {
    console.error(chalk.red(`Error: ${errorMessage(error)}`));
    return 1;
  }
}

/** Registers share, unshare and shared (with restart) on the `omc mcp` group. */
export function addMcpShareCommand(mcp: Command): void {
  mcp
    .command('share <name>')
    .description('Run a user-scope stdio MCP server once for all Claude sessions (undo with unshare)')
    .option('--pass-env <name...>', 'Variables each session passes to the shared server (put the server name before this option)')
    .option('--yes', 'Share without asking for confirmation')
    .action(async (name: string, options: McpShareOptions) => {
      process.exitCode = await runMcpShare(name, options);
    });

  mcp
    .command('unshare <name>')
    .description('Put the original entry of a shared server back and stop its shared process')
    .action(async (name: string) => {
      process.exitCode = await runMcpUnshare(name);
    });

  const shared = mcp
    .command('shared')
    .description('List the shared MCP processes: state, pid, open sessions, oldest call in progress and log path')
    .option('--json', 'Print the rows as JSON')
    .action(async (options: McpSharedOptions) => {
      process.exitCode = await runMcpSharedList(options);
    });

  shared
    .command('restart <name>')
    .description('Stop the shared process of this server (SIGTERM, SIGKILL after 5 s); its bridges start it again')
    .action(async (name: string) => {
      process.exitCode = await runMcpSharedRestart(name);
    });
}
