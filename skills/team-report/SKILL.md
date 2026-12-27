---
name: team-report
description: Periodic team activity report from GitHub organisations and repositories, optionally with a Discord channel count. Generates counts, writes a short summary from those counts, and shows the stored report. Manual invocation only.
disable-model-invocation: true
---

# Team Report

Counts first, prose second. `omc team-report` collects activity and stores the
counts. This skill only writes a short summary from those counts and shows the
result. The report window is rolling: it ends at generation time and covers one
day, one week or one calendar month (the month before, at the same day and time).

Every `omc team-report` call needs `OMC_TEAM_REPORT=1` in its environment. Run
the commands from the project directory.

## Procedure

1. **Generate.** Run:
   `OMC_TEAM_REPORT=1 omc team-report generate --period week --org <org> --json`
   Add `--repo owner/name` for single repositories, repeat `--org` or `--repo`
   for more scopes. Add `--discord-channel <id>` to count that Discord channel too;
   the bot token must be in the discord-bot profile of `.omc-config.json` or in
   `OMC_DISCORD_NOTIFIER_BOT_TOKEN`. `--include-text` needs `--discord-channel`.
   Note the `id` field in the output.
   - Exit code 1 means collection failed and nothing was stored. Report the
     error text and stop. Do not retry with guessed scopes.
2. **Read the counts.** Use the `totals`, `people`, `repos` and `warnings`
   fields of the JSON. Write 3 to 6 plain sentences: who committed how much,
   which repositories moved, how many pull requests and issues were opened,
   and every warning as a caveat. Commits count by commit date, and bot accounts
   are not counted. Commits count only from each repository's default branch: a
   commit on a feature branch appears once its branch is merged into it, and a
   merge does not add commits that are older than the window. A warning names a repository whose data was skipped.
   - Use only numbers present in the JSON. Name only people listed in `people`.
   - Do not quote commit messages, pull request titles or Discord text.
3. **Save the summary.** Write the sentences to a file, for example
   `.omc/team-reports/summary-<id>.md`, then run:
   `OMC_TEAM_REPORT=1 omc team-report summarize <id> --text-file <file>`
   The command stores the text with token redaction applied.
4. **Show.** Run `OMC_TEAM_REPORT=1 omc team-report show <id>` and give its
   output to the user. The summary appears above the counts.

## Other commands

- `omc team-report list` shows stored reports, newest first.
- `omc team-report status` shows the store path, the report count and the
  latest generation time.
- A report stored before `summarize` shows the counts only.

## Rules

- Counts come from the command output. Never estimate or invent a number.
- If the summary disagrees with the counts, rewrite the summary. Never change
  the counts.
- Discord message text is stored only when the report was generated with
  `--include-text`. The summary never quotes it.
- This skill does not create schedules. Scheduling is a separate explicit
  command the user runs.
- On Windows `omc team-report schedule` accepts only `--period day`; week and
  month are refused before anything is written.
- Report only what the command printed. If a step failed, say which step.
