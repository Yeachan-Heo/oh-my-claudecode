---
name: learn-codebase
description: "Prime a repository by reading every text source file in full, in pages of 500 lines. Use when starting work on an unfamiliar project or when asked to learn the codebase, read the codebase, prime, or get up to speed."
argument-hint: "[--manifest | --done <path> | --remaining]"
disable-model-invocation: true
---

<!-- Adapted from claude-mem plugin/skills/learn-codebase/SKILL.md (Apache-2.0). -->

# Learn Codebase

Learn the codebase by reading EVERY text source file in full, however many there are. The goal is an understanding you can build on for the rest of the session. This skill reads sources; `deepinit` writes the AGENTS.md hierarchy and does not read them.

## Procedure

Run the script from the repository root. Use the first path that exists:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/learn-codebase" "${OMC_PLUGIN_ROOT:-}/skills/learn-codebase"; do [ -f "$H/scripts/list-sources.mjs" ] && break; H=; done
[ -n "$H" ] || { echo "learn-codebase: list-sources.mjs not found" >&2; exit 1; }
node "$H/scripts/list-sources.mjs" --manifest
```

1. Run `--manifest`. Tell the user the estimate from the header: the number of text files and the token estimate. Then continue; the estimate is information, not a gate.
2. For each text file in manifest order, read each page with the Read tool: `offset` is the page's first line and `limit` is its last line minus its first line plus one. A file with one page is read in one call.
3. When a file is read in full, run `node "$H/scripts/list-sources.mjs" --done "<path>"`.
4. After a context compaction, or when unsure what is left, run `--remaining` and resume from its list. Each entry carries its pages.
5. Skip only binary and empty files, as the manifest reports them. Apply no other filter of your own.
6. The progress file is `.omc/learn-codebase/progress.json`. It persists across sessions; to read everything again, delete it.
7. Report: "read N of M text files; skipped K binary files" followed by the list of binary paths.
