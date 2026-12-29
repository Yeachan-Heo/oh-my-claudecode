---
name: learn-codebase
description: "Prime a repository by reading every text source file in full, in pages of 500 lines. Use when starting work on an unfamiliar project or when asked to learn the codebase, read the codebase, prime, or get up to speed."
argument-hint: "[--manifest | --next [N] | --done <path>]"
disable-model-invocation: true
---

<!-- Adapted from claude-mem plugin/skills/learn-codebase/SKILL.md (Apache-2.0). -->

# Learn Codebase

Learn the codebase by reading EVERY text source file in full, however many there are. The goal is an understanding you can build on for the rest of the session. This skill reads sources; `deepinit` (load it through `skill-router`) writes the AGENTS.md hierarchy and does not read them.

## Procedure

Run the script from the repository root. Shell variables do not persist between bash calls, so every call below starts with the locator line that finds the script. Use the first path that exists:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/learn-codebase" "${OMC_PLUGIN_ROOT:-}/skills/learn-codebase"; do [ -f "$H/scripts/list-sources.mjs" ] && break; H=; done
[ -n "$H" ] || { echo "learn-codebase: list-sources.mjs not found" >&2; exit 1; }
node "$H/scripts/list-sources.mjs" --manifest
```

1. Run `--manifest`. It prints the header (the number of text, binary and empty files and a token estimate) and the paths of the binary and empty files. Tell the user the estimate from the header. Then continue; the estimate is information, not a gate.
2. Run `--next`, with the locator in front, to get the next 20 unread text files in manifest order, each with its pages (`--next N` takes up to 100):

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/learn-codebase" "${OMC_PLUGIN_ROOT:-}/skills/learn-codebase"; do [ -f "$H/scripts/list-sources.mjs" ] && break; H=; done; [ -n "$H" ] && node "$H/scripts/list-sources.mjs" --next
```

   For each file in that list, read each page with the Read tool: `offset` is the page's first line and `limit` is its last line minus its first line plus one. A file with one page is read in one call. Mark each file done (step 3). Run `--next` again, and repeat until `remaining` is 0.
3. When a file is read in full, run its mark in one bash call, with the locator in front. Pass the path exactly as `--next` printed it, as one single-quoted argument. A `'` in the path becomes `'\''`. Never put a path inside double quotes: a file name can contain `$(...)` or backticks, and the shell would run them:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/learn-codebase" "${OMC_PLUGIN_ROOT:-}/skills/learn-codebase"; do [ -f "$H/scripts/list-sources.mjs" ] && break; H=; done; [ -n "$H" ] && node "$H/scripts/list-sources.mjs" --done '<path>'
```

4. After a context compaction, or when unsure what is left, run `--next` as in step 2. Its `remaining` field is the count still to read, and its list resumes from the first unread file.
5. Skip only binary and empty files, as the manifest reports them. Apply no other filter of your own. Outside a git repository the walk also takes in dependency and build folders such as `node_modules`, `.venv` or `dist`; when the token estimate is very large because of them, ask the user which folders to leave out before reading, and do not leave them out on your own.
6. The progress file is `learn-codebase/<repository-id>/progress.json` under the OMC state root (`.omc/` at the top of the repository or of the workspace, or `OMC_STATE_DIR`). Each repository has its own progress file, so sibling repositories sharing a workspace state root do not share `done` entries. It persists across sessions; to read everything again, delete it.
7. Report: "read N of M text files; skipped K binary files" followed by the list of binary paths.
