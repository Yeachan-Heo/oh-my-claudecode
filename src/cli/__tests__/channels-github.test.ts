import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "fs";
import { delimiter, join } from "path";
import { channelsCommand } from "../commands/channels.js";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { createGithubFixture, githubComment, githubThread, type GithubFixture } from "../../notifications/__tests__/platforms/github-fixtures.js";

let fx: GithubFixture;
let originalPath: string | undefined;
let originalHome: string | undefined;
let originalSwitch: string | undefined;

beforeEach(() => {
  fx = createGithubFixture();
  fx.setFixture("user", { login: "omcbot" });
  originalPath = process.env.PATH;
  originalHome = process.env.OMC_HOME;
  originalSwitch = process.env.OMC_CHANNEL_GITHUB;
  process.env.PATH = `${fx.bin}${delimiter}${originalPath ?? ""}`;
  process.env.OMC_HOME = fx.dir;
  process.env.OMC_CHANNEL_GITHUB = "1";
  process.exitCode = undefined;
  // A channel that has run before: connected long before the fixtures, and the issue they name.
  fx.setFixture("repos/acme/app/issues/12", { id: 1012, title: "Issue", body: "", user: { login: "alice", type: "User" }, created_at: "2026-12-19T00:00:00Z" });
  const stateDir = join(getGlobalOmcStateRoot(), "channels", "github", "omcbot");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "poll.json"), JSON.stringify({ connectedAt: "2000-01-01T00:00:00.000Z", cursor: null, seen: [] }));
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = originalHome;
  if (originalSwitch === undefined) delete process.env.OMC_CHANNEL_GITHUB;
  else process.env.OMC_CHANNEL_GITHUB = originalSwitch;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  fx.dispose();
});

describe("omc channels github", () => {
  it("polls once with --once, prints the decisions as JSON and runs claude through the PATH stub", async () => {
    fx.setFixture("notifications", [githubThread("1", "mention", 12)]);
    fx.setFixture("repos/acme/app/issues/12/comments", [githubComment(102, "alice", "User", "@omcbot sprawdź")]);
    const printed = vi.spyOn(console, "log").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "omcbot", "--allow", "alice", "--once"], { from: "user" });

    const output = JSON.parse(printed.mock.calls.map((call) => String(call[0])).join("\n")) as unknown;
    expect(output).toMatchObject([{ outcome: "answered", routeKey: "acme/app#issue:12" }]);
    expect(fx.claudeCalls()).toHaveLength(1);
    expect(fx.posts()).toEqual(["stub answer"]);
  });

  it("does nothing without OMC_CHANNEL_GITHUB=1", async () => {
    delete process.env.OMC_CHANNEL_GITHUB;
    fx.setFixture("notifications", []);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "omcbot", "--once"], { from: "user" });

    expect(errors).toHaveBeenCalledWith("omc channels github is off. Set OMC_CHANNEL_GITHUB=1 to enable it.");
    expect(process.exitCode).toBe(1);
    expect(fx.ghCalls()).toEqual([]);
  });

  it("refuses to start when gh is signed in as an account other than --bot", async () => {
    fx.setFixture("user", { login: "someone" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "omcbot", "--once"], { from: "user" });

    expect(errors).toHaveBeenCalledWith('gh is logged in as "someone", not as --bot "omcbot": log gh in as the bot account');
    expect(process.exitCode).toBe(1);
    expect(fx.ghCalls()).toEqual(["api user"]);
    expect(fx.claudeCalls()).toEqual([]);
  });

  it("passes --allowed-tools to the claude run", async () => {
    fx.setFixture("notifications", [githubThread("1", "mention", 12)]);
    fx.setFixture("repos/acme/app/issues/12/comments", [githubComment(102, "alice", "User", "@omcbot sprawdź")]);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "omcbot", "--allow", "alice", "--allowed-tools", "Read", "--once"], { from: "user" });

    expect(fx.claudeCalls()).toHaveLength(1);
    expect(fx.claudeCalls()[0]).toEqual(expect.arrayContaining(["--tools", "Read", "--allowedTools", "Read(./**)"]));
  });

  it("refuses an --allowed-tools entry that is a pattern, before gh is called", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "omcbot", "--allowed-tools", "Bash(git log:*)", "--once"], { from: "user" });

    expect(errors).toHaveBeenCalledWith('--allowed-tools takes tool names, not patterns: "Bash(git log:*)"');
    expect(process.exitCode).toBe(1);
    expect(fx.ghCalls()).toEqual([]);
  });

  it("refuses a bot login that GitHub would not accept", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await channelsCommand().parseAsync(["github", "--bot", "bad login!", "--once"], { from: "user" });

    expect(errors).toHaveBeenCalledWith('--bot must be a GitHub login, got "bad login!"');
    expect(process.exitCode).toBe(1);
    expect(fx.ghCalls()).toEqual([]);
  });
});
