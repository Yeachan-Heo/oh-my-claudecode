import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { teamStateRoot } from "./state-paths.js";

/**
 * Push guard for an external team worker (a non-Claude provider). Its tool calls do not pass the Claude
 * PreToolUse guard, so the guard sits in git itself: a pre-push hook.
 *
 * git runs hooks from core.hooksPath. The worker gets that path only through GIT_CONFIG_COUNT, the
 * command-scope configuration git reads from the environment, so no file of the user (no .git/config,
 * no global config, no user hook) changes. The guard directory links every hook of the user's hooks
 * directory unchanged, except pre-push, which refuses. Under the team PR flow the worker may publish
 * only its own branch to origin (the rule of scripts/lib/pr-flow-guard.mjs); every other push is refused.
 *
 * Limit: `git push --no-verify` skips pre-push, and `gh pr merge` is not a git command at all; neither
 * is stopped here.
 */
export function installExternalPushGuard(options: {
  worktree: string;
  guardDir: string;
  ownBranch?: string;
}): Record<string, string> {
  const source = userHooksDirectory(options.worktree);
  rmSync(options.guardDir, { recursive: true, force: true });
  mkdirSync(options.guardDir, { recursive: true });
  if (source !== null && existsSync(source)) {
    for (const entry of readdirSync(source)) {
      if (entry === "pre-push") continue;
      symlinkSync(join(source, entry), join(options.guardDir, entry));
    }
  }
  const hook = join(options.guardDir, "pre-push");
  writeFileSync(hook, prePushScript(options.ownBranch), { mode: 0o755 });
  chmodSync(hook, 0o755);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: options.guardDir,
  };
}

/** The guard of a team worker: none for a Claude worker, which has its own PreToolUse guard. */
export function externalWorkerPushGuardEnv(args: {
  agentType: string;
  cwd: string;
  teamName: string;
  workerName: string;
  worktree: string;
  prFlow: boolean;
}): Record<string, string> {
  if (args.agentType === "claude") return {};
  return installExternalPushGuard({
    worktree: args.worktree,
    guardDir: join(
      teamStateRoot(args.cwd, args.teamName),
      "external-push-guard",
      args.workerName,
    ),
    ...(args.prFlow
      ? { ownBranch: `omc-team/${args.teamName}/${args.workerName}` }
      : {}),
  });
}

function userHooksDirectory(worktree: string): string | null {
  try {
    const top = git(worktree, ["rev-parse", "--show-toplevel"]);
    const configured = git(worktree, [
      "config",
      "--type=path",
      "--get",
      "core.hooksPath",
    ]);
    if (configured.length > 0) {
      return isAbsolute(configured) ? configured : resolve(top, configured);
    }
    return resolve(worktree, git(worktree, ["rev-parse", "--git-path", "hooks"]));
  } catch {
    // Not a repository: there is nothing to push, and the guard still refuses.
    return null;
  }
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    // `git config --get` exits 1 when the key is unset: an empty value, not a failure.
    if (args[0] === "config" && (error as { status?: number }).status === 1) {
      return "";
    }
    throw error;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function prePushScript(ownBranch: string | undefined): string {
  const allowed = ownBranch === undefined ? "" : shellQuote(`refs/heads/${ownBranch}`);
  return [
    "#!/bin/sh",
    "# Written by OMC for an external team worker. Not a user hook: the user's hooks are linked beside it.",
    `allowed=${allowed}`,
    'if [ -n "$allowed" ] && [ "$1" = origin ]; then',
    "  ok=1",
    "  while read -r _local_ref _local_sha remote_ref _remote_sha; do",
    '    [ "$remote_ref" = "$allowed" ] || ok=0',
    "  done",
    '  if [ "$ok" = 1 ]; then exit 0; fi',
    "fi",
    "echo 'omc: this worker may not push. The leader publishes the work; report the commit instead.' >&2",
    "exit 1",
    "",
  ].join("\n");
}
