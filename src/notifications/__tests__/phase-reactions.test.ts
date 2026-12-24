import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhaseReactor, followTurnPhases, phaseOfRow, reactionEmoji, type Phase } from "../phase-reactions.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("phaseOfRow", () => {
  it.each([
    ["Read", "reading"],
    ["Glob", "searching"],
    ["Grep", "searching"],
    ["Bash", "running"],
    ["Edit", "editing"],
    ["Write", "editing"],
  ])("maps the %s tool to %s", (tool, phase) => {
    expect(phaseOfRow({ kind: "tool", tool })).toBe(phase);
  });

  it("maps the end, error and interrupt rows to done, failed and stopped", () => {
    expect(phaseOfRow({ kind: "end" })).toBe("done");
    expect(phaseOfRow({ kind: "error" })).toBe("failed");
    expect(phaseOfRow({ kind: "interrupt" })).toBe("stopped");
  });

  it("keeps the phase for start rows and for tools without a phase", () => {
    expect(phaseOfRow({ kind: "start" })).toBeNull();
    expect(phaseOfRow({ kind: "tool", tool: "WebFetch" })).toBeNull();
  });
});

describe("reactionEmoji", () => {
  it("uses an emoji that Telegram allows, since Telegram refuses the check mark", () => {
    expect(reactionEmoji("telegram", "reading")).toBe("👀");
    expect(reactionEmoji("telegram", "done")).toBe("👌");
  });

  it("uses the check mark on Discord", () => {
    expect(reactionEmoji("discord-bot", "done")).toBe("✅");
  });

  it("names the Slack reaction without colons", () => {
    expect(reactionEmoji("slack-bot", "done")).toBe("white_check_mark");
    expect(reactionEmoji("slack-bot", "failed")).toBe("x");
  });
});

describe("PhaseReactor", () => {
  it("sends the first phase at once and sends only the latest phase of the changes that come while it is in flight", async () => {
    const sent: Phase[] = [];
    const reactor = new PhaseReactor(async (phase) => {
      sent.push(phase);
      await tick();
    });

    reactor.setPhase("reading");
    reactor.setPhase("editing");
    reactor.setPhase("done");
    expect(sent).toEqual(["reading"]);

    await reactor.idle();
    expect(sent).toEqual(["reading", "done"]);
  });

  it("sends the same phase once, not again on every row", async () => {
    const sent: Phase[] = [];
    const reactor = new PhaseReactor(async (phase) => {
      sent.push(phase);
    });

    reactor.setPhase("reading");
    reactor.setPhase("reading");
    await reactor.idle();

    expect(sent).toEqual(["reading"]);
  });

  it("does not retry a phase whose reaction failed", async () => {
    const sent: Phase[] = [];
    const errors: unknown[] = [];
    const reactor = new PhaseReactor(
      async (phase) => {
        sent.push(phase);
        throw new Error("reaction refused");
      },
      (error) => errors.push(error),
    );

    reactor.setPhase("done");
    await reactor.idle();

    expect(sent).toEqual(["done"]);
    expect(errors).toHaveLength(1);
  });

  it("turns Read, Edit and end within a short time into a 👀 and then a ✅ on Discord, with Edit merged away", async () => {
    const emojis: string[] = [];
    const reactor = new PhaseReactor(async (phase) => {
      emojis.push(reactionEmoji("discord-bot", phase));
      await tick();
    });

    reactor.setPhase("reading");
    reactor.setPhase("editing");
    reactor.setPhase("done");
    await reactor.idle();

    expect(emojis).toEqual(["👀", "✅"]);
  });
});

describe("followTurnPhases", () => {
  let dir: string;
  let progress: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-phase-reactions-"));
    progress = join(dir, "progress.jsonl");
    // An earlier turn that has already ended: its end row must not end the follow of the new turn.
    writeFileSync(
      progress,
      `${JSON.stringify({ ts: "2000-01-01T00:00:00.000Z", kind: "tool", tool: "Bash" })}\n${JSON.stringify({ ts: "2000-01-01T00:00:01.000Z", kind: "end" })}\n`,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports the rows written at or after `since` and stops at the end row of that turn", async () => {
    const phases: Phase[] = [];
    const since = Date.now();
    const stop = followTurnPhases({
      progressPath: progress,
      since,
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    const at = () => new Date().toISOString();
    appendFileSync(
      progress,
      `${JSON.stringify({ ts: at(), kind: "start" })}\n${JSON.stringify({ ts: at(), kind: "tool", tool: "Read", arg: "secret.txt" })}\n${JSON.stringify({ ts: at(), kind: "end" })}\n`,
    );

    const deadline = Date.now() + 5_000;
    while (!phases.includes("done") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop();

    expect(phases).toEqual(["reading", "done"]);
  });

  it("does not report rows of an earlier turn, even one that wrote an end row", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 100,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    stop();

    expect(phases).toEqual([]);
  });

  it("follows a reply that enters a running turn from its own rows, with no start row", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      awaitStart: false,
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    const at = () => new Date().toISOString();
    appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "tool", tool: "Read" })}\n${JSON.stringify({ ts: at(), kind: "end" })}\n`);

    const deadline = Date.now() + 5_000;
    while (!phases.includes("done") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop();

    expect(phases).toEqual(["reading", "done"]);
  });

  it("takes a start row that comes before any row of the turn as the turn's own start, with no start row before it", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      awaitStart: false,
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    const at = () => new Date().toISOString();
    appendFileSync(
      progress,
      `${JSON.stringify({ ts: at(), kind: "start" })}\n${JSON.stringify({ ts: at(), kind: "tool", tool: "Read" })}\n${JSON.stringify({ ts: at(), kind: "end" })}\n`,
    );

    const deadline = Date.now() + 5_000;
    while (!phases.includes("done") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop();

    expect(phases).toEqual(["reading", "done"]);
  });

  it("ends the follow at the start row of the next turn, which left the turn without an end row", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    const at = () => new Date().toISOString();
    appendFileSync(
      progress,
      `${JSON.stringify({ ts: at(), kind: "start" })}\n${JSON.stringify({ ts: at(), kind: "tool", tool: "Read" })}\n${JSON.stringify({ ts: at(), kind: "start" })}\n${JSON.stringify({ ts: at(), kind: "tool", tool: "Edit" })}\n`,
    );

    const deadline = Date.now() + 5_000;
    while (!phases.includes("reading") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop();

    expect(phases).toEqual(["reading"]);
  });

  it("takes no phase before the start row of its own turn", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    // A queued reply arrives while the earlier turn still runs: its rows are written after `since`, with no start row yet.
    const at = () => new Date().toISOString();
    appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "tool", tool: "Bash" })}\n${JSON.stringify({ ts: at(), kind: "end" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(phases).toEqual([]);

    appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "start" })}\n${JSON.stringify({ ts: at(), kind: "tool", tool: "Edit" })}\n`);
    const deadline = Date.now() + 5_000;
    while (!phases.includes("editing") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop();

    expect(phases).toEqual(["editing"]);
  });

  it("keeps following a turn that keeps writing past the idle limit, up to its end row", async () => {
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: progress,
      since: Date.now(),
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 100,
    });

    const at = () => new Date().toISOString();
    appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "start" })}\n`);
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "tool", tool: "Bash" })}\n`);
    }
    appendFileSync(progress, `${JSON.stringify({ ts: at(), kind: "end" })}\n`);
    const deadline = Date.now() + 5_000;
    while (!phases.includes("done") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop();

    expect(phases[phases.length - 1]).toBe("done");
    expect(phases.filter((phase) => phase === "running")).toHaveLength(10);
  });

  it("does not throw when the progress path cannot be read", async () => {
    const notAFile = join(dir, "progress-dir");
    mkdirSync(notAFile);
    const phases: Phase[] = [];
    const stop = followTurnPhases({
      progressPath: notAFile,
      since: Date.now(),
      setPhase: (phase) => phases.push(phase),
      intervalMs: 5,
      idleTimeoutMs: 10_000,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();

    expect(phases).toEqual([]);
  });
});
