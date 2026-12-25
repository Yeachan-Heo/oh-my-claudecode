/**
 * Notification delivery outbox (opt-in: OMC_NOTIFY_OUTBOX=1).
 *
 * A webhook delivery that fails with a network error, 401, 403 or 5xx is
 * written to <notify-outbox>/<id>.json and sent again by drainOutbox(). The id
 * is the X-Request-ID of every attempt, so a receiver can drop a repeat. Custom
 * headers are not queued because they may carry credentials.
 *
 * Idea only, from clawhip (signed HTTP delivery with a stable request id) and
 * claude-mem (file queue with corrupt/ and expired/ folders). No code is copied.
 */
import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { getGlobalOmcStatePath } from "../utils/paths.js";
import { secretsEnvironment } from "./secrets-helper.js";
import { readRelaySecret } from "../relay/secret-file.js";

export const REQUEST_ID_HEADER = "X-Request-ID";
export const SIGNATURE_HEADER = "X-Hub-Signature-256";

const REQUEST_TIMEOUT_MS = 10_000;
const DRAIN_CONCURRENCY = 16;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CORRUPT_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);
const LOOPBACK_LITERAL = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

export type OutboxKind = "notify" | "observation";

export interface OutboxInput {
  kind: OutboxKind;
  url: string;
  method: "POST" | "PUT";
  secretEnv: string | null;
  /** Relay deliveries: the 0600 file that holds the bearer secret, read at send time (the secret is never queued). */
  bearerFile?: string;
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
  pending: number;
}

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

/** Counts of queued, corrupt and expired deliveries. Contains no delivery content. */
export function outboxStatus(): { queued: number; corrupt: number; expired: number } {
  const count = (dir: string): number =>
    existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).length : 0;
  const root = outboxRoot();
  return {
    queued: count(root),
    corrupt: count(join(root, "corrupt")),
    expired: count(join(root, "expired")),
  };
}

/** Writes one delivery to the queue under its id. */
export function enqueueDelivery(id: string, input: OutboxInput, now: number = Date.now()): void {
  const entry: OutboxEntry = { v: 1, id, queuedAt: new Date(now).toISOString(), ...input };
  const root = outboxRoot();
  mkdirSync(root, { recursive: true });
  atomicWriteFileSync(join(root, `${id}.json`), `${JSON.stringify(entry)}\n`);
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
    body: { kind: "observation", session_id: typeof event.session === "string" ? event.session : "", event },
  });
}

function spawnOutboxFlush(): void {
  try {
    const script = `import(${JSON.stringify(import.meta.url)}).then((m) => m.drainOutbox()).catch(() => {});`;
    const child = spawn(process.execPath, ["-e", script], {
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
    (entry.kind === "notify" || entry.kind === "observation") &&
    typeof entry.url === "string" &&
    (entry.method === "POST" || entry.method === "PUT") &&
    (entry.secretEnv === null || typeof entry.secretEnv === "string") &&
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
 * One signed POST (or PUT). The body gets sent_at, so the signed bytes carry the
 * send time. A secret adds X-Hub-Signature-256 over those bytes.
 */
export async function postDelivery(input: {
  id: string;
  url: string;
  method: "POST" | "PUT";
  headers: Record<string, string>;
  body: Record<string, unknown>;
  secret?: string;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const raw = JSON.stringify({ ...input.body, sent_at: new Date().toISOString() });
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

async function deliver(file: string, entry: OutboxEntry, fetchImpl: typeof fetch): Promise<keyof Omit<DrainReport, "expired">> {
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
      secret,
      fetchImpl,
    });
  } catch {
    return "pending";
  }
  await response.arrayBuffer().catch(() => undefined);
  if (response.ok) {
    unlinkSync(file);
    return "sent";
  }
  if (CORRUPT_STATUSES.has(response.status)) {
    quarantine(file, "corrupt");
    return "corrupt";
  }
  return "pending";
}

/**
 * Sends the queued deliveries, oldest first, 16 at a time. 2xx removes the file;
 * 400, 413 and 422 move it to corrupt/; a delivery older than seven days moves to
 * expired/ without a request; anything else stays queued for the next drain.
 */
export async function drainOutbox(options: { fetchImpl?: typeof fetch; now?: number } = {}): Promise<DrainReport> {
  const report: DrainReport = { sent: 0, corrupt: 0, expired: 0, pending: 0 };
  const root = outboxRoot();
  if (!existsSync(root)) return report;
  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;

  const due: Array<{ file: string; entry: OutboxEntry }> = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".json")) continue;
    const file = join(root, name);
    const entry = readEntry(file);
    if (!entry) {
      quarantine(file, "corrupt");
      report.corrupt += 1;
      continue;
    }
    if (now - Date.parse(entry.queuedAt) > MAX_AGE_MS) {
      quarantine(file, "expired");
      report.expired += 1;
      continue;
    }
    due.push({ file, entry });
  }
  due.sort((a, b) => Date.parse(a.entry.queuedAt) - Date.parse(b.entry.queuedAt));

  for (let start = 0; start < due.length; start += DRAIN_CONCURRENCY) {
    const outcomes = await Promise.all(
      due.slice(start, start + DRAIN_CONCURRENCY).map(({ file, entry }) => deliver(file, entry, fetchImpl)),
    );
    for (const outcome of outcomes) report[outcome] += 1;
  }
  return report;
}
