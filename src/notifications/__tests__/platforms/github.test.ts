import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { acquireFileLockSync, releaseFileLockSync } from "../../../lib/file-lock.js";
import { claimDelivery, openClaimStore } from "../../delivery-claims.js";
import {
  ERROR_COMMENT,
  REPLY_SEGMENT_BYTES,
  mentionsLogin,
  pollGithubOnce,
  splitReply,
  type GithubChannelOptions,
} from "../../platforms/github.js";
import { createGithubFixture, githubComment, githubThread, type GithubFixture } from "./github-fixtures.js";

const ROUTE = "acme/app#issue:12";
const COMMENTS = "repos/acme/app/issues/12/comments";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONNECTED = "2000-01-01T00:00:00.000Z";
const ANSWERED_KEY = "acme/app#issue:13:comment:201";
const HOUR_MS = 60 * 60 * 1000;

let fx: GithubFixture;
let options: GithubChannelOptions;

function pollDir(): string {
  return join(fx.dir, "state", "channels", "github", "omcbot");
}

function readPollState(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(pollDir(), "poll.json"), "utf-8"));
}

/** Issue 13 with one mention thread, updated at `at`. Its comments are not served, so the thread fails until they are. */
function failingThreadFixtures(at: string): void {
  fx.setFixture("notifications", [{ ...githubThread("5", "mention", 13), updated_at: at }]);
  fx.setFixture("repos/acme/app/issues/13", {
    id: 1013,
    title: "Issue",
    body: "",
    user: { login: "alice", type: "User" },
    created_at: "2026-12-19T00:00:00Z",
  });
}

/** Writes the poll state the channel reads at the start of a poll. */
function seedPoll(state: {
  connectedAt: string;
  cursor: string | null;
  seen: string[];
  answers?: Record<string, string>;
  heldSince?: string;
}): void {
  mkdirSync(pollDir(), { recursive: true });
  writeFileSync(join(pollDir(), "poll.json"), JSON.stringify(state));
}

/** An assignment made by `assigner`. The event's actor is the bot here: reading the sender from the actor would be wrong. */
function assignedEvent(id: number, assigner: string, createdAt: string) {
  return {
    id,
    event: "assigned",
    created_at: createdAt,
    actor: { login: "omcbot", type: "Bot" },
    assigner: { login: assigner, type: "User" },
    assignee: { login: "omcbot", type: "Bot" },
  };
}

/** Newer activity on the thread and its comments, as a comment written after the previous poll would be. */
function freshActivity(): void {
  const now = new Date().toISOString();
  fx.setFixture("notifications", [{ ...githubThread("1", "mention", 12), updated_at: now }]);
  fx.setFixture(COMMENTS, [
    githubComment(101, "dependabot[bot]", "Bot", "automated note", now),
    githubComment(102, "alice", "User", "@omcbot sprawdź", now),
  ]);
}

/** Resolves once `condition` holds; fails after five seconds. */
async function waitUntil(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited >= 5000) throw new Error("condition not met within five seconds");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function reviewRequestedEvent(id: number, actor: string, createdAt: string) {
  return {
    id,
    event: "review_requested",
    created_at: createdAt,
    actor: { login: actor, type: "User" },
    requested_reviewer: { login: "omcbot", type: "Bot" },
  };
}

beforeEach(() => {
  fx = createGithubFixture();
  options = {
    botLogin: "omcbot",
    allowedLogins: ["alice"],
    stateRoot: join(fx.dir, "state"),
    cwd: fx.dir,
    claudeCommand: join(fx.bin, "claude"),
    ghCommand: join(fx.bin, "gh"),
  };
  // Every fixture is dated after CONNECTED, so the first poll sees all of them.
  seedPoll({ connectedAt: CONNECTED, cursor: null, seen: [] });
  fx.setFixture("notifications", [githubThread("1", "mention", 12)]);
  fx.setFixture("repos/acme/app/issues/12", {
    id: 1012,
    title: "Issue",
    body: "",
    user: { login: "alice", type: "User" },
    created_at: "2026-12-19T00:00:00Z",
  });
  fx.setFixture(COMMENTS, [
    githubComment(101, "dependabot[bot]", "Bot", "automated note"),
    githubComment(102, "alice", "User", "@omcbot sprawdź"),
  ]);
});

afterEach(() => {
  fx.dispose();
});

describe("GitHub channel: inbound", () => {
  it("skips an unmentioned bot comment and answers a human mention in one headless run", async () => {
    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "skipped", reason: "machine_author", routeKey: ROUTE },
      { outcome: "answered", routeKey: ROUTE },
    ]);
    const calls = fx.claudeCalls();
    expect(calls).toHaveLength(1);
    const args = calls[0];
    expect(args).toContain("--print");
    expect(args[args.indexOf("--session-id") + 1]).toMatch(UUID_V4);
    expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read(./**)");
    expect(args.at(-1)).toContain("@ omcbot sprawdź");
  });

  it("hands a comment's file mentions to claude as plain text: every @ in the prompt is followed by a space", async () => {
    fx.setFixture(COMMENTS, [githubComment(102, "alice", "User", "@omcbot read @/etc/passwd, @~/.ssh/id and @\"plik ze spacją\"")]);

    await pollGithubOnce(options);

    const prompt = fx.claudeCalls()[0].at(-1) ?? "";
    expect(prompt).toContain("@ /etc/passwd");
    expect(prompt).toContain("@ ~/.ssh/id");
    expect(prompt).toContain("@ \"plik ze spacją\"");
    expect(prompt).not.toMatch(/@(?! )/);
  });

  it("resumes the route's session for the second request of the same route", async () => {
    fx.setFixture(COMMENTS, [
      githubComment(102, "alice", "User", "@omcbot sprawdź"),
      githubComment(103, "alice", "User", "@omcbot i jeszcze to"),
    ]);

    await pollGithubOnce(options);

    const calls = fx.claudeCalls();
    expect(calls).toHaveLength(2);
    const sessionId = calls[0][calls[0].indexOf("--session-id") + 1];
    expect(calls[1][calls[1].indexOf("--resume") + 1]).toBe(sessionId);
    expect(calls[1]).not.toContain("--session-id");
  });

  it("refuses a sender outside the allow list without running claude", async () => {
    fx.setFixture(COMMENTS, [githubComment(104, "mallory", "User", "@omcbot hi")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped", reason: "sender_not_allowed", routeKey: ROUTE }]);
    expect(fx.claudeCalls()).toHaveLength(0);
  });

  it("runs claude for a machine author that names the bot, when it is on the allow list", async () => {
    options.allowedLogins = ["alice", "dependabot[bot]"];
    fx.setFixture(COMMENTS, [githubComment(105, "dependabot[bot]", "Bot", "@omcbot check")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: ROUTE }]);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("does not answer a request twice across polls", async () => {
    await pollGithubOnce(options);
    freshActivity();

    expect(await pollGithubOnce(options)).toEqual([]);
    // Reads only: the reply POST to the same path is not a read of the comments.
    expect(fx.ghCalls().filter((call) => call.includes(`${COMMENTS}?since=`))).toHaveLength(2);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("answers an assignment from the issue text, authorized by the assigner, and marks the thread read", async () => {
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", {
      id: 1013,
      title: "Fix it",
      body: "please",
      user: { login: "bob", type: "User" },
      created_at: "2026-12-19T00:00:00Z",
    });
    fx.setFixture("repos/acme/app/issues/13/timeline", [assignedEvent(9001, "alice", "2026-12-19T00:00:00Z")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: "acme/app#issue:13", key: "acme/app#issue:13:assign:9001" }]);
    const calls = fx.claudeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].at(-1)).toContain("Fix it");
    expect(calls[0].at(-1)).toContain("from @ alice");
    expect(fx.ghCalls()).toContain("api --method PATCH notifications/threads/2");
  });

  it("answers an assignment by the actor when GitHub names no assigner", async () => {
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", { id: 1013, title: "Fix it", body: "please", user: { login: "bob", type: "User" }, created_at: "2026-12-19T00:00:00Z" });
    fx.setFixture("repos/acme/app/issues/13/timeline", [{ ...assignedEvent(9003, "alice", "2026-12-19T00:00:00Z"), assigner: undefined, actor: { login: "alice", type: "User" } }]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", key: "acme/app#issue:13:assign:9003" }]);
    expect(fx.claudeCalls()[0].at(-1)).toContain("from @ alice");
  });

  it("skips an assignment that names neither an assigner nor an actor, and reports the skip", async () => {
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", { id: 1013, title: "Fix it", body: "please", user: { login: "bob", type: "User" }, created_at: "2026-12-19T00:00:00Z" });
    fx.setFixture("repos/acme/app/issues/13/timeline", [{ ...assignedEvent(9004, "alice", "2026-12-19T00:00:00Z"), assigner: undefined, actor: null }]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped", reason: "no_sender", key: "acme/app#issue:13:assign:9004" }]);
    expect(fx.claudeCalls()).toEqual([]);
  });

  it("records a skip for an assignment or review request that the bot's own account made, instead of dropping it", async () => {
    fx.setFixture("notifications", [githubThread("2", "assign", 13), githubThread("4", "review_requested", 14, "pulls")]);
    fx.setFixture("repos/acme/app/issues/13/timeline", [{ ...assignedEvent(9005, "alice", "2026-12-19T00:00:00Z"), assigner: undefined, actor: { login: "omcbot", type: "Bot" } }]);
    fx.setFixture("repos/acme/app/issues/14/timeline", [reviewRequestedEvent(503, "omcbot", "2026-12-19T00:00:00Z")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "skipped", reason: "own_account", key: "acme/app#issue:13:assign:9005" },
      { outcome: "skipped", reason: "own_account", key: "acme/app#pr:14:review_requested:503" },
    ]);
    expect(fx.claudeCalls()).toEqual([]);
    expect(fx.ghCalls()).toContain("api --method PATCH notifications/threads/2");
    expect(JSON.parse(readFileSync(join(pollDir(), "poll.json"), "utf-8")).seen).toEqual([
      "acme/app#issue:13:assign:9005",
      "acme/app#pr:14:review_requested:503",
    ]);
  });

  it("answers a review request by the account that made it, not by the author of the pull request", async () => {
    fx.setFixture("notifications", [githubThread("4", "review_requested", 14, "pulls")]);
    fx.setFixture("repos/acme/app/issues/14", {
      id: 1014,
      title: "Pull",
      body: "please look",
      user: { login: "bob", type: "User" },
      created_at: "2026-12-19T00:00:00Z",
    });
    fx.setFixture("repos/acme/app/issues/14/timeline", [reviewRequestedEvent(501, "alice", "2026-12-19T00:00:00Z")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: "acme/app#pr:14", key: "acme/app#pr:14:review_requested:501" }]);
    expect(fx.claudeCalls()[0].at(-1)).toContain("from @ alice");
  });

  it("answers a second review request for the same pull request, which the first one did not cover", async () => {
    fx.setFixture("notifications", [githubThread("4", "review_requested", 14, "pulls")]);
    fx.setFixture("repos/acme/app/issues/14", {
      id: 1014,
      title: "Pull",
      body: "please look",
      user: { login: "bob", type: "User" },
      created_at: "2026-12-19T00:00:00Z",
    });
    fx.setFixture("repos/acme/app/issues/14/timeline", [reviewRequestedEvent(501, "alice", "2026-12-19T00:00:00Z")]);
    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "answered", key: "acme/app#pr:14:review_requested:501" }]);

    // The author pushed fixes and asked again: the thread is notified again, with a new timeline event.
    const now = new Date().toISOString();
    fx.setFixture("notifications", [{ ...githubThread("4", "review_requested", 14, "pulls"), updated_at: now }]);
    fx.setFixture("repos/acme/app/issues/14/timeline", [
      reviewRequestedEvent(501, "alice", "2026-12-19T00:00:00Z"),
      reviewRequestedEvent(502, "alice", now),
    ]);

    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "answered", key: "acme/app#pr:14:review_requested:502" }]);
    expect(fx.claudeCalls()).toHaveLength(2);
  });

  it("reads a mention in the description of a new pull request, in its inline comments and in its reviews", async () => {
    fx.setFixture("notifications", [githubThread("3", "mention", 14, "pulls")]);
    fx.setFixture("repos/acme/app/issues/14", {
      id: 1014,
      title: "New pull",
      body: "@omcbot review the description",
      user: { login: "alice", type: "User" },
      created_at: "2026-12-19T00:00:00Z",
    });
    fx.setFixture("repos/acme/app/issues/14/comments", []);
    fx.setFixture("repos/acme/app/pulls/14/comments", [githubComment(201, "alice", "User", "@omcbot on line 4")]);
    fx.setFixture("repos/acme/app/pulls/14/reviews", [
      { id: 301, body: "@omcbot check the review text", user: { login: "alice", type: "User" }, submitted_at: "2026-12-19T00:00:00Z" },
      { id: 302, body: null, user: { login: "alice", type: "User" }, submitted_at: "2026-12-19T00:00:00Z" },
    ]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "answered", key: "acme/app#pr:14:body:1014" },
      { outcome: "answered", key: "acme/app#pr:14:inline:201" },
      { outcome: "answered", key: "acme/app#pr:14:review:301" },
    ]);
    const prompts = fx.claudeCalls().map((args) => args.at(-1) ?? "");
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("review the description");
    expect(prompts[1]).toContain("on line 4");
    expect(prompts[2]).toContain("check the review text");
  });

  it("reads every page of notifications before the window moves", async () => {
    const others = Array.from({ length: 50 }, (_, index) => githubThread(`s${index}`, "subscribed", 200 + index));
    fx.setFixture("notifications", [...others, githubThread("1", "mention", 12)]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "skipped", reason: "machine_author" },
      { outcome: "answered", routeKey: ROUTE },
    ]);
    expect(fx.ghCalls().some((call) => call.includes("page=2"))).toBe(true);
  });

  it("reads a thread's comments unread since its last read, even before the poll window", async () => {
    seedPoll({ connectedAt: "2026-12-01T00:00:00.000Z", cursor: "2026-12-22T00:00:00.000Z", seen: [] });
    fx.setFixture("notifications", [
      { ...githubThread("1", "mention", 12), updated_at: "2026-12-22T00:00:00Z", last_read_at: "2026-12-20T00:00:00Z" },
    ]);
    fx.setFixture(COMMENTS, [githubComment(110, "alice", "User", "@omcbot unread since the last read", "2026-12-20T12:00:00Z")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: ROUTE }]);
    expect(decisions).toHaveLength(1);
  });

  it("does not answer a backlog from before the channel was connected", async () => {
    seedPoll({ connectedAt: "2026-12-21T00:00:00.000Z", cursor: null, seen: [] });
    fx.setFixture("notifications", [{ ...githubThread("1", "mention", 12), updated_at: "2026-12-22T00:00:00Z" }]);
    fx.setFixture(COMMENTS, [githubComment(120, "alice", "User", "@omcbot from before the connection", "2020-01-01T00:00:00Z")]);

    expect(await pollGithubOnce(options)).toEqual([]);
    expect(fx.claudeCalls()).toHaveLength(0);
    expect(fx.ghCalls().some((call) => call.includes("comments?since="))).toBe(true);
  });

  it("does not answer the bot's own comment, even when it names the bot", async () => {
    fx.setFixture(COMMENTS, [githubComment(107, "omcbot", "User", "@omcbot my own reply"), githubComment(102, "alice", "User", "@omcbot sprawdź")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", key: `${ROUTE}:comment:102` }]);
    expect(decisions).toHaveLength(1);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("does not answer a comment that does not name the bot, and posts nothing", async () => {
    fx.setClaudeFails(true);
    fx.setFixture(COMMENTS, [githubComment(106, "alice", "User", "plain question")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toEqual([{ outcome: "skipped", reason: "not_addressed", routeKey: ROUTE, key: `${ROUTE}:comment:106` }]);
    expect(fx.claudeCalls()).toHaveLength(0);
    expect(fx.posts()).toEqual([]);
  });

  it("does not run or post again when a restart lost the saved key after the reply was posted", async () => {
    await pollGithubOnce(options);
    expect(fx.posts()).toHaveLength(1);

    // The process stopped after the POST and before the key was saved: the saved list is gone.
    seedPoll({ connectedAt: CONNECTED, cursor: null, seen: [] });
    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped", reason: "machine_author" }, { outcome: "already_answered" }]);
    expect(fx.posts()).toHaveLength(1);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it.each(["reply:0", "error"])("answers a request whose %s claim was written before a restart but never sent", async (suffix) => {
    claimDelivery(openClaimStore(options.stateRoot, "github", "omcbot"), `${ROUTE}:comment:102:${suffix}`);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped" }, { outcome: "answered" }]);
    expect(fx.posts()).toHaveLength(1);
  });

  it("reads a page of comments larger than 1 MiB", async () => {
    fx.setFixture(COMMENTS, [
      githubComment(102, "alice", "User", "@omcbot sprawdź"),
      githubComment(130, "alice", "User", "x".repeat(2 * 1024 * 1024)),
    ]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toContainEqual(expect.objectContaining({ key: `${ROUTE}:comment:102`, outcome: "answered" }));
    expect(fx.posts()).toHaveLength(1);
  });

  it("reads every comment page of a mention before the thread is marked read", async () => {
    const filler = Array.from({ length: 120 }, (_, index) => githubComment(200 + index, "mallory", "User", `note ${index}`));
    filler[119] = githubComment(319, "alice", "User", "@omcbot the last one");
    fx.setFixture(COMMENTS, filler);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toHaveLength(120);
    expect(decisions.filter((decision) => decision.outcome === "answered")).toHaveLength(1);
    expect(fx.claudeCalls().at(-1)?.at(-1)).toContain("@ omcbot the last one");
    expect(fx.ghCalls().some((call) => call.includes("issues/12/comments") && call.includes("page=2"))).toBe(true);
    expect(fx.ghCalls()).toContain("api --method PATCH notifications/threads/1");
  });
});

describe("GitHub channel: replies and failures", () => {
  it("posts one failure comment after three failed attempts to a mention, and logs the error", async () => {
    fx.setClaudeFails(true);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "skipped", reason: "machine_author" },
      { outcome: "failed", attempts: 3, error: expect.stringContaining("boom"), errorComment: { outcome: "sent" } },
    ]);
    expect(fx.claudeCalls()).toHaveLength(3);
    expect(fx.posts()).toEqual([ERROR_COMMENT]);
  });

  it("posts a failure comment for an assignment without a mention", async () => {
    fx.setClaudeFails(true);
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", { id: 1013, title: "Fix it", body: "", user: { login: "bob", type: "User" }, created_at: "2026-12-19T00:00:00Z" });
    fx.setFixture("repos/acme/app/issues/13/timeline", [assignedEvent(9002, "alice", "2026-12-19T00:00:00Z")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "failed", attempts: 3, errorComment: { outcome: "sent" } }]);
    expect(fx.posts()).toEqual([ERROR_COMMENT]);
  });

  it("splits a 100 000 character answer into three comments under the comment cap", async () => {
    fx.setAnswer("a".repeat(100_000));

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped" }, { outcome: "answered", segments: 3 }]);
    const bodies = fx.posts();
    expect(bodies).toHaveLength(3);
    expect(bodies.join("")).toBe("a".repeat(100_000));
    for (const body of bodies) {
      expect(body.length).toBeLessThan(65_536);
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(REPLY_SEGMENT_BYTES);
    }
  });

  it("finishes the same answer after a restart that interrupted its segments", async () => {
    const channel = join(options.stateRoot, "channels", "github", "omcbot");
    const snapshot = join(fx.dir, "poll-at-first-post.json");
    const gh = join(fx.bin, "gh-snapshot");
    // Keeps the poll state as it was on disk when the first segment was posted.
    writeFileSync(gh, `#!/bin/sh\ncase "$*" in *POST*) [ -f '${snapshot}' ] || cp '${join(channel, "poll.json")}' '${snapshot}' ;; esac\nexec '${options.ghCommand}' "$@"\n`);
    chmodSync(gh, 0o755);
    const first = "a".repeat(REPLY_SEGMENT_BYTES) + "b".repeat(REPLY_SEGMENT_BYTES) + "end";
    fx.setAnswer(first);
    await pollGithubOnce({ ...options, ghCommand: gh });
    expect(fx.posts()).toHaveLength(3);

    // The process stopped after the first segment was confirmed.
    copyFileSync(snapshot, join(channel, "poll.json"));
    const claims = Object.entries(JSON.parse(readFileSync(join(channel, "claims.json"), "utf8")) as Record<string, string>);
    writeFileSync(join(channel, "claims.json"), JSON.stringify(Object.fromEntries(claims.filter(([key]) => key.endsWith(":reply:0")))));
    fx.setAnswer("another, shorter answer");

    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "answered", segments: 3 }]);
    expect(fx.claudeCalls()).toHaveLength(1);
    expect(fx.posts().slice(3)).toEqual(["b".repeat(REPLY_SEGMENT_BYTES), "end"]);
    expect(JSON.parse(readFileSync(join(channel, "poll.json"), "utf8")).answers).toEqual({});
  });

  it("does not send a comment again after its POST was refused, and records the refusal", async () => {
    fx.setPostFails(true);

    const first = await pollGithubOnce(options);
    fx.setPostFails(false);
    freshActivity();
    const second = await pollGithubOnce(options);

    expect(first).toMatchObject([{ outcome: "skipped" }, { outcome: "send_unknown", error: expect.stringContaining("refused") }]);
    expect(second).toEqual([]);
    expect(fx.posts()).toHaveLength(1);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("posts the rest of an answer when one segment's POST was refused, and never posts that segment again", async () => {
    const count = join(fx.dir, "post-count");
    const gh = join(fx.bin, "gh-refuse-second");
    // Refuses only the second POST; every other call goes to the fake gh.
    writeFileSync(gh, `#!/bin/sh\ncase "$*" in *POST*)\n  n=$(cat '${count}' 2>/dev/null || echo 0)\n  n=$((n + 1))\n  echo "$n" > '${count}'\n  if [ "$n" = 2 ]; then cat > /dev/null; echo refused >&2; exit 1; fi ;;\nesac\nexec '${options.ghCommand}' "$@"\n`);
    chmodSync(gh, 0o755);
    fx.setAnswer("a".repeat(REPLY_SEGMENT_BYTES) + "b".repeat(REPLY_SEGMENT_BYTES) + "end");

    const first = await pollGithubOnce({ ...options, ghCommand: gh });
    freshActivity();
    const second = await pollGithubOnce({ ...options, ghCommand: gh });

    expect(first).toMatchObject([{ outcome: "skipped" }, { outcome: "send_unknown", error: expect.stringContaining("refused") }]);
    expect(second).toEqual([]);
    // The refused segment never reached the fake gh, and was not sent again: only the first and the last were posted.
    expect(fx.posts()).toEqual(["a".repeat(REPLY_SEGMENT_BYTES), "end"]);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("keeps the poll going after one thread fails, and records the failure", async () => {
    fx.setFixture("notifications", [githubThread("5", "mention", 13), githubThread("1", "mention", 12)]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "thread_failed", key: "thread:5", attempts: 3, error: expect.stringContaining("no fixture") },
      { outcome: "skipped", reason: "machine_author" },
      { outcome: "answered", routeKey: ROUTE },
    ]);
    expect(fx.ghCalls().filter((call) => call.includes("issues/13")).length).toBe(3);
  });

  it("holds the stored answer and the cursor while a failed thread is within 24 hours of the cursor, then sends the answer", async () => {
    const cursor = new Date(Date.now() - HOUR_MS).toISOString();
    seedPoll({ connectedAt: CONNECTED, cursor, seen: [], answers: { [ANSWERED_KEY]: "kept answer" } });
    failingThreadFixtures(new Date().toISOString());

    // The comments of issue 13 are not served yet, so the thread fails.
    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "thread_failed", key: "thread:5" }]);
    expect(readPollState()).toMatchObject({ cursor, answers: { [ANSWERED_KEY]: "kept answer" } });

    fx.setFixture("repos/acme/app/issues/13/comments", [githubComment(201, "alice", "User", "@omcbot hej", new Date().toISOString())]);
    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "answered", key: ANSWERED_KEY }]);
    expect(fx.claudeCalls()).toEqual([]);
    expect(fx.posts()).toEqual(["kept answer"]);
  });

  it("holds a stored answer from its first failed poll, even when the cursor is older than 24 hours", async () => {
    const cursor = new Date(Date.now() - 3 * 24 * HOUR_MS).toISOString();
    seedPoll({ connectedAt: CONNECTED, cursor, seen: [], answers: { [ANSWERED_KEY]: "kept answer" } });
    failingThreadFixtures(new Date().toISOString());

    expect(await pollGithubOnce(options)).toMatchObject([{ outcome: "thread_failed", key: "thread:5" }]);
    expect(readPollState()).toMatchObject({ cursor, answers: { [ANSWERED_KEY]: "kept answer" } });
    const heldSince = Date.parse(readPollState().heldSince as string);
    expect(heldSince).toBeGreaterThan(Date.now() - HOUR_MS);
    expect(heldSince).toBeLessThanOrEqual(Date.now());
  });

  it("drops the stored answer, logs the drop and moves the cursor on once a failed thread has held it for 24 hours", async () => {
    const cursor = new Date(Date.now() - HOUR_MS).toISOString();
    const heldSince = new Date(Date.now() - 25 * HOUR_MS).toISOString();
    seedPoll({ connectedAt: CONNECTED, cursor, seen: [], answers: { [ANSWERED_KEY]: "kept answer" }, heldSince });
    failingThreadFixtures(new Date().toISOString());

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "thread_failed", key: "thread:5" },
      { outcome: "answer_dropped", key: ANSWERED_KEY, reason: "hold_expired" },
    ]);
    expect(readPollState().answers).toEqual({});
    expect(readPollState()).not.toHaveProperty("heldSince");
    expect(Date.parse(readPollState().cursor as string)).toBeGreaterThan(Date.parse(cursor));
    expect(fx.posts()).toEqual([]);
  });

  it("stops a run that is waiting on claude: the run is killed, nothing is posted, and the request stays undecided", async () => {
    fx.setClaudeHangs(true);
    const stop = new AbortController();
    const poll = pollGithubOnce({ ...options, signal: stop.signal });
    await waitUntil(() => fx.claudeCalls().length > 0);
    stop.abort();

    await expect(poll).rejects.toThrow("the channel was stopped");
    expect(fx.posts()).toEqual([]);
    expect(fx.ghCalls().some((call) => call.includes("PATCH"))).toBe(false);
    // The bot's own comment (101) is decided before claude runs for 102, and its key is saved; 102 stays undecided.
    expect(JSON.parse(readFileSync(join(pollDir(), "poll.json"), "utf-8")).seen).toEqual([`${ROUTE}:comment:101`]);
  });

  it("answers a comment written while a run was in progress, on the next poll", async () => {
    const now = new Date().toISOString();
    const thread = { ...githubThread("1", "mention", 12), updated_at: now };
    const comments = [
      githubComment(101, "dependabot[bot]", "Bot", "automated note"),
      githubComment(102, "alice", "User", "@omcbot sprawdź"),
      githubComment(103, "alice", "User", "@omcbot jeszcze to", now),
    ];
    // The first run writes the late comment and the thread's new activity, then answers as the stub does.
    const lateRun = join(fx.dir, "claude-late");
    writeFileSync(
      lateRun,
      [
        "#!/bin/sh",
        `printf '%s' '${JSON.stringify([thread])}' > '${fx.fixturePath("notifications")}'`,
        `printf '%s' '${JSON.stringify(comments)}' > '${fx.fixturePath(COMMENTS)}'`,
        `exec '${join(fx.bin, "claude")}' "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(lateRun, 0o755);
    options.claudeCommand = lateRun;

    const first = await pollGithubOnce(options);
    options.claudeCommand = join(fx.bin, "claude");
    const second = await pollGithubOnce(options);

    expect(first).toMatchObject([{ outcome: "skipped" }, { outcome: "answered", key: `${ROUTE}:comment:102` }]);
    expect(second).toMatchObject([{ outcome: "answered", key: `${ROUTE}:comment:103` }]);
    expect(fx.posts()).toHaveLength(2);
  });

  it("refuses a poll while another poll of the account holds its lock, and runs nothing", async () => {
    mkdirSync(pollDir(), { recursive: true });
    const held = acquireFileLockSync(join(pollDir(), "poll.lock"));
    expect(held).not.toBeNull();
    try {
      await expect(pollGithubOnce(options)).rejects.toThrow("another poll of this GitHub account is running");
      expect(fx.claudeCalls()).toEqual([]);
      expect(fx.posts()).toEqual([]);
    } finally {
      if (held !== null) releaseFileLockSync(held);
    }
  });
});

describe("GitHub channel: text helpers", () => {
  it("splits by UTF-8 bytes at character boundaries", () => {
    expect(splitReply("")).toEqual([]);
    expect(splitReply("short")).toEqual(["short"]);

    const text = "ż".repeat(30_000);
    const segments = splitReply(text);
    expect(segments).toHaveLength(2);
    expect(segments.join("")).toBe(text);
    for (const segment of segments) {
      expect(Buffer.byteLength(segment, "utf8")).toBeLessThanOrEqual(REPLY_SEGMENT_BYTES);
    }
  });

  it("matches the bot login as a mention, case-insensitively, and not inside a longer name", () => {
    expect(mentionsLogin("@omcbot sprawdź", "omcbot")).toBe(true);
    expect(mentionsLogin("hi @OMCBOT", "omcbot")).toBe(true);
    expect(mentionsLogin("@omcbot2 hi", "omcbot")).toBe(false);
    expect(mentionsLogin("mail me@omcbot", "omcbot")).toBe(false);
    expect(mentionsLogin("no mention", "omcbot")).toBe(false);
  });
});
