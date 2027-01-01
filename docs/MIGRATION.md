# Migration Guide

Notes for versions before 4.0 (v2.x and v3.x) are in [MIGRATION-ARCHIVE.md](MIGRATION-ARCHIVE.md).

This guide covers migrations from v4.x onward. Find your current version below.

---

## Table of Contents

- [v5.30.0: OpenClaw Command Gateway Quoted Placeholders Refused](#v5300-openclaw-command-gateway-quoted-placeholders-refused)
- [v5.31.0: `project_memory_add_note` Removed](#v5310-project_memory_add_note-removed)
- [v5.31.0: Removed CLI Commands](#v5310-removed-cli-commands)
- [After v5.31.0: `omc ask` Refuses Its Flags After the Prompt](#after-v5310-omc-ask-refuses-its-flags-after-the-prompt)
- [v5.31.0: Deprecated APIs](#v5310-deprecated-apis)
- [v5.31.0: babysit Skill Deprecated](#v5310-babysit-skill-deprecated)
- [v5.31.0: Deprecated Names](#v5310-deprecated-names)
- [v5.31.0: Deprecated MCP Tools](#v5310-deprecated-mcp-tools)
- [v5.9.0: Deprecated APIs](#v590-deprecated-apis)
- [v5.31.0: Removed Jev Points and Variables](#v5310-removed-jev-points-and-variables)
- [v5.9.0: Team Bridge Exports Removed from `oh-my-claude-sisyphus/team`](#v590-team-bridge-exports-removed-from-oh-my-claude-sisyphusteam)
- [v5.9.0: Host Load Gate Threshold Values](#v590-host-load-gate-threshold-values)
- [v5.9.0: Rule Glob Brace Alternation](#v590-rule-glob-brace-alternation)
- [v5.9.0: Colloquial Keyword Triggers Removed](#v590-colloquial-keyword-triggers-removed)
- [v5.9.0: Glossary File Rename (CONTEXT.md → GLOSSARY.md)](#v590-glossary-file-rename-contextmd--glossarymd)
- [v5.9.0: Shipyard Tracker Artifacts and Audit Contract v2](#v590-shipyard-tracker-artifacts-and-audit-contract-v2)
- [v5.9.0: SSRF Guard for IPv6 Literals](#v590-ssrf-guard-for-ipv6-literals)
- [v5.9.0: Team Instance Ownership](#v590-team-instance-ownership)
- [v5.9.0: Cancellation Scope](#v590-cancellation-scope)
- [v4.x → v5.0: Workflow Retirement](#v4x--v50-workflow-retirement)
- [v5.9.0: Team MCP Runtime Deprecation (CLI-Only)](#v590-team-mcp-runtime-deprecation-cli-only)
- [v5.9.0: Native Team Worktree Mode (Opt-In)](#v590-native-team-worktree-mode-opt-in)
- [v5.9.0: Git-less State Root Recovery](#v590-git-less-state-root-recovery)
- [v5.9.0: Team State Root Is the Repository Root](#v590-team-state-root-is-the-repository-root)

---

## v5.30.0: OpenClaw Command Gateway Quoted Placeholders Refused

A `{{name}}` placeholder in an OpenClaw command gateway template (the `command` of a `type: "command"` gateway) must now stand unquoted, because OMC quotes the value itself. A template that puts a placeholder inside quotes, in a comment, after a backslash or a quote, or after `$(...)`, `${...}` (other than a plain `${NAME}`, which is a normal word), `$'`, a backtick, a here-doc, `((`, `[` or `[[` is refused: the gateway returns `success: false` with an error, runs no shell, and writes one line to stderr that names the gateway. Only keys that OMC supplies are checked.

| Before (refused) | After |
| --- | --- |
| `"mycmd \"{{instruction}}\""` | `mycmd {{instruction}}` |
| `"curl -d '{\"text\":\"{{instruction}}\"}' http://x"` | `curl -H 'Content-Type: application/json' --data-raw {{payloadJson}} http://x` |

The JSON row now sends the whole `{{payloadJson}}` (the payload), not only a `text` field. The curl rows use `--data-raw` because `-d` reads `@file` as the content of a file.

A placeholder inside text that a second shell reads (`sh -c`, `ssh host`, `eval`, `tmux new`) is not made safe by this change; see [OPENCLAW-ROUTING.md](OPENCLAW-ROUTING.md).

---

## v5.31.0: `project_memory_add_note` Removed

The `project_memory_add_note` MCP tool is removed. Remember requests now go to one store by kind: ordinary requests go to Claude Code auto memory, stable team rules to CLAUDE.md, and project memory keeps only rules with an expiry or priority, or ones you explicitly ask to store there.

What changes:

- A call to `project_memory_add_note` now fails as an unknown tool. For a rule, use `project_memory_add_directive` (pass `ttl` for an expiring one). For knowledge, put it in CLAUDE.md or ask Claude Code to remember it (auto memory).
- Existing notes are not deleted or moved. Notes already stored in `.omc/project-memory.json` under `customNotes` still load: `project_memory_read` shows them in the `notes` section, and a directive write keeps them.
- `project_memory_write` with the default `merge: false` replaces the whole memory object. A write that omits `customNotes` removes the notes, so send them back unchanged. With `merge: true`, omitted fields are kept, and `customNotes` is merged, so a partial write leaves the notes in place.

Migration path:

1. List the notes: `project_memory_read` with `section: "notes"`.
2. For each note you still need, store it in the right place above.
3. When you no longer need a note in project memory, remove it from `customNotes` with `project_memory_write` and `merge: false`, sending the rest of the memory unchanged. Removal does not work with `merge: true`, because merged notes are kept.

---

## v5.31.0: Removed CLI Commands

These commands are removed. Typing one prints a single line with its replacement and exits with code 1. Nothing on disk is deleted by the removal. `omc teleport` is not removed yet: it still works, prints a notice on stderr, and is removed in the next major release.

| Removed | Replacement |
| --- | --- |
| `omc config-star-reminder on` or `off` | none: the star request is removed. The `starReminder` key in `.omc-config.json` is ignored and can be deleted. |

---

## After v5.31.0: `omc ask` Refuses Its Flags After the Prompt

`omc ask` exits with code 1 and starts no provider when `--read-only`, `--allow-write`, `--prompt-stdin` or `--agent-prompt` stands as a separate argument after `-p`, `--print` or `--prompt`. Up to v5.31.0 such a flag was sent to the provider as prompt text and had no effect, so a call that looked read-only could write.

| Before | After |
| --- | --- |
| `omc ask codex -p "explain this" --read-only` | `omc ask codex --read-only -p "explain this"` |
| `omc ask codex -p "explain this" --agent-prompt critic` | `omc ask codex --agent-prompt critic -p "explain this"` |
| `omc ask codex -p what does --read-only do` | `omc ask codex -p "what does --read-only do"` |
| `omc ask codex -p --read-only` (the flag is the whole prompt) | `omc ask codex --prompt=--read-only` |

---

## v5.31.0: Deprecated APIs

These symbols are deprecated in the next release and are removed in the next major. A row whose name is a code declaration is marked `@deprecated` in the source. A row about a flag, an environment variable, a directory, an MCP tool or a CLI command has no declaration to mark, so the row is its only notice.

| Deprecated | Replacement | PR |
| --- | --- | --- |
| `profile` command (`omc profile`), the `--profile` / `-P` launch flag and `OMC_PROFILES_DIR` (`profileCommand`, `resolveLaunchProfileDir`, `extractProfileFlag`). `omc model-profile` and `--model-profile` are not affected | set `CLAUDE_CONFIG_DIR=<dir>` for each account; that directory holds the account's own settings, memory, skills and sessions; removed in the next major | #6212 |
| Custom tools: the `custom_tools_reload` MCP tool, the `custom` tool group (`OMC_ENABLE_TOOLS=custom`) and the user tool directories (`tools/` under the OMC config root, `OMC_CUSTOM_TOOLS_PATHS`, and the project `tools/` with `OMC_TRUST_PROJECT_TOOLS=1`) (`src/tools/custom/`) | MCP servers configured in Claude Code (`claude mcp add`); removed in the next major | #6212 |
| `OMC_MODEL_OVERLAY` environment variable, `templates/model-overlays/`, and the `<model-overlay>` blocks added at SessionStart and subagent start (`isModelOverlayEnabled`). Not affected: recording the session model, which `OMC_TASK_LIST_EAGER=native` enables in `scripts/model-overlay.mjs` | no replacement; removed in the next major | #6212 |
| Context injector (`ContextCollector`, `contextCollector`, `injectPendingContext`, `injectContextIntoText`, `createContextInjectorHook`, and their types) | no replacement; removed in the next major | #6212 |
| Commands module (`expandCommand`, `expandCommandPrompt`, `getCommand`, `getAllCommands`, `listCommands`, `commandExists`, `expandCommands`, `getCommandsDir`, `ExpandedCommand`). The root `CommandInfo` export is not deprecated | the plugin's `commands/` and `skills/` directories, which Claude Code loads; removed in the next major | #6212 |
| CLI `omc autoresearch` (prints a hard-deprecation message only) | `/oh-my-claudecode:autoresearch` skill (`skills/autoresearch/`); removed in the next major | #6212 |

---

## v5.31.0: babysit Skill Deprecated

The `babysit` skill and its `--playbook babysit` recipe are deprecated. Both still run in this release and are removed in the next major release. Their name is kept as a pointer until then.

| Deprecated | Replacement |
| --- | --- |
| `babysit` skill (`/oh-my-claudecode:babysit`) and `--playbook babysit` | `fix-ci` for red checks, `get-pr-comments` for review threads, `fix-merge-conflicts` for conflicts (merge commit only), and `stacked-delivery` for queued stacks. Round recording: `fix-ci` records the CI rounds; `babysit` keeps recording the review-thread and conflict rounds of its host driver, and the `map` readiness loop records the same lanes, so no round is counted twice. The watch-pr observation and verdict code (`src/features/watch-pr`) is unchanged. |

---

## v5.31.0: Deprecated Names

These names are deprecated and keep working until the next major release. Exports are marked `@deprecated` in the source. Skills, commands and agents are announced here only: their files stay. Move to the replacement now.

| Deprecated | Replacement | PR |
| --- | --- | --- |
| Export `processSetupInit` | `processSetup({ trigger: 'init', ... })`, which calls the same function | #6221 |
| Command `/oh-my-claudecode:compact` | built-in `/compact [instructions]` | #6221 |
| Skill `in-your-own-words` | ask Claude to restate the goal, the problem and the success check before it starts | #6221 |

---

---

## v5.31.0: Deprecated MCP Tools

These MCP tools still run. Each one is marked `[DEPRECATED]` in its tool description, and each is removed in the next major. The replacement column names the path to use now.

| Deprecated MCP tool | Replacement | PR |
| --- | --- | --- |
| `notepad_write_manual` | Claude Code auto memory, or a manual edit of the notepad file (existing MANUAL entries stay readable) | #6214 |
| `lsp_replace_symbol` | `Read`, then `Edit` (the diagnostics the tool returns after the write are not repeated) | #6214 |
| `load_omc_skills_local` | `list_omc_skills` | #6214 |
| `load_omc_skills_global` | `list_omc_skills` | #6214 |

## v5.9.0: Deprecated APIs

These symbols are deprecated in this release, and nothing below is removed yet. Each one is marked `@deprecated` in the source, except `omc config-stop-callback` and the Jev `intent` settings, which print a deprecation notice at runtime. Unless its row says otherwise, each is removed in the next major. Where an export is renamed, the declared name is in parentheses.

| Deprecated | Replacement | PR |
| --- | --- | --- |
| Think mode (22): `createThinkModeHook`, `clearThinkModeState`, `getThinkModeState`, `isThinkModeActive`, `processThinkMode`, `shouldActivateThinkMode`, `shouldActivateUltrathink`, `detectThinkKeyword`, `detectUltrathinkKeyword`, `removeThinkCodeBlocks` (`removeCodeBlocks`), `extractThinkPromptText` (`extractPromptText`), `getHighVariant`, `isAlreadyHighVariant`, `getThinkingConfig`, `getClaudeThinkingConfig`, `THINKING_CONFIGS`, `ThinkModeState`, `ModelRef`, `MessageWithModel`, `ThinkModeInput`, `ClaudeThinkingConfig`, `ThinkingConfig` | no replacement; removed in the next major | #5435 |
| Auto slash command (24): `createAutoSlashCommandHook`, `processSlashCommand`, `detectSlashCommand`, `extractSlashPromptText` (`extractPromptText`), `parseSlashCommand`, `removeSlashCodeBlocks` (`removeCodeBlocks`), `isExcludedCommand`, `executeSlashCommand`, `findCommand`, `discoverAllCommands`, `listAvailableCommands`, `AUTO_SLASH_COMMAND_HOOK_NAME` (`HOOK_NAME`), `AUTO_SLASH_COMMAND_TAG_OPEN`, `AUTO_SLASH_COMMAND_TAG_CLOSE`, `SLASH_COMMAND_PATTERN`, `EXCLUDED_COMMANDS`, `AutoSlashCommandHookInput`, `AutoSlashCommandHookOutput`, `ParsedSlashCommand`, `AutoSlashCommandResult`, `CommandInfo` (the hook-local type; the root CommandInfo export from ./commands is a different type and is not deprecated), `CommandMetadata`, `CommandScope`, `ExecuteResult` | no replacement; removed in the next major | #5440 |
| Background agent (10, internal: not exported from the package root or its exports map): `BackgroundManager`, `ConcurrencyManager`, `getBackgroundManager`, `resetBackgroundManager`, `BackgroundTask`, `BackgroundTaskStatus`, `BackgroundTaskConfig`, `LaunchInput`, `ResumeInput`, `TaskProgress` | no replacement; removed in the next major | #5442 |
| Background notification hook (10): `createBackgroundNotificationHook`, `processBackgroundNotification`, `processBackgroundNotificationHook`, `checkBackgroundNotifications`, `handleBackgroundEvent`, `BACKGROUND_NOTIFICATION_HOOK_NAME` (`HOOK_NAME`), `BackgroundNotificationHookConfig`, `BackgroundNotificationHookInput`, `BackgroundNotificationHookOutput`, `NotificationCheckResult` | no replacement; removed in the next major | #5442 |
| `SilentUpdateConfig`, `hasPendingUpdateRestart`, `clearPendingUpdateRestart`, `getPendingUpdateVersion` (internal: not exported from the package root or its exports map) | no replacement; removed in the next major | #5444 |
| `LEGACY_TEAM_MCP_TOOLS` | use `omc team api` operations; removed in the next major | #5445 |
| `LayoutStabilizer`, `LayoutStabilizerOptions`, `mergeAllWorkerBranches`, `buildLegacyTeamDeprecationHint`, `checkLeaderStaleness`, `maybeNudgeLeader`, `TmuxRunner` | no replacement; removed in the next major | #5445 |
| `scaleUp` | no replacement; removed in the next major | #5446 |
| `startTeam` | `omc team --task "<task>"`; removed in the next major | #5449 |
| `monitorTeam` | `omc team status <team-name>`; removed in the next major | #5449 |
| `shutdownTeam` | `omc team shutdown <team-name>`; removed in the next major | #5449 |
| `resumeTeam` | `omc team status <team-name>` (read-only); removed in the next major | #5449 |
| `TeamConfig`, `TeamRuntime`, `RuntimeWorkerStatus` (`WorkerStatus`), `TeamSnapshot`; `ActiveWorkerState` is marked internal and is not exported from `./team` | no replacement; removed in the next major | #5449 |
| `StopHookCallbacksConfig`, `OMCConfig.stopHookCallbacks`, CLI `omc config-stop-callback` without `--profile` (named profiles are not deprecated) | use the `notifications` config (the CLI has no replacement command); removed in the next major | #5451 |
| CLI `omc install` (prints a deprecation note unless `--quiet`) | use `omc setup`; removed in the next major | #5453 |
| CLI `omc info`, CLI `omc test-prompt` (both hidden; each run prints a deprecation note on stderr) | no replacement command; removed in the next major | #5504 |
| Recovery hook (52): `createRecoveryHook`, `handleRecovery`, `detectRecoverableError`, `handleContextWindowRecovery`, `detectContextLimitError`, `detectContextLimitErrorInText`, `parseContextLimitError`, `parseTokenLimitError`, `containsTokenLimitError`, `handleEditErrorRecovery`, `detectEditError`, `detectEditErrorInOutput`, `detectEditErrorInText`, `processEditOutput`, `handleSessionRecovery`, `detectSessionErrorType` (`detectErrorType`), `isRecoverableError`, `isSessionRecoverable`, `readRecoveryMessages` (`readMessages`), `readRecoveryParts` (`readParts`), `findRecoveryEmptyMessages` (`findEmptyMessages`), `findRecoveryThinkingBlocks` (`findMessagesWithThinkingBlocks`), `findRecoveryOrphanThinking` (`findMessagesWithOrphanThinking`), `injectRecoveryTextPart` (`injectTextPart`), `prependRecoveryThinkingPart` (`prependThinkingPart`), `stripRecoveryThinkingParts` (`stripThinkingParts`), `replaceRecoveryEmptyTextParts` (`replaceEmptyTextParts`), `TOKEN_LIMIT_PATTERNS`, `TOKEN_LIMIT_KEYWORDS`, `CONTEXT_LIMIT_RECOVERY_MESSAGE`, `CONTEXT_LIMIT_SHORT_MESSAGE`, `NON_EMPTY_CONTENT_RECOVERY_MESSAGE`, `TRUNCATION_APPLIED_MESSAGE`, `RECOVERY_FAILED_MESSAGE`, `EDIT_ERROR_PATTERNS`, `EDIT_ERROR_REMINDER`, `RETRY_CONFIG`, `TRUNCATE_CONFIG`, `RECOVERY_MESSAGES`, `RECOVERY_PLACEHOLDER_TEXT` (`PLACEHOLDER_TEXT`), `ParsedTokenLimitError`, `RetryState`, `TruncateState`, `RecoveryResult`, `RecoveryConfig`, `RecoveryErrorType`, `RecoveryMessageData` (`MessageData`), `RecoveryStoredMessageMeta` (`StoredMessageMeta`), `RecoveryStoredTextPart` (`StoredTextPart`), `RecoveryStoredToolPart` (`StoredToolPart`), `RecoveryStoredReasoningPart` (`StoredReasoningPart`), `RecoveryStoredPart` (`StoredPart`) | no replacement; removed in the next major | #5456 |
| Agent usage reminder hook (8): `createAgentUsageReminderHook`, `loadAgentUsageState`, `saveAgentUsageState`, `clearAgentUsageState`, `TARGET_TOOLS`, `AGENT_TOOLS`, `REMINDER_MESSAGE`, `AgentUsageState` | no replacement; removed in the next major | #5461 |
| Comment checker hook (12): `createCommentCheckerHook`, `checkForComments`, `applyCommentFilters` (`applyFilters`), `BDD_KEYWORDS`, `TYPE_CHECKER_PREFIXES`, `COMMENT_CHECKER_MESSAGE_HEADER` (`HOOK_MESSAGE_HEADER`), `LINE_COMMENT_PATTERNS`, `EXTENSION_TO_LANGUAGE`, `CommentInfo`, `CommentCheckResult`, `CommentPendingCall` (`PendingCall`), `CommentCheckerConfig` | no replacement; removed in the next major | #5461 |
| Empty message sanitizer hook (17): `createEmptyMessageSanitizerHook`, `sanitizeMessages`, `sanitizeMessage`, `hasTextContent`, `isToolPart`, `hasValidContent`, `PLACEHOLDER_TEXT`, `TOOL_PART_TYPES`, `EMPTY_MESSAGE_SANITIZER_HOOK_NAME` (`HOOK_NAME`), `EMPTY_MESSAGE_SANITIZER_DEBUG_PREFIX` (`DEBUG_PREFIX`), `EMPTY_MESSAGE_SANITIZER_ERROR_PATTERNS` (`ERROR_PATTERNS`), `MessagePart`, `MessageInfo`, `MessageWithParts`, `EmptyMessageSanitizerInput`, `EmptyMessageSanitizerOutput`, `EmptyMessageSanitizerConfig` | no replacement; removed in the next major | #5461 |
| Non-interactive env hook (7): `nonInteractiveEnvHook`, `isNonInteractive`, `NON_INTERACTIVE_ENV_HOOK_NAME` (`HOOK_NAME`), `NON_INTERACTIVE_ENV`, `SHELL_COMMAND_PATTERNS`, `NonInteractiveEnvConfig`, `ShellHook` | no replacement; removed in the next major | #5461 |
| Plugin patterns (16): `getFormatter`, `isFormatterAvailable`, `formatFile`, `getLinter`, `lintFile`, `validateCommitMessage`, `runTypeCheck`, `runTests`, `runLint`, `runPreCommitChecks`, `getPreCommitReminderMessage`, `getAutoFormatMessage`, `FormatConfig`, `LintConfig`, `CommitConfig`, `PreCommitResult` | no replacement; removed in the next major | #5461 |
| Thinking block validator hook (23): `createThinkingBlockValidatorHook`, `isExtendedThinkingModel`, `hasContentParts`, `startsWithThinkingBlock`, `findPreviousThinkingContent`, `prependThinkingBlock`, `validateMessage`, `validateMessages`, `getValidationStats`, `THINKING_BLOCK_VALIDATOR_HOOK_NAME` (`HOOK_NAME`), `CONTENT_PART_TYPES`, `THINKING_PART_TYPES`, `THINKING_MODEL_PATTERNS`, `DEFAULT_THINKING_CONTENT`, `SYNTHETIC_THINKING_ID_PREFIX`, `PREVENTED_ERROR`, `ThinkingValidatorMessagePart` (`MessagePart`), `ThinkingValidatorMessageInfo` (`MessageInfo`), `ThinkingValidatorMessageWithParts` (`MessageWithParts`), `MessagesTransformInput`, `MessagesTransformOutput`, `MessagesTransformHook`, `ValidationResult` | no replacement; removed in the next major | #5461 |
| Preemptive compaction hook (16): `createPreemptiveCompactionHook`, `estimateTokens`, `analyzeContextUsage`, `getSessionTokenEstimate`, `resetSessionTokenEstimate`, `clearRapidFireDebounce`, `RAPID_FIRE_DEBOUNCE_MS`, `PREEMPTIVE_DEFAULT_THRESHOLD` (`DEFAULT_THRESHOLD`), `CRITICAL_THRESHOLD`, `COMPACTION_COOLDOWN_MS`, `MAX_WARNINGS`, `CHARS_PER_TOKEN`, `CONTEXT_WARNING_MESSAGE`, `CONTEXT_CRITICAL_MESSAGE`, `ContextUsageResult`, `PreemptiveCompactionConfig` | no replacement; removed in the next major | #5465 |
| PreCompact restore (6): `findLatestCheckpointForRestore`, `formatCheckpointRestoreContext`, `markCheckpointRestored`, `CHECKPOINT_MAX_AGE_MS`, `CHECKPOINT_MAX_BYTES`, `RestoreCandidate` | no replacement; removed in the next major | #5466 |
| Learner detection hook (5): `processResponseForDetection`, `getLastDetection`, `clearDetectionState`, `getDetectionStats`, `DetectionConfig` | no replacement; removed in the next major | #5503 |
| `PersistentModeResult.mode` value `'todo-continuation'`, `PersistentModeResult.metadata.todoContinuationAttempts` | no replacement; `'todo-continuation'` is no longer produced and the metadata field is no longer set; both removed in the next major | #5507 |
| Setup module (10 functions and 3 types): `processSetupInit`, `processSetup`, `processSetupMaintenance`, `pruneOldStateFiles`, `cleanupOrphanedState`, `ensureDirectoryStructure`, `validateConfigFiles`, `setEnvironmentVariables`, `patchHooksJsonForWindows`, `ensureStdinSymlink`, `SetupInput`, `SetupResult`, `HookOutput` | no replacement; the setup hooks no longer run, and stale session state is swept at session end; removed in the next major | #6173 |
| `OMC_JEV=intent` (Jev point), `OMC_JEV_INTENT_APPLY` (env var) | no replacement; the intent point is retired (#5039), so both settings are ignored; SessionStart prints one notice per session (not from the HUD or per prompt); removed two minor releases after this release | #5474 |
| Project memory helpers (3): `inferDirectiveFromPattern` (internal: not exported from the package root or its exports map), `updateDirectoryAccess`, `decayHotPaths` (the last two are exported from the package root) | no replacement; removed in the next major | #5523 |

---

## v5.31.0: Removed Jev Points and Variables

The Jev points `skill-trigger`, `task-size`, `slop-warning` and `ralph-verdict` are removed. The registry keeps nine points. There is no replacement for the settings below; each one is ignored:

- `skill-trigger`, `task-size`, `slop-warning` and `ralph-verdict` entries in `OMC_JEV`. `omc jev status` and `omc doctor jev` list them as ignored, unknown points.
- `OMC_JEV_TASK_SIZE_NOTICE`, `OMC_JEV_TASK_SIZE_PREFIX_WINS` and `OMC_JEV_TASK_SIZE_SLASH_ANYWHERE`. The `keyword-detector.mjs` hook script no longer drops heavy modes on a Jev size answer.
- `OMC_JEV_SLOP_WARNING_APPLY` and `OMC_JEV_SLOP_WARNING_THRESHOLD`. The word-pattern heuristic alone decides whether `[SLOP WARNING]` is shown.
- `OMC_JEV_EXCERPT_CHARS_SKILL_TRIGGER`, `OMC_JEV_EXCERPT_CHARS_TASK_SIZE` and `OMC_JEV_EXCERPT_CHARS_SLOP_WARNING`.

Keyword detection, the small-task heuristic of the TypeScript bridge (`taskSizeDetection`) and the `[SLOP WARNING]` advisory work as they do without Jev.

---

## v5.9.0: Team Bridge Exports Removed from `oh-my-claude-sisyphus/team`

The MCP team bridge (`bridge/team-bridge.cjs`) was never spawned by any OMC
runtime path, so it and the modules only it used have been removed. The
`oh-my-claude-sisyphus/team` entry point no longer exports the APIs of these
modules: `activity-log`, `audit-log`, `bridge-entry`, `capabilities`,
`heartbeat`, `inbox-outbox`, `mcp-team-bridge`, `message-router`,
`outbox-reader`, `permissions`, `summary-report`, `task-file-ops`,
`task-router`, `team-registration`, `team-status`, `tmux-comm`,
`unified-team`, `usage-tracker`, `worker-health`, and `worker-restart`
(for example `getTeamStatus`, `readTask`, and `readNewOutboxMessages`).

This is a breaking change for JavaScript code that imports those names from
`oh-my-claude-sisyphus/team`. Such imports now fail at module load with
"does not provide an export named ...".

### Migration

- Drive teams through the `omc team` CLI (`omc team status <team>`,
  `omc team api <operation>`) instead of the removed helpers.
- Read team state through the exports that remain on the entry point
  (`runtime-v2`, `team-ops`, `api-interop`, and the team types).

## v5.9.0: Host Load Gate Threshold Values

Negative values for `OMC_HOST_LOAD_THRESHOLD`, `OMC_FREE_MEMORY_THRESHOLD`, and
`OMC_MAX_SIBLING_SESSIONS` now fall back to their documented defaults instead of
disabling individual checks. Existing environment configurations that use `-1`
can therefore re-enable a check after upgrading.

### Migration

- Remove a negative threshold variable to use its default value.
- Set `OMC_HOST_LOAD_GATE_DISABLED=1` to disable the entire host load gate.
- To disable an individual check from code, pass a negative value through a
  `HostLoadGateConfig` override; negative environment values no longer disable
  individual checks.

## v5.9.0: Colloquial Keyword Triggers Removed

Behavior change: these phrases no longer start a mode, so prompts that relied on them need the keyword instead.

- `handle it all`, `end to end`, `e2e this` no longer start autopilot. Use `autopilot` or `/autopilot`.
- `think hard` no longer starts ultrathink. Use `ultrathink`.

## v5.9.0: Rule Glob Brace Alternation

Rule frontmatter `globs` and Claude Code `paths` now treat unescaped `{a,b}`
as alternation. Existing patterns that used comma-bearing braces to match a
literal path must escape both braces and keep the pattern as one array item:

```yaml
globs:
  - 'fixtures/\{a,b\}.json'
```

Use a quoted inline or block array item as shown; an unquoted comma-separated
scalar still treats commas outside brace groups as pattern separators.

## v5.9.0: Glossary File Rename (CONTEXT.md → GLOSSARY.md)

The shipyard glossary surface is now `GLOSSARY.md` at the repository root. It holds the yard's terms and the `documentLanguage` frontmatter tag.

### What changes for existing yards

- **Only `CONTEXT.md` exists:** the yard keeps working. The audit accepts `CONTEXT.md` as the glossary, and the skills read it until it is migrated. The next full `/oh-my-claudecode:drydock` run (not `--check`) renames it to `GLOSSARY.md` with its content and frontmatter unchanged, and rewrites `CONTEXT.md` references in `CLAUDE.md` (for example `Glossary: CONTEXT.md`) to `GLOSSARY.md`. Commit the result.
- **Both files exist:** `node scripts/shipyard-audit.mjs` reports a high-confidence `shipyard.glossary.duplicate-authority` finding and exits 1, so Launch stays blocked. Drydock does not merge the files for you. Move any terms that exist only in `CONTEXT.md` into `GLOSSARY.md`, delete `CONTEXT.md`, replace remaining `CONTEXT.md` references in `CLAUDE.md` with `GLOSSARY.md`, then commit.
- **Fresh yards:** no action. Drydock creates `GLOSSARY.md`.

A `CONTEXT.md` counts as a legacy glossary only when its frontmatter has a `documentLanguage` key, or its first visible non-blank line (after the frontmatter, ignoring a BOM and HTML comments) is a drydock glossary seed heading (`# Glossary`, `# 术语表`, `# 詞彙表`) for yards laid before the language tag existed. Any other `CONTEXT.md` (for example an agent-context file) is ignored by the audit and never renamed.

## v5.9.0: Shipyard Tracker Artifacts and Audit Contract v2

New navigator maps and Launch specs/tickets are tracker-only. For an existing `.omc/wayfinder/<slug>/map.md`, use ask-navigator's one-time migration: create the tracker map issue and child issues, carry over decisions, frontier, dependencies, and mission brief, then verify the import before treating the tracker as canonical. Keep local files unchanged until that verification is complete; do not create new local maps.

Launch recovery uses the parent spec issue, its native child issues, and the latest handoff comment on the parent. Put settled decisions in their child issues and progress pointers, open questions, next watch, and warning lines in a tracker comment. Do not create local spec, ticket, or handoff files.

### Audit contract v2

The `node scripts/shipyard-audit.mjs` JSON report now includes `contractVersion: 2`. This version retires the `shipyard.surface.missing.*` finding family: absence of an optional surface means it is not adopted, not that the yard is incomplete. Consumers that keyed on those IDs must stop treating absent optional paths as findings. The required base faces are handled separately by `shipyard.yard.unlaid`: `CLAUDE.md` and `GLOSSARY.md` must exist, or a recognizable legacy glossary `CONTEXT.md` may stand in until a full drydock run migrates it. Integrity checks still run on adopted surfaces.

## v5.9.0: SSRF Guard for IPv6 Literals

OMC's URL guard now rejects literal IPv6 unique-local (`FC00::/7`), link-local
(`FE80::/10`), unspecified (`::`), and multicast (`FF00::/8`) addresses. This
affects `GITEA_URL` when OMC uses its direct REST fallback. A blocked Gitea URL
disables that fallback. This change does not alter HUD usage routing for an
IPv6-literal `ANTHROPIC_BASE_URL`: provider selection checks the supported DNS
hostnames, and other endpoints follow the existing Anthropic OAuth usage path.
The guard does not override Claude Code's own model requests.

### Migration

- For self-hosted Gitea on a unique-local address, configure the `tea` CLI for
  that host; OMC can continue to use the CLI path, while its direct REST fallback
  intentionally fails closed for blocked literals. If you rely on the REST
  fallback, expose Gitea through a trusted routable endpoint outside the blocked
  ranges.
- There is no SSRF-guard opt-out. Do not use a hostname that resolves to the same
  private address as a workaround; DNS resolution and redirect validation are
  separate protections not provided by this guard.

---

## v5.9.0: Team Instance Ownership

Team startup reserves an immutable instance ID before creating tasks or workers.
An existing reservation or team state is not overwritten by another start using
the same name. CLI/MCP jobs retain their original instance ID: cleanup of an old
job cannot adopt a newer team's configuration.

Native CLI jobs no longer start through the legacy v1 opt-out path. Unset
`OMC_RUNTIME_V2=0`, `false`, `no`, or `off` before starting a job; disabling v2 is
rejected before native startup effects rather than selecting weaker cleanup.

Cleanup now requires matching instance and worker-launch evidence. A missing or
corrupt receipt is not permission to kill a pane or remove state, even with
`--force`. Older jobs and teams without this evidence are preserved rather than
automatically upgraded or forcibly deleted. Complete their shutdown using the
owning runtime before upgrading; do not fabricate IDs or discard receipts to
bypass a blocked cleanup.

This also applies to API `cleanup` and `orphan-cleanup`: neither is a raw state
deletion escape hatch. The unsafe low-level `teamCleanup` deletion API is removed.
SessionEnd cleanup checks the ending Claude session's ownership via config
`leader_session_id` (not the tmux target projected into `leader.session_id`)
and passes the captured instance ID; stale team-name hints cannot authorize
cleanup of another session's team.

Provider execution and pane liveness are observed separately. An exited provider
can be recovered even when its pane shell remains, but recovery does not treat
that observation as proof that all descendant processes have terminated.

Tmux ownership additionally binds the socket, server PID, and precise process
creation time captured at startup. Reused session names or pane IDs after a
server restart cannot replace that evidence. Missing historical server identity
does not authorize adoption, input, or destruction. Confirmed death of the
original server proves only that its panes are gone, not provider cleanup.
Strict server identity requires the native addon on macOS or boot-bound process
evidence on Linux; unavailable precision preserves resources without a coarse
process-listing fallback.
Native Windows/MSYS tmux control has no verified process-identity mapping and
therefore cannot authorize these effects. Running Node inside WSL uses the Linux
identity path.

The legacy mutation exports `watchdogCliWorkers`, `spawnWorkerForTask`,
`killWorkerPane`, `assignTask`, and `killWorkerPanes` have been removed. Use the instance-bound v2
startup, dispatch, recovery, and shutdown APIs instead. The scaling entries are the
`scaleUp` function exported from the team module; it is deprecated with no supported replacement
and is removed in the next major. It runs only with `OMC_TEAM_SCALING_ENABLED=1`, and no command
or skill starts it. `OMC_TEAM_SCALING_ENABLED` gates `scaleUp` only. `scaleDown` is not deprecated
and is not gated by that variable: `omc team release` runs it to remove one worker, or the last
one. A release removes the worker's pane. It leaves and gives back:

- Leaves: a worktree with unsaved work (`worktree_dirty`, `worktree_unmerged`, `agents_dirty` or
  `worktree_preserve_incomplete`) stays on disk with its branch and is reported as kept; with
  `OMC_PRESERVE_DIRTY=1` its changes are copied out first and the worktree is removed instead. Each
  worker also gets a release archive, `.omc/state/team/<team>/releases/<worker>-<operation_id>.json`.
  A worktree the team created, without unsaved work, is removed with its branch; a worktree that
  existed before the team is left on disk.
- Gives back: the tasks the worker owned that are `in_progress`, `pending` or `blocked` lose their
  owner and claim and go back to the queue. A `blocked` task stays `blocked` until its dependencies
  finish. `failed` and `completed` tasks are not changed, and no failure is counted.

A release that stops partway is run again with the same command. With `OMC_TEAM_SKIP_READY_WAIT=1`,
`scaleUp` does not wait for a CMUX pane to become ready (it never waits for a tmux pane); the switch
goes away with `scaleUp`. `OMC_TEAM_READY_TIMEOUT_MS` sets the length of that wait. The former
`done.json` watchdog, five automatic pane-death retries, lowest-index scheduling,
and watchdog timer `stop()` contract are retired, not recreated inside v2.

Final state removal retains instance-bound cleanup records outside the disposable
team directory. After a partial removal failure, retry cleanup for the original
job. Do not manually delete these records, including completed receipts: they
prevent reuse of a retired instance identity. Detached state is removed by the
validated cleanup protocol.

Pending recovery reservations, intents, and owner requests also retain the
original instance ID. Records without that evidence are not automatically
adopted, and retrying an old request cannot attach it to a same-named replacement.

`state_clear(mode="team", ...)` clears orchestration/session state, not native
team runtime directories or name-only native mission records. Shut down native
teams through `omc team shutdown` or the original job's cleanup API first.
Session ownership alone does not prove ownership of a same-name runtime instance.

## v5.9.0: Cancellation Scope

`/oh-my-claudecode:cancel --force` now targets only the current session; it no longer
means clearing every session. It skips graceful waits, not state locks or ownership checks.
If the current session cannot be identified, cancellation fails closed.

Use `--all` explicitly for all-session cancellation. It follows normal cancellation
within each session; use `--force --all` when forced cancellation across sessions is intended.
Update prompts or automation that previously used `--force` for a workspace-wide reset.
The deprecated `cancel-ralph` alias follows the same contract.

## v5.9.0: Git-less State Root Recovery

### TL;DR

Sessions launched outside a Git repository no longer create a separate `.omc/`
directory for every cwd. OMC uses one canonical `~/.omc/` root, or
`$OMC_STATE_DIR/non-git` when centralized state is configured. Protected
locations and descendants of system temp/OS roots are never used as roots.

### Migration and compatibility

- Existing non-git `.omc/` roots remain untouched and are not adopted implicitly.
  Use `state_migrate_non_git` with the owning `session_id` to copy matching JSON
  records into the canonical root without overwriting or deleting sources.
- Existing state under protected locations is never moved or deleted
  automatically, and cannot be used as a migration source.
- `OMC_STATE_DIR` remains the explicit centralized option. In git-less sessions
  it uses one fixed `non-git` child rather than hashing each cwd.
- `workingDirectory` on state tools is honored within the validated context;
  foreign repositories and failed Git probes are rejected visibly.
- Session-scoped state remains owned by its `session_id`. No time-based cleanup
  or cancellation was added.

---

## v4.x → v5.0: Workflow Retirement

### TL;DR

17 workflow names were **retired**, not kept as aliases. All of them are removed: none keeps a stub or an alias. The public
surface is now four canonical workflows — `plan` → `execute` → `review` →
`verify` — plus a small set of independent workflows and utilities.

If you use `/ultrawork`, `/ultraqa`, `/ccg`, `/sciomc`, `/deep-dive`,
`/omc-teams`, `/setup`, `/mcp-setup`, `/learner`, or `/writer-memory`, those
names no longer run their own workflow and no longer exist as commands: typing one gives an unknown-command error. Run the replacement in the table below.

### Removed skills and commands

| Removed                | Replacement                              | Notes                                                        |
| ---------------------- | ---------------------------------------- | ------------------------------------------------------------ |
| `ultrawork`            | `/oh-my-claudecode:execute` or `/team`   | Use `/team` when you want coordinated parallel workers        |
| `ultrapilot`           | `/oh-my-claudecode:team`                 | Declared-only; never shipped as a skill file                  |
| `swarm`                | `/oh-my-claudecode:team`                 | Declared-only                                                 |
| `pipeline`             | `/oh-my-claudecode:execute`              | Declared-only                                                 |
| `ultraqa`              | `/oh-my-claudecode:verify`               |                                                               |
| `merge-readiness`      | `/oh-my-claudecode:omc-review`           | MCP tools and runtime are removed; review stays advisory; release hard checks are unchanged |
| `deep-dive`            | `/oh-my-claudecode:research`             |                                                               |
| `sciomc`               | `/oh-my-claudecode:research`             |                                                               |
| `ccg`                  | `/oh-my-claudecode:ask` + `/team`        | Run `/ask codex` and `/ask antigravity`, then synthesize      |
| `omc-teams`            | `/oh-my-claudecode:team` or `omc team`   |                                                               |
| `setup`                | `/oh-my-claudecode:omc-setup`            |                                                               |
| `mcp-setup`            | Claude Code native MCP configuration     | Use `claude mcp add <name> ...` or the path selected by `CLAUDE_MCP_CONFIG_PATH`. |
| `omc-reference`        | `/oh-my-claudecode:wiki`                 | Model-routing reference moved into the wiki skill             |
| `learner`              | `/oh-my-claudecode:remember`             |                                                               |
| `writer-memory`        | `/oh-my-claudecode:remember`             |                                                               |
| `local-build-reminder` | —                                        | Removed; docs and CI cover the rebuild signal                 |
| `understanding-gate`   | `/oh-my-claudecode:omc-review`           | Frontmatter alias of the removed merge-readiness              |

Command files removed alongside their skills: `ccg.md`, `deep-dive.md`,
`learner.md`, `mcp-setup.md`, `omc-teams.md`, `sciomc.md`, `writer-memory.md`.

### What is kept

These were **not** retired, despite routing into the canonical workflows:

- **Canonical Tier-0**: `plan`, `execute`, `review`, `verify`
- **Independent Tier-0 planning**: `deep-interview`, `ralplan`
- **Directly invocable workflows**: `autopilot`, `autoresearch`, `ultragoal`, `ralph`
- **Internal lanes**: `team`, `research`
- **Surviving aliases**: `psm` → `project-session-manager`, `release` → maintainer-only `omc release`

### Newly available to everyone

`verify`, `remember`, and `debug` were previously gated behind an internal
entitlement (`USER_TYPE=ant`). They now install for all users — `verify`
completes the canonical chain and `remember` is the target for the retired
`learner`/`writer-memory`.

### Installed names

Two skills install under an `omc-` prefix because their names collide with
Claude Code native commands:

| Skill    | Installed as |
| -------- | ------------ |
| `plan`   | `omc-plan`   |
| `review` | `omc-review` |

### Migration Steps

1. Update any scripts, docs, or prompts that invoke a removed name.
2. Run `omc setup`. The installer removes standalone copies of skills that are no longer shipped, but only the copies that carry the `.omc-managed` marker. A copy of a retired name without that marker is kept: remove it by hand.
3. If you pinned a removed skill in `.claude/settings.json` or a project
   `CLAUDE.md`, replace it using the table above.

### Why these were removed rather than aliased

The alias retirement policy normally requires ≥2 minor releases, ≥90 days, and
≥95% canonical usage before a name can be removed. A major version is the
sanctioned place for breaking removals, so 5.0.0 applies a major-boundary
carve-out (`isMajorBoundaryRemoval`). The carve-out does **not** waive the
critical-integrations check — an alias with a known critical consumer still
blocks.

---

## v5.9.0: Team MCP Runtime Deprecation (CLI-Only)

### TL;DR

`omc_run_team_start/status/wait/cleanup` are deprecated. The tools still run when the Team MCP server is enabled manually.

Use CLI commands instead:

- `omc team [N:agent-type] "<task>"`
- `omc team status <team-name>`
- `omc team shutdown <team-name> [--force]`
- `omc team api <operation> --input '<json>' --json`

### `omc ask` env alias sunset (Phase-1 compatibility)

`OMC_ASK_*` is now canonical for advisor execution. Phase-1 accepts `OMX_ASK_ADVISOR_SCRIPT` and `OMX_ASK_ORIGINAL_TASK` with deprecation warnings. Planned hard sunset for alias removal: **2026-06-30**.

### How to Migrate

1. Replace MCP runtime tool calls with CLI equivalents.
2. Update skills/prompts from `/omc-teams ...` to `omc team ...` syntax.
3. Legacy Team MCP runtime is now opt-in only (not enabled by default). If you enable it manually, the tools still run but are deprecated.

### Example mapping

```bash
# Old (deprecated runtime path)
mcp__team__omc_run_team_start(...)
mcp__team__omc_run_team_status({ job_id: ... })
mcp__team__omc_run_team_wait({ job_id: ... })
mcp__team__omc_run_team_cleanup({ job_id: ... })

# New (CLI-first)
omc team 2:codex "review auth flow"
omc team status review-auth-flow
omc team shutdown review-auth-flow --force
omc team api list-tasks --input '{"team_name":"review-auth-flow"}' --json
```

---

## v5.9.0: Team State Root Is the Repository Root

A team started from a subdirectory of a git repository now keeps its state, identity and name lookup at the repository root (`<repo>/.omc/state/team/<team-name>`). Its panels still start in the subdirectory it was started from, and its worker worktrees live at `<repo>/.omc/team/<team-name>/worktrees`.

A team started from a subdirectory before this update is not found after it. Its state stays in `<subdirectory>/.omc/state/team/<team-name>` and its panels keep running, so shut it down before the update: the previous version finds it only when `omc team shutdown <team-name> --force` runs from that same subdirectory. No migration is provided. The exception is a team whose state root is set with `OMC_STATE_DIR` or a `.omc-workspace` layout: the state root does not change there, so such a team keeps working. A team started inside a git submodule is not affected: its state already sat at the superproject root, so it is found after the update.

## v5.9.0: Native Team Worktree Mode (Opt-In)

### TL;DR

`omc team` runtime-v2 has an opt-in worker worktree mode (`team.ops.worktreeMode` or `OMC_TEAM_WORKTREE_MODE`). Worktree-backed workers run from dedicated git worktrees while task lifecycle, mailbox, status, and manifest files stay under the leader workspace's team-specific coordination root (`<repo>/.omc/state/team/<team-name>`).

### Contract

- Worktree paths use `<repo>/.omc/team/<team-name>/worktrees/<worker-name>`.
- `OMC_TEAM_STATE_ROOT` points workers back to `<repo>/.omc/state/team/<team-name>`.
- Status/config/manifest/identity surfaces should expose `workspace_mode`, `worktree_mode`, `team_state_root`, and worker worktree metadata.
- Dirty worker worktrees are preserved and reported; they are not force-cleaned by shutdown/cleanup.

See [Native Team Worktree Mode](TEAM-WORKTREE-MODE.md) for the full rollout contract and verification checklist.

---

## FAQ

**Q: Do I have to use keywords?**
A: No. Keywords are optional shortcuts. Claude auto-detects intent without them.

**Q: Will my old commands break?**
A: Commands removed in a major release are listed in that release's section above. The 5.0.0 removals are in [v4.x → v5.0: Workflow Retirement](#v4x--v50-workflow-retirement).

**Q: What if I like explicit commands?**
A: Keep using them! `/oh-my-claudecode:ralph`, `/oh-my-claudecode:autopilot`, and `/oh-my-claudecode:plan` work.

**Q: How do I know what Claude is doing?**
A: Claude announces major behaviors: "I'm activating ralph-loop..." or set up `/oh-my-claudecode:hud` for real-time status.

**Q: Where's the full command list?**
A: See [README.md](../README.md) for full command reference. All commands still work.

**Q: What's the difference between keywords and natural language?**
A: Keywords are explicit shortcuts. Natural language triggers auto-detection. Both work.

---

## Need Help?

- **Diagnose issues**: Run `/oh-my-claudecode:omc-doctor`
- **See all commands**: See the command list in [REFERENCE.md](REFERENCE.md)
- **View real-time status**: Run `/oh-my-claudecode:hud setup`
- **Review detailed changelog**: See [CHANGELOG.md](../CHANGELOG.md)
- **Report bugs**: [GitHub Issues](https://github.com/Yeachan-Heo/oh-my-claudecode/issues)

---

## What's Next?

Now that you understand the migration:

1. **For immediate impact**: Start using keywords (`autopilot`, `ralplan`, `tdd`) in your work
2. **For full power**: Read [docs/CLAUDE.md](CLAUDE.md) to understand orchestration
3. **For advanced usage**: Check [docs/ARCHITECTURE.md](ARCHITECTURE.md) for deep dives
4. **For team onboarding**: Share this guide with teammates

Welcome to oh-my-claudecode!
