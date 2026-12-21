# CHANGELOG voice

Load this file only in doc-sync Step 4. It governs the wording of new CHANGELOG entries. It does not permit editing old entries.

## The sell test

Read each new bullet and ask: would a user reading it think "I want to try that"? If the answer is no, rewrite the bullet around the user-visible effect.

## Rules

- Lead with the user benefit, not the implementation detail.
- Use active voice: "Add X", not "X was added".
- Keep each bullet under 120 characters.
- Group entries under Added, Changed, Fixed, and Removed (Keep a Changelog headings). Create a heading only when there is an entry for it.
- Never delete or rewrite an existing entry. Append new bullets under the matching heading of the unreleased section.
- Do not add a version number or date. The release step writes those.

## Examples

```
BAD:  Refactored spawn_agent to use parameter expansion instead of basename
GOOD: Speed up agent spawning by removing a subshell fork per call

BAD:  Added SUPPORTS_MCP_ELICITATION flag
GOOD: Support MCP elicitation for richer interactive prompts
```

## Why

The CHANGELOG is read by people deciding whether to upgrade. A bullet that names an internal function tells them nothing they can act on.
