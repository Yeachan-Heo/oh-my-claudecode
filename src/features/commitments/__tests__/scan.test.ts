import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureMessage, openInbox } from "../inbox.js";
import {
  buildPrompt,
  claudeInvocation,
  parseAnswer,
  readBatch,
  requireOwnerPlatform,
  runClaude,
  type BatchMessage,
} from "../scan.js";
import { CommitmentError } from "../store.js";

const messages: BatchMessage[] = [
  { source: "tg:1:42", sender: "42", fromOwner: true, text: "wyślę raport", ts: "2026-12-19T10:00:00.000Z" },
  { source: "tg:1:43", sender: "99", fromOwner: false, text: "wyślę raport", ts: "2026-12-19T10:01:00.000Z" },
];

describe("follow-through batch", () => {
  it("reads only the messages after the cursor and marks the owner by platform id", () => {
    const inbox = openInbox(":memory:");
    const now = new Date("2026-12-19T10:00:00Z");
    captureMessage({ channel: "tg", chat: "1", messageId: "41", senderId: "42", text: "old" }, ["tg:1"], inbox, now);
    captureMessage({ channel: "tg", chat: "1", messageId: "42", senderId: "42", text: "new" }, ["tg:1"], inbox, now);
    captureMessage({ channel: "tg", chat: "9", messageId: "7", senderId: "42", text: "other" }, ["tg:1"], inbox, now);

    const first = inbox.since(0, 50)[0].id;
    const batch = readBatch(inbox, { ownerId: "42", sources: ["tg:1"] }, first);
    expect(batch.messages).toEqual([
      { source: "tg:1:42", sender: "42", fromOwner: true, text: "new", ts: now.toISOString() },
    ]);
    expect(batch.lastId).toBe(inbox.since(0, 50)[1].id);
    inbox.close();
  });

  it("stores a Lark group message as a source with its chat id and message id", () => {
    const inbox = openInbox(":memory:");
    const now = new Date("2026-12-19T10:00:00Z");
    expect(captureMessage({ channel: "lk", chat: "oc_1", messageId: "om_2", senderId: "ou_42", text: "wyśleć" }, ["lk:oc_1"], inbox, now)).toBe(true);
    const batch = readBatch(inbox, { ownerId: "ou_42", sources: ["lk:oc_1"] }, 0);
    expect(batch.messages).toEqual([{ source: "lk:oc_1:om_2", sender: "ou_42", fromOwner: true, text: "wyśleć", ts: now.toISOString() }]);
    inbox.close();
  });

  it("skips a chat removed from sources but moves the cursor past its rows", () => {
    const inbox = openInbox(":memory:");
    const now = new Date("2026-12-19T10:00:00Z");
    captureMessage({ channel: "tg", chat: "9", messageId: "1", senderId: "42", text: "old chat" }, ["tg:9"], inbox, now);
    captureMessage({ channel: "tg", chat: "1", messageId: "2", senderId: "42", text: "kept" }, ["tg:1"], inbox, now);
    const rows = inbox.since(0, 50);
    const batch = readBatch(inbox, { ownerId: "42", sources: ["tg:1"] }, 0);
    expect(batch.messages.map((message) => message.source)).toEqual(["tg:1:2"]);
    expect(batch.lastId).toBe(rows[1].id);
    inbox.close();
  });

  it("keeps the cursor when nothing is new", () => {
    const inbox = openInbox(":memory:");
    const batch = readBatch(inbox, { sources: [] }, 17);
    expect(batch).toEqual({ messages: [], lastId: 17 });
    inbox.close();
  });

  it("drops messages from a chat that is not a source or that has no text", () => {
    const inbox = openInbox(":memory:");
    const now = new Date();
    expect(captureMessage({ channel: "tg", chat: "9", messageId: "1", senderId: "42", text: "x" }, ["tg:1"], inbox, now)).toBe(false);
    expect(captureMessage({ channel: "tg", chat: "1", messageId: "2", senderId: "42", text: "  " }, ["tg:1"], inbox, now)).toBe(false);
    expect(inbox.since(0, 50)).toEqual([]);
    inbox.close();
  });

  it("keeps at most INBOX_MAX_ROWS of the newest unread messages", () => {
    const inbox = openInbox(":memory:");
    for (let i = 1; i <= 505; i++) {
      captureMessage({ channel: "tg", chat: "1", messageId: String(i), senderId: "42", text: "t" }, ["tg:1"], inbox, new Date());
    }
    const rows = inbox.since(0, 1000);
    expect(rows).toHaveLength(500);
    expect(rows[0].messageId).toBe("6");
    inbox.close();
  });

  it("keeps read messages, so a source can still be looked up after batch", () => {
    const inbox = openInbox(":memory:");
    const now = new Date();
    captureMessage({ channel: "tg", chat: "1", messageId: "1", senderId: "42", text: "a" }, ["tg:1"], inbox, now);
    const first = inbox.since(0, 50)[0].id;
    readBatch(inbox, { ownerId: "42", sources: ["tg:1"] }, first);
    expect(inbox.find("tg", "1", "1")).toMatchObject({ senderId: "42", text: "a" });
    expect(inbox.find("tg", "1", "9")).toBeUndefined();
    inbox.close();
  });

  it("puts the batch into the prompt with the procedure", () => {
    const prompt = buildPrompt(messages);
    expect(prompt).toContain("Propose only a promise the owner made");
    expect(prompt).toContain('"source": "tg:1:42"');
  });
});

describe("follow-through answer check", () => {
  it("keeps the owner's promises and counts the entries it refuses", () => {
    const answer = JSON.stringify({
      commitments: [
        { source: "tg:1:42", text: "wyślę raport", due: "2026-12-18" },
        { source: "tg:1:43", text: "wyślę raport", due: null },
        { source: "tg:1:99", text: "nieznane", due: null },
        { source: "tg:1:42", text: "   ", due: null },
        { source: "tg:1:42", text: "wyślę raport", due: "2026-02-30" },
      ],
    });
    const parsed = parseAnswer(answer, messages);
    expect(parsed.proposals).toEqual([{ source: "tg:1:42", text: "wyślę raport", due: "2026-12-18" }]);
    expect(parsed.rejected).toBe(4);
  });

  it("reads the JSON object even with prose around it", () => {
    const parsed = parseAnswer('Here you go:\n{"commitments":[]}\nDone.', messages);
    expect(parsed).toEqual({ proposals: [], rejected: 0 });
  });

  it("reads the JSON object when the prose before it has braces", () => {
    const parsed = parseAnswer('I found {1} promise:\n{"commitments":[]}', messages);
    expect(parsed).toEqual({ proposals: [], rejected: 0 });
  });

  it("refuses an answer with no JSON object or no commitments array", () => {
    expect(() => parseAnswer("no json here", messages)).toThrow(CommitmentError);
    expect(() => parseAnswer('{"items":[]}', messages)).toThrow(CommitmentError);
    expect(() => parseAnswer('{"commitments":[', messages)).toThrow(CommitmentError);
  });
});

describe("follow-through owner and platform", () => {
  it("refuses a missing owner", () => {
    expect(() => requireOwnerPlatform({ sources: ["tg:1"] })).toThrow("ownerId is not configured");
  });

  it("refuses sources of several platforms, because one ownerId names one platform", () => {
    expect(() => requireOwnerPlatform({ ownerId: "42", sources: ["tg:1", "dc:555"] })).toThrow(CommitmentError);
  });

  it("accepts one owner and several chats of one platform", () => {
    expect(() => requireOwnerPlatform({ ownerId: "42", sources: ["tg:1", "tg:2"] })).not.toThrow();
  });
});

describe("claude invocation", () => {
  it("starts claude directly off Windows with no tools, no settings and no MCP servers", () => {
    expect(claudeInvocation("linux", "cmd.exe")).toEqual({
      command: "claude",
      args: ["-p", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"],
      verbatim: false,
    });
  });

  it("starts claude through cmd.exe on Windows, where the npm install is claude.cmd, quoting the empty arguments", () => {
    expect(claudeInvocation("win32", "C:\\Windows\\system32\\cmd.exe")).toEqual({
      command: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", 'claude -p --tools "" --setting-sources "" --strict-mcp-config --no-session-persistence'],
      verbatim: true,
    });
  });
});

describe.skipIf(process.platform === "win32")("runClaude", () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-fake-claude-"));
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends the prompt on stdin to claude -p and returns its stdout", async () => {
    const captured = join(dir, "prompt.txt");
    const fake = join(dir, "claude");
    writeFileSync(fake, `#!/bin/sh\ncat > "${captured}"\nprintf '{"commitments":[]}'\n`);
    chmodSync(fake, 0o755);
    process.env.PATH = `${dir}:${savedPath ?? ""}`;

    const output = await runClaude("hello prompt");

    expect(output).toBe('{"commitments":[]}');
    expect(readFileSync(captured, "utf8")).toBe("hello prompt");
  });

  it("rejects when claude exits non-zero", async () => {
    const fake = join(dir, "claude");
    writeFileSync(fake, "#!/bin/sh\nexit 3\n");
    chmodSync(fake, 0o755);
    process.env.PATH = `${dir}:${savedPath ?? ""}`;

    await expect(runClaude("x")).rejects.toThrow("exited with code 3");
  });

  it("runs claude with no tools, no settings, no MCP servers and with OMC hooks disabled", async () => {
    const captured = join(dir, "argv.txt");
    const fake = join(dir, "claude");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s|' "$@" > "${captured}"\nprintf '%s' "$DISABLE_OMC" >> "${captured}"\nprintf '{"commitments":[]}'\n`);
    chmodSync(fake, 0o755);
    process.env.PATH = `${dir}:${savedPath ?? ""}`;

    await runClaude("x");

    expect(readFileSync(captured, "utf8")).toBe("-p|--tools||--setting-sources||--strict-mcp-config|--no-session-persistence|1");
  });

  it("rejects when claude does not answer in time and stops it", async () => {
    const fake = join(dir, "claude");
    writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(fake, 0o755);
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    const started = Date.now();

    await expect(runClaude("x", 200)).rejects.toThrow("did not answer in time");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("rejects when there is no claude binary", async () => {
    process.env.PATH = dir;

    await expect(runClaude("x")).rejects.toThrow(/ENOENT/);
  });
});
