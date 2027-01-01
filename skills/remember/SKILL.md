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
Save a decision when it is made; do not ask first, unless memory_save returns needs_choice for a similar entry. If the user did not ask to remember it and memory_save is available, the entry waits for approval and is not shown automatically. Tell the user how to approve it.
A subagent does not save long-term memory. It puts findings in <remember> tags in its final report, and OMC writes each tag to the project notepad. A team worker puts them in its task result. The main session decides what to save long-term.
If memory_save is not available, use Claude Code auto memory for the first two kinds. If auto memory is off too, use CLAUDE.md when the user agrees.
Never copy one fact to a second place, and never edit files under .omc by hand to save memory.
<!-- memory-write-rule:end -->

Durable instructions go to docs, AGENTS or CLAUDE files when they belong there.

## Workflow
1. Gather the relevant session findings.
2. Classify each item. When there is more to keep than room for, select in
   this order: the user's mistakes and corrections first, then preferences
   and instructions, then durable facts, then duplicates and conflicts to
   clean up:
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
3. If the result is `needs_choice`, nothing was written. Show the user the place, the text and the similar entries, then ask which applies:
   - `replaces: <id>` when the new decision changes the old one. The id must be an entry of the same store; for an entry of the other library, use `keep_both`;
   - `keep_both: true` when they are different decisions.
   Never choose `replaces` from similarity alone.
4. Repeat the call with the same fields and your choice. When you replace, pass `expected_revision` from the preview. On `stale_preview`, the entry changed: show the new preview and ask again.
5. If `memory_save` refuses (for example, the project is unclear), report the reason. Do not write the fact to another store instead.
6. Global entries (`scope: "global"`) are saved at once. When the result's `approved` is `false`, show the user its `commands` so they can approve or revoke the entry. In a directory with no project, a global save is refused; report it.

A similar Claude Code note is shown in the preview. Never copy its text. Replacing it records its path and hash; the note itself is not edited.

## Rules
- Auto memory counts as disabled when this session gives no auto memory store (no auto memory instructions or directory are provided).
- Keep entries concise and actionable.
- If something is uncertain, mark it as uncertain rather than storing it as fact.
- When the destination is a user memory note (a file under
  `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<project>/memory/`), set `metadata.source` (`user` only
  with a quote of the user's words, otherwise `agent` or `inferred`), set
  `metadata.expires` for dated state, and set `metadata.lastVerified` when
  you checked the note against the repository or system. For a repeated
  user correction, record the `count` field as described in `correct` (load it through `skill-router`).
  The `metadata.*` fields and `count` are a convention for the note; no OMC code reads them.
- Do not store failures that are environment-dependent, such as a missing binary or absent credentials. They describe the machine at that moment, not the project.
- Do not store a negative claim such as "tool X does not work". Store the fix that made it work, so the next reader gets a method instead of a dead end.
- Do not store transient errors that went away on a retry.
- Do not store attempts that never produced a working method.
- A single fact is written to exactly one store, never copied into several.
- An existing Claude Code note is never copied into `memory_save` or any other store.

## Output
- What was stored
- Where it was stored
- Any duplicates/conflicts found
- For `memory_save`: the id, the place, `approved`, and whether it replaced, kept both, was `unchanged`, or went to the global library

