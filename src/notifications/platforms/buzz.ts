/**
 * Buzz adapter: publishes notifications to a Buzz channel through the `buzz` CLI and polls channels and direct
 * messages with `buzz messages get` for inbound messages. CLI arguments, the event fields and the NIP-10 thread
 * rules follow hermes-agent plugins/platforms/buzz/adapter.py (MIT).
 * Settings come from the environment: OMC_BUZZ_RELAY_URL, OMC_BUZZ_PRIVATE_KEY (hex), OMC_BUZZ_HOME_CHANNEL (the
 * channel that notifications and pairing codes go to), OMC_BUZZ_CHANNELS (comma-separated extra channels to watch).
 * The private key reaches the CLI only through the child process environment, never through argv or logs.
 * Own event ids and reply roots live in the global state file (buzz-state.json), not in memory: the process that sends
 * a notification and the reply listener that reads the replies are different processes. The read position of each channel
 * (its cursor and the events read in the overlap before it) lives there too, so a restart delivers a message sent while
 * the listener was down, and never delivers an event twice. A resume fetches up to RESUME_FETCH_LIMIT events of a channel
 * in one call; a longer backlog is logged, not fetched.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { lockPathFor, withFileLockSync } from "../../lib/file-lock.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

/** Kind of a chat message; other kinds the CLI returns are never delivered. */
const CHAT_KIND = 9;
/** Pause between inbound sweeps, in milliseconds. */
const POLL_INTERVAL_MS = 4000;
/** Re-read the direct-message list every this many sweeps. */
const DM_REFRESH_EVERY = 5;
/** Events requested from one `messages get` call. */
const FETCH_LIMIT = 50;
/**
 * Events requested from the `messages get` calls that resume a channel after a restart. The CLI is called without pages, so
 * the backlog comes in one call. A refused call is repeated on the next sweep with the same limit; after
 * RESUME_REFUSALS_BEFORE_FALLBACK refusals in a row the channel is read with FETCH_LIMIT until a read succeeds. A call that
 * returns FETCH_LIMIT events or more is logged, because the rest of the backlog may not have been fetched.
 */
const RESUME_FETCH_LIMIT = 500;
/** Refused resume reads in a row before a channel is read with FETCH_LIMIT. */
const RESUME_REFUSALS_BEFORE_FALLBACK = 3;
/** A CLI call that takes longer is killed. */
const CLI_TIMEOUT_MS = 30_000;
const SEEN_LIMIT = 5000;
const THREAD_ROOT_LIMIT = 512;
const OWN_EVENT_LIMIT = 512;
/** Seconds fetched before the cursor, so an event stamped or relayed late is still returned. */
const CURSOR_OVERLAP_S = 60;
/** Pauses between identity lookups that failed, in milliseconds; the last value repeats. */
const IDENTITY_RETRY_MS = [2000, 5000, 10000, 30000, 60000];
/** A send gives up after this long, as the other adapters' sends do. */
const SEND_TIMEOUT_MS = 10_000;
/** A state write waits this long for the lock another process holds, then fails. */
const STATE_LOCK_TIMEOUT_MS = 5000;

export interface BuzzSettings {
  relayUrl: string;
  privateKey: string;
  homeChannel?: string;
  /** Channels to watch besides the home channel. */
  channels: string[];
}

export function buzzSettings(env: NodeJS.ProcessEnv = process.env): BuzzSettings | null {
  const relayUrl = env.OMC_BUZZ_RELAY_URL?.trim();
  const privateKey = env.OMC_BUZZ_PRIVATE_KEY?.trim();
  if (!relayUrl || !privateKey) return null;
  return {
    relayUrl,
    privateKey,
    homeChannel: env.OMC_BUZZ_HOME_CHANNEL?.trim() || undefined,
    channels: (env.OMC_BUZZ_CHANNELS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  };
}

/** One JSON object from a CLI call: a Nostr event, a user profile or a direct-message entry. */
type CliObject = Record<string, unknown>;

/** The `e` tags of an event as [target, marker] pairs. */
function eTags(event: { tags?: unknown }): Array<[string, string]> {
  if (!Array.isArray(event.tags)) return [];
  const result: Array<[string, string]> = [];
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag.length >= 2 && tag[0] === "e" && typeof tag[1] === "string") {
      result.push([tag[1], typeof tag[3] === "string" ? tag[3] : ""]);
    }
  }
  return result;
}

/** The NIP-10 thread root: the "root" marker, or the lone "reply" of a thread starter. */
export function nip10Root(event: { tags?: unknown }): string | undefined {
  let root: string | undefined;
  let reply: string | undefined;
  for (const [target, marker] of eTags(event)) {
    if (marker === "root") root = target;
    else if (marker === "reply") reply = target;
    else if (marker === "" && reply === undefined) reply = target;
  }
  return root ?? reply;
}

/** The direct parent: the "reply" marker, else the "root" marker, else the last e tag. */
export function nip10Parent(event: { tags?: unknown }): string | undefined {
  let reply: string | undefined;
  let root: string | undefined;
  let last: string | undefined;
  for (const [target, marker] of eTags(event)) {
    last = target;
    if (marker === "reply") reply = target;
    else if (marker === "root") root = target;
  }
  return reply ?? root ?? last;
}

function isTaggedTo(event: { tags?: unknown }, pubkey: string): boolean {
  return Array.isArray(event.tags) && event.tags.some((tag) => Array.isArray(tag) && tag[0] === "p" && tag[1] === pubkey);
}

/** What the hook process and the reply listener share: the event ids this adapter published, the reply root of each known event, and the read position of each channel. */
interface BuzzState {
  /** Event ids this adapter published, so a reply to one of them is delivered. */
  ownEvents: string[];
  /** Reply root of each event this adapter sent or delivered; the event itself when it has no root. */
  threads: Record<string, string>;
  /** Per channel: the newest created_at the listener has read. A restart fetches from it minus the overlap. */
  cursors: Record<string, number>;
  /** Per channel: the events read within the overlap before its cursor, so a restart does not deliver them again. */
  windows: Record<string, WindowEntry[]>;
}

interface WindowEntry {
  id: string;
  /** The created_at the sender stamped; the relay filters on it, so the window is kept by it too. */
  stamped: number;
}

function emptyBuzzState(): BuzzState {
  return { ownEvents: [], threads: {}, cursors: {}, windows: {} };
}

function isWindowEntry(entry: unknown): entry is WindowEntry {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as WindowEntry).id === "string" &&
    typeof (entry as WindowEntry).stamped === "number"
  );
}

function buzzStatePath(): string {
  return getGlobalOmcStatePath("notify", "buzz-state.json");
}

/** Read the state file; a missing or broken file reads as empty. */
function readBuzzState(file: string): BuzzState {
  const state = emptyBuzzState();
  if (!existsSync(file)) return state;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { ownEvents?: unknown; threads?: unknown; cursors?: unknown; windows?: unknown };
    if (Array.isArray(parsed.ownEvents)) {
      state.ownEvents = parsed.ownEvents.filter((id): id is string => typeof id === "string");
    }
    if (typeof parsed.threads === "object" && parsed.threads !== null) {
      for (const [id, root] of Object.entries(parsed.threads)) {
        if (typeof root === "string") state.threads[id] = root;
      }
    }
    if (typeof parsed.cursors === "object" && parsed.cursors !== null) {
      for (const [channel, cursor] of Object.entries(parsed.cursors)) {
        if (typeof cursor === "number" && Number.isFinite(cursor)) state.cursors[channel] = cursor;
      }
    }
    if (typeof parsed.windows === "object" && parsed.windows !== null) {
      for (const [channel, entries] of Object.entries(parsed.windows)) {
        if (Array.isArray(entries)) state.windows[channel] = entries.filter(isWindowEntry);
      }
    }
  } catch {
    return emptyBuzzState();
  }
  return state;
}

/**
 * Read, change and rewrite the state file (owner-only, atomic). The read and the write run under the file's lock, so the
 * sender and the listener, which are different processes, cannot overwrite each other's change. The newest entries are kept
 * within the limits.
 */
function updateBuzzState(file: string, change: (state: BuzzState) => void): void {
  // The lock creates the directory with the default mode, so it is made owner-only first.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  withFileLockSync(
    lockPathFor(file),
    () => {
      const state = readBuzzState(file);
      change(state);
      state.ownEvents = state.ownEvents.slice(-OWN_EVENT_LIMIT);
      const ids = Object.keys(state.threads);
      for (const id of ids.slice(0, Math.max(0, ids.length - THREAD_ROOT_LIMIT))) delete state.threads[id];
      writeSecureJson(file, state);
    },
    { timeoutMs: STATE_LOCK_TIMEOUT_MS },
  );
}

/** Record an event this adapter sent: its replies are delivered, and a later notification can reply under it. */
function recordOwnEvent(file: string, id: string): void {
  updateBuzzState(file, (state) => {
    if (!state.ownEvents.includes(id)) state.ownEvents.push(id);
    state.threads[id] = id;
  });
}

/**
 * Store the read position of a channel: its cursor and, when given, the event just read. Window entries the cursor has
 * moved past are dropped: a restart fetches from the cursor minus the overlap and never asks for anything older.
 */
function saveRead(file: string, channel: string, cursor: number, read?: WindowEntry): void {
  updateBuzzState(file, (state) => {
    state.cursors[channel] = cursor;
    const previous = Object.hasOwn(state.windows, channel) ? state.windows[channel] : [];
    state.windows[channel] = [...previous, ...(read ? [read] : [])].filter((entry) => entry.stamped >= cursor - CURSOR_OVERLAP_S);
  });
}

/** Store a read position; a failed write is logged and the listener keeps reading. */
function storeRead(delivery: Delivery, channel: string, cursor: number, read?: WindowEntry): void {
  try {
    saveRead(delivery.statePath, channel, cursor, read);
  } catch (error) {
    delivery.log(`WARN: buzz could not save read state: ${String(error)}`);
  }
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the `buzz` CLI with argv only (never a shell). The key travels in the child environment only. */
function runBuzz(
  settings: BuzzSettings,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
  timeoutMs: number = CLI_TIMEOUT_MS,
): Promise<CliResult> {
  return new Promise((resolve) => {
    const childEnv: NodeJS.ProcessEnv = { BUZZ_RELAY_URL: settings.relayUrl, BUZZ_PRIVATE_KEY: settings.privateKey };
    if (env.PATH !== undefined) childEnv.PATH = env.PATH;
    if (env.HOME !== undefined) childEnv.HOME = env.HOME;
    const child = spawn("buzz", args, {
      env: childEnv,
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    // The stream decoder carries a multi-byte character split across two chunks; decoding each chunk alone would corrupt it.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdin !== undefined) {
      // A CLI that exits before reading its input makes the write fail with EPIPE; the close handler reports the result.
      child.stdin?.on("error", () => {});
      child.stdin?.end(stdin);
    }
  });
}

/** A short, key-free description of a failed CLI call. */
function cliFailure(settings: BuzzSettings, result: CliResult): string {
  const detail = result.stderr.split(settings.privateKey).join("[redacted]").trim().split("\n")[0] ?? "";
  return `exit ${result.code ?? "none"}${detail ? `: ${detail.slice(0, 200)}` : ""}`;
}

function parseObjects(stdout: string): CliObject[] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed.filter((item): item is CliObject => typeof item === "object" && item !== null) : [];
  } catch {
    return [];
  }
}

/**
 * Publish the payload to the home channel. A reply anchor is resolved to its thread root when it is known. Once the CLI returns
 * the event id the relay has accepted the message: a state write that fails after that is logged, and the send still succeeds.
 */
export async function sendBuzz(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
): Promise<NotificationResult> {
  const settings = buzzSettings(env);
  if (!settings) return { platform: "buzz", success: false, error: "OMC_BUZZ_RELAY_URL and OMC_BUZZ_PRIVATE_KEY must be set" };
  if (!settings.homeChannel) return { platform: "buzz", success: false, error: "OMC_BUZZ_HOME_CHANNEL is not set" };
  const args = ["messages", "send", "--channel", settings.homeChannel, "--content", "-"];
  if (payload.replyThread) {
    // Only an event id this adapter has seen is a Buzz anchor; another platform's thread id is left out.
    const threads = readBuzzState(buzzStatePath()).threads;
    const root = Object.hasOwn(threads, payload.replyThread) ? threads[payload.replyThread] : undefined;
    if (root !== undefined) args.push("--reply-to", root);
  }
  const result = await runBuzz(settings, args, env, payload.message, SEND_TIMEOUT_MS);
  if (result.code !== 0) return { platform: "buzz", success: false, error: `buzz messages send failed: ${cliFailure(settings, result)}` };
  let eventId: unknown;
  try {
    const receipt: unknown = JSON.parse(result.stdout);
    if (typeof receipt === "object" && receipt !== null && (receipt as { accepted?: unknown }).accepted === true) {
      eventId = (receipt as { event_id?: unknown }).event_id;
    }
  } catch {
    eventId = undefined;
  }
  if (typeof eventId !== "string" || eventId.trim() === "") {
    return { platform: "buzz", success: false, error: "buzz messages send returned no accepted event" };
  }
  const id = eventId.trim();
  try {
    recordOwnEvent(buzzStatePath(), id);
  } catch (error) {
    log(`WARN: buzz could not save the sent event id: ${String(error)}`);
  }
  return { platform: "buzz", success: true, messageId: id };
}

/** Resolve after `ms`, or at once when the signal aborts. The abort listener is removed when the timer fires. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The pubkey this listener answers as. A failed lookup is logged and retried until it succeeds or the signal aborts. */
async function identify(
  settings: BuzzSettings,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  log: (message: string) => void,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
): Promise<string | undefined> {
  let retry = 0;
  while (!signal.aborted) {
    const users = await runBuzz(settings, ["users", "get"], env);
    const self = parseObjects(users.stdout)[0]?.pubkey;
    if (users.code === 0 && typeof self === "string" && self !== "") return self.toLowerCase();
    log(`WARN: buzz identity lookup failed, retrying: ${users.code === 0 ? "no pubkey" : cliFailure(settings, users)}`);
    await sleep(IDENTITY_RETRY_MS[Math.min(retry++, IDENTITY_RETRY_MS.length - 1)], signal);
  }
  return undefined;
}

export interface BuzzInboundOptions {
  settings: BuzzSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  /** Environment of the CLI calls (PATH, HOME); defaults to the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Waits between sweeps; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Poll the watched channels and the direct messages until the signal aborts. A channel message is delivered when it
 * addresses this identity by p-tag or replies to a message this adapter published; a direct message always is.
 * Each event is delivered once, by event id, across restarts too; the adapter's own messages are skipped.
 */
export async function runBuzzInbound(options: BuzzInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  const env = options.env ?? process.env;
  const sleep = options.sleep ?? delay;
  const selfPubkey = await identify(settings, env, signal, log, sleep);
  if (selfPubkey === undefined) return;
  const statePath = buzzStatePath();
  const stored = readBuzzState(statePath);
  // Events read in the overlap of a stored cursor were delivered by an earlier run: they are seen, not delivered again.
  const seen = new Set<string>();
  for (const entries of Object.values(stored.windows)) {
    for (const entry of entries) seen.add(entry.id);
  }
  const cursors = new Map<string, number>(Object.entries(stored.cursors));
  // A stored cursor reaches back into the window before this start, once: the first fetch of that channel after a restart.
  const resuming = new Set(cursors.keys());
  // Refused resume reads in a row, per channel; in process memory, so a restart starts the count again.
  const resumeRefusals = new Map<string, number>();
  const directMessages = new Set<string>();
  const startedAt = Math.floor(Date.now() / 1000);
  const delivery: Delivery = { selfPubkey, seen, cursors, startedAt, statePath, log, onMessage };
  let sweep = 0;
  while (!signal.aborted) {
    if (sweep % DM_REFRESH_EVERY === 0) {
      const dms = await runBuzz(settings, ["dms", "list"], env);
      if (dms.code === 0) {
        for (const dm of parseObjects(dms.stdout)) {
          if (typeof dm.dm_id === "string" && dm.dm_id !== "") directMessages.add(dm.dm_id);
        }
      }
    }
    sweep += 1;
    const channels = [...new Set([...(settings.homeChannel ? [settings.homeChannel] : []), ...settings.channels, ...directMessages])];
    for (const channel of channels) {
      if (signal.aborted) return;
      let cursor = cursors.get(channel);
      if (cursor === undefined) {
        // A channel met for the first time starts at the daemon's start, and that start is stored at once: a restart reaches back from it.
        cursor = startedAt;
        cursors.set(channel, cursor);
        storeRead(delivery, channel, cursor);
      }
      // A stored cursor is resumed one overlap before it, with the resume limit; a live cursor never reaches back before the daemon's start.
      const resumed = resuming.has(channel);
      const refusals = resumeRefusals.get(channel) ?? 0;
      const since = resumed ? cursor - CURSOR_OVERLAP_S : Math.max(startedAt, cursor - CURSOR_OVERLAP_S);
      // A refused resume keeps the channel in `resuming`, so the next sweep reads it again with the resume limit; after enough
      // refusals in a row, the read uses the live limit.
      const limit = resumed && refusals < RESUME_REFUSALS_BEFORE_FALLBACK ? RESUME_FETCH_LIMIT : FETCH_LIMIT;
      if (resumed && limit === FETCH_LIMIT) {
        log(`WARN: buzz resume of ${channel} refused ${refusals} times in a row, reading ${FETCH_LIMIT} events`);
      }
      const result = await runBuzz(
        settings,
        ["messages", "get", "--channel", channel, "--limit", String(limit), "--since", String(since)],
        env,
      );
      if (result.code !== 0) {
        if (resumed) {
          const failures = refusals + 1;
          resumeRefusals.set(channel, failures);
          log(`WARN: buzz resume of ${channel} failed (${failures} in a row): ${cliFailure(settings, result)}`);
        } else {
          log(`WARN: buzz messages get failed: ${cliFailure(settings, result)}`);
        }
        continue;
      }
      resuming.delete(channel);
      resumeRefusals.delete(channel);
      const events = parseObjects(result.stdout);
      if (resumed && events.length >= FETCH_LIMIT) {
        log(`WARN: buzz resume of ${channel} returned ${events.length} events; the backlog may be cut, the rest is not fetched`);
      }
      for (const event of events) {
        deliver(event, channel, directMessages.has(channel), delivery);
      }
    }
    if (signal.aborted) return;
    await sleep(POLL_INTERVAL_MS, signal);
  }
}

/** What one event is checked against: this identity, the seen ids, the read cursors, the state file, the log and the handler. */
interface Delivery {
  selfPubkey: string;
  seen: Set<string>;
  /** Newest created_at read per channel; a channel without one starts at `startedAt`. */
  cursors: Map<string, number>;
  startedAt: number;
  statePath: string;
  log: (message: string) => void;
  onMessage: InboundHandler;
}

function deliver(event: CliObject, channel: string, direct: boolean, delivery: Delivery): void {
  const { selfPubkey, seen, cursors, startedAt, statePath, log, onMessage } = delivery;
  const id = typeof event.id === "string" ? event.id : "";
  if (id === "" || seen.has(id)) return;
  seen.add(id);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as string);
  // The sender stamps created_at: a stamp in the future must not move the cursor past messages still to come.
  const stamped = typeof event.created_at === "number" ? event.created_at : 0;
  const cursor = Math.max(cursors.get(channel) ?? startedAt, Math.min(stamped, Math.floor(Date.now() / 1000)));
  cursors.set(channel, cursor);
  // Stored before the handler runs: a restart that follows never delivers this event again.
  storeRead(delivery, channel, cursor, { id, stamped });
  if (Number(event.kind) !== CHAT_KIND) return;
  const pubkey = typeof event.pubkey === "string" ? event.pubkey.toLowerCase() : "";
  const content = typeof event.content === "string" ? event.content : "";
  if (pubkey === "" || pubkey === selfPubkey || content.trim() === "") return;
  const root = nip10Root(event);
  const parent = nip10Parent(event);
  // The state is read now, not when the sweep began: a notification sent during the sweep must already count.
  const addressed = isTaggedTo(event, selfPubkey) || (parent !== undefined && readBuzzState(statePath).ownEvents.includes(parent));
  if (!direct && !addressed) return;
  try {
    updateBuzzState(statePath, (state) => {
      state.threads[id] = root ?? id;
    });
  } catch (error) {
    log(`WARN: buzz could not save reply state: ${String(error)}`);
  }
  onMessage({
    platform: "buzz",
    chat: channel,
    thread: root,
    senderId: pubkey,
    sender: pubkey,
    replyTo: parent,
    messageId: id,
    text: content,
  });
}

export const buzzAdapter: PlatformAdapter = {
  id: "buzz",
  send: (payload) => sendBuzz(payload),
  async startInbound(onMessage, signal, log) {
    const settings = buzzSettings();
    if (!settings) return;
    await runBuzzInbound({ settings, onMessage, signal, log });
  },
};
