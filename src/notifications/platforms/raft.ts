/**
 * Raft adapter: a loopback endpoint that receives content-free wake hints from the Raft agent bridge. Each accepted
 * wake is handed to the listener as a notice, which the route of the "wake" chat delivers into a pane. The bridge
 * and the agent read and reply to messages through the raft CLI; this adapter holds no Raft credentials.
 *
 * Settings come from the environment: OMC_RAFT_PROFILE (the agent profile slug, required), and the switch OMC_RAFT=1.
 * Wakes arrive as the sender "raft-bridge", which the sender gate refuses by default: the owner allows it with
 * OMC_RAFT_ALLOWED_USERS=raft-bridge. A wake reaches a pane only through a reply route for platform "raft", chat "wake"
 * and allowFrom "raft-bridge", and only when the reply listener runs with OMC_REPLY_ROUTES=1.
 * The wake protocol and the bridge invocation follow plugins/platforms/raft/adapter.py in hermes-agent (MIT).
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

export const RAFT_TOKEN_HEADER = "x-raft-bridge-token";
export const RAFT_WAKE_PATH = "/wake";
/** The notice injected for every accepted wake; the agent reads the messages through the raft CLI. */
export const RAFT_WAKE_NOTICE = "Raft: nowe wiadomości, uruchom raft message check";
const RAFT_CHAT = "wake";
const RAFT_SENDER_ID = "raft-bridge";
const MAX_BODY_BYTES = 16_384;
/** Fields that carry message content; a wake with any of them is refused, since wakes are content-free. */
const CONTENT_FIELDS = new Set(["body", "content", "message", "messages", "preview", "snippet", "text"]);
/** Payload fields that identify a wake, in order of preference. */
const WAKE_ID_FIELDS = ["eventId", "attemptId", "messageId", "delivery_id", "wake_id", "id"];
/** Variables the bridge process keeps from the environment; everything else, tokens and keys included, is dropped. */
const BRIDGE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
];

export interface RaftWakeEndpoint {
  url: string;
  token: string;
  close(): Promise<void>;
}

export function raftProfile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OMC_RAFT_PROFILE?.trim() || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasContentField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasContentField);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, item]) => CONTENT_FIELDS.has(key.trim().toLowerCase()) || hasContentField(item),
  );
}

function wakeId(payload: Record<string, unknown>): string {
  for (const field of WAKE_ID_FIELDS) {
    const value = payload[field];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  }
  return `raft-wake-${randomUUID()}`;
}

function tokenMatches(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== "string") return false;
  const given = Buffer.from(header, "utf-8");
  const expected = Buffer.from(token, "utf-8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function reply(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The request body, or undefined when it is larger than MAX_BODY_BYTES (the rest of it is read and discarded). */
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleWake(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  onWake: InboundHandler,
): Promise<void> {
  if (req.method !== "POST" || req.url !== RAFT_WAKE_PATH) {
    reply(res, 404, { ok: false, error: "not_found" });
    req.resume();
    return;
  }
  if (!tokenMatches(req.headers[RAFT_TOKEN_HEADER], token)) {
    reply(res, 401, { ok: false, error: "unauthorized" });
    req.resume();
    return;
  }
  const body = await readBody(req);
  if (body === undefined) {
    reply(res, 413, { ok: false, error: "payload_too_large" });
    return;
  }
  const text = body.toString("utf-8").trim();
  let payload: unknown = {};
  if (text !== "") {
    try {
      payload = JSON.parse(text);
    } catch {
      reply(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
  }
  if (!isRecord(payload)) {
    reply(res, 400, { ok: false, error: "invalid_payload" });
    return;
  }
  if (hasContentField(payload)) {
    reply(res, 400, { ok: false, error: "content_not_allowed" });
    return;
  }
  onWake({
    platform: "raft",
    chat: RAFT_CHAT,
    senderId: RAFT_SENDER_ID,
    sender: "Raft Bridge",
    messageId: wakeId(payload),
    text: RAFT_WAKE_NOTICE,
    // A wake is always meant for the agent, so it counts as a mention in a route that waits for one.
    replyToBot: true,
  });
  reply(res, 202, { ok: true });
}

/**
 * Listen on a loopback port chosen by the system. Every request must carry the token, generated here for this
 * session, in the RAFT_TOKEN_HEADER header; the token is never logged.
 */
export function startRaftWakeEndpoint(onWake: InboundHandler): Promise<RaftWakeEndpoint> {
  const token = randomBytes(32).toString("hex");
  const server = createServer((req, res) => {
    handleWake(req, res, token, onWake).catch(() => {
      if (!res.headersSent) reply(res, 500, { ok: false, error: "internal_error" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}${RAFT_WAKE_PATH}`,
        token,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** The environment of the bridge process: allow-listed variables plus its profile and its channel token. */
export function bridgeEnvironment(env: NodeJS.ProcessEnv, profile: string, token: string): NodeJS.ProcessEnv {
  const bridgeEnv: NodeJS.ProcessEnv = {};
  for (const key of BRIDGE_ENV_KEYS) {
    if (env[key] !== undefined) bridgeEnv[key] = env[key];
  }
  bridgeEnv.RAFT_PROFILE = profile;
  bridgeEnv.RAFT_CHANNEL_TOKEN = token;
  return bridgeEnv;
}

export interface RaftInboundOptions {
  profile: string;
  env: NodeJS.ProcessEnv;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
}

/**
 * Serve the wake endpoint and run `raft agent bridge` against it until the signal aborts. A bridge that exits on its
 * own is logged once and not restarted; the endpoint keeps serving.
 */
export async function runRaftInbound(options: RaftInboundOptions): Promise<void> {
  const { profile, env, onMessage, signal, log } = options;
  const endpoint = await startRaftWakeEndpoint(onMessage);
  const bridge = spawn(
    "raft",
    ["--profile", profile, "agent", "bridge", "--wake-adapter", "wake-channel", "--wake-channel-endpoint", endpoint.url],
    { env: bridgeEnvironment(env, profile, endpoint.token), stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  bridge.stderr?.setEncoding("utf-8");
  bridge.stderr?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      const text = line.trim();
      if (text !== "") log(`raft bridge: ${text.split(endpoint.token).join("***").slice(0, 200)}`);
    }
  });
  bridge.on("error", (error) => log(`WARN: raft bridge failed to start: ${error.message}`));
  bridge.on("exit", (code, exitSignal) => {
    if (!signal.aborted) log(`WARN: raft bridge exited (code ${code ?? exitSignal})`);
  });

  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  bridge.kill("SIGTERM");
  await endpoint.close();
}

/** Outbound notifications are not delivered through Raft: the agent replies through the raft CLI. */
function sendRaft(payload: NotificationPayload): Promise<NotificationResult> {
  return Promise.resolve({
    platform: "raft",
    success: false,
    error: `Raft has no outbound notifications (${payload.event}); the agent replies through the raft CLI`,
  });
}

export const raftAdapter: PlatformAdapter = {
  id: "raft",
  send: sendRaft,
  async startInbound(onMessage, signal, log) {
    const profile = raftProfile();
    if (!profile) {
      log("ERROR: OMC_RAFT_PROFILE is not set; the Raft adapter is not started");
      return;
    }
    await runRaftInbound({ profile, env: process.env, onMessage, signal, log });
  },
};
