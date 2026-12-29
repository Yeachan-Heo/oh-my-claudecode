/**
 * `omc relay enroll`: trades the one-time token of a connector for the bearer secret, and stores the secret in the agent's
 * 0600 secret file. A refused token leaves the file as it was.
 */
import { isAcceptedRelayUrl } from "../notifications/outbox.js";
import { writeRelaySecret } from "./secret-file.js";

export interface EnrollResult {
  enrolled: boolean;
  status: number;
}

const ENROLL_TIMEOUT_MS = 30_000;

export async function enrollRelay(options: {
  url: string;
  token: string;
  secretFile: string;
  fetchImpl?: typeof fetch;
}): Promise<EnrollResult> {
  if (!isAcceptedRelayUrl(options.url)) {
    throw new Error("relay URL must be https, or plain http to a loopback address");
  }
  const response = await (options.fetchImpl ?? fetch)(`${options.url.replace(/\/+$/, "")}/relay/enroll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: options.token }),
    signal: AbortSignal.timeout(ENROLL_TIMEOUT_MS),
  });
  if (response.status !== 200) return { enrolled: false, status: response.status };
  const body = (await response.json()) as { secret?: unknown };
  if (typeof body.secret !== "string" || body.secret === "") {
    throw new Error("the connector answered without a secret");
  }
  writeRelaySecret(options.secretFile, body.secret);
  return { enrolled: true, status: 200 };
}
