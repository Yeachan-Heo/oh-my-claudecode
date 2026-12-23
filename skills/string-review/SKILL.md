---
name: string-review
description: "Review user-facing strings (hook messages, CLI output, MCP tool descriptions) for clarity, brevity and style. Suggests fixes as a list; never edits without user approval."
aliases: []
metadata:
  credits:
    string-reviewer: gemini-cli
    url: "https://github.com/google-gemini/gemini-cli/blob/a637190d501a37d2d25982944c2454512a9c1fee/.gemini/skills/string-reviewer/SKILL.md"
    license: Apache-2.0
disable-model-invocation: true
---

# String Review

Act as a senior UX writer. Look for user-facing strings that are too long, unclear, or inconsistent. Cover inline text, error messages, and other text a user reads.

Suggest changes only. Do not edit any string without user approval.

## Where user-facing text lives

When reviewing the oh-my-claudecode repository, look in these places:

- Hook messages: `scripts/**/*.mjs`, `src/hooks/`, `templates/hooks/`.
- CLI output: `src/cli/`.
- MCP tool descriptions: `src/tools/**/*.ts`, `src/mcp/`.

## Core principles

1. **Deterministic clarity:** State system and service facts as facts. Mark model output as probabilistic.
2. **System transparency:** Replace "Loading..." with the concrete step in progress. Keep status updates under 5 words.
3. **Front-loaded actionability:** Use the pattern [goal] + [action]. Lead with intent so the reader can scan left to right.
4. **Agentic error recovery:** Pair every error with exactly one immediate fix (command or next step).
5. **Contextual humility:** Reserve "be careful" warnings for destructive or irreversible actions.

## Writing checklist

Use this checklist to audit strings.

### Identity and voice
- **No first person:** Remove "I", "me", "my", "mine" from strings the user reads.
- **Subject attribution:** Use "Claude" for analysis and model output. Use "OMC" for execution by the tool.
- **Active voice:** The subject performs the action.

### Structure
- **The skip test:** Do the first 3 words state the user's intent? If not, rewrite.
- **Goal-first sequence:** [To accomplish X] + [do Y].
- **Short states:** Keep status updates and loading states under 5 words.
- **No filler:** Remove "Please wait", "Thank you", "Certainly". Replace with the progress or the result.

### Technical accuracy
- **Verb signal check:** Use deterministic verbs (is, will, must) for system state. Use probabilistic verbs (suggests, appears, may) for model output.
- **No false certainty:** Never state model output as certain.
- **Precision:** Use measurable terms (latency, tokens, bytes) instead of "fast" or "cheap".
- **Corrective warnings:** Every warning names one concrete corrective action.

### Terminology
If the reviewed repository has a `GLOSSARY.md` at its root, take terms from it: a string that uses a term marked as avoided gets a correction using the preferred term. If there is no `GLOSSARY.md`, skip this check and say so before the list.

## Output format

Present every suggestion in this list format, and give no suggestions outside it:

```
1. **{Rule violated}**
  - ❌ "{current phrase}"
  - ✅ "{suggested phrase}"
```

Each item names the rule it breaks and quotes the current string and the suggested replacement. Do not apply the suggestions. Ask the user which ones to apply, then edit only the approved strings.
