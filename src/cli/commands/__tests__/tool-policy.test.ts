import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toolPolicyList, toolPolicyReview, toolPolicySetEnabled, toolPolicyStatus } from "../tool-policy.js";

let tmp: string;
let root: string;
let sub: string;
let home: string;
let lines: string[];

const ctx = () => ({ cwd: sub, home, out: (line: string) => lines.push(line) });
const projectFile = () => join(root, ".omc", "tool-policies.json");
const enabledIn = (path: string) => JSON.parse(readFileSync(path, "utf8")).enabledPolicies;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "tool-policy-cli-")));
  root = join(tmp, "repo");
  sub = join(root, "src");
  home = join(tmp, "home");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(home, { recursive: true });
  lines = [];
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("omc tool-policy", () => {
  it("enable writes the project switch file in the project root, not in the working directory", () => {
    expect(toolPolicySetEnabled("block-sudo", "project", true, ctx())).toBe(0);
    expect(enabledIn(projectFile())).toEqual(["block-sudo"]);
    expect(existsSync(join(sub, ".omc"))).toBe(false);
  });

  it("disable fails and names the file while another switch file still enables the policy", () => {
    toolPolicySetEnabled("block-sudo", "user", true, ctx());
    expect(toolPolicySetEnabled("block-sudo", "project", false, ctx())).toBe(1);
    expect(lines.join("\n")).toContain("stays enabled by");
    expect(lines.join("\n")).toContain(join(home, ".omc", "tool-policies.json"));
    expect(existsSync(projectFile())).toBe(false);
  });

  it("a refused disable leaves the target switch file as it was", () => {
    toolPolicySetEnabled("block-sudo", "project", true, ctx());
    toolPolicySetEnabled("block-sudo", "user", true, ctx());
    expect(toolPolicySetEnabled("block-sudo", "project", false, ctx())).toBe(1);
    expect(enabledIn(projectFile())).toEqual(["block-sudo"]);
    expect(enabledIn(join(home, ".omc", "tool-policies.json"))).toEqual(["block-sudo"]);
  });

  it("disable writes nothing when the policy has no switch file in that scope", () => {
    expect(toolPolicySetEnabled("block-sudo", "project", false, ctx())).toBe(0);
    expect(existsSync(projectFile())).toBe(false);
    expect(lines.join("\n")).toContain("is not enabled in");
  });

  it("disable removes the policy from its own file when no other file enables it", () => {
    toolPolicySetEnabled("block-sudo", "project", true, ctx());
    expect(toolPolicySetEnabled("block-sudo", "project", false, ctx())).toBe(0);
    expect(enabledIn(projectFile())).toEqual([]);
  });

  it("refuses an unknown policy and an unknown scope", () => {
    expect(toolPolicySetEnabled("no-such-policy", "project", true, ctx())).toBe(1);
    expect(toolPolicySetEnabled("block-sudo", "team", true, ctx())).toBe(1);
    expect(lines.join("\n")).toContain("unknown policy");
    expect(lines.join("\n")).toContain("unknown scope");
  });

  it("list marks the policies that the switch files enable", () => {
    toolPolicySetEnabled("block-sudo", "user", true, ctx());
    lines = [];
    expect(toolPolicyList(ctx())).toBe(0);
    expect(lines.some((line) => /^on\s+block-sudo\s/.test(line))).toBe(true);
    expect(lines.some((line) => /^off\s+block-rm-rf\s/.test(line))).toBe(true);
  });

  it("status reports the mode and the enabled policies", async () => {
    toolPolicySetEnabled("block-sudo", "user", true, ctx());
    lines = [];
    expect(await toolPolicyStatus(ctx())).toBe(0);
    expect(lines).toContain("mode: enforce");
    expect(lines).toContain("enabled: block-sudo");
  });

  it("review reports zero logged hits for a state directory without a log", async () => {
    lines = [];
    expect(await toolPolicyReview(ctx())).toBe(0);
    expect(lines).toContain("0 logged hits");
  });
});
