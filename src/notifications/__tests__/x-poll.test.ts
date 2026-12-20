import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server } from "http";
import type { AddressInfo } from "net";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseXReplyConfig, pollXMentions, type XPollOptions } from "../x-poll.js";

// A fake X API: GET returns the queued mentions, POST /2/tweets records the posted reply.
let server: Server;
let base: string;
let mentions: unknown[];
let posts: Array<{ text: string; reply: { in_reply_to_tweet_id: string } }>;
let requests: number;
let failReads: boolean;
let dir: string;

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    request.on("data", (chunk) => {
      data += chunk;
    });
    request.on("end", () => resolve(data));
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "x-poll-"));
  process.env.STUB_LOG = join(dir, "stub.log");
  // The stand-in for `claude -p`: it logs its arguments and answers with a fixed line.
  const stub = join(dir, "claude");
  writeFileSync(stub, '#!/bin/sh\necho "$@" >> "$STUB_LOG"\necho "stub answer"\n');
  chmodSync(stub, 0o755);

  mentions = [];
  posts = [];
  requests = 0;
  failReads = false;
  server = createServer(async (request, response) => {
    requests++;
    const body = await readBody(request);
    if (request.method === "GET" && request.url?.startsWith("/2/users/777/mentions")) {
      if (failReads) {
        response.statusCode = 500;
        response.end("{}");
        return;
      }
      // Like X: only the mentions newer than since_id come back.
      const since = new URL(request.url, "http://x").searchParams.get("since_id");
      const visible = mentions.filter((item) => since === null || BigInt((item as { id: string }).id) > BigInt(since));
      response.end(JSON.stringify({ data: visible }));
    } else if (request.method === "POST" && request.url === "/2/tweets") {
      posts.push(JSON.parse(body));
      response.end(JSON.stringify({ data: { id: String(900 + posts.length) } }));
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.STUB_LOG;
  rmSync(dir, { recursive: true, force: true });
});

function options(overrides: Partial<XPollOptions> = {}): XPollOptions {
  // Unless a test names its own state file, the first poll has a baseline (sinceId), so the mentions are answered.
  if (overrides.stateFile === undefined && !existsSync(join(dir, "x-state.json"))) {
    writeFileSync(join(dir, "x-state.json"), JSON.stringify({ sinceId: "1" }));
  }
  return {
    apiBase: base,
    botUserId: "777",
    accessToken: "token-that-must-not-be-logged",
    allowFrom: ["111"],
    dailyReadLimit: 100,
    guests: { enabled: false, perAuthorPerDay: 5 },
    stateFile: join(dir, "x-state.json"),
    ownerCwd: dir,
    claudeCommand: join(dir, "claude"),
    now: () => new Date("2026-12-18T12:00:00Z"),
    ...overrides,
  };
}

function mention(id: string, authorId: string, text: string) {
  return { id, text, author_id: authorId, conversation_id: id };
}

function stubRuns(): string[] {
  if (!existsSync(join(dir, "stub.log"))) return [];
  return readFileSync(join(dir, "stub.log"), "utf-8").split("\n").filter((line) => line !== "");
}

describe("X mention adapter", () => {
  it("answers a mention from an allowed author through the agent and posts the answer as a reply", async () => {
    mentions = [mention("900", "111", "@bot hi")];

    await pollXMentions(options());

    expect(stubRuns()).toHaveLength(1);
    expect(stubRuns()[0]).toContain("@bot hi");
    expect(posts).toEqual([{ text: "stub answer", reply: { in_reply_to_tweet_id: "900" } }]);
  });

  it("ignores mentions from other authors while guest mode is off", async () => {
    mentions = [mention("901", "222", "hello")];

    await pollXMentions(options());

    expect(stubRuns()).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("runs a read-only guest agent and stops at the per-author daily count", async () => {
    mentions = [910, 911, 912, 913, 914, 915].map((id) => mention(String(id), "222", `question ${id}`));

    await pollXMentions(options({ guests: { enabled: true, perAuthorPerDay: 5 } }));

    expect(stubRuns()).toHaveLength(5);
    // A guest run gets no tools and no MCP servers, and always a new session: the stub logs
    // `-p --tools  --strict-mcp-config --session-id <id> <prompt>` with the empty argument blank.
    expect(stubRuns().every((line) => /^-p --tools {2}--strict-mcp-config --session-id /.test(line))).toBe(true);
    expect(stubRuns().some((line) => line.includes("Read"))).toBe(false);
    expect(posts).toHaveLength(5);
    const state = JSON.parse(readFileSync(join(dir, "x-state.json"), "utf-8")) as { guestRuns: Record<string, number> };
    expect(state.guestRuns["222"]).toBe(5);
  });

  it("counts a failed mentions read against the daily limit, because X charges every read", async () => {
    failReads = true;

    await expect(pollXMentions(options())).rejects.toThrow("X API HTTP 500");

    const state = JSON.parse(readFileSync(join(dir, "x-state.json"), "utf-8")) as { reads: number };
    expect(state.reads).toBe(1);
  });

  it("does not call the API once the daily read limit is reached", async () => {
    mentions = [mention("920", "111", "hi")];

    await pollXMentions(options({ dailyReadLimit: 0 }));

    expect(requests).toBe(0);
    expect(stubRuns()).toEqual([]);
  });
});

describe("X adapter config", () => {
  const enabled = {
    enabled: true,
    botUserId: "777",
    accessToken: "token-that-must-not-be-logged",
    allowFrom: ["111"],
  };

  it("is off unless notifications.reply.x.enabled is true", () => {
    expect(parseXReplyConfig(undefined)).toBeUndefined();
    expect(parseXReplyConfig({ ...enabled, enabled: false })).toBeUndefined();
  });

  it("fills the limits: 100 reads a day, guests off with 5 runs per author, a poll every 15 minutes", () => {
    expect(parseXReplyConfig(enabled)).toEqual({
      enabled: true,
      botUserId: "777",
      accessToken: "token-that-must-not-be-logged",
      allowFrom: ["111"],
      dailyReadLimit: 100,
      guests: { enabled: false, perAuthorPerDay: 5 },
      pollIntervalMs: 900_000,
    });
  });

  it("rejects an enabled adapter without allowFrom, so no author is trusted by default", () => {
    expect(() => parseXReplyConfig({ ...enabled, allowFrom: [] })).toThrow("x adapter needs allowFrom");
  });
});

describe("X mention adapter polling", () => {
  it("only sets the baseline on the first poll: mentions written before it run no agent", async () => {
    mentions = [mention("900", "111", "@bot old question")];

    await pollXMentions(options({ stateFile: join(dir, "fresh-state.json") }));

    expect(stubRuns()).toEqual([]);
    expect(posts).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "fresh-state.json"), "utf-8")).sinceId).toBe("900");
  });

  it("does not answer a mention again on the next poll", async () => {
    mentions = [mention("900", "111", "@bot hi")];

    await pollXMentions(options());
    await pollXMentions(options());

    expect(stubRuns()).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });
});
