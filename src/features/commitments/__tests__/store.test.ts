import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CommitmentError,
  acceptEntry,
  correctEntry,
  emptyStore,
  loadStore,
  parseSourceRef,
  pauseEntry,
  proposeEntry,
  rejectEntry,
  resumeEntry,
  saveStore,
  setIntakePaused,
  type FollowThroughPolicy,
} from "../store.js";

const policy: FollowThroughPolicy = { ownerId: "42", sources: ["tg:1"] };
const NOW = new Date("2026-12-19T10:00:00Z");

describe("commitment store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-commitments-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("parses a source reference into channel, chat and message id", () => {
    expect(parseSourceRef("tg:1:42")).toEqual({ channel: "tg", chat: "1", messageId: "42" });
    expect(parseSourceRef("tg:-100123:7")).toEqual({ channel: "tg", chat: "-100123", messageId: "7" });
    expect(parseSourceRef("lk:oc_1:om_2")).toEqual({ channel: "lk", chat: "oc_1", messageId: "om_2" });
    expect(() => parseSourceRef("xx:1:42")).toThrow(CommitmentError);
    expect(() => parseSourceRef("tg:1")).toThrow(CommitmentError);
  });

  it("creates one proposed entry with its source, due date and one revision", () => {
    const store = emptyStore();
    const outcome = proposeEntry(
      store,
      { source: "tg:1:42", text: "wyślę raport", due: "2026-12-18", owner: "42", tz: "Europe/Berlin" },
      policy,
      NOW,
    );
    expect(outcome.created).toBe(true);
    expect(store.commitments).toHaveLength(1);
    expect(store.commitments[0]).toMatchObject({
      text: "wyślę raport",
      due: "2026-12-18",
      tz: "Europe/Berlin",
      status: "proposed",
      sourceRef: { channel: "tg", chat: "1", messageId: "42" },
    });
    expect(store.commitments[0].revisions).toHaveLength(1);
  });

  it("keeps one entry when the same source is proposed twice", () => {
    const store = emptyStore();
    const input = { source: "tg:1:42", text: "wyślę raport", due: "2026-12-18", owner: "42" };
    const first = proposeEntry(store, input, policy, NOW);
    const second = proposeEntry(store, input, policy, NOW);
    expect(store.commitments).toHaveLength(1);
    expect(second.created).toBe(false);
    expect(second.commitment.id).toBe(first.commitment.id);
  });

  it("corrects a due date under the same id and records a second revision", () => {
    const store = emptyStore();
    const { commitment } = proposeEntry(
      store,
      { source: "tg:1:42", text: "wyślę raport", due: "2026-12-18", owner: "42" },
      policy,
      NOW,
    );
    correctEntry(store, commitment.id, { due: "2026-12-19" }, NOW);
    expect(store.commitments).toHaveLength(1);
    expect(store.commitments[0].id).toBe(commitment.id);
    expect(store.commitments[0].due).toBe("2026-12-19");
    expect(store.commitments[0].revisions).toHaveLength(2);
  });

  it("does not bring a rejected source back", () => {
    const store = emptyStore();
    const { commitment } = proposeEntry(
      store,
      { source: "tg:1:42", text: "wyślę raport", owner: "42" },
      policy,
      NOW,
    );
    rejectEntry(store, commitment.id, NOW);
    const again = proposeEntry(store, { source: "tg:1:42", text: "wyślę raport", owner: "42" }, policy, NOW);
    expect(again.created).toBe(false);
    expect(store.commitments).toHaveLength(1);
    expect(store.commitments[0].status).toBe("rejected");
  });

  it("refuses every proposal while intake is paused", () => {
    const store = emptyStore();
    setIntakePaused(store, true);
    let thrown: unknown;
    try {
      proposeEntry(store, { source: "tg:1:42", text: "wyślę raport", owner: "42" }, policy, NOW);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CommitmentError);
    expect((thrown as CommitmentError).exitCode).toBe(3);
    expect(store.commitments).toHaveLength(0);
  });

  it("refuses an owner other than the configured one", () => {
    expect(() =>
      proposeEntry(emptyStore(), { source: "tg:1:42", text: "wyślę raport", owner: "7" }, policy, NOW),
    ).toThrow(CommitmentError);
  });

  it("refuses every proposal when no owner is configured", () => {
    expect(() =>
      proposeEntry(
        emptyStore(),
        { source: "tg:1:42", text: "wyślę raport", owner: "42" },
        { ownerId: undefined, sources: ["tg:1"] },
        NOW,
      ),
    ).toThrow(CommitmentError);
  });

  it("refuses a source chat that is not in the configured sources", () => {
    expect(() =>
      proposeEntry(emptyStore(), { source: "tg:9:42", text: "wyślę raport", owner: "42" }, policy, NOW),
    ).toThrow(CommitmentError);
  });

  it("refuses a calendar date that does not exist", () => {
    expect(() =>
      proposeEntry(
        emptyStore(),
        { source: "tg:1:42", text: "wyślę raport", due: "2026-02-30", owner: "42" },
        policy,
        NOW,
      ),
    ).toThrow(CommitmentError);
  });

  it("saves the store with mode 0600 and loads it back", () => {
    const path = join(dir, "commitments.json");
    const store = emptyStore();
    proposeEntry(store, { source: "tg:1:42", text: "wyślę raport", owner: "42" }, policy, NOW);
    saveStore(path, store);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadStore(path).commitments).toHaveLength(1);
  });

  it("loads an absent store as empty and rejects a store with an unknown version", () => {
    const path = join(dir, "commitments.json");
    expect(existsSync(path)).toBe(false);
    expect(loadStore(path).commitments).toEqual([]);
    writeFileSync(path, JSON.stringify({ version: 9, intakePaused: false, inboxCursor: 0, commitments: [] }));
    expect(() => loadStore(path)).toThrow(CommitmentError);
    expect(readFileSync(path, "utf8")).toContain('"version":9');
  });
  it("resumes a paused proposal as proposed and a paused open commitment as open", () => {
    const store = emptyStore();
    const proposed = proposeEntry(store, { source: "tg:1:42", text: "wyślę raport", owner: "42" }, policy, NOW).commitment;
    pauseEntry(store, proposed.id, NOW);
    expect(resumeEntry(store, proposed.id, NOW).status).toBe("proposed");

    const opened = proposeEntry(store, { source: "tg:1:43", text: "wyślę raport", owner: "42" }, policy, NOW).commitment;
    acceptEntry(store, opened.id, NOW);
    pauseEntry(store, opened.id, NOW);
    expect(resumeEntry(store, opened.id, NOW).status).toBe("open");
  });

  it("refuses to accept a commitment that is not proposed", () => {
    const store = emptyStore();
    const entry = proposeEntry(store, { source: "tg:1:42", text: "wyślę raport", owner: "42" }, policy, NOW).commitment;
    acceptEntry(store, entry.id, NOW);
    expect(() => acceptEntry(store, entry.id, NOW)).toThrow(CommitmentError);
    expect(entry.status).toBe("open");
  });

  it("refuses text longer than 500 characters and accepts exactly 500", () => {
    const store = emptyStore();
    // Short words: one unbroken run of letters is masked as a secret-like value before the length check.
    const text = (length: number) => "a ".repeat(length).slice(0, length - 1) + "b";
    expect(() => proposeEntry(store, { source: "tg:1:42", text: text(501), owner: "42" }, policy, NOW)).toThrow(CommitmentError);
    expect(store.commitments).toEqual([]);
    expect(proposeEntry(store, { source: "tg:1:42", text: text(500), owner: "42" }, policy, NOW).commitment.text).toHaveLength(500);
  });

  it("refuses a ledger file that is not JSON instead of starting empty", () => {
    const path = join(dir, "commitments.json");
    writeFileSync(path, "{not json");
    expect(() => loadStore(path)).toThrow(SyntaxError);
  });
});
