# oh-my-claudecode v5.9.0: Simplification release with deprecations, hook performance and guarded shell fixes

## Release Notes

Release with **18 new features**, **70 bug fixes**, **1 security improvement**, and **76 other changes** across **239 merged PRs**.

### Highlights

- **Simplified and deprecated dead surfaces:** the simplification series removed unreachable modules, scripts and tests, and `docs/MIGRATION.md` lists every API deprecated in this minor (#5483, #5464, #5511).
- **Hook performance and fixes:** lightweight Stop, PreCompact and tool-event hooks run in the trusted Worker, project-memory PostToolUse is scoped to the tools it learns from, and several hook bugs are fixed (#5486, #5397, #5416, #5426).
- **Keywords and RALPLAN gate:** `ralph:` now goes through the RALPLAN gate in UserPromptSubmit, colloquial triggers are removed, and ultrathink no longer gets injected text (#5506, #5406, #5417, #5430).
- **Team and herdr:** herdr workers stay in the pane foreground process group, grok workers receive `reasoningEffort`, and team recovery and cleanup fail closed (#5071, #5262, #5256, #5327).
- **Five-hour guard:** the guard refuses bare names of files it writes when PATH is unknown, and no longer reads `exec -a` / `env --argv0` / `env -C` operands as PATH resets (#5270, #5301).
- **Security:** vulnerable `fast-uri` is kept out of the bridge bundles (#5058).

### Breaking Changes & Migration

See [docs/MIGRATION.md](docs/MIGRATION.md) for details and migration steps.

- **Team bridge exports removed:** modules behind `oh-my-claude-sisyphus/team` that no runtime path spawns are gone; use `omc team` CLI commands instead.
- **Team instance ownership:** cleanup requires matching instance and launch evidence; legacy v1 opt-out and low-level `teamCleanup` are removed; `OMC_RUNTIME_V2=0` is rejected for native CLI jobs.
- **Cancellation scope:** `cancel --force` targets only the current session; use `--all` for all sessions.
- **Host load gate:** negative `OMC_HOST_LOAD_THRESHOLD`, `OMC_FREE_MEMORY_THRESHOLD` and `OMC_MAX_SIBLING_SESSIONS` now fall back to defaults; use `OMC_HOST_LOAD_GATE_DISABLED=1` to disable the gate.
- **Rule globs:** unescaped `{a,b}` in rule `globs` and `paths` is alternation; escape literal braces.
- **Keyword triggers:** `handle it all`, `end to end`, `e2e this` no longer start autopilot and `think hard` no longer starts ultrathink; use the keywords instead.
- **Shipyard:** glossary renamed `CONTEXT.md` → `GLOSSARY.md`, tracker artifacts are tracker-only, and the audit report is contract v2.
- **SSRF guard:** literal IPv6 unique-local, link-local, unspecified and multicast addresses are rejected, including the Gitea REST fallback.
- **Git-less state root:** non-git sessions use one canonical root; existing per-cwd `.omc/` roots are not adopted automatically.
- **Team MCP runtime** is deprecated CLI-only; **native team worktree mode** is opt-in.

### Removals & Deprecations

- Deprecated with removal in the next major (unless noted): think-mode (#5435), auto-slash-command (#5440), background-agent and its notification hook (#5442), silent auto-update (#5444), team runtime v1 and scaling/team exports (#5449, #5446, #5445), `stopHookCallbacks` and `omc config-stop-callback` (#5451), `omc install`/`omc info`/`omc test-prompt` (#5453, #5504), recovery hook and six hook modules (#5456, #5461), preemptive-compaction hook (#5465), PreCompact restore (#5466), learner detection exports (#5503), `todo-continuation` mode (#5507), and Jev `intent` settings (#5474).
- Removed dead code, scripts, templates and tests across the simplification series: unused feature modules (#5366, #5383, #5469, #5470, #5471, #5477), MCP helpers and tool groups (#5370, #5372), Jev shadow recorders (#5382), scripts and captures (#5362, #5364, #5365, #5375, #5377, #5379, #5384, #5424, #5457, #5458), path and config helpers (#5371, #5376), notification templates and custom integrations (#5387, #5436, #5447), and dead stop/installer/HUD branches (#5386, #5388, #5389, #5416, #5507).

### Five-Hour Guard

- Refuse a bare name of a file the guard writes when the command's PATH is not known (#5270).
- Treat an operand of `exec -a`, `env --argv0` or `env -C` as a non-PATH reset (#5301).
- Publish the pause file before its THRESHOLD line (#5216).
- Run the guard tool tests on macOS in a separate path-filtered workflow (#5266).

### Keywords & RALPLAN Gate

- Apply the RALPLAN gate for `ralph:` in the UserPromptSubmit script (#5506) with both-path parity tests (#5512).
- Drop colloquial trigger phrases without a reproduced report (#5406) and route build-me phrases through the explicit autopilot gate (#5417).
- Stop injecting text on `ultrathink`, which Claude Code handles natively (#5430).
- Single keyword trigger list checked against the live detector (#5399) and one shared skill-trigger question list in the judgment-point registry (#5278).

### Team, Provider & Herdr

- Keep herdr workers in the pane foreground process group (#5071).
- Pass `reasoningEffort` to grok workers (#5262), give a running grok worker the engaged startup recheck (#5264), name absolute inbox paths in prompt-mode startup prompts (#5263), and name known grok startup errors while stopping waits on exited workers (#5292).
- Finish idle worker recovery instead of retrying forever (#5256), reconcile unmerged worker commits after restart (#5316), fail closed on the Codex 0.177.3 resume picker (#5327), and point team hints at existing `omc team` commands (#5243).
- Provider: project instructions and settings for a provider worker (#5222), hold the provider pool while a limit pause lasts (#5220), per-task model and automatic cleanup of finished tasks (#5221), keep a team behind a cleaned stamp judgeable and report corrupt task files (#5237).
- Remove unused `oh-my-claude-sisyphus/team` exports (#5241) and deprecate the v1 runtime and scaling entry points (#5449, #5446).

### Hook Fixes & Performance

- Run lightweight Stop, PreCompact and tool-event hooks in the trusted Worker (#5486), scope project-memory PostToolUse to tools it learns from (#5397), fold project-memory and wiki SessionStart hooks into session-start (#5416), inject rules and directory context from one handler (#5426), and make the TS learner bridge the only skill-injector source (#5450).
- Stop opening the job database nothing writes to (#5398), stop printing pre-compact output that becomes a compaction instruction (#5427), stop advising the removed TaskOutput tool (#5432), honor `DISABLE_OMC` for every plugin hook in `run.cjs` (#5394), and remove the undocumented `reason` field and `ask` behavior from PermissionRequest decisions (#5223).
- Continue active Autoresearch missions and release Stop at expiry (#5328), preserve the current session autopilot phase on precompact (#5312), and read changed lines for the Stop drift guard with one `git diff` (#5233).
- Recognise Russian (#5235) and Korean (#5320) completion claims in the Stop drift guard, seal the wiki manifest from the session-end hook (#5431), and detach unused Jev judgments (#5433).
- Shell/guard hardening: shared shell parser for permission-handler and git guardrails (#5265, #5269, #5287, #5297), refuse process substitution in unquoted `${...}` (#5285), refuse machine-wide kill commands (#5227), refuse auto-approval of commands with whitespace bash keeps in words (#5271), and proportional memory for the memory guard (#5217).

### New Features & Improvements

- Jev: retire the `intent` point now with variables removed two minor releases later (#5474); add `omc jev status` and doctor section (#5259), Jev HUD point states and breaker (#5267), `OMC_JEV_PROFILE` shadow mode (#5280), and `tools/diagnostics/jev_replay.mjs` (#5258); pin the served model in Jev log lines (#5250).
- Playbooks read a block-list `extends` as one list of base skills (#5181) and parse frontmatter as YAML (#5067); skills sync `why`, `how`, `reflect`, `architect` (#5180) and statechart (#5178) to pstack semantics.
- HUD: opt-in short session ID (#5294), copyable `label:[value]` values (#5307), and transcript prefix scanning (#5335). Session: matched vs displayed sessions in friction reports (#5342), reuse file metadata when sorting artifacts (#5339), and scan all project transcripts for named project filters (#5348).
- Fixes across session, notes, wiki, teleport, wait, setup, MCP and Windows: permission/config/frontmatter/wikilink/session-friction/session-search (#5121, #5284, #5296, #5300, #5303, #5305, #5330, #5331, #5338, #5341, #5344, #5345, #5346), notepad CRLF/pruning/headings/UTC (#5309, #5314, #5334, #5343), teleport GitLab and PR head (#5333, #5336), wait poll interval and auto-continue notice (#5332, #5405), setup jq/settings dumps/skip-hooks (#5289, #5404, #5409), installer/install (#5326, #5420, #5421), MCP (#5310, #5400), SDK working directory (#5315), ralph map tickets (#5317), doctor (#5229, #5306), state tools (#5215, #5225), persistent-mode idle cooldown (#5164), and hidden console windows on Windows (#5208, #5231).
- Security and build: keep vulnerable `fast-uri` out of bridge bundles (#5058), generated-artifact authorization schema v3 (#5452), stop compiling tests/maps into dist (#5414), keep compiled tests and source maps out of the npm package (#5410), and expose `omc` on the plugin Bash PATH (#5439).

### Documentation

- List APIs deprecated in this minor (#5483), archive pre-4.0 migration notes (#5396), reduce outdated README translations to install steps (#5476), and sync docs/CLAUDE/team/skills/tools/README content (#5392, #5395, #5399, #5407, #5415, #5418, #5422, #5455, #5460, #5467, #5473, #5246).

### Stats

- **239 PRs merged** | **18 new features** | **70 bug fixes** | **1 security/hardening improvement** | **76 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.9.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.8.10...v5.9.0

## Contributors

Thank you to all contributors who made this release possible!

@agerescue @an8466 @Bensonluo @chuenchen309 @goranai @imssurya @iyoda @KimSungBeen @maciejdrazkowski @Oscar-Williams @pangpang778 @rick-mingyu-liu @seunggabi @willowite @wufei-png @xqnode @Yeachan-Heo
