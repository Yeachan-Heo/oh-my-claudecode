/**
 * Prompt texts of the checkpoint stage of hooks/jev-compaction.mjs (OMC_JEV_COMPACT_CHECKPOINT): the model writes a handoff
 * summary of the assistant's side of the conversation and the user's own messages stay word for word.
 *
 * The texts are adapted from Gajae Code's compaction prompts (packages/agent/src/compaction/prompts/: summarization-system.md,
 * compaction-summary.md, compaction-update-summary.md and compaction-turn-prefix.md).
 * Copyright (c) 2025-2026 Yeachan-Heo and Gajae Code Contributors. Licensed under the MIT License, the same license as
 * oh-my-claudecode.
 */

/** The system prompt of the summary request. */
export const CHECKPOINT_SYSTEM = `Summarize conversations between users and AI coding assistants. Produce structured summaries in the exact specified format.

Do NOT continue the conversation. Do NOT respond to questions in the conversation. Output ONLY the structured summary.`;

/** The instructions after a conversation that has no earlier checkpoint. */
export const CHECKPOINT_SUMMARY_PROMPT = `You MUST summarize the conversation above into a structured context checkpoint handoff summary for another LLM to resume task.

IMPORTANT: If conversation ends with unanswered question to user or imperative/request awaiting user response (e.g., "Please run command and paste output"), you MUST preserve that exact question/request.

You MUST use this format (sections can be omitted if not applicable):

## Goal
[User goals; list multiple if session covers different tasks.]

## Constraints & Preferences
- User language: [Language of the user's own messages, or the one they asked to be answered in, e.g. "Korean". Ignore system reminders and other injected text. NEVER omit this line.]
- [Constraints or requirements mentioned]

## Progress

### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next actions]

## Critical Context
- [Important data, pending questions, references]

## Additional Notes
[Anything else important not covered above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve exact file paths, function names, error messages, and relevant tool outputs or command results. You MUST include repository state changes (branch, uncommitted changes) if mentioned.

The user's own messages stay in the conversation word for word after this checkpoint, so do not repeat them.
List every prohibition and standing instruction of the user word for word under Constraints & Preferences.`;

/** The instructions after a conversation and the checkpoint that was written before it (the previous summary is in its own block). */
export const CHECKPOINT_UPDATE_PROMPT = `You MUST incorporate new messages above into the existing handoff summary in <previous-summary> tags, used by another LLM to resume task.
RULES:
- MUST preserve all information from previous summary
- MUST add new progress, decisions, and context from new messages
- MUST update Progress: move items from "In Progress" to "Done" when completed
- MUST update "Next Steps" based on what was accomplished
- MUST preserve exact file paths, function names, and error messages
- You MAY remove anything no longer relevant

IMPORTANT: If new messages end with unanswered question or request to user, you MUST add it to Critical Context (replacing any previous pending question if answered).

You MUST use this format (omit sections if not applicable):

## Goal
[Preserve existing goals; add new ones if task expanded]

## Constraints & Preferences
- User language: [Preserve existing; if missing, name the language of the user's own messages, e.g. "Korean". Change it only when the user asks to be answered in another language, or, if they never asked for one, now writes in another language. NEVER omit this line.]
- [Preserve existing; add new ones discovered]

## Progress

### Done
- [x] [Include previously done and newly completed items]

### In Progress
- [ ] [Current work—update based on progress]

### Blocked
- [Current blockers—remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context; add new if needed]

## Additional Notes
[Other important info not fitting above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve relevant tool outputs/command results. You MUST include repository state changes (branch, uncommitted changes) if mentioned.

The user's own messages stay in the conversation word for word after this checkpoint, so do not repeat them.
List every prohibition and standing instruction of the user word for word under Constraints & Preferences.`;

/** The instructions for the part of a turn that is too large to keep (the summary of the turn's prefix, which the kept suffix follows). */
export const CHECKPOINT_TURN_PREFIX_PROMPT = `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

You MUST summarize the prefix to provide context for the retained suffix:

## Original Request

[What did the user ask for in this turn?]

## User Language

[Language of the user's own messages, or the one they asked to be answered in, e.g. "Korean". Ignore system reminders and other injected text. If this prefix has no message written by the user, write "Not shown here".]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

You MUST output only the structured summary. You NEVER include extra text.

You MUST be concise. You MUST preserve exact file paths, function names, error messages, and relevant tool outputs or command results if they appear. You MUST focus on what's needed to understand the kept suffix.`;
