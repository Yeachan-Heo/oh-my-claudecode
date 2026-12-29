/**
 * Relay receiver (`omc relay serve`, opt-in). Accepts the signed deliveries of the
 * notification outbox on POST /ingest. A delivery is acknowledged only after its
 * record is written and fsynced.
 *
 * A notification is recorded in the event ledger under event "received" with the
 * sending session as the namespace. The X-Request-ID is the record's event id, so a
 * repeat is recognised, and created_at (set by the sender once, on every attempt) is
 * the record's timestamp, so a repeat sent on another day is recognised too.
 *
 * Observation deliveries are refused with 422: nothing reads them yet, so none are
 * stored. The sender does not retry a 422.
 *
 * A body is read and its signature checked as its request arrives. Only the
 * duplicate check and the write run one at a time, so a slow or abandoned upload
 * never holds up another delivery.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { verifySignature } from "../lib/hmac-signature.js";
import { appendEvent as appendLedgerEvent, compactLedger, type LedgerInput } from "../notifications/ledger.js";

export const RELAY_DEFAULT_PORT = 25295;

const INGEST_PATH = "/ingest";
const SIGNATURE_HEADER = "x-hub-signature-256";
const REQUEST_ID_HEADER = "x-request-id";
const SENT_AT_WINDOW_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 256 * 1024;
const BODY_TIMEOUT_MS = 10 * 1000;
const REQUEST_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;
const RECEIVED_EVENT = "received";
const UNKNOWN_SESSION = "unknown";

export interface RelayOptions {
  secret: string;
  now?: () => number;
  /** How long a body may take to arrive before the request is answered 408. */
  bodyTimeoutMs?: number;
}

type BodyRead = { kind: "ok"; raw: string } | { kind: "too-large" } | { kind: "timeout" } | { kind: "aborted" };

interface RequestSettings {
  secret: string;
  now: () => number;
  bodyTimeoutMs: number;
}

/** Runs one task after the tasks queued before it. */
type Serialized = <T>(task: () => Promise<T>) => Promise<T>;

/** A server whose duplicate checks and writes run one at a time. */
export function createRelayServer(options: RelayOptions): Server {
  const settings: RequestSettings = {
    secret: options.secret,
    now: options.now ?? Date.now,
    bodyTimeoutMs: options.bodyTimeoutMs ?? BODY_TIMEOUT_MS,
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serialized: Serialized = (task) => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };
  return createServer((req, res) => {
    handleRequest(req, res, settings, serialized).catch(() => send(res, 500, { error: "internal error" }));
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  settings: RequestSettings,
  serialized: Serialized,
): Promise<void> {
  if (req.method !== "POST" || req.url !== INGEST_PATH) {
    send(res, 404, { error: "not found" });
    return;
  }
  const read = await readBody(req, MAX_BODY_BYTES, settings.bodyTimeoutMs);
  if (read.kind === "aborted") return;
  if (read.kind === "timeout") {
    res.setHeader("Connection", "close");
    send(res, 408, { error: "body timeout" });
    return;
  }
  if (read.kind === "too-large") {
    send(res, 413, { error: "payload too large" });
    return;
  }
  const raw = read.raw;
  if (!verifySignature(settings.secret, raw, headerValue(req, SIGNATURE_HEADER))) {
    send(res, 401, { error: "bad signature" });
    return;
  }
  const requestId = headerValue(req, REQUEST_ID_HEADER);
  if (requestId === undefined || !REQUEST_ID_SHAPE.test(requestId)) {
    send(res, 400, { error: "bad request id" });
    return;
  }
  const body = parseObject(raw);
  if (body === null) {
    send(res, 400, { error: "bad body" });
    return;
  }
  const sentAt = typeof body.sent_at === "string" ? Date.parse(body.sent_at) : Number.NaN;
  if (!Number.isFinite(sentAt) || Math.abs(settings.now() - sentAt) > SENT_AT_WINDOW_MS) {
    send(res, 401, { error: "sent_at outside the window" });
    return;
  }
  const createdAt = body.created_at;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) {
    send(res, 400, { error: "bad created_at" });
    return;
  }
  if (body.kind === "observation") {
    send(res, 422, { error: "observation refused: the relay has no reader for observations" });
    return;
  }
  if (body.kind !== undefined && body.kind !== "notify") {
    send(res, 400, { error: "unknown kind" });
    return;
  }

  const ledgerData: LedgerInput = {
    sessionId: typeof body.session_id === "string" && body.session_id !== "" ? body.session_id : UNKNOWN_SESSION,
    eventId: requestId,
    timestamp: createdAt,
  };
  try {
    const outcome = await serialized(async () => {
      const result = await appendLedgerEvent(RECEIVED_EVENT, ledgerData);
      if (result === "appended") compactAfterAccept(settings.now);
      return result;
    });
    acknowledge(res, requestId, outcome === "duplicate");
  } catch {
    // Nothing is acknowledged, so the sender keeps the delivery queued.
    send(res, 503, { error: "not stored" });
  }
}

function acknowledge(res: ServerResponse, requestId: string, duplicate: boolean): void {
  send(res, 200, duplicate ? { ack: requestId, duplicate: true } : { ack: requestId });
}

/** Compacts the ledger once a record is accepted; compactLedger itself runs at most once an hour. Best effort: the sender already has its answer. */
function compactAfterAccept(now: () => number): void {
  try {
    compactLedger(now());
  } catch {
    // Compaction failure changes nothing for the sender.
  }
}

function send(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * The whole body. Ends as too-large past the limit (the rest is read and dropped), as
 * timeout after timeoutMs, and as aborted when the sender goes away before the end.
 */
function readBody(req: IncomingMessage, limit: number, timeoutMs: number): Promise<BodyRead> {
  return new Promise<BodyRead>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    // A promise settles once, so the first of end, timeout and abort decides the result.
    // The caller answers a timeout (the socket must stay open for that answer).
    const timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    const gone = (): void => {
      clearTimeout(timer);
      resolve({ kind: "aborted" });
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      resolve(size > limit ? { kind: "too-large" } : { kind: "ok", raw: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("aborted", gone);
    req.on("close", gone);
    req.on("error", gone);
  });
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
