---
name: remember
description: "Route knowledge to auto memory, project memory, notepad, CLAUDE.md, or durable docs."
disable-model-invocation: true
omc-on-demand: true
---

# Remember

Use this skill when the user wants to preserve or organize useful knowledge discovered during a session.

## Goal
Promote durable, reusable knowledge into the right memory surface instead of leaving it buried in chat history.

## Decision memory is off

If `memory_save` is not in your tool list, decision memory is off. Say it once in your reply: `omc features enable memory` turns it on, and a new session applies it. Then follow this skill as usual.

## Memory rule
<!-- memory-write-rule:start -->
Memory rule: one fact goes to one place. Choose the place by what the fact is, not by when you learn it.
- A decision, a conclusion, or a "remember this" about this project: memory_save.
- A preference of the user, or a fact about a machine or a tool: memory_save with scope "global".
- A rule with an expiry or a priority: project_memory_add_directive.
- A standing rule for the whole team: CLAUDE.md, only when the user agrees.
- The state of the current work: notepad_write_working. It is not long-term memory.
Save a decision when it is made; do not ask first, unless memory_save returns needs_choice for a similar entry. When the result says approved: false, the entry is not shown automatically: tell the user how to approve it.
A subagent does not save long-term memory. It puts findings in <remember> tags in its final report. OMC writes the tags of a foreground subagent to the project notepad; from the report of a background subagent the main session takes them itself. A team worker puts findings in its task result. The main session decides what to save long-term.
If memory_save is not available, use Claude Code auto memory for the first two kinds. If auto memory is off too, use CLAUDE.md when the user agrees. If another tool named here is not available, a rule goes to CLAUDE.md when the user agrees, and the work note is skipped.
Never copy one fact to a second place, and never edit files under .omc by hand to save memory.
<!-- memory-write-rule:end -->

Durable instructions go to docs, AGENTS or CLAUDE files when they belong there.

## Workflow
1. Gather the relevant session findings.
2. Classify each item. When room is short, keep them in this order: the user's mistakes and corrections, preferences and instructions, durable facts, then duplicates and conflicts:
   - user mistake or correction (what went wrong and what the user wants instead)
   - operator preference or instruction
   - durable project fact
   - duplicate / stale / conflicting information
   - temporary working note (notepad, not project memory)
3. Write or update each item only in the place the memory rule names.
4. Call out duplicates or conflicts that should be cleaned up.

## Decisions with memory_save

Use this only when `memory_save` is in your tool list.

1. Save a decision or a conclusion. An incident conclusion has four parts: situation, action, result, conclusion. Set `decided_at` to the day the decision was made.
2. Call `memory_save` with the fields. One call saves, unless similar entries exist. Similar entries are searched in this project and in the global library.
3. If the result is `needs_choice`, nothing was written. Show the user the place, the text and each similar entry with its scope (`project` or `global`), then ask which applies:
   - `replaces: <id>` when the new decision changes the old one. The id must be an entry of the same store; for an entry of the other library, use `keep_both`;
   - `keep_both: true` when they are different decisions.
   Never choose `replaces` from similarity alone.
4. Repeat the call with the same fields and your choice. When you replace, pass `expected_revision` from the preview (for a Claude Code note pass `expected_sha256` instead). On `stale_preview`, the entry changed: show the new preview and ask again.
5. If `memory_save` refuses (for example, the project is unclear), report the reason. Do not write the fact to another store instead.
6. Global entries (`scope: "global"`) are saved at once. When `approved` is `false`, show the user its `commands` to approve or revoke it. With no project, a global save is refused; report it.

A similar Claude Code note is shown in the preview; never copy its text. Replacing it records its path and hash; the note is not edited.

## Rules
- Auto memory counts as disabled when the session gives no auto memory store (no instructions or directory).
- Keep entries concise and actionable.
- If something is uncertain, mark it as uncertain rather than storing it as fact.
- When the destination is a user memory note (a file under `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<project>/memory/`), set `metadata.source` (`user` only with a quote of the user's words, else `agent` or `inferred`), `metadata.expires` for dated state, and `metadata.lastVerified` when you checked the note against the repository or system. For a repeated user correction, record `count` as `correct` describes (load it through `skill-router`). These fields are a convention; no OMC code reads them.
- Do not store failures that are environment-dependent, such as a missing binary or absent credentials. They describe the machine at that moment, not the project.
- Do not store a negative claim such as "tool X does not work". Store the fix that made it work, so the next reader gets a method instead of a dead end.
- Do not store transient errors that went away on a retry.
- Do not store attempts that never produced a working method.
- A single fact is written to exactly one store, never copied into several.
- An existing Claude Code note is never copied into `memory_save` or any other store.

## Output
- What was stored, where, and any duplicates or conflicts found
- For `memory_save`: the id, the place, `approved`, and whether it replaced, kept both, was `unchanged`, or went to the global library

