import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PROBE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "notify-probe.mjs");

/** Replaces fetch in the probe process: FAKE_NET=1 fails with an error whose message holds the password. */
const PRELOAD = `
globalThis.fetch = async () => {
  if (process.env.FAKE_NET === "1") {
    const error = new TypeError("request to login failed with bot-secret");
    throw error;
  }
  return new Response(process.env.FAKE_BODY ?? "{}", { status: Number(process.env.FAKE_STATUS ?? 200) });
};
`;

const TEAMS = { OMC_TEAMS_APP_ID: "app-1", OMC_TEAMS_APP_PASSWORD: "bot-secret", OMC_TEAMS_TENANT_ID: "tenant-1" };

let preloadUrl: string;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "notify-probe-"));
  const preload = join(dir, "fake-fetch.mjs");
  writeFileSync(preload, PRELOAD);
  preloadUrl = pathToFileURL(preload).href;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function probe(target: string, env: Record<string, string>): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ["--import", preloadUrl, PROBE, target], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("scripts/notify-probe.mjs", () => {
  it("exits 2 and names the variables when the Teams variables are missing", () => {
    const result = probe("teams", {});
    expect(result.status).toBe(2);
    expect(result.output).toContain("OMC_TEAMS_APP_ID");
  });

  it("refuses a password with a space inside, without printing it", () => {
    const result = probe("teams", { ...TEAMS, OMC_TEAMS_APP_PASSWORD: "bot secret" });
    expect(result.status).toBe(2);
    expect(result.output).not.toContain("bot secret");
  });

  it("refuses a password with a line break inside, without printing it", () => {
    const result = probe("teams", { ...TEAMS, OMC_TEAMS_APP_PASSWORD: "bot\nsecret" });
    expect(result.status).toBe(2);
    expect(result.output).not.toContain("bot\nsecret");
  });

  it("prints the HTTP status and no secret when Teams refuses the credentials", () => {
    const result = probe("teams", { ...TEAMS, FAKE_STATUS: "401", FAKE_BODY: '{"error":"invalid_client"}' });
    expect(result.status).toBe(1);
    expect(result.output).toContain("teams: HTTP 401 invalid_client");
    expect(result.output).not.toContain("bot-secret");
  });

  it("reports success for an issued token without printing it", () => {
    const result = probe("teams", { ...TEAMS, FAKE_STATUS: "200", FAKE_BODY: '{"access_token":"issued-token-value","expires_in":3599}' });
    expect(result.status).toBe(0);
    expect(result.output).toContain("teams: ok, token issued for tenant-1, expires in 3599 s");
    expect(result.output).not.toContain("issued-token-value");
  });

  it("prints the error name only when the request itself fails", () => {
    const result = probe("teams", { ...TEAMS, FAKE_NET: "1" });
    expect(result.status).toBe(1);
    expect(result.output).toContain("teams: request failed: TypeError");
    expect(result.output).not.toContain("bot-secret");
  });

  it("exits 2 when the WhatsApp Cloud variables are missing", () => {
    expect(probe("whatsapp-cloud", {}).status).toBe(2);
  });

  it("prints the usage and exits 2 for an unknown target", () => {
    const result = probe("no-such-channel", {});
    expect(result.status).toBe(2);
    expect(result.output).toContain("usage:");
  });
});
