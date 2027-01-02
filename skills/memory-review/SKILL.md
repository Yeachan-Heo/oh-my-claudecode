---
name: memory-review
description: Review the memory candidates captured from your messages. List the inbox, then accept each candidate as a note, directive or wiki page, or reject it.
argument-hint: "[list | accept <id> [--as note|directive|wiki] | reject <id>]"
disable-model-invocation: true
allowed-tools: Bash(omc memory inbox *), Bash(node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs memory inbox *)
---

# Memory review

Candidates are lines of your own messages that matched a trigger word, such as "remember" or "always". They wait in the inbox until you decide. Nothing is stored in project memory or the wiki until you accept a candidate. Capture runs only with OMC_MEMORY_CAPTURE=1.

On a plugin-only install there is no `omc` on PATH (`skills/ralph/SKILL.md` describes the same case). In every command below use `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs` in place of `omc`.

1. Run `omc memory inbox list --json` and show each candidate with its id and text.
2. Ask which candidates to keep and where: `--as note` (a project memory note), `--as directive` (an instruction every session follows) or `--as wiki` (a wiki page). Without `--as`, accept makes a wiki page when OMC_MEMORY=1 and a note otherwise.
3. For each decision run `omc memory inbox accept <id> --as <kind>`, or `omc memory inbox reject <id>` to drop it. With `--as note`, when the list is full (20 notes), accept drops the oldest learned note to make room. When project memory already holds the limit of 20 manual notes, accept exits 1 and leaves the candidate in the inbox; its error names the project memory file and how many manual notes to remove from its `customNotes`. Report that file and count to the user. An `accept` into an existing wiki page approves that page only when the text it had before the accept was already approved (with OMC_MEMORY=1).
4. Accept only the candidates the user chose, and never edit a candidate text before accepting it.

Accepted writes pass the memory write guard. When the guard reports a conflict, the write is kept and flagged for review.
