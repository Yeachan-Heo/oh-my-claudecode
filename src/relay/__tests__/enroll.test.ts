/**
 * `omc relay enroll`: an accepted token stores the issued secret, a refused one leaves the stored secret as it was, and
 * a plain http URL to a public host is refused before any request.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollRelay } from "../enroll.js";
import { readRelaySecret } from "../secret-file.js";

describe("enrollRelay", () => {
  it("stores the issued secret, and a refused token leaves it unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-enroll-"));
    try {
      const secretFile = join(dir, "secret.json");
      const accepted = vi.fn(async () => new Response(JSON.stringify({ secret: "issued-secret" }), { status: 200 }));
      const first = await enrollRelay({
        url: "https://connector.example",
        token: "tok",
        secretFile,
        fetchImpl: accepted as unknown as typeof fetch,
      });
      expect(first).toEqual({ enrolled: true, status: 200 });
      expect(readRelaySecret(secretFile)).toBe("issued-secret");

      const refused = vi.fn(async () => new Response("{}", { status: 403 }));
      const second = await enrollRelay({
        url: "https://connector.example",
        token: "wrong",
        secretFile,
        fetchImpl: refused as unknown as typeof fetch,
      });
      expect(second).toEqual({ enrolled: false, status: 403 });
      expect(readRelaySecret(secretFile)).toBe("issued-secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a plain http URL to a public host before any request", async () => {
    const fetchImpl = vi.fn();
    await expect(
      enrollRelay({ url: "http://example.com", token: "tok", secretFile: "/nonexistent/secret.json", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/https/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
