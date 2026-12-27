/* global process, console, fetch, AbortSignal, URL */
/**
 * Owner probe for a running relay connector. It reads the capabilities, sends one test message through the connector,
 * and reads the inbound buffer once. Run it by hand against a connector that holds real platform tokens; it is not run
 * by the test suite.
 *
 *   node scripts/relay-probe.mjs <connector-url> <secret-file> [platform] [target]
 *
 * The secret file is the 0600 file that `omc relay enroll` writes. The secret is never printed.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const TIMEOUT_MS = 30_000;

async function call(base, secret, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${secret}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function main() {
  const [rawUrl, secretFile, platform = "telegram", target = ""] = process.argv.slice(2);
  if (!rawUrl || !secretFile) {
    console.error("usage: node scripts/relay-probe.mjs <connector-url> <secret-file> [platform] [target]");
    return 2;
  }
  const base = rawUrl.replace(/\/+$/, "");
  const secret = JSON.parse(readFileSync(secretFile, "utf-8")).secret;
  if (typeof secret !== "string" || secret === "") {
    console.error("the secret file holds no secret; run omc relay enroll first");
    return 2;
  }
  const url = new URL(base);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/.test(url.hostname))) {
    console.error("the connector URL must be https, or plain http to loopback");
    return 2;
  }

  const capabilities = await call(base, secret, "/relay/capabilities");
  const sent = await call(base, secret, "/relay/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      platform,
      target,
      text: "omc relay probe: this message can be ignored",
      idempotency_key: randomUUID(),
    }),
  });
  const inbound = await call(base, secret, "/relay/inbound?after=0&wait=0");
  console.log(
    JSON.stringify(
      {
        capabilities: { status: capabilities.status, supported_ops: capabilities.body.supported_ops ?? null },
        send: { status: sent.status, success: sent.body.success ?? false, message_id: sent.body.message_id ?? null },
        inbound: { status: inbound.status, records: Array.isArray(inbound.body.messages) ? inbound.body.messages.length : 0 },
      },
      null,
      2,
    ),
  );
  return capabilities.status === 200 && sent.status === 200 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`relay probe failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
