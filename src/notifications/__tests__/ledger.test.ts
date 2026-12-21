import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEvent,
  compactLedger,
  queryLedger,
  verifyLedger,
} from "../ledger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RECORD_KEYS = ["v", "id", "key", "event", "ts", "source", "session", "project", "keywords"];

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

describe("event ledger", () => {
  let omcHome: string;
  let previousOmcHome: string | undefined;

  const ledgerDir = () => join(omcHome, "state", "event-ledger");
  const rawFile = (day: string) => join(ledgerDir(), "raw", `events-${day}.jsonl`);
  const summaryFile = (day: string) => join(ledgerDir(), "summaries", `events-${day}.jsonl`);

  beforeEach(() => {
    omcHome = mkdtempSync(join(tmpdir(), "omc-ledger-"));
    previousOmcHome = process.env.OMC_HOME;
    process.env.OMC_HOME = omcHome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    rmSync(omcHome, { recursive: true, force: true });
  });

  it("writes one row per key and reports the second append as duplicate", async () => {
    const data = { sessionId: "s1", eventId: "e1", projectName: "demo" };

    expect(await appendEvent("session-start", data)).toBe("appended");
    expect(await appendEvent("session-start", data)).toBe("duplicate");

    const lines = readFileSync(rawFile(dayOf(Date.now())), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0])).sort()).toEqual([...RECORD_KEYS].sort());
  });

  it("writes one row when two processes append the same key at the same moment", async () => {
    const ledgerUrl = new URL("../ledger.ts", import.meta.url).href;
    const repoRoot = new URL("../../../", import.meta.url);
    const startAt = Date.now() + 3000;
    const code = [
      "const { appendEvent } = await import(process.env.LEDGER_MODULE);",
      "while (Date.now() < Number(process.env.START_AT)) {}",
      "const outcome = await appendEvent('session-start', { sessionId: 's1', eventId: 'race-1' });",
      "process.stdout.write(outcome);",
    ].join("\n");
    const run = () =>
      new Promise<string>((resolve, reject) => {
        execFile(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", code],
          {
            cwd: repoRoot.pathname,
            env: {
              ...process.env,
              OMC_HOME: omcHome,
              LEDGER_MODULE: ledgerUrl,
              START_AT: String(startAt),
            },
          },
          (error, stdout, stderr) => {
            if (error) reject(new Error(`child failed: ${stderr}`));
            else resolve(stdout);
          },
        );
      });

    const outcomes = await Promise.all([run(), run()]);

    expect([...outcomes].sort()).toEqual(["appended", "duplicate"]);
    const lines = readFileSync(rawFile(dayOf(Date.now())), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("keeps message text out of the file and keeps the closed field set", async () => {
    await appendEvent("session-start", {
      sessionId: "s1",
      eventId: "e2",
      message: "token ghp_abc123",
      reason: "token ghp_abc123",
      activeMode: "ralph",
      agentType: "executor",
    });

    const text = readFileSync(rawFile(dayOf(Date.now())), "utf8");
    expect(text).not.toContain("ghp_abc123");
    expect(text).not.toContain("token ghp_");
    const record = JSON.parse(text.trim());
    expect(Object.keys(record).sort()).toEqual([...RECORD_KEYS].sort());
    expect(record.keywords).toEqual(expect.arrayContaining(["ralph", "executor"]));
  });

  it("rejects raw payload fields without writing the file", async () => {
    await expect(
      appendEvent("session-start", { sessionId: "s1", eventId: "e3", rawPayload: { body: "x" } }),
    ).rejects.toThrow(/rawPayload/);

    expect(existsSync(rawFile(dayOf(Date.now())))).toBe(false);
  });

  it("rejects a record larger than 8192 bytes", async () => {
    await expect(
      appendEvent("session-start", { sessionId: "s".repeat(9000), eventId: "e4" }),
    ).rejects.toThrow();
    expect(existsSync(ledgerDir())).toBe(false);
  });

  it("compacts a segment older than seven days into a summary and drops summaries older than ninety days", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * DAY_MS).toISOString();
    for (const eventId of ["old-1", "old-2", "old-3"]) {
      await appendEvent("session-idle", { sessionId: "s1", eventId, timestamp: eightDaysAgo });
    }
    const oldDay = dayOf(Date.parse(eightDaysAgo));
    const ancientDay = dayOf(Date.now() - 91 * DAY_MS);
    mkdirSync(join(ledgerDir(), "summaries"), { recursive: true });
    writeFileSync(summaryFile(ancientDay), "{}\n");

    await compactLedger(Date.now());

    expect(existsSync(rawFile(oldDay))).toBe(false);
    const summary = readFileSync(summaryFile(oldDay), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(summary).toHaveLength(1);
    expect(summary[0].count).toBe(3);
    expect(summary[0].session).toBe("s1");
    expect(summary[0].ids).toHaveLength(3);
    expect(existsSync(summaryFile(ancientDay))).toBe(false);
  });

  it("returns at most 200 rows from a query", async () => {
    for (let i = 0; i < 250; i++) {
      await appendEvent("session-idle", { sessionId: "s1", eventId: `q-${i}` });
    }

    const rows = queryLedger({ sessionId: "s1", limit: 1000 });

    expect(rows).toHaveLength(200);
  });

  it("verifies a clean ledger and reports a record whose key is not a sha256 digest by file name", async () => {
    await appendEvent("session-start", { sessionId: "s1", eventId: "v1" });
    expect(verifyLedger()).toEqual({ ok: true, errors: [] });

    const file = rawFile(dayOf(Date.now()));
    const record = JSON.parse(readFileSync(file, "utf8").trim());
    record.key = "not-a-hash";
    writeFileSync(file, `${JSON.stringify(record)}\n`);

    const result = verifyLedger();
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.file)).toContain(`events-${dayOf(Date.now())}.jsonl`);
  });

  it("creates no ledger directory for a payload that is rejected", async () => {
    await expect(
      appendEvent("session-start", { sessionId: "s1", eventId: "e5", rawPayload: { body: "x" } }),
    ).rejects.toThrow(/rawPayload/);

    expect(existsSync(ledgerDir())).toBe(false);
  });

  it("keeps appending after a torn line, and still reports the duplicate", async () => {
    // A crash in the middle of a line leaves no newline; the next record must not be glued to it.
    mkdirSync(join(ledgerDir(), "raw"), { recursive: true });
    writeFileSync(rawFile(dayOf(Date.now())), '{"v":1,"id":"torn');

    expect(await appendEvent("session-start", { sessionId: "s1", eventId: "torn-1" })).toBe("appended");
    expect(await appendEvent("session-start", { sessionId: "s1", eventId: "torn-1" })).toBe("duplicate");
  });
});
