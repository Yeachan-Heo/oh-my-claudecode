# Native Team Worktree Mode

Native team worktree mode is the opt-in rollout path for running `omc team` workers in dedicated git worktrees while keeping one leader-owned team-specific coordination root. It is intended for runtime-v2 team sessions and is designed to make worker edits isolated without fragmenting task, mailbox, status, or manifest state.

## Availability

- The rollout is **opt-in / config-gated** for the first slice. Do not assume worktree mode is the default behavior.
- The target runtime is `runtime-v2`. Legacy `runtime.ts` remains limited to read/status and cleanup compatibility unless a later plan explicitly expands it.
- No new dependency is required; lifecycle operations use git worktrees plus the existing team CLI/API surfaces.

## Workspace contract

When worktree mode is active, OMC uses this stable layout:

| Field | Contract |
| --- | --- |
| Worktree root | `<repo>/.omc/team/<team-name>/worktrees/<worker-name>` |
| Team-specific coordination root | `<repo>/.omc/state/team/<team-name>` in the leader workspace; `<repo>` is the repository root even when the team was started from a subdirectory |
| Worker cwd | The worker's `worktree_path` |
| Worker coordination | `OMC_TEAM_STATE_ROOT` points back to the team-specific leader-owned coordination root |
| Worker instructions | Worktree-root AGENTS.md holds the worker block first and the repository's own AGENTS.md below it; the original is restored at cleanup |

Workers must keep using `omc team api ...` lifecycle and mailbox operations against the team-specific coordination root. They must not create or mutate a separate local `.omc/state` inside their worker worktree when `OMC_TEAM_STATE_ROOT` is available; for worktree-backed workers it should point at `<repo>/.omc/state/team/<team-name>`.

## Persisted fields

Config, manifest, worker identity, and status surfaces should expose the same locked field set so resume/status/bootstrap paths can reason about worker location without inference:

- `workspace_mode`
- `worktree_mode`
- `team_state_root`
- `working_dir`
- `worktree_repo_root`
- `worktree_path`
- `worktree_branch`
- `worktree_detached`
- `worktree_created`

`workspace_mode` should be `worktree` for worktree-backed sessions and `single` for the existing shared-workspace behavior. `team_state_root` means the team-specific coordination root (`<repo>/.omc/state/team/<team-name>`); if a future feature needs the broader `.omc/state` base, use a separately named field such as `state_base_root`.

## Installed packages

A new worker worktree has no `node_modules`, because git does not copy ignored files. With the default `team.ops.linkNodeModules: false` OMC leaves it that way, and a worker that runs a tool which reads `./node_modules` directly, or a copy outside the repository, finds no packages. Set `team.ops.linkNodeModules` to `true` to link the leader's installed packages into each new worker worktree. The switch is read whenever a worker worktree is created (team start and scale-up), and it is used only on the host backend (`OMC_TEAM_EXECUTION_BACKEND` unset or `host`), where the leader checkout is visible; a container worker gets no links. A scale-up that cannot read the team config still runs: the switch counts as off, no packages are linked, and one stderr line gives the reason: `[omc] node_modules not linked: the config cannot be read (<reason>).`

Two layouts follow from the checks:

- **Linked.** When every check below passes, each package directory in the leader `node_modules` becomes a link to the same directory in the leader checkout (a junction on Windows, a directory symlink elsewhere). A scoped package (`@scope/name`) gets a real `@scope` directory holding one link per package. `.bin` becomes a real directory whose entries link to leader targets inside the leader `node_modules`; other links are skipped, and regular files in `.bin` are copied with their mode. Regular files at the top level are skipped, and dot entries other than `.bin` are skipped. Broken links are skipped.
- **Not linked.** Nothing is linked, and no `node_modules` appears in the worktree. With the switch on, OMC prints one line on stderr for every skip reason, except when the repository has no `package.json` or the worktree already has `node_modules`: `[omc] node_modules not linked for <worker>: <reason>. <advice>`. A worker in a workspace repository, or in a worktree whose dependencies differ from the leader, is also told in its instructions: `Imports may resolve to the leader checkout. Install dependencies in this worktree before you trust test results.` A worker whose leader has no `node_modules` directory (for example Yarn PnP), whose worktree does not ignore `node_modules`, or whose linking fails gets the stderr line only, and its instructions are unchanged.

A worktree is linked only when all of these hold:

- the leader has a `node_modules` directory, and the worktree has none yet;
- `node_modules` is ignored by git in the worktree (`git check-ignore`);
- the repository is not a workspace: `package.json` has no `workspaces` field, `pnpm-workspace.yaml` has no `packages:` line, and no package in `node_modules` resolves to a path in the repository outside `node_modules`;
- `package.json` and each lock file (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`) are byte-identical in the leader and the worktree, and none exists on one side only.

No `package.json` in the repository means no linking and no message. When the team sets `linkNodeModules` to `false`, no link is made and no message is printed. `omc teleport` is unchanged; it has its own switch, `teleport.symlinkNodeModules`.

Warning: a file edited inside a linked package is edited in the leader checkout, because the link points there. A file written into a linked package is written for the leader too, and so for every other worker that links the same package. Do not install dependencies in a linked worktree: a package manager run there may write through the links into the leader `node_modules`. If a worker needs its own install, start the team with `linkNodeModules` set to `false`.

When a worker worktree is removed, its links are removed first, so the leader packages stay in place. A real directory installed in the worktree is removed with the worktree, as usual. While git tracks files under the worktree's `node_modules`, nothing is unlinked: the links stay and are reported. On Windows the copy then stays with the error `worktree_package_links_remain` while a link into the leader or an unreadable directory remains. Removal deletes only the link itself, never the files it points to.

## Safety rules

- OMC must check the leader workspace before provisioning worktrees. If the leader repo is dirty, startup should refuse worktree provisioning rather than copying an unsafe base state.
- Existing compatible clean worker worktrees may be reused.
- Dirty worker worktrees must be preserved and surfaced as warnings/events. Cleanup must not force-remove dirty worker edits.
- Files that git ignores (an ignored `.env`, a local database) do not make a worktree dirty. They are deleted with the worktree and nothing is printed, so copy the ones you need out of it before shutdown. `OMC_PRESERVE_DIRTY` does not save them either. With `1` or `require`, cleanup removes a dirty worktree after a copy of its tracked changes and of the untracked files that git does not ignore, without `.omc/`. With `1` it is removed even when that copy is incomplete, for example because a file is over `OMC_PRESERVE_MAX_BYTES`; `require` keeps the worktree then. In a team with `--repos` the variable changes nothing: a dirty copy is kept.
- Worker worktrees and branches holding commits made after their starting commit that no non-worker branch, tag, or remote has are preserved the same way (`worktree_unmerged`). Nothing merges these branches at shutdown, so merge each one by hand (`git merge <branch>` run in the leader checkout) or discard its commits, then retry shutdown. The `worktree_unmerged` reason names the branch and the command.
- Branch/path mismatches should fail instead of reusing the wrong workspace.
- Rollback may remove newly created clean worktrees and runtime-created branches when safe; reused worktrees are preserved.
- `orphan-cleanup` requires the same instance, provider, pane, and worktree cleanup evidence as normal shutdown. Neither force nor `acknowledge_lost_worktree_recovery` permits deleting unknown ownership records or worktree recovery backups.

`omc team shutdown --force` skips the task-status gate, the graceful waits, and the ownership checks of a worker with no recorded pane or with a pane whose ownership cannot be confirmed; the other cleanup verification still applies. A worker whose row is still `starting` and has no recorded pane keeps the team even with `--force` when its scale-up stopped in phase `effects` or `failed`, since its pane may be live. If cleanup cannot be verified, shutdown returns a non-cleaned result and preserves the worktrees and team state. After a successful shutdown the team's state is removed, tasks and messages included, unless the result is preserved. CLI errors include the outcome and reason/detail; preserved outcomes include affected worker names. Some failures also emit details on stderr. Resolve the worker/provider state and retry shutdown, or have an operator or janitor inspect and clean up the retained paths.

## Migrating branch-aware merge hooks

Team auto-merge creates the merge commit on a detached HEAD. A hook that checks only `git branch --show-current` sees an empty branch and can skip leader validation. The later fast-forward does not rerun `pre-merge-commit`.

OMC sets `OMC_TEAM_MERGE_TARGET_BRANCH` to the leader branch name only for the detached candidate's `git merge`. This example protects `main` and falls back to the current branch for ordinary merges.

```sh
target=${OMC_TEAM_MERGE_TARGET_BRANCH:-$(git branch --show-current)}
[ "$target" = main ] || exit 0
# Run the existing validation here.
```

For a pinned candidate, OMC suppresses `post-merge` in the detached candidate (including when the merge adds `post-merge` under a versioned `core.hooksPath`). The temporary hook directory that makes this possible is installed on every pinned merge, so repositories with no hooks pay for writing and checking its wrapper files and for a wrapper `git rev-parse` lookup whenever Git consults a hook during the merge; each wrapper exits 0 when the real hook is absent. The same wrapper directory is used when publication has already run `post-merge` and then fast-forwards a leader checkout the hook created: only `post-merge` is suppressed there, while every other configured hook (including `reference-transaction`) is resolved from the leader checkout and can still refuse the update. On Git versions with config-defined hooks (`hook.<name>.event` and `hook.<name>.command`, available since Git 2.54), which ignore `core.hooksPath`, OMC reads the effective `hook.<name>.event` configuration in the checkout where the merge runs and, for every hook whose event list contains `post-merge`, passes `-c hook.<name>.event=` to reset the list followed by `-c hook.<name>.event=<event>` for each of its other events in order (applying any empty-value resets already in the config; hook names containing `=` use `--config-env` instead of `-c`). This works on Git 2.54 as well as 2.55+ (where `hook.<event>.enabled` exists): only the `post-merge` event is suppressed, hooks registered for other events still run, disabled hooks stay disabled, and no override is passed when no config-defined hook listens for `post-merge`, which also covers older Git. Publication still runs both file and config `post-merge` hooks once through `git hook run --ignore-missing post-merge`.

When the leader's effective configuration has a relative `core.hooksPath` that points into the leader checkout's own Git directory (for example `.git/hooks`, including through a branch-conditioned include), OMC forwards it to the scratch merger as the absolute path it has in the leader checkout. Without that, the relative path would resolve through the merger's `.git` file and silently skip existing validators such as `pre-merge-commit` and `commit-msg`. Versioned paths such as `.husky` stay relative so the checkout that runs the hook resolves them, including hooks the merge adds or changes, and a leader that is a linked worktree whose `.git/hooks` does not exist keeps native Git behaviour (no hook).

When the leader has a checkout, OMC fast-forwards it with hooks enabled, so `post-merge` runs once in the leader worktree after the update and sees the new leader tip. When the leader has no checkout, OMC runs `post-merge` once in the scratch merger worktree against the candidate before publishing, so a hook that reads the leader ref sees the old tip. If the hook leaves a tip that still contains both the previous leader and the worker history (including an amended merge), OMC re-resolves the leader checkout and publishes that tip in one step: a compare-and-swap from the old leader tip when no checkout exists, or a fast-forward that suppresses only `post-merge` when the hook created or exposed a leader checkout. If the hook changes the tip in a way that drops either history, OMC publishes the plain merge and reports a `hook_commit_rejected` event. If publication is refused (for example a locked ref, moved leader, or dirty checkout), nothing was published and the normal retry path applies; on the ref-only path the hook has already run in the scratch worktree and runs again on the next attempt.

Compared with `origin/dev`, which ran `post-merge` as part of the detached candidate merge before publication and, when the leader had a checkout, again during its fast-forward: the ref-only order still puts the hook before publication so it sees the old leader ref, and a refused ref-only publication still reruns the hook on retry. With a leader checkout, OMC now runs the hook once (on the fast-forwarded checkout) rather than twice per successful merge, and a refused leader fast-forward runs no hook because Git invokes `post-merge` only after the fast-forward succeeds.

## Filter and merge-driver commands in the leader checkout

Team auto-merge runs a filter (`filter.*.clean`, `filter.*.smudge`, `filter.*.process`), merge driver (`merge.*.driver`) or `gpg.ssh.defaultKeyCommand` from the leader checkout when its command text contains a literal relative path that exists only in the leader: a path inside `.git/`, a file present in the leader checkout that is tracked neither in the leader (index or HEAD) nor in the incoming tree, or an existing file outside the checkout such as `../tools/clean`. The path can follow `=`, as in `--file=.git/extra`. Absolute paths, URLs, words such as `origin/.git`, variables, loops, `cd`, globs and substitutions are not interpreted; commands that name a leader-only file only through those stay in the scratch merger checkout.

Set `git config omc.autoMergeCommandDirectory leader` to always run these commands from the leader checkout. Use it when a command reaches leader-only files through a variable, function, `cd`, loop, glob or command substitution. The leader runs the command with access to the leader's untracked files, and filters can read or create files there instead of in the scratch merger checkout.

Set `git config omc.autoMergeCommandDirectory merge` to never run these commands from the leader checkout, matching native Git in the merger checkout. The default is `auto`; any other value stops auto-merge with an error naming the setting and the allowed values.

When `auto` leaves a command in the merger checkout and the command contains `$`, a backquote, `cd` or a glob, a failed filter, at startup or during a merge, and a conflict in a repository with such a merge driver mention `omc.autoMergeCommandDirectory`.

## Leader checkout after a refused fast-forward

When OMC fast-forwards a leader checkout to a published merge and a hook refuses the ref update (for example `reference-transaction`), Git may already have written the merged files and index before the ref move failed. OMC never undoes that work: it leaves the checkout exactly as Git left it, including user edits, hook edits, deletions and mode changes, and reports the `leader_blocked` reason in the event log and leader inbox. That reason lists the merge command's error and, when the checkout changed or its state could not be determined, says that the leader branch did not move, that merged changes from the merge commit may be left in the leader's files and index, that nothing was undone, that the merge is retried on the next poll, and gives `git -C <checkout> status` for inspection. When Git refused before touching the checkout, the reason only reports the refusal.

Once the blocker is gone, the next poll retries publication from that left-over checkout. A retry succeeds when the checkout still matches the candidate on the paths the merge updates; if a hook or user staged a differing edit to a merged path, Git refuses the retry with its local-changes error and the checkout keeps the content until that edit is committed or set aside. Locks, rebase-in-progress and multiple-holder checks still decide whether the merge may be attempted.

## Several repositories

`omc team --repos backend,frontend "<task>"` gives each worker one copy of each named repository. It works in a folder with an `.omc-workspace` marker that is not a git repository itself (see [Multi-repo workspaces](REFERENCE.md#multi-repo-workspaces-with-omc-workspace)). The names are folder names under that marker folder. Each copy is a folder named after its repository, inside the worker's folder (`working_dir` in `omc team status --json`). The flag is off by default.

- `--repos` turns worktree mode on as `named` when it is disabled.
- Without the flag, the marker's `repos` list gives the names, but only when worker copies are on and the folder is outside git. Otherwise the list is ignored.
- Every name is checked before any team state is written. `omc team --dry-run --repos ...` prints the same refusals.
- `--repos` with no value prints `Usage: omc team --repos <dir,dir> [N:agent-type[:role]] "<task description>"`.

A refused start writes nothing and exits non-zero. Each refusal starts with its code:

| Code | When | Message |
| --- | --- | --- |
| `workspace_marker_required` | `--repos` is given and no `.omc-workspace` marker is found from the folder upwards (the search stops at the home folder) | `--repos needs a parent folder with an .omc-workspace file` |
| `workspace_repos_required` | Worker copies are on, the folder is outside git and holds a marker, but neither the flag nor the marker names repositories | `use --repos backend,frontend or add "repos" to .omc-workspace` |
| `workspace_repos_unsupported` | `--repos` is combined with auto-merge (`--auto-merge` or `OMC_TEAMS_AUTO_MERGE=1`), `OMC_TEAM_PR_FLOW=1`, `OMC_TEAM_RESUME_BRANCH`, `OMC_TEAM_STACK_BASE=1`, or a container backend | `--repos cannot be combined with <name>`, where `<name>` is the first of them found |

A name that is not a git repository with a commit, that lies outside the marker folder, or that is listed twice is refused by the workspace repository checks (`workspace_repo_not_git`, `workspace_repo_outside`, `workspace_repo_duplicate`).

## Folder trust

- Claude Code asks whether to trust a folder when a worker starts in one it has not trusted. A worktree uses the trust of the repository's main checkout, so the question appears only when that checkout is untrusted; `git worktree list` shows the main checkout first. A separate nested repository, such as a submodule, needs its own trust. The start then fails with `claude_directory_consent_required`, and `omc team` prints how to trust the main checkout.
- Codex asks the same kind of question about the folder a worker starts in. The start then fails with `codex_workspace_untrusted`, and `omc team` prints how to trust the folder. Whether trust of the main checkout also covers a worktree for Codex is not verified; the printed hint names both folders.
- Both trust hints also name the worker folder that the failing worker started in (`The worker folder is <path>.`), in the stderr text and in the `hints` array of `--json` output.
- OMC never answers the Claude question (`claude_directory_consent_required`) or the newer Codex question (`codex_workspace_untrusted`), because trusting a folder enables its settings and hooks.
- One exception: the older Codex folder dialog (`Do you trust the contents of this directory?` with `› 1. Yes, continue`) is answered by OMC with `Yes, continue`, both when a worker starts and when a message is sent to a pane that shows it.

## CLI and status expectations

`omc team status <team-name> --json` should make the workspace contract observable. JSON consumers should be able to find `workspace_mode`, `worktree_mode`, `team_state_root`, and each worker's worktree metadata without reading private files directly.

Human status output should also surface the mode and worktree path/branch details enough for users to understand where worker changes live and whether cleanup preserved a dirty worktree.

## Team PR flow and branch resume

- `OMC_TEAM_PR_FLOW=1` (leader environment, off by default) turns on the team PR flow. The leader forces named worktrees, refuses to start with auto-merge (`PR flow excludes auto-merge`), and stores the flow and its base branch in the team config (`pr_flow_base_branch`). Workers started later (scale-up, recovery) take the flow from that stored value, not from the environment of the process that starts them. The worker overlay then asks the worker to push `omc-team/<team>/<worker>`, open or reuse a pull request with `gh pr create --fill --base <leader branch>`, and report `PR: <url>` in its completion result. A completion without a `PR: https://` line is refused by `transition-task-status`. A reviewer role (`critic`, `code-reviewer`, `security-reviewer`) gets no publication step and no PR line. Any other task gets the step, which says that a task that changed no files skips it. The gate asks for the PR line only when the task changed files: its worktree differs from the commit it started from (a tracked or untracked change, or a commit after that commit; the root `AGENTS.md` overlay does not count). A task whose worktree cannot be read is treated as changed.
- In worker Claude sessions the `PreToolUse` git guardrail enforces the flow whatever `OMC_GIT_GUARDRAILS` says, on the hook path through `run.cjs` too. A worker pushes only its own branch to `origin`, as `git push origin HEAD` (or the branch itself) with exactly one refspec, which is that branch. It may not force, delete, `--mirror`, `--all`, `--tags`, `--follow-tags`, `--recurse-submodules`, `--repo`, name another remote or a URL, or use `git -C`, `git -c`, `--git-dir`, `--work-tree`, a `cd` or `pushd`, or a `GIT_*` repository variable in the same command. When `push.followTags` or `push.recurseSubmodules` (`submodule.recurse`) is configured, the push needs `--no-follow-tags` or `--no-recurse-submodules` (the publication step uses `git push --no-follow-tags --no-recurse-submodules -u origin HEAD`). Executable names are compared after lower-casing and dropping a Windows `.exe` suffix, so `git.exe` and `gh.exe` follow the same rules. `gh pr merge`, and any other push, exit 2. Shell reserved words and the prefix wrappers (`for`, `if`, `{`, `env`, `sudo`, `nice`, `timeout`, `nohup`) do not hide a command. A push behind a wrapper option that changes the directory (`env -C dir`, `env --chdir=dir`, `sudo -D dir`, `sudo --chdir=dir`) is refused, and so is a push behind any option of a wrapper before `git` (`nice -n 5 git push`): the guard does not exempt it. Redirections (`2>&1`, `> file`, `| tail`) do not change the push arguments. Limits: a push written as shell text (`bash -c 'git push ...'`) is read by the flow guard, but the git guardrail does not exempt it, so it is refused while that guardrail is active; a git or gh alias that names a push or a merge is refused where it is set (`git config alias.*`, `gh alias set`, `gh alias import`), but an alias that was set outside the flow (a global config) is not read. Any other command that runs git or gh (`setsid`, `flock`, `stdbuf`, `doas`, `find -exec`, or a program the guard does not know) is read where its words stand, and a push behind it is refused. A git or gh command under `xargs` is refused, because its input can add arguments. A change of a remote or of a URL rewrite (`git remote set-url`, `add`, `rename` or `remove`; a `git config` write to `remote.*`, `url.*`, `push.followTags`, `push.recurseSubmodules` or `submodule.recurse`) and a merge through `gh api` are refused too. The branch is read from the working directory of the hook call, so a directory change in an earlier command is not seen. Codex and Gemini workers get the publication step from the overlay text, and the push guard below applies to them too, with the limits listed there.
- `OMC_TEAM_RESUME_BRANCH=<branch>` (leader environment) makes the worker worktree check out that branch: an existing branch is used as it is, a branch that exists only on `origin` is created from `origin/<branch>`, and a missing one is created from the base ref. It names one branch, so it works with a single worker; the leader refuses to start more. It cannot be combined with `OMC_TEAM_PR_FLOW=1`: the leader refuses to start, because the PR flow guard lets a worker push only `omc-team/<team>/<worker>`, never the resumed branch. It cannot be combined with auto-merge either (the leader refuses to start): the merge orchestrator watches `omc-team/<team>/<worker>`, not the resumed branch.

- Non-Claude workers (Codex, Gemini and the other providers) have no `PreToolUse` guard, so their git gets a push guard instead (`src/team/external-push-guard.ts`). A Claude worker under `OMC_TEAM_PR_FLOW=1` gets it too, next to the `PreToolUse` guard: that guard reads the text of a command, so it cannot tell what a script, a variable or another program pushes, and it still covers what pre-push cannot see (see Limits). The push guard is set in the pane environment with `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (git 2.31 or newer; on older git the worker's start fails with a message). The worker's git runs hooks from a guard directory under the team state root. That directory holds one shim per hook name of githooks(5). Each shim finds the user's hooks directory when git calls it (so husky 9 and hooks created after the worker started work) and runs the user's hook at its real path, with the same arguments and stdin. A hook without the executable bit is skipped on POSIX, as git skips it. The guard directory and its files are read-only (mode 0555 on POSIX), so a hook installer such as lefthook's `install -f` fails instead of replacing `pre-push` (`git lfs install --local` fails too; install hooks before the team starts); the modes are not enforced on Windows or for root. Every removal of a team state root (disposal, retry, startup rollback) goes through `removeTeamStateTree`, which makes the guard directories writable first; a plain `rm` of such a root fails for a worker that is not root. `pre-push` in the team repository refuses; under `OMC_TEAM_PR_FLOW=1` it lets through only `omc-team/<team>/<worker>` pushed to `origin`, as a fast-forward, with no force or delete, and then runs the user's `pre-push` and returns its exit code. The push URL of `origin` is read once, when the team's first worker starts, and kept as a hash in the team state: a `pushurl` the user has configured works, a later change of it is refused for every worker of the team, and so are several push URLs. Pushes from other repositories run the user's hooks unchanged. No file of the user changes (repository config, global config, hooks directory); the guard directory goes with the team state at shutdown. If the guard cannot be prepared, the worker's start or scale-up is rolled back with a message naming the worker.
  Limits: `git push --no-verify`, `git -c core.hooksPath=... push`, `git send-pack` and any program that starts git without the `GIT_CONFIG_*` variables (`env -i`, `env -u GIT_CONFIG_COUNT`) skip pre-push, and `gh pr merge` is not a git command, so none of these is stopped by this guard. A Claude worker's `PreToolUse` guard still refuses `gh pr merge`, `git send-pack` and a push to any other branch when they stand in the command, but not when a script runs them. A worker in a container gets no push guard unless `OMC_TEAM_CONTAINER_ENV` passes the `GIT_CONFIG_*` variables in. The shims make each commit about 0.2 s slower. A worker whose Codex shell policy drops variables with `KEY` in their names (`ignore_default_excludes = false`) loses the guard's configuration; this is not verified. A clone of the team repository and a submodule of it have another common git directory, so their pushes are not checked by pre-push.

## SSH agent for workers

- `OMC_SSH_AGENT_LINK=1` (leader environment, off by default; never on Windows) gives a host worker a stable `SSH_AUTH_SOCK` in `<home>/.omc/run`. The link points at the leader's session agent, and it is repointed to the live agent the leader's tmux session names when the old agent socket is gone. The worker refreshes it before each `omc team api` call, and the leader refreshes it on each monitor cycle.
- A read-only role (for example `critic`) never gets the socket, under any `OMC_TEAM_WORKER_PERMISSIONS` value. A worker in a container backend gets none either.
- Limit: after the worker's shell reconnects, a `git push` made before the first `omc team api` call of that worker can fail with an ssh error when the leader is idle. The next push works after that call.
- A refresh failure never changes the answer of `omc team api`; ssh reports its own error.

## Verification checklist for changes

Use the source PRD/test-spec checklist when modifying this area. At minimum, changes should cover:

1. Worktree planning disabled/no-op and active path modes.
2. Fresh, reused, dirty, and mismatched worktree lifecycle cases.
3. Runtime-v2 startup/spawn state: worker cwd, env, config, manifest, and identity all agree.
4. Bootstrap prompts and trigger paths use `$OMC_TEAM_STATE_ROOT` for worktree-backed workers.
5. Scale-up workers inherit the same team-specific coordination root and worktree instruction strategy.
6. Shutdown/cleanup removes safe clean worktrees, preserves dirty ones, and reports warnings.
7. CLI help/status tests cover the opt-in rollout and locked status field set.

Recommended focused commands:

```bash
npm test -- --run src/team/__tests__/git-worktree.test.ts
npm test -- --run src/team/__tests__/worker-bootstrap.test.ts
npm test -- --run src/team/__tests__/runtime-v2.dispatch.test.ts
npm test -- --run src/team/__tests__/runtime-v2.shutdown.test.ts
npm test -- --run src/team/__tests__/api-interop.dispatch.test.ts
npm test -- --run src/team/__tests__/api-interop.cwd-resolution.test.ts
npm test -- --run src/team/__tests__/scaling-launch-config.test.ts
npm test -- --run src/team/__tests__/runtime-v2.node-modules.test.ts
npm test -- --run src/cli/__tests__/team-runtime-boundary.test.ts
npm run build
```

## Review notes

- Keep the first slice narrow: runtime-v2 startup/spawn/dispatch/scale-up/resume/status/shutdown/cleanup plus legacy read/cleanup compatibility.
- Do not reduce scope by omitting status visibility, dirty-worktree preservation, or team-specific coordination-root behavior; those are part of the locked contract.
- Prefer explicit persisted fields over reconstructing worktree state from paths or branch names.
