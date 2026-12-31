import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server } from "http";
import type { AddressInfo } from "net";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pollXMentions, type XPollOptions } from "../x-poll.js";

// Longer than X's 280-character limit, so X cuts `text` and sends the whole post in `note_tweet`.
const LONG_MENTION = `${"Long request. ".repeat(30)}END-OF-REQUEST`;

// The stand-in for `claude -p --output-format json`: it logs its stdin, then answers with a result of the real CLI's shape.
const STUB_SOURCE = `#!/usr/bin/env node
const { appendFileSync } = require("fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  appendFileSync(process.env.STUB_LOG, JSON.stringify({ prompt }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "stub answer" }));
});
`;

let server: Server;
let base: string;
let dir: string;
let fieldsRequested: string[];
let posts: string[];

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
  dir = mkdtempSync(join(tmpdir(), "x-note-tweet-"));
  process.env.STUB_LOG = join(dir, "stub.log");
  const stub = join(dir, "claude");
  writeFileSync(stub, STUB_SOURCE);
  chmodSync(stub, 0o755);
  writeFileSync(join(dir, "x-state.json"), JSON.stringify({ baselined: true, sinceId: "1" }));
  fieldsRequested = [];
  posts = [];
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "", "http://x");
    if (request.method === "GET" && url.pathname === "/2/users/777/mentions") {
      const fields = url.searchParams.get("tweet.fields") ?? "";
      fieldsRequested.push(fields);
      const mention = {
        id: "900",
        author_id: "111",
        conversation_id: "900",
        text: LONG_MENTION.slice(0, 280),
        // X sends the whole text only when the request asks for note_tweet.
        ...(fields.split(",").includes("note_tweet") && { note_tweet: { text: LONG_MENTION } }),
      };
      response.end(JSON.stringify({ data: [mention], meta: { result_count: 1 } }));
    } else if (request.method === "POST" && url.pathname === "/2/tweets") {
      posts.push((JSON.parse(await readBody(request)) as { text: string }).text);
      response.end(JSON.stringify({ data: { id: "901" } }));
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

function options(): XPollOptions {
  return {
    apiBase: base,
    botUserId: "777",
    accessToken: "token-for-test",
    refresh: undefined,
    allowFrom: ["111"],
    dailyReadLimit: 100,
    guests: { enabled: false, perAuthorPerDay: 5 },
    stateFile: join(dir, "x-state.json"),
    ownerCwd: dir,
    log: () => {},
    claudeCommand: join(dir, "claude"),
    now: () => new Date("2026-12-31T12:00:00Z"),
  };
}

describe("X mention adapter long mentions", () => {
  it("reads the whole text of a long mention through note_tweet and gives it to the agent", async () => {
    await pollXMentions(options());

    expect(fieldsRequested.every((fields) => fields.split(",").includes("note_tweet"))).toBe(true);
    const [run] = readFileSync(join(dir, "stub.log"), "utf-8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { prompt: string });
    expect(run.prompt).toContain("END-OF-REQUEST");
    expect(posts).toEqual(["stub answer"]);
  });
});
