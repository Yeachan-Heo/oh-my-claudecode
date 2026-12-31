import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../loader.js";
import { getUserConfigPath } from "../../utils/paths.js";
import { restore, saveAndClear } from "./test-helpers.js";

const ISOLATED_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "OMC_TEAM_WORKER_PERMISSIONS",
  "OMC_MODEL_PROFILE",
] as const;

function setPermissions(value: string | undefined): void {
  if (value === undefined) delete process.env.OMC_TEAM_WORKER_PERMISSIONS;
  else process.env.OMC_TEAM_WORKER_PERMISSIONS = value;
}

describe("loadConfig() — project autopilot.team.agentTypes under worker permission switch", () => {
  let saved: Record<string, string | undefined>;
  let home: string;
  let project: string;

  beforeEach(() => {
    saved = saveAndClear(ISOLATED_KEYS);
    home = mkdtempSync(join(tmpdir(), "omc-agent-types-home-"));
    project = mkdtempSync(join(tmpdir(), "omc-agent-types-project-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "omc.jsonc"),
      JSON.stringify({ autopilot: { team: { agentTypes: ["gemini"] } } }),
    );
    const userConfig = getUserConfigPath();
    mkdirSync(dirname(userConfig), { recursive: true });
    writeFileSync(userConfig, JSON.stringify({ autopilot: { team: { agentTypes: ["codex"] } } }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restore(saved);
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it.each(["guarded", "probe"])(
    "drops the project agentTypes under %s, keeps the user value, and warns",
    (value) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      setPermissions(value);

      const config = loadConfig(project);

      expect(config.autopilot?.team?.agentTypes).toEqual(["codex"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("project autopilot.team.agentTypes ignored"));
    },
  );

  it("keeps the project agentTypes when the switch is unset or bypass", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const value of [undefined, "bypass"]) {
      setPermissions(value);
      expect(loadConfig(project).autopilot?.team?.agentTypes, String(value)).toEqual(["gemini"]);
    }
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("project autopilot.team.agentTypes ignored"));
  });
});
