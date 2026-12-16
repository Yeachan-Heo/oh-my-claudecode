---
name: task-list
description: "Show or edit the task list of this session: list, done, drop, start, rm, append, export to TODO.md, import from TODO.md. Runs omc tasks."
---

# Task list

Use when the user asks to see, change, export or import the task list.

`$ARGUMENTS` is one subcommand: empty (show), `done <n|text>`, `drop <n|text>`, `start <n|text>`, `rm <n|text>`, `append <text>`, `export [file]`, `import [file]`.

## Switch on (OMC_TASK_LIST=1)

1. Check it with `printenv OMC_TASK_LIST` in Bash.
2. Run `omc tasks $ARGUMENTS` in Bash and show its output to the user. The session is the one of this conversation; add `--session <id>` only when the user names one.
3. Numbers are the positions in the printed list. A refused edit prints `Not applied: <reason>` and changes nothing: say why, then ask for the number or the exact text.
4. `export` writes `TODO.md` in the project directory: `## phase` headings, then `- [ ]` pending, `- [x]` completed, `- [~]` in progress, `- [-]` dropped. `import` replaces the whole list with that file, up to 50 tasks of at most 2000 characters.

## Switch off (the host's native list)

`omc tasks` reads and writes nothing then, and the plugin has no direct write to the host list. Make the change with the host tools:

- append: `TaskCreate` with the text as `subject`.
- done: `TaskUpdate` with the task's `taskId`, status `completed`.
- start: `TaskUpdate` with status `in_progress`.
- drop or rm: `TaskUpdate` with status `deleted`.

`export`, `import` and `rm` by text need the switch on; say so instead of trying them.
