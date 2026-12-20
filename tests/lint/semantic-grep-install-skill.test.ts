/**
 * Doc-lint for skills/semantic-grep-install/SKILL.md: the installer must be
 * manual-only, must ask before any install or connect command, must check the
 * Claude Code MCP registration without editing it, and must stay small.
 */

import { readFileSync, statSync } from "fs";
import { join } from "path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const SKILL_PATH = join(REPO_ROOT, "skills", "semantic-grep-install", "SKILL.md");
const body = readFileSync(SKILL_PATH, "utf-8");

function indexOfRequired(needle: string): number {
  const index = body.indexOf(needle);
  expect(index, `SKILL.md must contain ${needle}`).toBeGreaterThanOrEqual(0);
  return index;
}

describe("semantic-grep-install skill", () => {
  it("is manual-only", () => {
    expect(body).toMatch(/^disable-model-invocation: true$/m);
  });

  it("asks with AskUserQuestion before the first npm install -g", () => {
    expect(indexOfRequired("AskUserQuestion")).toBeLessThan(
      indexOfRequired("npm install -g @zvec/zvec-grep"),
    );
  });

  it("asks with AskUserQuestion between zg install --help and zg install --target", () => {
    const help = indexOfRequired("zg install --help");
    const target = indexOfRequired("zg install --target");
    const ask = body.indexOf("AskUserQuestion", help);
    expect(ask, "a second AskUserQuestion after zg install --help").toBeGreaterThanOrEqual(0);
    expect(ask).toBeLessThan(target);
  });

  it("offers the Connect zg option between zg install --help and zg install --target", () => {
    const help = indexOfRequired("zg install --help");
    const connect = body.indexOf("`Connect zg`", help);
    expect(connect, "option `Connect zg` after zg install --help").toBeGreaterThanOrEqual(0);
    expect(connect).toBeLessThan(indexOfRequired("zg install --target"));
  });

  it("lists the Install zg option before the Cancel option", () => {
    const install = body.search(/^\s*-\s+`Install zg`/m);
    const cancel = body.search(/^\s*-\s+`Cancel`/m);
    expect(install, "option `Install zg` must exist").toBeGreaterThanOrEqual(0);
    expect(cancel, "option `Cancel` must exist").toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(cancel);
  });

  it("mentions sudo only inside the prohibition sentence", () => {
    const lines = body.split("\n").filter((line) => line.includes("sudo"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Do not use `sudo`");
  });

  it("checks the Claude Code MCP registration with claude mcp get", () => {
    expect(body).toContain("claude mcp get");
  });

  it("never names the Claude Code user settings file", () => {
    expect(body).not.toMatch(/\.claude\.json/);
  });

  it("gives no numbered step that edits settings or configuration", () => {
    expect(body).not.toMatch(/^\s*\d+\.\s+(?:Edit|Open|Modify|Change)\b.*\b(?:settings|config)/im);
  });

  it("tells a sandboxed run to install on the host and stop", () => {
    expect(body).toMatch(/sandbox/i);
    expect(body).toContain("on the host");
  });

  it("stays below 5000 bytes", () => {
    expect(statSync(SKILL_PATH).size).toBeLessThan(5000);
  });
});
