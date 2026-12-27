import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { claimDelivery, claimStatus, deliver, markSending, markSent, openClaimStore } from "../delivery-claims.js";

// Stands in for one outbound effect (a comment posted to the forge). Shared across "processes" in a test so that
// the number of real sends is visible even when the claim store is reopened.
function sendCounter() {
  let sends = 0;
  return {
    send: () => {
      sends++;
    },
    get sends() {
      return sends;
    },
  };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omc-claims-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("delivery claims", () => {
  it("sends once and reports already-sent for the same key", () => {
    const store = openClaimStore(root, "github", "bot");
    const effect = sendCounter();

    expect(deliver(store, "evt-1", effect.send)).toEqual({ outcome: "sent" });
    expect(deliver(store, "evt-1", effect.send)).toEqual({ outcome: "already-sent" });
    expect(effect.sends).toBe(1);
    expect(claimStatus(store, "evt-1")).toBe("sent");
  });

  it("sends once after a restart that stopped between the claim and the send", () => {
    const effect = sendCounter();
    // First process: the claim is on disk, the process stops before the effect starts.
    claimDelivery(openClaimStore(root, "github", "bot"), "evt-1");

    // Restarted process: the same event is delivered, the effect runs exactly once.
    expect(deliver(openClaimStore(root, "github", "bot"), "evt-1", effect.send)).toEqual({ outcome: "sent" });
    expect(effect.sends).toBe(1);
  });

  it("marks unknown after a restart that stopped between the send and its confirmation, and never sends again", () => {
    const effect = sendCounter();
    // First process: the send started and the effect ran, then the process stops before markSent.
    const first = openClaimStore(root, "github", "bot");
    claimDelivery(first, "evt-1");
    markSending(first, "evt-1");
    effect.send();

    // Restarted process: the segment is not confirmed, so it is unknown and the effect does not run again.
    const restarted = openClaimStore(root, "github", "bot");
    expect(deliver(restarted, "evt-1", effect.send)).toEqual({ outcome: "unknown" });
    expect(deliver(openClaimStore(root, "github", "bot"), "evt-1", effect.send)).toEqual({ outcome: "unknown" });
    expect(effect.sends).toBe(1);
    expect(claimStatus(restarted, "evt-1")).toBe("unknown");
  });

  it("marks unknown when the effect throws, and does not run it again", () => {
    const store = openClaimStore(root, "github", "bot");
    const effect = sendCounter();
    const failing = () => {
      effect.send();
      throw new Error("connection reset");
    };

    expect(deliver(store, "evt-1", failing)).toEqual({ outcome: "unknown", error: "connection reset" });
    expect(deliver(store, "evt-1", effect.send)).toEqual({ outcome: "unknown" });
    expect(effect.sends).toBe(1);
    expect(claimStatus(store, "evt-1")).toBe("unknown");
  });

  it("keeps the claims of different keys apart, including keys named like object members", () => {
    const store = openClaimStore(root, "github", "bot");
    const effect = sendCounter();

    expect(deliver(store, "evt-1", effect.send)).toEqual({ outcome: "sent" });
    expect(deliver(store, "evt-2", effect.send)).toEqual({ outcome: "sent" });
    expect(deliver(store, "constructor", effect.send)).toEqual({ outcome: "sent" });
    expect(claimStatus(store, "toString")).toBeUndefined();
    expect(effect.sends).toBe(3);
  });

  it("keeps claims in channels/<adapter>/<account>/claims.json inside a 0700 directory", () => {
    const store = openClaimStore(root, "github", "bot");
    deliver(store, "evt-1", () => undefined);

    const dir = join(root, "channels", "github", "bot");
    expect(store.path).toBe(join(dir, "claims.json"));
    expect(existsSync(store.path)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects adapter and account names that are not plain path segments", () => {
    expect(() => openClaimStore(root, "../escape", "bot")).toThrow();
    expect(() => openClaimStore(root, "github", "a/b")).toThrow();
    expect(() => openClaimStore(root, "github", "")).toThrow();
  });

  it("refuses to send when the claims file is unreadable, so a broken file cannot cause a second send", () => {
    const store = openClaimStore(root, "github", "bot");
    mkdirSync(join(root, "channels", "github", "bot"), { recursive: true });
    writeFileSync(store.path, "{not json");
    const effect = sendCounter();

    expect(() => deliver(store, "evt-1", effect.send)).toThrow();
    expect(effect.sends).toBe(0);
  });

  it("refuses to confirm a claim that was not started", () => {
    const store = openClaimStore(root, "github", "bot");
    claimDelivery(store, "evt-1");

    expect(() => markSent(store, "evt-1")).toThrow();
  });

  it("refuses an empty key", () => {
    const store = openClaimStore(root, "github", "bot");

    expect(() => deliver(store, "", () => undefined)).toThrow();
  });
});
