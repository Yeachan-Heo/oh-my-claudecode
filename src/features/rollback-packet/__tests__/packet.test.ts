import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rollbackPacketCommand } from "../../../cli/rollback-packet.js";
import { clearWorktreeCache } from "../../../lib/worktree-paths.js";
import { createCheckpoint } from "../../checkpoint/index.js";
import {
  checkRollbackPacket,
  createRollbackPacket,
  linkCommit,
  showCommitLinks,
} from "../packet.js";

const IDENTITY = ["-c", "user.name=omc test", "-c", "user.email=test@example.invalid"];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8" }).trim();
}

function readJson(file: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function mutate(file: string, change: (packet: Record<string, any>) => void): void {
  const packet = readJson(file);
  change(packet);
  fs.writeFileSync(file, JSON.stringify(packet, null, 2) + "\n");
}

function codes(findings: Array<{ code: string }>): string[] {
  return findings.map((finding) => finding.code);
}

let repo = "";
let sha = "";
let short = "";

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "rollback-packet-"));
  git(repo, ["init", "-q"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-q", "-m", "first"]);
  sha = git(repo, ["rev-parse", "HEAD"]);
  short = sha.slice(0, 7);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("rollback packet create and check", () => {
  it("writes a packet with the full commit sha, the default steps and false boundary flags, and it checks clean", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    const packet = readJson(file);
    expect(packet.schema_version).toBe("rollback_packet_v0");
    expect(packet.scope.repository_refs.commit_refs).toEqual([sha]);
    expect(packet.plan.map((step: { kind: string }) => step.kind)).toEqual(["git_revert", "validation"]);
    expect(Object.values(packet.boundary).every((value) => value === false)).toBe(true);
    expect(checkRollbackPacket(repo, file)).toEqual([]);
  });

  it("does not read a credential label word in a goal id as a credential", () => {
    for (const goalId of ["G001-rotate-token-for-api-v2", "G002-password-reset", "G003-secret-rotation", "G004-token-budget"]) {
      const { file } = createRollbackPacket(repo, {
        goalId,
        commit: short,
        trigger: "validation_regression",
        summary: "testy czerwone",
      });
      expect(readJson(file).goal_id).toBe(goalId);
      expect(checkRollbackPacket(repo, file)).toEqual([]);
    }
  });

  it("still refuses a provider token shape in a goal id", () => {
    expect(() =>
      createRollbackPacket(repo, {
        goalId: "G001-ghp_0123456789abcdef0123-x",
        commit: short,
        trigger: "validation_regression",
        summary: "testy czerwone",
      }),
    ).toThrow(/credential_value/);
  });

  it("reports credential_value for a credential in a field inside boundary", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.boundary.note = "api_key=abcd1234efgh5678";
    });
    expect(codes(checkRollbackPacket(repo, file))).toContain("credential_value");
  });

  it("reports history_rewrite_requires_gate for a history rewrite step without requires_gate", () => {
    const checkpoint = createCheckpoint(repo, "before rewrite");
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "public_boundary_leak",
      summary: "private marker in history",
      kind: "history_rewrite",
      checkpoint,
    });
    mutate(file, (packet) => {
      packet.plan[0].requires_gate = false;
    });
    expect(codes(checkRollbackPacket(repo, file))).toContain("history_rewrite_requires_gate");
  });

  it("reports history_rewrite_requires_recovery_point when the gate is set and no checkpoint ref is present", () => {
    const checkpoint = createCheckpoint(repo, "before rewrite");
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "public_boundary_leak",
      summary: "private marker in history",
      kind: "history_rewrite",
      checkpoint,
    });
    expect(checkRollbackPacket(repo, file)).toEqual([]);
    mutate(file, (packet) => {
      packet.scope.local_state_refs = [];
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["history_rewrite_requires_recovery_point"]);
  });

  it("refuses history_rewrite without a checkpoint from omc checkpoint list", () => {
    expect(() =>
      createRollbackPacket(repo, {
        goalId: "G002-x",
        commit: short,
        trigger: "public_boundary_leak",
        summary: "private marker in history",
        kind: "history_rewrite",
      }),
    ).toThrow(/checkpoint/);
    expect(() =>
      createRollbackPacket(repo, {
        goalId: "G002-x",
        commit: short,
        trigger: "public_boundary_leak",
        summary: "private marker in history",
        kind: "history_rewrite",
        checkpoint: "ffffffffffff",
      }),
    ).toThrow(/unknown checkpoint/);
  });

  it("reports no_link for a packet without links and warns with a ready link command", () => {
    const { file, warnings } = createRollbackPacket(repo, {
      goalId: "G002-x",
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["no_link"]);
    expect(warnings.join("\n")).toContain("omc rollback-packet link --commit <sha> --goal-id G002-x");
  });

  it("reports boundary_flag_not_false for a true boundary flag", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.boundary.raw_logs_recorded = true;
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["boundary_flag_not_false"]);
  });

  it("reports absolute_path for an action that names a local home path", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.plan[0].action = "restore /home/u/x";
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["absolute_path"]);
  });

  it("rejects a schema_version other than rollback_packet_v0", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.schema_version = "rollback_packet_v1";
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["schema_version"]);
  });
  it("checks the text of fields the schema does not name, so an extra field cannot hide a credential", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.notes = "password: hunter2xyz123";
    });
    expect(codes(checkRollbackPacket(repo, file))).toContain("credential_value");
  });

  it("reports org_marker for an organization marker of the public boundary settings", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.trigger.summary = "release note for Acme Corp";
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual([]);
    expect(codes(checkRollbackPacket(repo, file, { orgMarkers: ["Acme Corp"], allowedUrls: [] }))).toEqual(["org_marker"]);
  });

  it("refuses to write a packet whose summary holds a credential, and writes no file", () => {
    expect(() =>
      createRollbackPacket(repo, {
        goalId: "G002-x",
        commit: short,
        trigger: "validation_regression",
        summary: "token: hunter2xyz123",
      }),
    ).toThrow(/credential_value/);
    expect(fs.existsSync(path.join(repo, ".omc", "rollback-packets"))).toBe(false);
  });

  it("keeps packets and linkage in the state directory when OMC_STATE_DIR is set", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rollback-state-"));
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    clearWorktreeCache();
    try {
      const { file } = createRollbackPacket(repo, {
        goalId: "G002-x",
        commit: short,
        trigger: "validation_regression",
        summary: "testy czerwone",
      });
      expect(file.includes(path.basename(stateDir))).toBe(true);
      expect(fs.existsSync(path.join(repo, ".omc", "rollback-packets"))).toBe(false);
      linkCommit(repo, short, "G002-x");
      expect(showCommitLinks(repo, short)).toEqual([expect.objectContaining({ goal_id: "G002-x" })]);
      expect(checkRollbackPacket(repo, file)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
      clearWorktreeCache();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("refuses a linkage file with a broken line, and names the line", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    fs.writeFileSync(path.join(repo, ".omc", "rollback-packets", "linkage.jsonl"), '{"commit":\n');
    expect(() => checkRollbackPacket(repo, file)).toThrow(/linkage\.jsonl line 1/);
  });

  it("reports destructive_step_requires_gate and schema_invalid, and keeps a validates link", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      commit: short,
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    mutate(file, (packet) => {
      packet.plan[0].destructive = true;
      packet.plan[0].requires_gate = false;
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["destructive_step_requires_gate"]);
    mutate(file, (packet) => {
      packet.plan[0].kind = "not_a_kind";
    });
    expect(codes(checkRollbackPacket(repo, file))).toContain("schema_invalid");
    expect(linkCommit(repo, short, "G002-x", "validates")).toMatchObject({ relation: "validates" });
  });
});

describe("rollback packet link and show", () => {
  it("links a commit to a goal, shows it, and clears no_link for the goal's packets", () => {
    const { file } = createRollbackPacket(repo, {
      goalId: "G002-x",
      trigger: "validation_regression",
      summary: "testy czerwone",
    });
    expect(codes(checkRollbackPacket(repo, file))).toEqual(["no_link"]);

    const row = linkCommit(repo, short, "G002-x");
    expect(row).toMatchObject({ commit: sha, goal_id: "G002-x", relation: "compensates" });
    expect(showCommitLinks(repo, short)).toEqual([expect.objectContaining({ goal_id: "G002-x", relation: "compensates" })]);
    expect(checkRollbackPacket(repo, file)).toEqual([]);
  });

  it("shows no rows for a commit that has no link", () => {
    expect(showCommitLinks(repo, short)).toEqual([]);
  });
});

describe("rollback packet command line", () => {
  it("creates, checks and shows through the command", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(repo);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      await rollbackPacketCommand().parseAsync(
        ["create", "--goal-id", "G002-x", "--commit", short, "--trigger", "validation_regression", "--summary", "testy czerwone"],
        { from: "user" },
      );
      const files = fs.readdirSync(path.join(repo, ".omc", "rollback-packets")).filter((name) => name !== "linkage.jsonl");
      expect(files).toHaveLength(1);
      const packetId = files[0].replace(/\.json$/, "");

      log.mockClear();
      await rollbackPacketCommand().parseAsync(["check", packetId], { from: "user" });
      expect(log.mock.calls.flat()).toContain(`ok ${packetId}`);
      expect(process.exitCode).toBeUndefined();

      await rollbackPacketCommand().parseAsync(["link", "--commit", short, "--goal-id", "G002-x"], { from: "user" });
      log.mockClear();
      await rollbackPacketCommand().parseAsync(["show", "--commit", short], { from: "user" });
      expect(log.mock.calls.flat().join("\n")).toContain("G002-x");
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("exits 1 with one line per finding, and does not print the matched text", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(repo);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      const { file } = createRollbackPacket(repo, {
        goalId: "G002-x",
        commit: short,
        trigger: "validation_regression",
        summary: "testy czerwone",
      });
      mutate(file, (packet) => {
        packet.trigger.summary = "token: hunter2xyz123";
      });
      log.mockClear();
      await rollbackPacketCommand().parseAsync(["check", path.basename(file, ".json")], { from: "user" });
      const output = log.mock.calls.flat().join("\n");
      expect(process.exitCode).toBe(1);
      expect(output).toMatch(/^credential_value\s+trigger\.summary\s/m);
      expect(output).not.toContain("hunter2xyz123");
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

