/**
 * Notification delivery outbox (opt-in: OMC_NOTIFY_OUTBOX=1).
 *
 * A webhook delivery that fails with a network error, 401, 403 or 5xx is
 * written to <notify-outbox>/<id>.json and sent again by drainOutbox(). The id
 * is the X-Request-ID of every attempt, so a receiver can drop a repeat. Custom
 * headers are not queued because they may carry credentials. A drain claims each
 * file by moving it into sending/ before it sends, so two drains never send the
 * same delivery at the same time.
 *
 * Idea only, from clawhip (signed HTTP delivery with a stable request id) and
 * claude-mem (file queue with corrupt/ and expired/ folders). No code is copied.
 */
import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { getGlobalOmcStatePath } from "../utils/paths.js";
import { secretsEnvironment } from "./secrets-helper.js";
import { redactReplyTokens } from "./redact.js";
import { loadSecretLiterals, maskStoredSecretsIn } from "../../scripts/lib/secret-literals.mjs";
import { readRelaySecret } from "../relay/secret-file.js";
import { offRecordMarkerExists } from "../../scripts/lib/off-record-gate.mjs";

export const REQUEST_ID_HEADER = "X-Request-ID";
export const SIGNATURE_HEADER = "X-Hub-Signature-256";

const REQUEST_TIMEOUT_MS = 10_000;
const DRAIN_CONCURRENCY = 16;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
const DRAIN_INTERVAL_MS = 60 * 1000;
const SENDING_DIR = "sending";
const DRAIN_STAMP = "drain.stamp";
const CORRUPT_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);
const LOOPBACK_LITERAL = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

export type OutboxKind = "notify" | "observation";

export interface OutboxInput {
  kind: OutboxKind;
  url: string;
  method: "POST" | "PUT";
  secretEnv: string | null;
  /** The sessions the delivery belongs to, possibly none. A drain removes the delivery unsent once any of them is off-record. */
  sessionIds: string[];
  /** When the delivery was created. Every attempt sends it as created_at, so the relay files a repeat under the same day. */
  createdAt: string;
  /** Relay deliveries: the 0600 file that holds the bearer secret, read at send time (the secret is never queued). */
  bearerFile?: string;
  /** Set for a webhook body template: the body is sent as written, with no created_at or sent_at added. */
  exactBody?: true;
  body: Record<string, unknown>;
}

export interface OutboxEntry extends OutboxInput {
  v: 1;
  id: string;
  queuedAt: string;
}

export interface DrainReport {
  sent: number;
  corrupt: number;
  expired: number;
  /** An observation the relay refused with 422: removed, not kept, since nothing reads it. */
  refused: number;
  /** A delivery whose session was off-record when it was due: removed, not sent. */
  offRecord: number;
  pending: number;
}

type DeliveryOutcome = keyof Omit<DrainReport, "expired">;

export function outboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_NOTIFY_OUTBOX === "1";
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isLoopbackHttp(parsed: URL): boolean {
  return parsed.protocol === "http:" && LOOPBACK_LITERAL.test(parsed.hostname);
}

/** https always; plain http only to a loopback literal, and only with the switch. */
export function isAcceptedWebhookUrl(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const parsed = parseUrl(url);
  if (parsed === null) return false;
  return parsed.protocol === "https:" || (outboxEnabled(env) && isLoopbackHttp(parsed));
}

/** The remote observation target: https, or plain http to a loopback literal. */
export function isAcceptedRelayUrl(url: string): boolean {
  const parsed = parseUrl(url);
  if (parsed === null) return false;
  return parsed.protocol === "https:" || isLoopbackHttp(parsed);
}

export function outboxRoot(): string {
  return getGlobalOmcStatePath("notify-outbox");
}

/** Counts of queued (including deliveries a running drain has claimed), corrupt and expired deliveries. Contains no delivery content. */
export function outboxStatus(): { queued: number; corrupt: number; expired: number } {
  const count = (dir: string): number =>
    existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).length : 0;
  const root = outboxRoot();
  return {
    queued: count(root) + count(join(root, SENDING_DIR)),
    corrupt: count(join(root, "corrupt")),
    expired: count(join(root, "expired")),
  };
}

/**
 * The sessions of a delivery: the payload's (a graph run, a cron job) and the Claude Code session that sent it, as
 * notify() checks both at send time.
 */
export function deliverySessionIds(payloadSessionId: unknown): string[] {
  return [payloadSessionId, process.env.CLAUDE_CODE_SESSION_ID].filter(
    (id, index, all): id is string => typeof id === "string" && id !== "" && all.indexOf(id) === index,
  );
}

/** Writes one delivery to the queue under its id. */
export function enqueueDelivery(id: string, input: OutboxInput, now: number = Date.now()): void {
  const entry: OutboxEntry = { v: 1, id, queuedAt: new Date(now).toISOString(), ...input };
  const root = outboxRoot();
  mkdirSync(root, { recursive: true });
  atomicWriteFileSync(join(root, `${id}.json`), `${JSON.stringify(entry)}\n`);
}

/** Every string of a queued delivery with the stored secrets and the token shapes masked. */
function maskStrings(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((entry) => maskStrings(entry, mask));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, maskStrings(entry, mask)]));
  }
  return value;
}

/**
 * The copy of a delivery body that may lie on disk until a later drain sends it. Undefined when the secret store cannot
 * be read: there is nothing to mask with, so the delivery is not written.
 */
export function maskedQueueBody(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const secrets = loadSecretLiterals();
  if (secrets.notice !== "" || secrets.withheld !== "") return undefined;
  return maskStrings(body, (text) => redactReplyTokens(maskStoredSecretsIn(text, secrets.literals))) as Record<string, unknown>;
}

/**
 * Queues a delivery and starts a detached drain, so the caller never waits for
 * the network. Never throws: a queue failure must not affect the hook.
 */
export function queueDelivery(id: string, input: OutboxInput): boolean {
  try {
    enqueueDelivery(id, input);
  } catch {
    return false;
  }
  spawnOutboxFlush();
  return true;
}

/**
 * Starts a drain after a successful delivery while deliveries are still queued, so
 * a receiver that is back after an outage gets its backlog on the next success.
 * At most one drain a minute. Never throws.
 */
export function drainAfterSuccess(now: number = Date.now()): void {
  try {
    if (outboxStatus().queued === 0) return;
    const root = outboxRoot();
    const stamp = join(root, DRAIN_STAMP);
    const last = readDrainStamp(stamp);
    if (last !== null && now - last < DRAIN_INTERVAL_MS) return;
    mkdirSync(root, { recursive: true });
    atomicWriteFileSync(stamp, `${now}\n`);
    spawnOutboxFlush();
  } catch {
    // The next queued delivery or the next success starts a drain too.
  }
}

function readDrainStamp(file: string): number | null {
  try {
    const value = Number(readFileSync(file, "utf8"));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Queues one captured observation for the relay (OMC_OBS_REMOTE=1). OMC_OBS_REMOTE_URL
 * names the relay and OMC_OBS_REMOTE_SECRET_ENV names the variable with its secret. The
 * event is already masked by the capture. Returns false when any of these is missing or
 * the URL is not accepted; nothing is queued then.
 */
export function queueObservation(event: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OMC_OBS_REMOTE !== "1") return false;
  const url = env.OMC_OBS_REMOTE_URL;
  const secretEnv = env.OMC_OBS_REMOTE_SECRET_ENV;
  if (url === undefined || secretEnv === undefined || secretEnv === "") return false;
  if (!isAcceptedRelayUrl(url) || resolveSecret(secretEnv) === undefined) return false;
  return queueDelivery(randomUUID(), {
    kind: "observation",
    url,
    method: "POST",
    secretEnv,
    sessionIds: typeof event.session === "string" && event.session !== "" ? [event.session] : [],
    createdAt: new Date().toISOString(),
    body: { kind: "observation", session_id: typeof event.session === "string" ? event.session : "", event },
  });
}

/**
 * Arguments of the flush child for the module at moduleUrl. In the CLI bundle
 * (bridge/cli.cjs) the child runs `relay flush` on that file: importing the bundle
 * would run the whole CLI, and without a subcommand its default action launches
 * Claude Code. In the MCP bundle (bridge/mcp-server.cjs) it runs `relay flush` on
 * the sibling CLI bundle, since importing that bundle would start another MCP
 * server without exporting drainOutbox. Elsewhere (the dist build) the child
 * imports the module and drains it.
 *
 * With chat, the child is the chat queue worker: `relay flush --chat-worker` in the
 * bundles, and elsewhere it imports the sibling chat-outbox module (same extension)
 * and runs its runChatOutbox().
 */
export function flushChildArgs(moduleUrl: string, chat = false): string[] {
  const file = fileURLToPath(moduleUrl);
  const base = basename(file);
  if (basename(dirname(file)) === "bridge" && (base === "cli.cjs" || base === "mcp-server.cjs")) {
    const cli = base === "cli.cjs" ? file : join(dirname(file), "cli.cjs");
    return chat ? [cli, "relay", "flush", "--chat-worker"] : [cli, "relay", "flush"];
  }
  if (chat) {
    const worker = new URL(`chat-outbox${extname(file)}`, moduleUrl).href;
    return ["-e", `import(${JSON.stringify(worker)}).then((m) => m.runChatOutbox()).catch(() => {});`];
  }
  return ["-e", `import(${JSON.stringify(moduleUrl)}).then((m) => m.drainOutbox()).catch(() => {});`];
}

/** Starts the flush child detached: the delivery drain, or with chat the chat queue worker. Never throws. */
export function spawnOutboxFlush(chat = false): void {
  try {
    const child = spawn(process.execPath, flushChildArgs(import.meta.url, chat), {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The next flush sends the queued deliveries.
  }
}

function isEntry(value: unknown): value is OutboxEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    entry.v === 1 &&
    typeof entry.id === "string" &&
    entry.id !== "" &&
    typeof entry.queuedAt === "string" &&
    !Number.isNaN(Date.parse(entry.queuedAt)) &&
    typeof entry.createdAt === "string" &&
    !Number.isNaN(Date.parse(entry.createdAt)) &&
    (entry.kind === "notify" || entry.kind === "observation") &&
    typeof entry.url === "string" &&
    (entry.method === "POST" || entry.method === "PUT") &&
    (entry.secretEnv === null || typeof entry.secretEnv === "string") &&
    (entry.bearerFile === undefined || (typeof entry.bearerFile === "string" && entry.bearerFile !== "")) &&
    (entry.exactBody === undefined || entry.exactBody === true) &&
    Array.isArray(entry.sessionIds) &&
    entry.sessionIds.every((id) => typeof id === "string") &&
    typeof entry.body === "object" &&
    entry.body !== null &&
    !Array.isArray(entry.body)
  );
}

function readEntry(file: string): OutboxEntry | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isEntry(value) ? value : null;
  } catch {
    return null;
  }
}

/** Moves a queue file into corrupt/ or expired/. A file that already moved is left alone. */
function quarantine(file: string, bucket: "corrupt" | "expired"): void {
  try {
    const dir = join(outboxRoot(), bucket);
    mkdirSync(dir, { recursive: true });
    renameSync(file, join(dir, basename(file)));
  } catch {
    // Another drain moved or removed the file.
  }
}

/**
 * Takes a queue file for this drain by moving it into sending/. Returns the claimed
 * path, or null when the file is gone because another drain took it first.
 *
 * The mtime is set to the claim time before the move: a rename keeps the mtime, so a
 * file queued long ago would otherwise sit in sending/ looking abandoned. ENOENT from
 * utimesSync means another drain took the file already, so the claim is lost.
 */
function claim(file: string): string | null {
  const dir = join(outboxRoot(), SENDING_DIR);
  const target = join(dir, basename(file));
  try {
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    utimesSync(file, now, now);
    renameSync(file, target);
  } catch {
    return null;
  }
  return target;
}

/** Returns a claimed file to the queue. A file that is gone is left alone. */
function release(file: string): void {
  try {
    renameSync(file, join(outboxRoot(), basename(file)));
  } catch {
    // Another drain moved or removed the file.
  }
}

/** Returns claims that a drain took and never finished (for example a killed process) to the queue. */
function releaseStaleClaims(nowMs: number): void {
  const dir = join(outboxRoot(), SENDING_DIR);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (nowMs - statSync(file).mtimeMs >= CLAIM_TIMEOUT_MS) release(file);
    } catch {
      // Gone already.
    }
  }
}

/** The HMAC secret named by an environment variable, or undefined when it is not set. */
export function resolveSecret(name: string): string | undefined {
  const value = secretsEnvironment()[name];
  return value === undefined || value === "" ? undefined : value;
}

/** `sha256=<hex>` over the exact bytes of the body. */
export function signBody(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/**
 * One signed POST (or PUT). Unless exactBody is set, the body gets sent_at, so the
 * signed bytes carry the send time. A secret adds X-Hub-Signature-256 over those bytes.
 */
export async function postDelivery(input: {
  id: string;
  url: string;
  method: "POST" | "PUT";
  headers: Record<string, string>;
  body: Record<string, unknown>;
  createdAt: string;
  exactBody?: boolean;
  secret?: string;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const raw = input.exactBody
    ? JSON.stringify(input.body)
    : JSON.stringify({ ...input.body, created_at: input.createdAt, sent_at: new Date().toISOString() });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...input.headers,
    [REQUEST_ID_HEADER]: input.id,
  };
  if (input.secret !== undefined) headers[SIGNATURE_HEADER] = signBody(input.secret, raw);
  return (input.fetchImpl ?? fetch)(input.url, {
    method: input.method,
    headers,
    body: raw,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function deliver(entry: OutboxEntry, fetchImpl: typeof fetch): Promise<DeliveryOutcome> {
  // The only send of a queued delivery: a session that is off-record sends nothing, queued copies included. The marker
  // decides, not the switch of this process: a drain may run outside Claude Code, where the switch is not set.
  if (entry.sessionIds.some((id) => offRecordMarkerExists(id))) return "offRecord";
  let secret: string | undefined;
  if (entry.secretEnv !== null) {
    secret = resolveSecret(entry.secretEnv);
    // Without the secret the delivery waits: a retry cannot be signed yet.
    if (secret === undefined) return "pending";
  }
  const headers: Record<string, string> = {};
  if (entry.bearerFile !== undefined) {
    const bearer = readRelaySecret(entry.bearerFile);
    if (bearer === undefined) return "pending";
    headers.Authorization = `Bearer ${bearer}`;
  }
  let response: Response;
  try {
    response = await postDelivery({
      id: entry.id,
      url: entry.url,
      method: entry.method,
      headers,
      body: entry.body,
      createdAt: entry.createdAt,
      exactBody: entry.exactBody,
      secret,
      fetchImpl,
    });
  } catch {
    return "pending";
  }
  if (response.ok && entry.bearerFile !== undefined) {
    // A relay send counts only when the connector confirms it, as in the first attempt.
    const data = (await response.json().catch(() => null)) as { success?: unknown } | null;
    return data?.success === true ? "sent" : "pending";
  }
  await response.arrayBuffer().catch(() => undefined);
  if (response.ok) return "sent";
  if (response.status === 422 && entry.kind === "observation") return "refused";
  if (CORRUPT_STATUSES.has(response.status)) return "corrupt";
  return "pending";
}

/** The claimed file follows its outcome: sent, refused and offRecord are removed, corrupt is quarantined, pending goes back to the queue. */
function settle(file: string, outcome: DeliveryOutcome): void {
  if (outcome === "corrupt") {
    quarantine(file, "corrupt");
    return;
  }
  if (outcome === "pending") {
    release(file);
    return;
  }
  try {
    unlinkSync(file);
  } catch {
    // Another drain released and removed it already.
  }
}

/**
 * Sends the queued deliveries, oldest first, 16 at a time. Each batch is claimed
 * just before it is sent, so concurrent drains send each delivery once, and a drain
 * that runs long never holds claims old enough to look abandoned. 2xx removes the
 * file; 400, 413 and 422 move it to corrupt/, except that a 422 for an observation
 * removes it (refused); a delivery older than seven days moves
 * to expired/ without a request; a delivery whose session is off-record is removed without a request;
 * anything else returns to the queue for the next drain.
 * A claim that a drain left unfinished for ten minutes returns to the queue too.
 */
export async function drainOutbox(options: { fetchImpl?: typeof fetch; now?: number } = {}): Promise<DrainReport> {
  const report: DrainReport = { sent: 0, corrupt: 0, expired: 0, refused: 0, offRecord: 0, pending: 0 };
  const root = outboxRoot();
  if (!existsSync(root)) return report;
  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  releaseStaleClaims(Date.now());

  // Lists the queue without claiming it. An unreadable file is claimed here and quarantined
  // only if it is still unreadable after the claim; a file that is gone (another drain took it)
  // fails the claim and is left alone.
  const queued: Array<{ file: string; entry: OutboxEntry }> = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".json")) continue;
    const file = join(root, name);
    const entry = readEntry(file);
    if (entry) {
      queued.push({ file, entry });
      continue;
    }
    const claimed = claim(file);
    if (claimed === null) continue;
    // The read above can miss a file that another drain had claimed and released again
    // before this claim. Read it once more after the claim: only a file that is still
    // unreadable is quarantined.
    const reread = readEntry(claimed);
    if (reread !== null) {
      release(claimed);
      queued.push({ file, entry: reread });
      continue;
    }
    quarantine(claimed, "corrupt");
    report.corrupt += 1;
  }
  queued.sort((a, b) => Date.parse(a.entry.queuedAt) - Date.parse(b.entry.queuedAt));

  for (let start = 0; start < queued.length; start += DRAIN_CONCURRENCY) {
    const batch: Array<{ file: string; entry: OutboxEntry }> = [];
    for (const { file, entry } of queued.slice(start, start + DRAIN_CONCURRENCY)) {
      const claimed = claim(file);
      if (claimed === null) continue;
      if (now - Date.parse(entry.queuedAt) > MAX_AGE_MS) {
        quarantine(claimed, "expired");
        report.expired += 1;
        continue;
      }
      batch.push({ file: claimed, entry });
    }
    const outcomes = await Promise.all(
      batch.map(async ({ file, entry }) => {
        const outcome = await deliver(entry, fetchImpl);
        settle(file, outcome);
        return outcome;
      }),
    );
    for (const outcome of outcomes) report[outcome] += 1;
  }
  return report;
}
