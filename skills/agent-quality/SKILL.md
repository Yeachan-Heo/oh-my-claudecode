---
name: agent-quality
description: Diagnose a session where the agent feels less capable, forgets things, or loses detail. Works through seven checks, most frequent cause first. Manual only.
disable-model-invocation: true
metadata:
  credits:
    troubleshooting: hermes-agent
    author: Nous Research
    url: "https://github.com/NousResearch/hermes-agent"
---

<!-- Adapted from hermes-agent (Nous Research, MIT License): apps/docs/content/en/guides/troubleshooting-agent-quality.md -->

# Agent Quality

Use this when the agent seems less sharp than before, forgets what you said earlier, or lost a specific ability. The cause is almost always one checkable fact. Work through the steps in order: they are sorted by how often each one is the answer.

## 1. Check which model the session uses

**Symptom:** Answers are shallower, code quality dropped, reasoning feels off across the board.

**Check:** `/model` with no arguments shows the current model. `/status` shows the model, provider, and agent in one view.

**What it means:** A model change is a capability change. The session may run a different model than the one you expect. If the model is wrong, `/model <name>` changes it for this session.

## 2. Check context pressure

**Symptom:** The session started strong, but responses slow down, get truncated, or lose track of earlier details.

**Check:** `/context` shows what fills the window (system prompt, tools, skills, memory, conversation) against free space. `/usage` shows token usage. `omc jev status` shows the state of OMC's jev judgment points, breaker, and request count for this machine.

**What it means:** Long sessions accumulate messages and tool output. `/compact [instructions]` summarizes the conversation and keeps the focus you name. `/clear` starts a new conversation with empty context.

## 3. Verify the detected context window

**Symptom:** Compaction fires much earlier than the model's window should allow.

**Check:** Look for `autoCompactWindow` in `settings.json` under `CLAUDE_CONFIG_DIR` (or `~/.claude`), and for `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the environment.

**What it means:** The auto-compact window may be set too low, or the model's window was detected wrongly. `/autocompact <size>` sets it (for example `500k`), and `/autocompact auto` returns to the window tuned for the model.

## 4. Check memory loaded at session start

**Symptom:** You saved a fact during this session, the save was confirmed, but the agent does not act on it now. Or it applies stale instructions.

**Check:** `/memory` lists the memory files loaded into this session. Read OMC's stores with the `notepad_read` and `project_memory_read` tools.

**What it means:** Memory files are loaded at session start. A change made during the session is on disk at once, but it reaches the prompt in the next session. The tool reads always show the live state.

## 5. Check that skills and tools are loaded

**Symptom:** A workflow the agent handled well now comes out naive, or the agent says it cannot do something it did before.

**Check:** `/skills` lists the installed skills. `/mcp` shows MCP servers and their status. Check whether `OMC_DISABLE_TOOLS` is set in the environment: it hides tool groups from OMC's MCP servers.

**What it means:** A missing skill or a hidden tool group means the agent has less to work with in this session. Invoke a skill by name to confirm it loads.

## 6. Check the effects of compaction

**Symptom:** After a long session or a `/compact`, the agent keeps the broad strokes but has lost fine detail from earlier.

**Check:** `.omc/state/checkpoints` holds the checkpoints written before compaction. `omc session search <query>` searches past sessions. `omc session friction report --since 24h` summarizes recent friction. The `session_search` tool searches the same history from inside a session.

**What it means:** Compaction replaces older history with a summary. That is its purpose, and it trades detail for room. The full transcript still holds the detail: search for it, or paste the key facts back into the conversation.

## 7. Symptom table

| Symptom | First command | Likely cause |
| ------- | ------------- | ------------ |
| Everything feels less capable | `/model` | The session runs a different model than you expect |
| Long session degrading | `/usage`, `/context` | Context pressure: `/compact` or `/clear` |
| Compaction fires too early | `/autocompact` | Auto-compact window set too low or detected wrongly |
| A fact saved mid-session is missing | `/memory` | Memory is loaded at session start; the next session sees it |
| A workflow or tool went missing | `/skills`, `/mcp` | Skill not loaded, MCP server down, or `OMC_DISABLE_TOOLS` set |
| Detail lost after a long session | `omc session search <query>` | Compaction summarized older history |
