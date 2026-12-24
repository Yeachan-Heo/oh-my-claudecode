/**
 * Matrix adapter: publishes notifications to one room through the client-server API and reads /sync for inbound
 * messages. Settings come from the environment: OMC_MATRIX_HOMESERVER_URL, OMC_MATRIX_TOKEN (access token),
 * OMC_MATRIX_ROOM_ID (room that receives notifications), OMC_MATRIX_E2EE_MODE (off, optional or required).
 * Only "off" has an encrypted-room path in this build: "required" refuses to run, "optional" runs unencrypted with a warning.
 * In rooms the bot answers only when mentioned or when replied to one of its notifications; direct messages always count. A thumbs up or down on an approval
 * notification is an approval decision. The sync position is stored, so a restart resumes from it.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { lookupByMessageId } from "../session-registry.js";
import { writeSecureJson } from "./secure-json.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

const API = "/_matrix/client/v3";
/** Long-poll window of one /sync request, in milliseconds. */
const SYNC_TIMEOUT_MS = 30000;
/** Reconnect pauses after a failed request, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** Statuses after which the loop stops: the token is rejected or lacks access. */
const STOP_STATUSES = new Set([401, 403]);
/** Time limit of one publication, in milliseconds. */
const SEND_TIMEOUT_MS = 10000;
const REACTION_DECISIONS = new Map<string, "approve" | "deny">([
  ["👍", "approve"],
  ["👎", "deny"],
]);

export type MatrixE2eeMode = "off" | "optional" | "required";

export interface MatrixSettings {
  homeserverUrl: string;
  token: string;
  roomId?: string;
  e2eeMode: MatrixE2eeMode;
}

/** Settings from the environment, or null when the homeserver or the token is not set. Throws on an unknown E2EE mode. */
export function matrixSettings(env: NodeJS.ProcessEnv = process.env): MatrixSettings | null {
  const homeserverUrl = env.OMC_MATRIX_HOMESERVER_URL?.trim().replace(/\/+$/, "");
  const token = env.OMC_MATRIX_TOKEN?.trim();
  if (!homeserverUrl || !token) return null;
  const mode = env.OMC_MATRIX_E2EE_MODE?.trim() || "off";
  if (mode !== "off" && mode !== "optional" && mode !== "required") {
    throw new Error("OMC_MATRIX_E2EE_MODE must be off, optional or required");
  }
  return { homeserverUrl, token, roomId: env.OMC_MATRIX_ROOM_ID?.trim() || undefined, e2eeMode: mode };
}

export type EncryptionCheck = { ok: true; warning?: string } | { ok: false; error: string };

/** The E2EE mode decides whether the adapter may run: required refuses, optional runs with a warning. */
export function matrixEncryptionCheck(settings: Pick<MatrixSettings, "e2eeMode">): EncryptionCheck {
  if (settings.e2eeMode === "required") {
    return {
      ok: false,
      error: "OMC_MATRIX_E2EE_MODE=required, but no end-to-end encryption library is available in this build",
    };
  }
  if (settings.e2eeMode === "optional") {
    return { ok: true, warning: "Matrix end-to-end encryption is not available; messages are sent and read unencrypted" };
  }
  return { ok: true };
}

/** A thumbs up approves and a thumbs down denies; the variation selector is ignored. */
export function reactionDecision(key: string): "approve" | "deny" | null {
  return REACTION_DECISIONS.get(key.replace(/\uFE0F/g, "")) ?? null;
}

function requestHeaders(settings: MatrixSettings): Record<string, string> {
  return { Authorization: `Bearer ${settings.token}` };
}

/** Publish the payload to the notification room; a single publication with the event id as the message id. */
export async function sendMatrix(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  let settings: MatrixSettings | null;
  try {
    settings = matrixSettings(env);
  } catch (error) {
    return { platform: "matrix", success: false, error: String(error) };
  }
  if (!settings) {
    return { platform: "matrix", success: false, error: "OMC_MATRIX_HOMESERVER_URL and OMC_MATRIX_TOKEN are not set" };
  }
  if (!settings.roomId) {
    return { platform: "matrix", success: false, error: "OMC_MATRIX_ROOM_ID is not set" };
  }
  const check = matrixEncryptionCheck(settings);
  if (!check.ok) return { platform: "matrix", success: false, error: check.error };
  const url = `${settings.homeserverUrl}${API}/rooms/${encodeURIComponent(settings.roomId)}/send/m.room.message/${randomUUID()}`;
  try {
    const response = await fetchImpl(url, {
      method: "PUT",
      headers: { ...requestHeaders(settings), "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "m.text", body: payload.message }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { platform: "matrix", success: false, error: `matrix publish failed: HTTP ${response.status}` };
    }
    const eventId = ((await readJson(response)) as { event_id?: unknown } | undefined)?.event_id;
    if (typeof eventId !== "string") {
      return { platform: "matrix", success: false, error: "matrix publish failed: no event id in the response" };
    }
    return { platform: "matrix", success: true, messageId: eventId };
  } catch (error) {
    return { platform: "matrix", success: false, error: `matrix publish failed: ${String(error)}` };
  }
}

/** Where the sync position is kept between runs; it holds no credential. */
export function matrixSyncStorePath(): string {
  return getGlobalOmcStatePath("notify", "matrix-sync.json");
}

/** The stored sync position, with the homeserver and the account it was read from: another pair starts a new baseline. */
export interface MatrixSyncPosition {
  homeserverUrl: string;
  userId: string;
  since: string;
}

export interface MatrixSyncStore {
  load(): MatrixSyncPosition | undefined;
  save(position: MatrixSyncPosition): void;
  /** Forgets the stored position, so the next sync is a new baseline. */
  clear(): void;
}

export function fileSyncStore(path: string = matrixSyncStorePath()): MatrixSyncStore {
  return {
    load() {
      if (!existsSync(path)) return undefined;
      try {
        const value = JSON.parse(readFileSync(path, "utf-8")) as Partial<Record<keyof MatrixSyncPosition, unknown>>;
        const { homeserverUrl, userId, since } = value;
        return typeof homeserverUrl === "string" && typeof userId === "string" && typeof since === "string" && since !== ""
          ? { homeserverUrl, userId, since }
          : undefined;
      } catch {
        return undefined;
      }
    },
    save(position) {
      writeSecureJson(path, position);
    },
    clear() {
      rmSync(path, { force: true });
    },
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

interface MatrixEvent {
  type?: unknown;
  event_id?: unknown;
  sender?: unknown;
  content?: MatrixContent;
}

interface MatrixContent {
  msgtype?: unknown;
  body?: unknown;
  "m.relates_to"?: {
    rel_type?: unknown;
    event_id?: unknown;
    key?: unknown;
    "m.in_reply_to"?: { event_id?: unknown };
  };
  "m.mentions"?: { user_ids?: unknown };
}

interface SyncBody {
  next_batch?: unknown;
  rooms?: { join?: Record<string, { timeline?: { events?: unknown } } | undefined> };
  account_data?: { events?: unknown };
}

/** Rooms of the m.direct account data: every room id listed for any user. */
function directRoomIds(accountData: SyncBody["account_data"]): Set<string> | undefined {
  const events = accountData?.events;
  if (!Array.isArray(events)) return undefined;
  const direct = events.find(
    (event): event is { type: string; content: Record<string, unknown> } =>
      typeof event === "object" && event !== null && (event as { type?: unknown }).type === "m.direct",
  );
  if (!direct) return undefined;
  return new Set(
    Object.values(direct.content).flatMap((rooms) =>
      Array.isArray(rooms) ? rooms.filter((room): room is string => typeof room === "string") : [],
    ),
  );
}

/**
 * The direct-message rooms, read once at start: an incremental sync carries account data only when it changed, so a
 * restart that resumes from a stored position would otherwise miss them. A 404 means no direct rooms; any other failure
 * returns undefined and is logged, so the caller reads it again.
 */
async function readDirectRooms(
  get: (path: string) => Promise<Response>,
  userId: string,
  log: (message: string) => void,
): Promise<Set<string> | undefined> {
  try {
    const response = await get(`/user/${encodeURIComponent(userId)}/account_data/m.direct`);
    if (response.status === 404) return new Set();
    if (!response.ok) {
      log(`WARN: matrix m.direct returned HTTP ${response.status}`);
      return undefined;
    }
    return directRoomIds({ events: [{ type: "m.direct", content: await readJson(response) }] }) ?? new Set();
  } catch (error) {
    log(`WARN: matrix m.direct request failed: ${String(error)}`);
    return undefined;
  }
}

/** A regular expression source for the user id as a whole token: not the start of a longer id or of a longer domain. */
function userIdPattern(selfId: string): string {
  const escaped = selfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-]|:[A-Za-z0-9])`;
}

function bodyNamesId(body: string, selfId: string): boolean {
  return new RegExp(userIdPattern(selfId)).test(body);
}

/** The reply fallback that clients put before a quoted reply: the lines starting with ">" and the blank line after them. */
function withoutReplyFallback(body: string): string {
  const lines = body.split("\n");
  let start = 0;
  while (start < lines.length && lines[start].startsWith(">")) start++;
  if (start === 0) return body;
  if (lines[start] === "") start++;
  return lines.slice(start).join("\n");
}

/** The text without a leading mention of the bot: "@omc:server approve" and "@omc:server: approve" are both "approve". */
function withoutLeadingMention(text: string, selfId: string): string {
  return text.replace(new RegExp(`^\\s*${userIdPattern(selfId)}:?\\s*`), "");
}

function mentions(body: string, content: MatrixContent, selfId: string): boolean {
  const userIds = content["m.mentions"]?.user_ids;
  if (Array.isArray(userIds) && userIds.includes(selfId)) return true;
  return bodyNamesId(body, selfId);
}

/** One sync event as an inbound message, or undefined when the event is not a decision or a message to take. */
function inboundOf(
  event: MatrixEvent,
  roomId: string,
  direct: boolean,
  selfId: string,
  isApprovalTarget: (eventId: string) => boolean,
  isNotificationReply: (eventId: string) => boolean,
): InboundMessage | undefined {
  if (typeof event.event_id !== "string" || typeof event.sender !== "string" || event.sender === selfId) return undefined;
  const content = event.content ?? {};
  const relates = content["m.relates_to"];
  const base = { platform: "matrix" as const, chat: roomId, senderId: event.sender, sender: event.sender, messageId: event.event_id };
  if (event.type === "m.reaction") {
    if (relates?.rel_type !== "m.annotation" || typeof relates.event_id !== "string" || typeof relates.key !== "string") {
      return undefined;
    }
    const decision = reactionDecision(relates.key);
    if (decision === null || !isApprovalTarget(relates.event_id)) return undefined;
    return { ...base, text: decision, replyTo: relates.event_id };
  }
  if (event.type !== "m.room.message") return undefined;
  if (content.msgtype !== "m.text" || typeof content.body !== "string") return undefined;
  if (relates?.rel_type === "m.replace") return undefined;
  const replyTo = relates?.["m.in_reply_to"]?.event_id;
  const body = typeof replyTo === "string" ? withoutReplyFallback(content.body) : content.body;
  // A reply to a notification this adapter sent is addressed to the bot, even when the client adds no mention.
  const answersNotification = typeof replyTo === "string" && isNotificationReply(replyTo);
  if (!direct && !answersNotification && !mentions(body, content, selfId)) return undefined;
  // Every message taken here is addressed to the bot: a direct message or one that names it.
  return {
    ...base,
    text: withoutLeadingMention(body, selfId),
    replyToBot: true,
    ...(typeof replyTo === "string" ? { replyTo } : {}),
  };
}

export interface MatrixInboundOptions {
  settings: MatrixSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  syncStore: MatrixSyncStore;
  /** True for the id of a message that is an approval notification; reactions on other messages are dropped. */
  isApprovalTarget: (eventId: string) => boolean;
  /** True for the id of a message this adapter sent as a notification; a reply to one counts as addressed to the bot. */
  isNotificationReply?: (eventId: string) => boolean;
  fetchImpl?: typeof fetch;
  /** Waits between retries; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Read /sync until the signal aborts. The first sync without a stored position is a baseline: its timeline is not
 * delivered. Later syncs resume from the stored position, so messages sent while OMC was stopped are read on restart.
 * A 401 or 403 ends the loop with one log line; other failures retry after RETRY_DELAYS_MS.
 */
export async function runMatrixInbound(options: MatrixInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, syncStore, isApprovalTarget } = options;
  const isNotificationReply = options.isNotificationReply ?? (() => false);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const check = matrixEncryptionCheck(settings);
  if (!check.ok) throw new Error(check.error);
  if (check.warning) log(`WARN: ${check.warning}`);

  let failures = 0;
  const pause = () => sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
  const get = (path: string, query?: URLSearchParams) => {
    const suffix = query && query.toString() !== "" ? `?${query}` : "";
    return fetchImpl(`${settings.homeserverUrl}${API}${path}${suffix}`, { headers: requestHeaders(settings), signal });
  };

  let selfId: string | undefined;
  let directRooms = new Set<string>();
  let since: string | undefined;
  while (!signal.aborted) {
    let response: Response;
    try {
      if (selfId === undefined) {
        response = await get("/account/whoami");
      } else {
        const query = new URLSearchParams({ timeout: String(SYNC_TIMEOUT_MS) });
        if (since !== undefined) query.set("since", since);
        response = await get("/sync", query);
      }
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: matrix request failed: ${String(error)}`);
      await pause();
      continue;
    }
    if (STOP_STATUSES.has(response.status)) {
      log(`ERROR: matrix stopped: HTTP ${response.status}`);
      return;
    }
    if (response.status === 400 && since !== undefined) {
      log("WARN: matrix rejected the stored sync position; starting a new baseline");
      syncStore.clear();
      since = undefined;
      continue;
    }
    if (!response.ok) {
      log(`WARN: matrix request returned HTTP ${response.status}`);
      await pause();
      continue;
    }
    failures = 0;

    const body = await readJson(response);
    if (selfId === undefined) {
      const userId = ((body as { user_id?: unknown } | undefined)?.user_id);
      if (typeof userId !== "string") {
        log("WARN: matrix whoami returned no user id");
        await pause();
        continue;
      }
      // The identity is kept only once m.direct has been read: a failed read is retried with the next whoami.
      const direct = await readDirectRooms(get, userId, log);
      if (direct === undefined) {
        await pause();
        continue;
      }
      selfId = userId;
      directRooms = direct;
      const stored = syncStore.load();
      const matches = stored !== undefined && stored.homeserverUrl === settings.homeserverUrl && stored.userId === userId;
      if (stored !== undefined && !matches) {
        log("WARN: matrix sync position belongs to another homeserver or account; starting a new baseline");
      }
      since = matches ? stored.since : undefined;
      continue;
    }
    const sync = (body ?? {}) as SyncBody;
    if (typeof sync.next_batch !== "string") {
      log("WARN: matrix sync returned no next_batch");
      await pause();
      continue;
    }
    directRooms = directRoomIds(sync.account_data) ?? directRooms;
    if (since !== undefined) {
      for (const [roomId, room] of Object.entries(sync.rooms?.join ?? {})) {
        const events = room?.timeline?.events;
        if (!Array.isArray(events)) continue;
        for (const event of events as MatrixEvent[]) {
          const message = inboundOf(event, roomId, directRooms.has(roomId), selfId, isApprovalTarget, isNotificationReply);
          if (message) onMessage(message);
        }
      }
    }
    since = sync.next_batch;
    syncStore.save({ homeserverUrl: settings.homeserverUrl, userId: selfId, since });
  }
}

export const matrixAdapter: PlatformAdapter = {
  id: "matrix",
  send: (payload) => sendMatrix(payload),
  async startInbound(onMessage, signal, log) {
    const settings = matrixSettings();
    if (!settings) return;
    await runMatrixInbound({
      settings,
      onMessage,
      signal,
      log,
      syncStore: fileSyncStore(),
      isApprovalTarget: (eventId) => lookupByMessageId("matrix", eventId)?.approvalRef !== undefined,
      isNotificationReply: (eventId) => Boolean(lookupByMessageId("matrix", eventId)),
    });
  },
};
