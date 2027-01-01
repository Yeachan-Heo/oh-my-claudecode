/**
 * Setup-phase drift enforcement (issue #3871).
 *
 * The shipped `skills/omc-setup/phases/*` instructions previously told the
 * setup agent to invoke skills removed in 5.0.0 (`mcp-setup`) and to persist
 * `defaultExecutionMode: "ultrawork"`. That happened because the workflow
 * registry moved under #3698 consolidation while the setup phase files were
 * not updated with it.
 *
 * This test locks the setup phases to the shipped surface so they cannot
 * drift again:
 *  - every `/oh-my-claudecode:<skill>` reference in the setup phases must
 *    resolve to a skill the plugin actually ships (`.claude-plugin/plugin.json`)
 *  - no setup phase may reference a name retired in 5.0.0 (the canonical
 *    retired list in docs/CLAUDE.md, kept byte-identical to CLAUDE.md)
 *  - no setup phase may instruct writing a retired config value
 *    (`defaultExecutionMode`), and the config keys the phases touch must be
 *    current contract keys (doctor's knownFields minus the retired one)
 *
 * Rollback boundary: delete tests/lint/setup-phases-drift.test.ts — no
 * runtime change.
 */

import { execFileSync, spawnSync } from "child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync, readdirSync, mkdirSync, symlinkSync, lstatSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { describe, it, expect } from "vitest";
import { syncPersistedSetupVersion } from "../../src/installer/index.js";

const REPO_ROOT = join(import.meta.dirname, "../..");
const PHASES_DIR = join(REPO_ROOT, "skills", "omc-setup", "phases");
const PHASE_FILES = [
  "01-install-claude-md.md",
  "02-configure.md",
  "03-integrations.md",
  "04-welcome.md",
] as const;

function readPhase(file: string): string {
  const path = join(PHASES_DIR, file);
  expect(existsSync(path), `missing setup phase ${file}`).toBe(true);
  return readFileSync(path, "utf-8");
}

/** Skills the plugin actually ships, from the shipped manifest. */
function shippedSkills(): Set<string> {
  const pluginJson = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin", "plugin.json"), "utf-8"),
  ) as { skills?: string[] };
  const entries = pluginJson.skills ?? [];
  expect(entries.length, "plugin.json must list skills").toBeGreaterThan(0);
  const names = new Set<string>();
  for (const dirRef of entries) {
    const directory = dirRef.replace(/^\.\//, "").replace(/\/$/, "");
    const directoryName = directory.split("/")[1];
    if (directoryName) names.add(directoryName);
    const skillPath = join(REPO_ROOT, directory, "SKILL.md");
    if (existsSync(skillPath)) {
      const match = readFileSync(skillPath, "utf-8").match(/^name:\s*([^\n]+)$/m);
      if (match?.[1]) names.add(match[1].trim());
    }
  }
  return names;
}

/** Retired names that ship no skill and no stub: they must not be shipped in any form. */
const RETIRED_WITHOUT_SKILL = [
  "ccg", "deep-dive", "learner", "mcp-setup", "merge-readiness", "omc-reference", "omc-teams", "sciomc",
  "ultraqa", "ultrawork", "writer-memory", "ultrapilot", "swarm", "pipeline", "setup", "local-build-reminder",
];

/**
 * Names retired in 5.0.0, parsed from the canonical retired sentence in
 * docs/CLAUDE.md (kept identical to the shipped CLAUDE.md by the fable
 * routing doc contract test, so this cannot drift from shipped docs).
 */
function retiredNames(): Set<string> {
  const doc = readFileSync(join(REPO_ROOT, "docs", "CLAUDE.md"), "utf-8");
  const match = doc.match(/\*\*Retired in 5\.0\.0 \(removed, not aliased\):\*\* ([^.]+)\./);
  expect(match, "docs/CLAUDE.md must keep the canonical 5.0.0 retired list").not.toBeNull();
  return new Set(
    match![1]
      .split(",")
      .map((name) => name.trim().replace(/`/g, ""))
      .filter(Boolean),
  );
}

describe("setup phases drift enforcement (issue #3871)", () => {
  const skills = shippedSkills();
  const retired = retiredNames();

  it("knows the shipped and retired sets are non-trivial and disjoint", () => {
    expect(retired.size).toBeGreaterThanOrEqual(15);
    expect(retired.has("mcp-setup")).toBe(true);
    expect(retired.has("ultrawork")).toBe(true);
    expect(skills.has("mcp-setup")).toBe(false);
    expect(skills.has("ultrawork")).toBe(false);
    expect(skills.has("omc-setup")).toBe(true);
    for (const name of [...retired, ...RETIRED_WITHOUT_SKILL]) {
      expect(skills.has(name), `retired ${name} must not be shipped`).toBe(false);
    }
  });

  it("every referenced /oh-my-claudecode:<skill> exists in the shipped plugin", () => {
    for (const file of PHASE_FILES) {
      const content = readPhase(file);
      const referenced = [...content.matchAll(/\/oh-my-claudecode:([a-z0-9-]+)/g)].map(
        (m) => m[1],
      );
      for (const name of referenced) {
        expect(
          skills.has(name),
          `${file} references /oh-my-claudecode:${name}, but the plugin does not ship a skill with that name`,
        ).toBe(true);
      }
    }
  });

  it("no setup phase references a 5.0.0-retired skill name as an invocation target", () => {
    for (const file of PHASE_FILES) {
      const content = readPhase(file);
      // An invocation-shaped reference is any of:
      //   /oh-my-claudecode:<name>   <name>: <task>   "invoke the <name> skill"
      // Plain-prose retirement notices (a dedicated block listing removed
      // names, or a "removed in 5.0.0" sentence) are allowed — users and the
      // setup agent must still be told what no longer exists.
      const stripped = content
        .replace(/RETIRED IN 5\.0\.0[\s\S]*?(?=\n[A-Z#]|\n```|$)/g, "")
        .replace(/[^.\n]*removed in 5\.0\.0[^.\n]*\.?/gi, "");
      for (const name of retired) {
        const invocationPatterns = [
          new RegExp(`/oh-my-claudecode:${name}\\b`),
          new RegExp(`^#{1,6}.*\\b${name}\\b.*(step|skill|invoke)`, "im"),
          new RegExp(`invoke (?:the )?.{0,20}\\b${name}\\b (?:skill|workflow)`, "i"),
        ];
        for (const pattern of invocationPatterns) {
          expect(
            pattern.test(stripped),
            `${file} treats retired '${name}' as an invocable target`,
          ).toBe(false);
        }
      }
    }
  });

  it("never instructs writing the retired defaultExecutionMode config value", () => {
    for (const file of PHASE_FILES) {
      const content = readPhase(file);
      // Deletion instructions are fine (Step 2.4 clears a stale value);
      // writes/sets are not.
      const writePatterns = [
        /jq[^|]*--arg\s+mode[^|]*defaultExecutionMode/,
        /defaultExecutionMode:\s*["']?\$\{?USER_CHOICE/,
        /\. \{defaultExecutionMode/,
      ];
      for (const pattern of writePatterns) {
        expect(
          pattern.test(content),
          `${file} instructs writing defaultExecutionMode (removed in 5.0.0)`,
        ).toBe(false);
      }
      // If the key appears at all, it must only be in a del/clear context.
      for (const line of content.split("\n")) {
        if (line.includes("defaultExecutionMode") && /[a-z]{2,}\s*["']?defaultExecutionMode/.test(line)) {
          const isClearing = /del\(|del\s|Clear|clear|retired|Retired|grep -q/.test(line);
          expect(
            isClearing,
            `${file} mentions defaultExecutionMode outside a clearing context: ${line.trim()}`,
          ).toBe(true);
        }
      }
    }
  });

  it("checks setup completion without modifying existing configs", () => {
    const skill = readFileSync(join(PHASES_DIR, "..", "SKILL.md"), "utf8");
    const check = skill.match(/## Pre-Setup Check:[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const root = mkdtempSync(join(tmpdir(), "setup-check-"));
    const config = join(root, ".omc-config.json");
    const run = (input: string, missingNode = false) => {
      writeFileSync(config, input);
      const result = spawnSync("bash", ["-c", [
        "unset ALREADY_CONFIGURED SETUP_COMPLETED SETUP_VERSION",
        missingNode ? "PATH=/nonexistent" : "",
        check,
        'echo "configured=${ALREADY_CONFIGURED:-false}"',
      ].join("\n")], { env: { ...process.env, CLAUDE_CONFIG_DIR: root }, encoding: "utf8" });
      expect(readFileSync(config, "utf8")).toBe(input);
      return result;
    };
    try {
      const completed = '\uFEFF{"setupCompleted":"2026-10-01","setupVersion":"4.1.0"}';
      expect(run(completed)).toMatchObject({
        status: 0,
        stdout: "OMC setup was already completed on: 2026-10-01\nSetup version: 4.1.0\nconfigured=true\n",
      });
      for (const value of ["{}", '{"setupCompleted":false}', '{"setupCompleted":null}']) {
        expect(run(value)).toMatchObject({ status: 0, stdout: "configured=false\n" });
      }
      expect(run('{"setupCompleted":"today"}').stdout).toBe("OMC setup was already completed on: today\nconfigured=true\n");
      expect(run("{")).toMatchObject({ status: 1, stdout: expect.stringContaining("invalid JSON") });
      expect(run(completed, true)).toMatchObject({ status: 1, stdout: expect.stringContaining("node is required") });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates and merges task preferences without replacing invalid JSON", () => {
    const block = readPhase("02-configure.md").match(/Store the preference:[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const root = mkdtempSync(join(tmpdir(), "setup-task-"));
    const config = join(root, ".omc-config.json");
    const run = () => spawnSync("bash", ["-c", block.replaceAll("USER_CHOICE", "beads")], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: root, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT }, encoding: "utf8",
    });
    const preference = { taskTool: "beads", taskToolConfig: { injectInstructions: true, useMcp: false } };
    try {
      expect(run().status).toBe(0);
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(preference);
      const numbers = "[9007199254740993,1e400,-0,0.1234567890123456789]";
      writeFileSync(config, `{"keep":${numbers},"defaultExecutionMode":"old"}`);
      expect(run().status).toBe(0);
      expect(readFileSync(config, "utf8").replace(/\s/g, "")).toContain(numbers);
      const cleanup = readPhase("02-configure.md").match(/## Step 2\.4:[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
      for (const command of [cleanup, 'bash "$OMC_SETUP_PLUGIN_ROOT/scripts/setup-progress.sh" complete 5.0.0']) {
        execFileSync("bash", ["-c", command], {
          cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: root, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT },
        });
        expect(readFileSync(config, "utf8").replace(/\s/g, "")).toContain(numbers);
      }
      const updated = JSON.parse(readFileSync(config, "utf8"));
      expect(updated).not.toHaveProperty("defaultExecutionMode");
      expect(updated).toMatchObject({ ...preference, setupVersion: "5.0.0" });
      writeFileSync(config, '\uFEFF{"taskTool":"builtin","other":{"enabled":false}}');
      expect(run().status).toBe(0);
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ ...preference, other: { enabled: false } });
      writeFileSync(config, '{"unfinished":');
      expect(run().status).toBe(1);
      expect(readFileSync(config, "utf8")).toBe('{"unfinished":');
      expect(readdirSync(root)).toEqual([".omc-config.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copies the rule templates without replacing a rule of the project, and reports a failed copy", () => {
    const block = readPhase("04-welcome.md").match(/Copy with the command below\.[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const root = mkdtempSync(join(tmpdir(), "setup-rules-"));
    const rules = join(root, ".claude", "rules");
    const copy = (plugin: string) =>
      spawnSync("bash", ["-c", block], { cwd: root, env: { ...process.env, OMC_SETUP_PLUGIN_ROOT: plugin }, encoding: "utf8" });
    try {
      mkdirSync(rules, { recursive: true });
      writeFileSync(join(rules, "testing.md"), "my own rule\n");
      symlinkSync(join(root, "gone.md"), join(rules, "security.md"));
      const first = copy(REPO_ROOT);
      const templates = readdirSync(join(REPO_ROOT, "templates", "rules")).filter((name) => name.endsWith(".md") && name !== "README.md");
      expect(first.status).toBe(0);
      expect(first.stdout.trim().split("\n")).toEqual(["Kept the existing .claude/rules/security.md", "Kept the existing .claude/rules/testing.md"]);
      expect(lstatSync(join(rules, "security.md")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(root, "gone.md"))).toBe(false);
      expect(readFileSync(join(rules, "testing.md"), "utf8")).toBe("my own rule\n");
      expect(readdirSync(rules).sort()).toEqual(templates.sort());

      // A directory in place of the first template cannot be copied; the template after it still is.
      const plugin = join(root, "plugin");
      mkdirSync(join(plugin, "templates", "rules", "a.md"), { recursive: true });
      writeFileSync(join(plugin, "templates", "rules", "b.md"), "b\n");
      expect(copy(plugin).status).not.toBe(0);
      expect(existsSync(join(rules, "b.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps migration guidance through installer reconciliation until wizard completion", () => {
    const probe = readPhase("04-welcome.md").match(/## Detect Upgrade[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const root = mkdtempSync(join(tmpdir(), "setup-reconcile-"));
    const configPath = join(root, ".omc-config.json");
    const options = { cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: root } };
    const detect = () => execFileSync("bash", ["-c", probe], options).toString().trim();
    try {
      for (const setupVersion of ["v3.2.0", "4.9.0", "unknown", undefined, "5.0.0"]) {
        writeFileSync(configPath, JSON.stringify({ setupVersion, setupCompleted: "2025-01-01" }));
        syncPersistedSetupVersion({ configPath, version: "5.8.0" });
        syncPersistedSetupVersion({ configPath, version: "5.8.1" });
        expect(JSON.parse(readFileSync(configPath, "utf8")).setupVersion).toBe("v5.8.1");
        expect(detect()).toBe(setupVersion === "5.0.0" ? "standard" : "legacy-setup");
        execFileSync("bash", [join(process.cwd(), "scripts/setup-progress.sh"), "complete", "v5.8.1"], options);
        expect(detect()).toBe("standard");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects legacy setups on resume independently of the retired preference", () => {
    const welcome = readPhase("04-welcome.md");
    const probe = welcome.match(/## Detect Upgrade[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const cleanup = readPhase("02-configure.md").match(/## Step 2\.4:[\s\S]*?```bash\n([\s\S]*?)\n```/)![1];
    const root = mkdtempSync(join(tmpdir(), "setup-upgrade-"));
    const config = join(root, ".omc-config.json");
    const run = (script: string) => execFileSync("bash", ["-c", script], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: root, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT }, encoding: "utf8",
    }).trim();
    try {
      expect(run(probe)).toBe("standard");
      writeFileSync(config, '{"silentAutoUpdate":false}');
      expect(run(probe)).toBe("standard");
      writeFileSync(config, '{"setupVersion":"5.8.0","setupCompleted":"2026-10-01"}');
      expect(run(probe)).toBe("standard");
      writeFileSync(config, '{"setupVersion":"3.2.0"}');
      expect(run(probe)).toBe("legacy-setup");
      writeFileSync(config, '\uFEFF{"setupVersion":"4.1.0"}');
      run(cleanup);
      // Volta shims can truncate the eval argument at the first newline.
      expect(run(`node() { command node "$1" "\${2%%$'\\n'*}" "\${@:3}"; }\n${probe}`)).toBe("legacy-setup");
      writeFileSync(config, '{"setupCompleted":"2025-01-01"}');
      expect(run(probe)).toBe("legacy-setup");
      writeFileSync(config, '{"setupVersion":"4.1.0","defaultExecutionMode":"ultrawork"}');
      run(cleanup);
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ setupVersion: "4.1.0" });
      expect(run(probe)).toBe("legacy-setup");
      mkdirSync(join(root, "commands"));
      writeFileSync(join(root, "commands", "ralph-loop.md"), "");
      expect(run(probe)).toBe("upgrade-2x");
      expect(welcome).toContain("Show this section for `upgrade-2x` or `legacy-setup`");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes cleanup for tilde paths and preserves the original on node or mv failure", () => {
    const phase = readPhase("02-configure.md");
    const snippet = phase.match(/## Step 2\.4:[\s\S]*?```bash\n([\s\S]*?)\n```/)?.[1];
    expect(snippet, "Step 2.4 must keep an executable cleanup snippet").toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "setup-drift-cleanup-"));
    const env = { ...process.env, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT };
    const original = JSON.stringify({ silentAutoUpdate: false, defaultExecutionMode: "ultrawork" }, null, 2) + "\n";
    try {
      const config = join(root, ".omc-config.json");
      writeFileSync(config, original);
      execFileSync("bash", ["-c", snippet!], { env: { ...env, CLAUDE_CONFIG_DIR: root } });
      const cleaned = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
      expect(cleaned).toEqual({ silentAutoUpdate: false });

      const tildeConfigDir = join(root, "nested");
      const tildeConfig = join(tildeConfigDir, ".omc-config.json");
      mkdirSync(tildeConfigDir, { recursive: true });
      writeFileSync(tildeConfig, original);
      execFileSync("bash", ["-c", snippet!], {
        env: { ...env, HOME: root, CLAUDE_CONFIG_DIR: "~/nested" },
      });
      expect(JSON.parse(readFileSync(tildeConfig, "utf8"))).toEqual({ silentAutoUpdate: false });
      writeFileSync(tildeConfig, original);
      execFileSync("bash", ["-c", snippet!], {
        env: { ...env, HOME: root, CLAUDE_CONFIG_DIR: "~\\nested" },
      });
      expect(JSON.parse(readFileSync(tildeConfig, "utf8"))).toEqual({ silentAutoUpdate: false });

      const malformed = "{ \"defaultExecutionMode\":";
      writeFileSync(config, malformed);
      execFileSync("bash", ["-c", snippet!], {
        env: { ...env, CLAUDE_CONFIG_DIR: root },
        stdio: "ignore",
      });
      expect(readFileSync(config, "utf8")).toBe(malformed);

      writeFileSync(config, original);
      const fakeBin = join(root, "bin");
      const fakeMv = join(fakeBin, "mv");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(fakeMv, "#!/bin/sh\nexit 1\n");
      chmodSync(fakeMv, 0o755);
      execFileSync("bash", ["-c", snippet!], {
        env: { ...env, CLAUDE_CONFIG_DIR: root, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        stdio: "ignore",
      });
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(readdirSync(root).filter((entry) => entry.includes(".tmp.")).length).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the config untouched when node exits 0 without writing Phase 2 output", () => {
    const phase = readPhase("02-configure.md");
    const cleanup = phase.match(/## Step 2\.4:[\s\S]*?```bash\n([\s\S]*?)\n```/)?.[1];
    const preference = phase.match(/Store the preference:[\s\S]*?```bash\n([\s\S]*?)\n```/)?.[1];
    expect(cleanup, "Step 2.4 must keep an executable cleanup snippet").toBeTruthy();
    expect(preference, "task preference block must remain executable").toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "setup-drift-empty-output-"));
    const config = join(root, ".omc-config.json");
    const original = JSON.stringify({ silentAutoUpdate: false, defaultExecutionMode: "ultrawork" }, null, 2) + "\n";
    const env = { ...process.env, CLAUDE_CONFIG_DIR: root, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT };
    // A node that exits 0 and writes nothing to its destination file.
    const silentNode = "node() { return 0; }\n";
    try {
      writeFileSync(config, original);
      const cleaned = spawnSync("bash", ["-c", silentNode + cleanup!], { cwd: root, env, encoding: "utf8" });
      expect(cleaned.status, cleaned.stderr).toBe(0);
      expect(cleaned.stdout).toContain("WARNING: Failed to clear retired defaultExecutionMode. Existing config was not modified.");
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(readdirSync(root)).toEqual([".omc-config.json"]);

      const written = spawnSync("bash", ["-c", silentNode + preference!.replaceAll("USER_CHOICE", "beads")], { cwd: root, env, encoding: "utf8" });
      expect(written.status).toBe(1);
      expect(written.stdout).toContain("ERROR: Failed to update");
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(readdirSync(root)).toEqual([".omc-config.json"]);

      rmSync(config);
      const created = spawnSync("bash", ["-c", silentNode + preference!.replaceAll("USER_CHOICE", "beads")], { cwd: root, env, encoding: "utf8" });
      expect(created.status).toBe(1);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports the settings integrity probe for enabled, unset, and invalid agent-team settings", () => {
    const snippet = [...readPhase("03-integrations.md").matchAll(/```bash\n([\s\S]*?)\n```/g)]
      .map(([, code]) => code)
      .find((code) => code.includes("Agent teams: ENABLED"));
    expect(snippet, "settings integrity block must remain executable").toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "setup-integrity-"));
    const file = join(root, "settings.json");
    const run = (content: string) => {
      writeFileSync(file, content);
      return spawnSync("bash", ["-c", snippet!], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, CLAUDE_CONFIG_DIR: root },
      });
    };
    try {
      const enabled = { env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" }, teammateMode: "auto" };
      const ok = run(`\uFEFF${JSON.stringify(enabled)}`);
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("settings.json: valid JSON");
      expect(ok.stdout).toContain("Agent teams: ENABLED");
      expect(ok.stdout).not.toContain("WARNING");

      for (const content of ["{}", "[]", '{"env":null}', '{"env":{}}', '{"env":{"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS":false}}']) {
        const result = run(content);
        expect(result.status, content).toBe(0);
        expect(result.stdout, content).toContain("WARNING: Agent teams env var not found in settings.json");
        expect(result.stdout, content).not.toContain("Agent teams: ENABLED");
      }

      const malformed = '{"env":';
      const broken = run(malformed);
      expect(broken.status).toBe(1);
      expect(broken.stdout).toContain("settings.json is invalid JSON");
      expect(broken.stdout).not.toContain("Agent teams");
      expect(readFileSync(file, "utf8")).toBe(malformed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["teams", "display"])("merges %s settings without changing unrelated values", action => {
    const blocks = [...readPhase("03-integrations.md").matchAll(/```bash\n([\s\S]*?)\n```/g)];
    const block = blocks.find(([, code]) => code.includes(action === "teams" ? "SETTINGS_EOF" : "TEAMMATE_MODE"));
    const snippet = block![1].replaceAll("TEAMMATE_MODE", "tmux");
    const root = mkdtempSync(join(tmpdir(), "setup-team-"));
    const file = join(root, "settings.json");
    const run = (prefix = "") => spawnSync("bash", ["-c", prefix + snippet], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: root, OMC_SETUP_PLUGIN_ROOT: REPO_ROOT },
    });
    try {
      const env = { KEEP: 'value "123"', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "0" };
      const numbers = "9007199254740993,0.1234567890123456789,-1e400";
      writeFileSync(file, `\uFEFF{"env":${JSON.stringify(env)},"other":[${numbers}],"teammateMode":"auto"}`);
      const original = readFileSync(file);
      expect(run("node() { return 0; }\n").status).toBe(1);
      expect(readFileSync(file)).toEqual(original);
      expect(readdirSync(root)).toEqual(["settings.json"]);
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      const output = readFileSync(file, "utf8");
      expect(output.replace(/\s/g, "")).toContain(`[${numbers}]`);
      expect(JSON.parse(output)).toEqual({
        env: action === "teams" ? { ...env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" } : env,
        teammateMode: action === "teams" ? "auto" : "tmux",
        other: JSON.parse(`[${numbers}]`),
      });
      for (const absent of ["null", "false"]) {
        writeFileSync(file, `{"env":${absent},"keep":true}`);
        const nullable = run();
        expect(nullable.status, nullable.stderr).toBe(0);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(action === "teams"
          ? { env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" }, keep: true }
          : { env: JSON.parse(absent), keep: true, teammateMode: "tmux" });
      }
      for (const invalid of ["{\r\n", "[]", ...(action === "teams" ? ['{"env":42}'] : [])]) {
        writeFileSync(file, invalid);
        expect(run().status).toBe(1);
        expect(readFileSync(file, "utf8")).toBe(invalid);
        expect(readdirSync(root)).toEqual(["settings.json"]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes the resume boundary without changing the original progress marker", () => {
    const phase = readPhase("02-configure.md");
    const snippet = phase.match(/## Resume Boundary[\s\S]*?```bash\n([\s\S]*?)\n```/)?.[1];
    expect(snippet, "Phase 2 must keep an executable resume-boundary snippet").toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "setup-drift-resume-"));
    try {
      mkdirSync(join(root, ".omc", "state"), { recursive: true });
      writeFileSync(join(root, ".omc", "state", "setup-state.json"), JSON.stringify({ lastCompletedStep: 7 }));
      const resumed = execFileSync("bash", ["-c", `${snippet}\nprintf '%s:%s\\n' "$RESUMED_PHASE_TWO_BOUNDARY" "$RESUME_LAST_COMPLETED_STEP"`], { cwd: root });
      expect(resumed.toString()).toContain("true:7");

      writeFileSync(join(root, ".omc", "state", "setup-state.json"), JSON.stringify({ lastCompletedStep: 2 }));
      const fresh = execFileSync("bash", ["-c", `${snippet}\nprintf '%s:%s\\n' "$RESUMED_PHASE_TWO_BOUNDARY" "$RESUME_LAST_COMPLETED_STEP"`], { cwd: root });
      expect(fresh.toString()).toContain("false:2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tells upgraders that the retired names are removed with no stub or alias", () => {
    const welcome = readPhase("04-welcome.md");
    expect(welcome).toContain("removed in 5.0.0 with no stub or alias:");
    expect(welcome).not.toContain("and are not aliased:");
  });

  it("uses the installed plan and review skill names in the welcome text", () => {
    const welcome = readPhase("04-welcome.md");
    expect(welcome).toContain("/oh-my-claudecode:omc-plan");
    expect(welcome).toContain("/oh-my-claudecode:omc-review");
    expect(welcome).not.toContain("/oh-my-claudecode:plan");
    expect(welcome).not.toContain("/oh-my-claudecode:review");
  });

  it.each([
    ["02-configure.md", "CONFIG_FILE", ".omc-config.json"],
    ["03-integrations.md", "SETTINGS_FILE", "settings.json"],
  ] as const)("executes %s normalizers for a backslash-tilde path", (file, variable, filename) => {
    const blocks = [...readPhase(file).matchAll(/```bash\n(CONFIG_DIR=[\s\S]*?)\n```/g)];
    expect(blocks.length).toBeGreaterThan(0);
    const root = mkdtempSync(join(tmpdir(), "setup-drift-team-path-"));
    try {
      for (const [, block] of blocks) {
        const preamble = block.split("\n").slice(0, 7).join("\n");
        const output = execFileSync("bash", ["-c", `${preamble}\nprintf '%s\\n' "$${variable}"`], {
          cwd: root,
          env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: "~\\claude" },
        });
        expect(output.toString().trim()).toBe(join(root, "claude", filename));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes the task preference config normalizer for a backslash-tilde path", () => {
    const phase = readPhase("02-configure.md");
    const block = phase.match(/Store the preference:[\s\S]*?```bash\n([\s\S]*?)\n```/)?.[1];
    expect(block, "task preference block must remain executable").toBeTruthy();
    const preamble = block!.split("\n").slice(0, 8).join("\n");
    const root = mkdtempSync(join(tmpdir(), "setup-drift-team-path-"));
    try {
      const output = execFileSync("bash", ["-c", `${preamble}\nprintf '%s\\n' "$CONFIG_FILE"`], {
        cwd: root,
        env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: "~\\claude" },
      });
      expect(output.toString().trim()).toBe(join(root, "claude", ".omc-config.json"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Step 2.5 is a hint only: it names the npm command and asks and installs nothing", () => {
    const phase = readPhase("02-configure.md");
    const step = phase.match(/## Step 2\.5:[\s\S]*?(?=\n## Step )/)?.[0];
    expect(step, "Step 2.5 must exist").toBeTruthy();
    expect(step).toContain("npm i -g oh-my-claude-sisyphus@latest");
    expect(step).not.toMatch(/\*\*Question/);
    expect(step).not.toContain("npm install -g");
  });
});
