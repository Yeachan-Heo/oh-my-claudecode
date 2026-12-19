import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "path";
import { routeSessionId } from "../../headless-runner.js";
import { pollGithubOnce, type GithubChannelOptions } from "../../platforms/github.js";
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
});
