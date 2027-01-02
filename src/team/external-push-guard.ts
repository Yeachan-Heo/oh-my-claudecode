import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { teamStateRoot } from "./state-paths.js";
import { buildProviderEnvironment } from "./worker-launch-ack.js";

/**
 * Push guard for a team worker that sits in git itself, in the hooks git runs. An external worker (a non-Claude
 * provider) always gets it, because its tool calls do not pass the Claude PreToolUse guard. A Claude worker gets it
 * under the PR flow: the PreToolUse guard reads the text of a command, and the text does not tell what a script, a
 * variable or another program pushes.
 *
 * git runs hooks from core.hooksPath. The worker gets that path only through the command-scope
 * configuration in GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n, so no file of the user
 * (no .git/config, no global config, no user hook) changes. The guard directory holds one shim per
 * hook name of githooks(5). A shim finds the user's hooks directory when git runs it, reading the
 * configuration without the command-scope entry (with `~` and `%(prefix)/` expanded, as git does), and
 * runs the user's hook at its real path with the same arguments and stdin. A hook without the executable
 * bit is skipped on POSIX, as git skips it. Husky 9 and hooks created after the worker started therefore work.
 *
 * The guard directory and its shims are read-only (mode 0555), so a tool that installs hooks into the
 * directory git reads cannot replace pre-push (lefthook's postinstall runs `lefthook install -f`, for one;
 * its write then fails). OMC makes the directory writable again only to replace it or remove it: removeTeamStateTree
 * calls unlockExternalPushGuards before every removal of a team state root. Windows does not enforce these modes, and root ignores them.
 *
 * pre-push of the team repository refuses, except under the team PR flow, where it lets through only
 * `omc-team/<team>/<worker>` pushed to `origin` as a fast-forward (no force, no delete). The push URL of origin is
 * read when the team's first guard is installed, so the user's own pushurl works and a later change of it does not;
 * several push URLs are refused. Pushes that pre-push allows then run the user's pre-push with the same
 * stdin and arguments. Pushes from any other repository run the user's hooks unchanged.
 *
 * Limits: `git push --no-verify`, `git -c core.hooksPath=... push`, `git send-pack` and any program that starts git
 * without the GIT_CONFIG_* variables (`env -i`, `env -u GIT_CONFIG_COUNT`) bypass pre-push; `gh pr merge` is not a git command and is not stopped. A clone of the team repository
 * and a submodule of it have another common git directory, so their pushes are taken for another
 * repository and reach the remote without this check. The guard is a guard against accidental
 * publication, not a sandbox.
 */

/** Hook names of githooks(5) (git 2.47). Each name gets a shim in the guard directory. */
const HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
] as const;

/** Directory name under the team state root that holds one guard directory per worker. */
const GUARD_ROOT_NAME = "external-push-guard";

export function installExternalPushGuard(options: {
  worktree: string;
  guardDir: string;
  ownBranch?: string;
  inherited: Record<string, string | undefined>;
  /**
   * Refuse in every repository, not only in the one that contains `worktree`. A folder that is itself a repository
   * (a multi-repository team) would otherwise limit the refusal to itself, and its nested repositories would push freely.
   */
  refuseEverywhere?: boolean;
}): Record<string, string> {
  assertGitVersion();
  const teamRepo = options.refuseEverywhere === true ? "" : (commonDirOf(options.worktree) ?? "");
  // Every entry the worker will carry, then the guard's own entry last: the guard never drops a user value.
  const pairs: Array<[string, string]> = [
    ...inheritedGitConfig(options.inherited),
    ["core.hooksPath", options.guardDir],
  ];
  const pushUrlHash = options.ownBranch === undefined
    ? ""
    : originPushUrlHash(options.worktree, options.inherited, join(dirname(options.guardDir), "origin-push-url"));
  unlockGuardDir(options.guardDir);
  rmSync(options.guardDir, { recursive: true, force: true });
  mkdirSync(options.guardDir, { recursive: true });
  for (const name of HOOK_NAMES) {
    const script =
      name === "pre-push"
        ? prePushShim(teamRepo, options.ownBranch, pushUrlHash, options.guardDir)
        : forwardShim(name, options.guardDir);
    const path = join(options.guardDir, name);
    writeFileSync(path, script, { mode: 0o755 });
    chmodSync(path, 0o555);
  }
  chmodSync(options.guardDir, 0o555);
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(pairs.length),
  };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** Whether a worker carries the push guard: a Claude worker outside the PR flow has only its PreToolUse guard. */
function carriesPushGuard(agentType: string, prFlow: boolean): boolean {
  return agentType !== "claude" || prFlow;
}

/**
 * Refuses a worker that carries the push guard on git older than 2.31, before any pane is split for it.
 * A worker without the guard is never checked.
 */
export function assertPushGuardGitVersion(args: { agentType: string; prFlow: boolean }): void {
  if (carriesPushGuard(args.agentType, args.prFlow)) assertGitVersion();
}

/** The guard of a team worker: none for a Claude worker outside the PR flow, which has only its PreToolUse guard. */
export function externalWorkerPushGuardEnv(args: {
  agentType: string;
  cwd: string;
  teamName: string;
  workerName: string;
  worktree: string;
  prFlow: boolean;
  inherited: Record<string, string | undefined>;
  refuseEverywhere?: boolean;
}): Record<string, string> {
  if (!carriesPushGuard(args.agentType, args.prFlow)) return {};
  try {
    // The guard lives under the team state root of cwd. For a cwd that is not a directory, the state root is
    // resolved elsewhere (getOmcRoot), so the guard would be installed outside the team without any error.
    if (!isDirectory(args.cwd)) {
      throw new Error(`the team cwd ${args.cwd} is not a directory`);
    }
    return installExternalPushGuard({
      worktree: args.worktree,
      guardDir: join(
        teamStateRoot(args.cwd, args.teamName),
        GUARD_ROOT_NAME,
        args.workerName,
      ),
      inherited: args.inherited,
      refuseEverywhere: args.refuseEverywhere === true,
      ...(args.prFlow
        ? { ownBranch: `omc-team/${args.teamName}/${args.workerName}` }
        : {}),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot prepare the push guard for ${args.agentType === "claude" ? "" : "external "}worker "${args.workerName}": ${reason}`,
    );
  }
}

/**
 * Makes every guard directory under a team state root writable again, so that the root can be removed.
 * Call it before removing a team state root that may hold guard directories.
 */
export function unlockExternalPushGuards(teamStateRootDir: string): void {
  const root = join(teamStateRootDir, GUARD_ROOT_NAME);
  if (!isRealDir(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) unlockGuardDir(join(root, entry.name));
  }
}

/**
 * Removes a team state root, or a detached copy of one. Every removal of a team state root goes through here,
 * because a guard directory inside it is read-only and must be unlocked before its files can be removed.
 * `removeTree` replaces the plain removal (tests inject one).
 */
export async function removeTeamStateTree(
  path: string,
  removeTree?: (path: string) => Promise<void> | void,
): Promise<void> {
  unlockExternalPushGuards(path);
  if (removeTree) await removeTree(path);
  else await rm(path, { recursive: true, force: true });
}

/** Makes one guard directory and its files writable, so that it can be replaced or removed. */
function unlockGuardDir(dir: string): void {
  if (!isRealDir(dir)) return;
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) chmodSync(join(dir, entry.name), 0o755);
  }
}

/** An existing directory, following symbolic links (a team cwd may be a link to one). */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A real directory, not a symbolic link: chmod and readdir follow a link out of the state root. */
function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The common git directory of the worktree, or null when it is not inside a repository. */
function commonDirOf(worktree: string): string | null {
  const result = spawnSync(
    "git",
    ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status === 0) {
    // A successful exit always prints the directory. Empty or missing output is a failed read: refused here,
    // never taken for a repository.
    if (typeof result.stdout !== "string" || result.stdout.trim() === "") {
      throw new Error(`git rev-parse printed no common directory in ${worktree}`);
    }
    return result.stdout.trim();
  }
  if (/not a git repository/.test(result.stderr)) return null;
  throw new Error(
    `git rev-parse failed in ${worktree}: ${result.stderr.trim()}`,
  );
}

/**
 * The git hash of the URL `git push origin` goes to, after pushurl and pushInsteadOf, as the worker's git resolves it. Read once per
 * team and kept in `file`: the workers share the repository config, so a URL one worker changed must not become the allowed one when a
 * worker is added or recovered. A hash, because the URL can hold a credential. Without an origin nothing is kept and no push
 * matches.
 */
function originPushUrlHash(worktree: string, inherited: Record<string, string | undefined>, file: string): string {
  if (existsSync(file)) return readFileSync(file, "utf8");
  const env = buildProviderEnvironment(inherited);
  const url = spawnSync("git", ["-C", worktree, "remote", "get-url", "--push", "origin"], { encoding: "utf8", env, windowsHide: true });
  if (url.error) throw url.error;
  if (url.status !== 0) return "no-origin";
  const input = url.stdout.replace(/\r?\n$/, "");
  // In the worktree, because the length of the hash follows the repository's object format.
  const hash = execFileSync("git", ["-C", worktree, "hash-object", "--stdin"], { encoding: "utf8", env, input, windowsHide: true }).trim();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, hash);
  return hash;
}

/** GIT_CONFIG_COUNT entries exist from git 2.31; --path-format and --show-scope need the same or older. */
function assertGitVersion(): void {
  const out = execFileSync("git", ["version"], { encoding: "utf8", windowsHide: true });
  const match = /git version (\d+)\.(\d+)/.exec(out);
  const major = Number(match?.[1] ?? 0);
  const minor = Number(match?.[2] ?? 0);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new Error(
      `git 2.31 or newer is required for the worker push guard, found: ${out.trim()}`,
    );
  }
}

/**
 * The git configuration entries the worker will carry from the inherited variables and from
 * OMC_TEAM_WORKER_ENV_PASSTHROUGH, resolved the way buildProviderEnvironment resolves them at launch.
 * Their pairs are returned again so the guard can append its own entry after them.
 */
function inheritedGitConfig(
  inherited: Record<string, string | undefined>,
): Array<[string, string]> {
  const env = buildProviderEnvironment(inherited);
  const raw = env.GIT_CONFIG_COUNT;
  if (raw === undefined || raw === "") return [];
  if (!/^\d+$/.test(raw)) {
    throw new Error(`GIT_CONFIG_COUNT is not a count: ${raw}`);
  }
  const pairs: Array<[string, string]> = [];
  for (let index = 0; index < Number(raw); index++) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    if (key === undefined || value === undefined) {
      throw new Error(
        `GIT_CONFIG_KEY_${index} or GIT_CONFIG_VALUE_${index} is missing for GIT_CONFIG_COUNT=${raw}`,
      );
    }
    pairs.push([key, value]);
  }
  // An inherited hooksPath that names a guard directory belongs to another worker (or a stale one). Kept, the
  // shim would take it for the user's hooks and call that shim, which calls back: git would never finish.
  return pairs.filter(
    ([key, value]) => !(key.toLowerCase() === "core.hookspath" && isGuardDirPath(value)),
  );
}

/** Whether a path names a worker's guard directory: `.../external-push-guard/<worker>`. */
function isGuardDirPath(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length >= 2 && parts[parts.length - 2] === GUARD_ROOT_NAME;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Sets `dir` to the user's hooks directory as git reads it now. Only the command-scope entry that points git
 * at this guard directory is skipped; other command-scope entries (passed to the worker through GIT_CONFIG_*)
 * are kept, and the last one wins, as in git. With no hooksPath in the user's configuration, the default is
 * the common directory's hooks. `--type=path` expands `~` and `%(prefix)/` as git does for hooksPath. A
 * relative hooksPath is relative to the worktree top, where git runs hooks.
 */
function resolveHooksDir(guardDir: string): string[] {
  return [
    "dir=",
    `guard=${shellQuote(guardDir)}`,
    "while IFS= read -r line; do",
    "  case $line in",
    '    "command\t$guard") ;;',
    "    *) dir=${line#*\t} ;;",
    "  esac",
    "done <<OMC_CONFIG",
    "$(git config --type=path --show-scope --get-all core.hooksPath)",
    "OMC_CONFIG",
    '[ -n "$dir" ] || dir=$(git rev-parse --git-common-dir)/hooks',
  ];
}

/**
 * The user's hook runs only where git would run it: an existing file that, on POSIX, is executable.
 * git skips a hook without the executable bit; Windows has no such bit and git runs any existing file.
 */
const HOOK_IS_RUNNABLE = [
  '[ -f "$hook" ] || exit 0',
  'if [ ! -x "$hook" ]; then',
  "  case $(uname -s) in MINGW*|MSYS*|CYGWIN*) ;; *) exit 0 ;; esac",
  "fi",
];

function forwardShim(name: string, guardDir: string): string {
  return [
    "#!/bin/sh",
    `# Written by OMC for a team worker: runs the user's ${name} hook as it is when git calls this.`,
    ...resolveHooksDir(guardDir),
    `hook="$dir/${name}"`,
    ...HOOK_IS_RUNNABLE,
    'exec "$hook" "$@"',
    "",
  ].join("\n");
}

function prePushShim(
  teamRepo: string,
  ownBranch: string | undefined,
  pushUrlHash: string,
  guardDir: string,
): string {
  const refusal = ownBranch === undefined
    ? "omc: this worker may not push. The leader publishes the work; report the commit instead."
    : `omc: this worker may not push that. It may push only ${ownBranch}, without force, to the push URL origin had when the team started.`;
  const own = ownBranch === undefined ? "" : `refs/heads/${ownBranch}`;
  return [
    "#!/bin/sh",
    "# Written by OMC for a team worker. pre-push refuses in the team repository, except the",
    "# worker's own branch to origin under the PR flow. Other repositories get the user's hook unchanged.",
    ...resolveHooksDir(guardDir),
    `team=${shellQuote(teamRepo)}`,
    `own=${shellQuote(own)}`,
    `urlhash=${shellQuote(pushUrlHash)}`,
    'hook="$dir/pre-push"',
    'if [ -z "$team" ] || [ "$(git rev-parse --path-format=absolute --git-common-dir)" = "$team" ]; then',
    "  input=$(cat; printf x)",
    "  input=${input%x}",
    "  refuse=1",
    // With several push URLs, --all prints more than one line, so the comparison below never matches; this branch names the cause.
    "  urls=$(git remote get-url --push --all origin 2>/dev/null)",
    '  case $urls in *"\n"*) several=1 ;; *) several= ;; esac',
    '  if [ -n "$own" ] && [ "$1" = origin ] && [ -n "$several" ]; then',
    "    echo 'omc: origin has several push URLs; the worker push guard allows exactly one.' >&2",
    "    exit 1",
    "  fi",
    // $2 is the URL git pushes to, after pushInsteadOf and pushurl.
    '  if [ -n "$own" ] && [ "$1" = origin ] && [ "$(git remote get-url --push --all origin)" = "$2" ] && [ "$(printf %s "$2" | git hash-object --stdin)" = "$urlhash" ]; then',
    "    refuse=0",
    "    while read -r local_ref local_sha remote_ref remote_sha; do",
    '      [ -n "$local_ref" ] || continue',
    '      [ "$remote_ref" = "$own" ] || refuse=1',
    "      case $local_sha in *[!0]*) ;; *) refuse=1 ;; esac",
    '      case $remote_sha in *[!0]*) git merge-base --is-ancestor "$remote_sha" "$local_sha" || refuse=1 ;; esac',
    "    done <<OMC_REFS",
    "$input",
    "OMC_REFS",
    "  fi",
    '  if [ "$refuse" = 1 ]; then',
    `    echo ${shellQuote(refusal)} >&2`,
    "    exit 1",
    "  fi",
    ...HOOK_IS_RUNNABLE.map((line) => `  ${line}`),
    "  printf '%s' \"$input\" | \"$hook\" \"$@\"",
    "  exit $?",
    "fi",
    ...HOOK_IS_RUNNABLE,
    'exec "$hook" "$@"',
    "",
  ].join("\n");
}
