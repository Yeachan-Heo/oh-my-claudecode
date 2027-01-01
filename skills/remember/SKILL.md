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

## Memory surfaces
- **Claude Code auto memory** — ordinary "remember" requests: a preference, a fact about the project, a one-off instruction
- **Project memory (OMC)** — only rules that have an expiry or a priority, or when the user explicitly asks for project memory
- **OMC wiki (`memory_save`)** — decisions and conclusions, only when the `memory_save` tool is available (see below)
- **CLAUDE.md** — stable team rules; when auto memory is disabled (see above), a remember request goes here
- **Notepad priority** — short high-signal context for the next turns
- **Notepad working** — temporary active-session notes
- **Docs / AGENTS / CLAUDE files** — durable instructions and conventions when they truly belong there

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
3. Propose the best destination for each item.
4. Write or update only the appropriate memory surface.
5. Call out duplicates or conflicts that should be cleaned up.

## Decisions with memory_save

Use this only when `memory_save` is in your tool list. Without it, use the places above.

1. Save a decision or a conclusion. An incident conclusion has four parts: situation, action, result, conclusion. Set `decided_at` to the day the decision was made.
2. Before saving, call `memory_save` with `preview: true`. Show the user the place, the text and any similar entries.
3. If there are similar entries, ask the user which applies:
   - `replaces: <id>` when the new decision changes the old one;
   - `keep_both: true` when they are different decisions.
   Never choose `replaces` from similarity alone.
4. Save with the same fields and your choice. When you replace, pass `expected_revision` from the preview. On `stale_preview`, the entry changed: show the new preview and ask again.
5. If `memory_save` refuses (for example, the project is unclear), report the reason. Do not write the fact to another store instead.
6. Use `scope: "global"` only when the user asks for a rule that holds for every project. Call `memory_save` with `scope: "global"` and `preview: true`, then show the user the place and the text. After the user agrees, repeat the same call with the same `title` and `content`, and the `preview_token` from the preview. Without that token the save is refused. A global entry is not approved by this session, so its result has `approved: false`.

A similar Claude Code note is shown in the preview. Never copy its text. Replacing it records its path and hash; the note itself is not edited.

## Rules
- Do not dump everything into one store.
- Choose the store by kind: decisions and conclusions go to `memory_save` when it is available; ordinary remember requests go to Claude Code auto memory, stable team rules go to CLAUDE.md, and OMC project memory is used only for rules with an expiry or priority, or on an explicit request. Auto memory counts as disabled when this session gives no auto memory store (no auto memory instructions or directory are provided); then use CLAUDE.md.
- Prefer notepad for short-lived working context.
- Keep entries concise and actionable.
- If something is uncertain, mark it as uncertain rather than storing it as fact.
- When the destination is a user memory note (a file under
  `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<project>/memory/`), set `metadata.source` (`user` only
  with a quote of the user's words, otherwise `agent` or `inferred`), set
  `metadata.expires` for dated state, and set `metadata.lastVerified` when
  you checked the note against the repository or system. For a repeated
  user correction, record the `count` field as described in `correct` (load it through `skill-router`).
  The `metadata.*` fields and `count` are a convention for the note; the agent
  that reads the note follows it, and no OMC code reads these fields.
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
- For `memory_save`: the id, and whether it replaced an entry, kept both, or went to the global library

