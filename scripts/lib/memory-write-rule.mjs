/**
 * The one memory write rule. docs/CLAUDE.md and skills/remember/SKILL.md carry an exact copy of MEMORY_WRITE_RULE between
 * the two markers; tests/lint/memory-write-rule.test.ts fails when a copy drifts from this text.
 */

export const MEMORY_WRITE_RULE_START = '<!-- memory-write-rule:start -->';
export const MEMORY_WRITE_RULE_END = '<!-- memory-write-rule:end -->';

export const MEMORY_WRITE_RULE = `Memory rule: one fact goes to one place. Choose the place by what the fact is, not by when you learn it.
- A decision, a conclusion, or a "remember this" about this project: memory_save.
- A preference of the user, or a fact about a machine or a tool: memory_save with scope "global".
- A rule with an expiry or a priority: project_memory_add_directive.
- A standing rule for the whole team: CLAUDE.md, only when the user agrees.
- The state of the current work: notepad_write_working. It is not long-term memory.
Save a decision when it is made; do not ask first, unless memory_save returns needs_choice for a similar entry. If the user did not ask to remember it and memory_save is available, the entry waits for approval and is not shown automatically. Tell the user how to approve it.
A subagent does not save long-term memory. It puts findings in <remember> tags in its final report, and OMC writes each tag to the project notepad. A team worker puts them in its task result. The main session decides what to save long-term.
If memory_save is not available, use Claude Code auto memory for the first two kinds. If auto memory is off too, use CLAUDE.md when the user agrees.
Never copy one fact to a second place, and never edit files under .omc by hand to save memory.`;
