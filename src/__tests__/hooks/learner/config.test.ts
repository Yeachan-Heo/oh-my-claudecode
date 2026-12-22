/**
 * Regression tests for learner config defaults
 *
 * loadConfig() must return a fresh object on every path. Before the fix it
 * returned the shared DEFAULT_CONFIG when learner.json was missing or
 * unreadable, so a caller that changed the result changed the defaults for
 * the rest of the process.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

describe("learner config defaults", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "learner-config-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    }
    rmSync(configDir, { recursive: true, force: true });
  });

  it("loadConfig does not hand out the shared default object", async () => {
    const { loadConfig } = await import("../../../hooks/learner/config.js");

    const first = loadConfig();
    first.enabled = false;
    first.quality.minScore = 99;

    const second = loadConfig();
    expect(second.enabled).toBe(true);
    expect(second.quality.minScore).toBe(50);
  });

  it("setConfigValue does not change defaults when learner.json is missing", async () => {
    const { setConfigValue, loadConfig } = await import(
      "../../../hooks/learner/config.js"
    );

    expect(setConfigValue("enabled", false)).toBe(true);
    unlinkSync(join(configDir, "omc", "learner.json"));

    expect(loadConfig().enabled).toBe(true);
  });

  it("loadConfig does not share defaults after a corrupt learner.json", async () => {
    const { loadConfig } = await import("../../../hooks/learner/config.js");
    mkdirSync(join(configDir, "omc"), { recursive: true });
    writeFileSync(join(configDir, "omc", "learner.json"), "{bad");

    const first = loadConfig();
    first.enabled = false;
    first.quality.minScore = 99;

    unlinkSync(join(configDir, "omc", "learner.json"));
    const second = loadConfig();
    expect(second.enabled).toBe(true);
    expect(second.quality.minScore).toBe(50);
  });
});
