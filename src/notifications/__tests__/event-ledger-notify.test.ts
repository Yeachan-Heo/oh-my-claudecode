import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockDispatch = vi.fn(async () => ({
  event: "session-start",
  results: [],
  anySuccess: true,
}));
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: unknown[]) => mockDispatch(...(args as [])),
}));

const mockEventEnabled = vi.fn(() => true);
const mockEventAllowed = vi.fn(() => true);
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => ({ enabled: true }),
  isEventEnabled: () => mockEventEnabled(),
  getVerbosity: () => "session",
  getTmuxTailLines: () => 15,
  isEventAllowedByVerbosity: () => mockEventAllowed(),
  isCompactionEventSwitchedOn: () => false,
  getEnabledPlatforms: () => ["webhook"],
  shouldIncludeTmuxTail: () => false,
}));

vi.mock("../tmux.js", () => ({
  getCurrentTmuxSession: () => null,
  getCurrentTmuxPaneId: () => null,
}));

import { notify } from "../index.js";

describe("notify() with the event ledger switch", () => {
  let omcHome: string;
  let previousOmcHome: string | undefined;
  let previousLedger: string | undefined;

  beforeEach(() => {
    omcHome = mkdtempSync(join(tmpdir(), "omc-ledger-notify-"));
    previousOmcHome = process.env.OMC_HOME;
    previousLedger = process.env.OMC_EVENT_LEDGER;
    process.env.OMC_HOME = omcHome;
    mockDispatch.mockClear();
    mockEventEnabled.mockReturnValue(true);
    mockEventAllowed.mockReturnValue(true);
  });

  const dayFile = (iso: string): string =>
    join(omcHome, "state", "event-ledger", "raw", `events-${iso.slice(0, 10)}.jsonl`);
  const rowsOf = (iso: string): string[] =>
    existsSync(dayFile(iso)) ? readFileSync(dayFile(iso), "utf8").trim().split("\n").filter(Boolean) : [];

  afterEach(() => {
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    if (previousLedger === undefined) delete process.env.OMC_EVENT_LEDGER;
    else process.env.OMC_EVENT_LEDGER = previousLedger;
    rmSync(omcHome, { recursive: true, force: true });
  });

  it("dispatches once and records one row for a repeated event id", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    const data = { sessionId: "s1", eventId: "e1" };

    await notify("session-start", data);
    const second = await notify("session-start", data);

    // A suppressed duplicate is a success with no new dispatch, not a missing result.
    expect(second).toEqual({ event: "session-start", results: [], anySuccess: true });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(rowsOf(new Date().toISOString())).toHaveLength(1);
  });

  it("a repeated session-end with the same timestamp reports success and sends nothing again", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    const timestamp = new Date().toISOString();
    const data = { sessionId: "s5", timestamp };

    expect((await notify("session-end", data))?.anySuccess).toBe(true);
    const repeat = await notify("session-end", data);

    expect(repeat?.anySuccess).toBe(true);
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(rowsOf(timestamp)).toHaveLength(1);
  });

  it("writes no record and sends again when the dispatcher reports no platform accepted", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    const timestamp = new Date().toISOString();
    const data = { sessionId: "s3", timestamp };
    mockDispatch.mockResolvedValueOnce({ event: "session-end", results: [], anySuccess: false });

    const first = await notify("session-end", data);
    expect(first?.anySuccess).toBe(false);
    expect(rowsOf(timestamp)).toEqual([]);

    const retry = await notify("session-end", data);
    expect(retry?.anySuccess).toBe(true);
    expect(mockDispatch).toHaveBeenCalledTimes(2);
    expect(rowsOf(timestamp)).toHaveLength(1);
  });

  it("writes no record for an event that is disabled", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    mockEventEnabled.mockReturnValueOnce(false);
    const timestamp = new Date().toISOString();

    expect(await notify("session-start", { sessionId: "s6", timestamp })).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(rowsOf(timestamp)).toEqual([]);
  });

  it("writes no record for an event that the verbosity filter drops", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    mockEventAllowed.mockReturnValueOnce(false);
    const timestamp = new Date().toISOString();

    expect(await notify("session-start", { sessionId: "s7", timestamp })).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(rowsOf(timestamp)).toEqual([]);
  });

  it("dispatches again when the first attempt failed, with the same timestamp (session-end retry)", async () => {
    process.env.OMC_EVENT_LEDGER = "1";
    const timestamp = new Date().toISOString();
    const data = { sessionId: "s2", timestamp };
    mockDispatch.mockRejectedValueOnce(new Error("network down"));

    expect(await notify("session-end", data)).toBeNull();
    const retry = await notify("session-end", data);

    expect(retry?.anySuccess).toBe(true);
    expect(mockDispatch).toHaveBeenCalledTimes(2);
    const rows = readFileSync(
      join(omcHome, "state", "event-ledger", "raw", `events-${timestamp.slice(0, 10)}.jsonl`),
      "utf8",
    ).trim().split("\n");
    expect(rows).toHaveLength(1);
  });

  it("dispatches nothing when the ledger rejects a raw payload field", async () => {
    process.env.OMC_EVENT_LEDGER = "1";

    const result = await notify("session-start", {
      sessionId: "s1",
      eventId: "e2",
      rawPayload: { body: "secret" },
    } as Parameters<typeof notify>[1]);

    expect(result).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("without the switch dispatches as before and creates no ledger directory", async () => {
    delete process.env.OMC_EVENT_LEDGER;

    await notify("session-start", { sessionId: "s1", eventId: "e3" });

    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(existsSync(join(omcHome, "state", "event-ledger"))).toBe(false);
  });
});
