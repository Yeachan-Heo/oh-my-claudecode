import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { routeSessionId } from "../../headless-runner.js";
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

let fx: GithubFixture;
let options: GithubChannelOptions;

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
  fx.setFixture("notifications", [githubThread("1", "mention", 12)]);
  fx.setFixture("repos/acme/app/issues/12/comments", [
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
    expect(args[args.indexOf("--session-id") + 1]).toBe(routeSessionId(ROUTE));
    expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Grep,Glob");
    expect(args.at(-1)).toContain("@omcbot sprawdź");
  });

  it("resumes the route's session for the second request of the same route", async () => {
    fx.setFixture("repos/acme/app/issues/12/comments", [
      githubComment(102, "alice", "User", "@omcbot sprawdź"),
      githubComment(103, "alice", "User", "@omcbot i jeszcze to"),
    ]);

    await pollGithubOnce(options);

    const calls = fx.claudeCalls();
    expect(calls).toHaveLength(2);
    const sessionId = routeSessionId(ROUTE);
    expect(calls[0][calls[0].indexOf("--session-id") + 1]).toBe(sessionId);
    expect(calls[1][calls[1].indexOf("--resume") + 1]).toBe(sessionId);
    expect(calls[1]).not.toContain("--session-id");
  });

  it("refuses a sender outside the allow list without running claude", async () => {
    fx.setFixture("repos/acme/app/issues/12/comments", [githubComment(104, "mallory", "User", "@omcbot hi")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "skipped", reason: "sender_not_allowed", routeKey: ROUTE }]);
    expect(fx.claudeCalls()).toHaveLength(0);
  });

  it("runs claude for a machine author that names the bot, when it is on the allow list", async () => {
    options.allowedLogins = ["alice", "dependabot[bot]"];
    fx.setFixture("repos/acme/app/issues/12/comments", [githubComment(105, "dependabot[bot]", "Bot", "@omcbot check")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: ROUTE }]);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("does not answer a request twice across polls", async () => {
    await pollGithubOnce(options);

    expect(await pollGithubOnce(options)).toEqual([]);
    expect(fx.claudeCalls()).toHaveLength(1);
  });

  it("answers an assignment from the issue text and marks the thread read", async () => {
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", { title: "Fix it", body: "please", user: { login: "alice", type: "User" } });

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "answered", routeKey: "acme/app#issue:13" }]);
    const calls = fx.claudeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].at(-1)).toContain("Fix it");
    expect(fx.ghCalls()).toContain("api --method PATCH notifications/threads/2");
  });

  it("reads every comment page of a mention before the thread is marked read", async () => {
    const filler = Array.from({ length: 120 }, (_, index) => githubComment(200 + index, "mallory", "User", `note ${index}`));
    filler[119] = githubComment(319, "alice", "User", "@omcbot the last one");
    fx.setFixture("repos/acme/app/issues/12/comments", filler);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toHaveLength(120);
    expect(decisions.filter((decision) => decision.outcome === "answered")).toHaveLength(1);
    expect(fx.claudeCalls().at(-1)?.at(-1)).toContain("@omcbot the last one");
    expect(fx.ghCalls().some((call) => call.includes("issues/12/comments") && call.includes("page=2"))).toBe(true);
    expect(fx.ghCalls()).toContain("api --method PATCH notifications/threads/1");
  });

  it("reads every notification page before advancing the poll cursor", async () => {
    const threads = Array.from({ length: 51 }, (_, index) => githubThread(`page-${index}`, "assign", 12));
    fx.setFixture("notifications", threads);
    fx.setFixture("repos/acme/app/issues/12", {
      title: "Fixture",
      body: "",
      user: { login: "mallory", type: "User" },
    });

    const first = await pollGithubOnce(options);

    expect(first).toHaveLength(51);
    expect(new Set(first.map((decision) => decision.key)).size).toBe(51);
    expect(fx.ghCalls().some((call) => call.includes("notifications?") && call.includes("page=2"))).toBe(true);
    expect(await pollGithubOnce(options)).toEqual([]);
  });
});

describe("GitHub channel: replies and failures", () => {
  it("posts one failure comment after three failed attempts to a mention", async () => {
    fx.setClaudeFails(true);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([
      { outcome: "skipped", reason: "machine_author" },
      { outcome: "failed", attempts: 3, errorComment: true },
    ]);
    expect(fx.claudeCalls()).toHaveLength(3);
    expect(fx.posts()).toEqual([ERROR_COMMENT]);
  });

  it("posts a failure comment for an assignment without a mention", async () => {
    fx.setClaudeFails(true);
    fx.setFixture("notifications", [githubThread("2", "assign", 13)]);
    fx.setFixture("repos/acme/app/issues/13", { title: "Fix it", body: "", user: { login: "alice", type: "User" } });

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "failed", attempts: 3, errorComment: true }]);
    expect(fx.posts()).toEqual([ERROR_COMMENT]);
  });

  it("posts no failure comment for an unmentioned request that is not an assignment", async () => {
    fx.setClaudeFails(true);
    fx.setFixture("repos/acme/app/issues/12/comments", [githubComment(106, "alice", "User", "plain question")]);

    const decisions = await pollGithubOnce(options);

    expect(decisions).toMatchObject([{ outcome: "failed", attempts: 3, errorComment: false }]);
    expect(fx.posts()).toEqual([]);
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
    expect(JSON.parse(readFileSync(join(channel, "poll.json"), "utf8"))).toMatchObject({ answers: {} });
  });

  it("does not send a comment again after its POST was refused and its outcome is unknown", async () => {
    fx.setPostFails(true);

    const first = await pollGithubOnce(options);
    fx.setPostFails(false);
    const second = await pollGithubOnce(options);

    expect(first).toMatchObject([{ outcome: "skipped" }, { outcome: "send_unknown" }]);
    expect(second).toEqual([]);
    expect(fx.posts()).toHaveLength(1);
    expect(fx.claudeCalls()).toHaveLength(1);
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
