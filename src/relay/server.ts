/**
 * Relay receiver (`omc relay serve`, opt-in). Accepts the signed deliveries of the
 * notification outbox on POST /ingest. A delivery is acknowledged only after its
 * record is written and fsynced.
 *
 * A notification is recorded in the event ledger under event "received" with the
 * sending session as the namespace; the X-Request-ID is the record's event id, so a
 * repeat is recognised. An observation event is written to the observation store
 * first and to the ledger second. Requests are handled one at a time, so the
 * duplicate check cannot race with another delivery.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { verifySignature } from "../factory/listener.js";
import {
  appendEvent as appendLedgerEvent,
  compactLedger,
  hasLedgerRecord,
  type LedgerInput,
} from "../notifications/ledger.js";
import {
  appendEvent as appendObservationRow,
  closeEvents,
  openEvents,
  type ObservationEvent,
} from "../../scripts/lib/observation-store.mjs";
import { getGlobalOmcStatePath } from "../utils/paths.js";

export const RELAY_DEFAULT_PORT = 25295;

const INGEST_PATH = "/ingest";
const SIGNATURE_HEADER = "x-hub-signature-256";
const REQUEST_ID_HEADER = "x-request-id";
const SENT_AT_WINDOW_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;
const RECEIVED_EVENT = "received";
const UNKNOWN_SESSION = "unknown";

export interface RelayOptions {
  secret: string;
  now?: () => number;
  /** Writes one observation event. Defaults to the observation store of the relay. */
  storeObservation?: (event: ObservationEvent) => void;
}

/** A server that handles one request at a time. */
export function createRelayServer(options: RelayOptions): Server {
  const now = options.now ?? Date.now;
  const storeObservation = options.storeObservation ?? storeInRelayObservations;
  let queue: Promise<void> = Promise.resolve();
  return createServer((req, res) => {
    queue = queue
      .then(() => handleRequest(req, res, options.secret, now, storeObservation))
      .catch(() => send(res, 500, { error: "internal error" }));
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  secret: string,
  now: () => number,
  storeObservation: (event: ObservationEvent) => void,
): Promise<void> {
  if (req.method !== "POST" || req.url !== INGEST_PATH) {
    send(res, 404, { error: "not found" });
    return;
  }
  const raw = await readBody(req, MAX_BODY_BYTES);
  if (raw === null) {
    send(res, 413, { error: "payload too large" });
    return;
  }
  if (!verifySignature(secret, raw, headerValue(req, SIGNATURE_HEADER))) {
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
  if (!Number.isFinite(sentAt) || Math.abs(now() - sentAt) > SENT_AT_WINDOW_MS) {
    send(res, 401, { error: "sent_at outside the window" });
    return;
  }

  const ledgerData: LedgerInput = {
    sessionId: typeof body.session_id === "string" && body.session_id !== "" ? body.session_id : UNKNOWN_SESSION,
    eventId: requestId,
    timestamp: body.sent_at,
  };
  try {
    if (body.kind === undefined || body.kind === "notify") {
      const outcome = await appendLedgerEvent(RECEIVED_EVENT, ledgerData);
      acknowledge(res, requestId, outcome === "duplicate");
      if (outcome === "appended") compactAfterAccept(now);
      return;
    }
    if (body.kind === "observation") {
      const event = observationEvent(body.event);
      if (event === null) {
        send(res, 400, { error: "bad observation" });
        return;
      }
      if (hasLedgerRecord(RECEIVED_EVENT, ledgerData)) {
        acknowledge(res, requestId, true);
        return;
      }
      storeObservation(event);
      await appendLedgerEvent(RECEIVED_EVENT, ledgerData);
      acknowledge(res, requestId, false);
      compactAfterAccept(now);
      return;
    }
    send(res, 400, { error: "unknown kind" });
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

/** The body as text, or null when it is larger than the limit (the rest is read and dropped). */
function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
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

function observationEvent(value: unknown): ObservationEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  const nullableString = (field: unknown): boolean => field === null || typeof field === "string";
  const nullableInteger = (field: unknown): boolean => field === null || Number.isInteger(field);
  if (
    typeof event.session !== "string" ||
    event.session === "" ||
    typeof event.tool !== "string" ||
    !Number.isInteger(event.ts) ||
    !nullableString(event.paths) ||
    !nullableString(event.command) ||
    !nullableInteger(event.exit_code) ||
    typeof event.result_tail !== "string"
  ) {
    return null;
  }
  return {
    session: event.session,
    ts: event.ts as number,
    tool: event.tool,
    paths: event.paths as string | null,
    command: event.command as string | null,
    exit_code: event.exit_code as number | null,
    result_tail: event.result_tail,
  };
}

function storeInRelayObservations(event: ObservationEvent): void {
  const db = openEvents(getGlobalOmcStatePath("relay"));
  if (db === null) throw new Error("observation store unavailable");
  try {
    appendObservationRow(db, event);
  } finally {
    closeEvents(db);
  }
}
