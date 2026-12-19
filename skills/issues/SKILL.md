---
name: issues
description: Keep the project open-issue register across sessions. Add, list, resolve and show issues. Manual entry point.
argument-hint: "add --severity <s> --category <c> --desc <text> | list | resolve <ID> --note <text> | show <ID>"
disable-model-invocation: true
---

# Issues

A register of problems that outlive the session. It is `<omcRoot>/ISSUES.md`, not the task list: the task list belongs to one session, this register is kept between sessions. The file belongs to the state root, not to a branch: every repository that shares that state root sees the same issues.

## Commands

Helper: the first of `CLAUDE_PLUGIN_ROOT` and `OMC_PLUGIN_ROOT` that holds it (a compacted install may set only the second):

```bash
for root in "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$root/skills/issues/issues.mjs" ] && break; done
node "$root/skills/issues/issues.mjs" <command>
```

Run it from the project directory, or pass `--project-root <dir>`.

- `add --severity <critical|high|medium|low> --category <name> --desc <text>`: adds an open issue and prints its ID, `ISS-YYYYMMDD-NNN`. The category is lowercase letters, digits, `-` or `_`. The phase is taken from `<omcRoot>/STATE.md` when that file has a `phase:` line; otherwise it is `-`.
- `list`: prints the open issues. When three or more open issues share a category, the last line is `Pattern detected: N open issues in category "<name>"`.
- `resolve <ID> --note <text>`: moves the open issue to Resolved with today's date and the note.
- `show <ID>`: prints one issue, open or resolved.

## Procedure

1. To record a problem, settle severity and category first. If the user has not given them, ask with AskUserQuestion. The helper takes ready values and does not ask.
2. Keep the description to one line of plain text. Do not put secrets, tokens or personal data in it.
3. When the user reports a fix, run `resolve <ID> --note <what fixed it>`. If you do not know the ID, run `list` first. Do not guess an ID.
4. When `list` ends with a `Pattern detected` line, tell the user which category it is and what the open issues have in common. Propose one next step. Do not start that work on your own.

## Rules

- Only the helper writes `ISSUES.md`. Do not edit the file by hand.
- Each ID must match `ISS-YYYYMMDD-NNN`. Other IDs are refused.
- A failed command leaves `ISSUES.md` unchanged. Report the error text as it is. A file that cannot be read, or that has a line the helper would not write back (prose, another section, a malformed row), makes every command fail until the user fixes that line by hand.
- The register is read at session start only when the user has turned on `OMC_PROJECT_REGISTERS=1`; the count line is then shown, the full list is not.
