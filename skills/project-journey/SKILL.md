---
name: project-journey
description: Narrative project history built from commits, the owner's sessions and the decision and verification trails, as one report, weekly chapters or a local year review. Manual use only; reads transcripts on explicit request.
argument-hint: "report | weekly | year [--project NAME] [--year YYYY] [--with-titles]"
disable-model-invocation: true
metadata:
  short_description: "Project journey report, weekly chapters and local year review; manual, reads transcripts on request."
  credits:
    project-journey: claude-mem
    url: "https://github.com/thedotmack/claude-mem"
---

# Project Journey

Turns one project's history into a readable account. The source is what this machine already holds: the git history of the project, the owner's Claude Code transcripts (`~/.claude/projects`, or `CLAUDE_CONFIG_DIR`), and the `.omc/state` trails of the project. Nothing is sent anywhere by the scripts. A subagent reads the timeline, and the subagent's model provider receives the text it reads, so the first run of a mode says that the owner's prompts leave the machine through the model.

Modes: `report` (one narrative), `weekly` (one chapter per ISO week), `year` (a local HTML review of one calendar year).

## Scripts

Find the scripts with the first skill directory that has them:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/project-journey" "${OMC_PLUGIN_ROOT:-}/skills/project-journey"; do [ -f "$H/scripts/build-timeline.mjs" ] && break; H=; done
```

- `node "$H/scripts/build-timeline.mjs" --out .omc/journey [--project NAME] [--usage]` writes `timeline.md` (and `usage.md` with `--usage`) and prints one JSON line: `events`, `tokens`, `needs_consent`, `sources`. The project is the main checkout of the current repository, so a worktree reads its parent. Run it from inside the repository.
- `needs_consent` is `true` above 100000 estimated tokens. Do not hand such a timeline to a subagent before the owner agrees to the size and the cost, and say the token figure in the question.

## Report mode

1. Run `build-timeline.mjs --out .omc/journey --usage`. Stop when it fails and report its message.
2. Read the JSON line. If `needs_consent` is `true`, ask the owner whether to continue with that token count and stop until the answer.
3. Start one subagent with `references/historian-prompt.md`, with `[TIMELINE_PATH]` set to `.omc/journey/timeline.md`, `[USAGE_PATH]` to `.omc/journey/usage.md` and `[OUTPUT_PATH]` to `./journey-into-<project>.md`.
4. Report the output path, the number of events, the date range from the timeline, and the token figures from the JSON line. Do not add figures the files do not contain.

The report's token economics come from `usage.md`: the sums per ISO week for the main thread and for subagents, a repeated message id counted once. A return on those tokens is stated only when the files give one; otherwise the report says that there is no data on return.

## Weekly mode

One chapter per ISO week, written one after another, because each chapter carries the previous one forward.

1. Run `build-timeline.mjs --out .omc/journey` as in report mode, and stop on a failure or on `needs_consent` as above.
2. Run `node "$H/scripts/split-weeks.mjs" .omc/journey/timeline.md --out docs/timeline-weeks`. It writes one `YYYY-WNN-MonDD-to-MonDD.md` per ISO week, a `README.md` index and checks that every row is in its week. Its JSON line lists the weeks with their row counts.
3. For each week in order, start one subagent. Its input is the week file, the carry-forward of the previous digest (`node "$H/scripts/split-weeks.mjs" --carry docs/timeline-weeks/digests/<previous>.md`, at most 350 words; none for the first week) and the length band in `references/weekly-budget.md` for the week's row count. It writes `docs/timeline-weeks/digests/<same file name>`. Every digest except the last ends with a `## Carry-forward` section. The last digest has a `## Where We Are` section instead of a carry-forward.
4. Run `node "$H/scripts/split-weeks.mjs" .omc/journey/timeline.md --verify docs/timeline-weeks` and report its JSON line. A non-zero exit means a week file no longer matches the timeline; report the message and do not repair the file by hand.

## Year mode

`node "$H/scripts/year-review.mjs" [--year YYYY] [--with-titles]` reads the owner's sessions of the year and writes `.omc/journey/year-YYYY.html` in the current project, with no network access. It prints `key: value` lines (`sessions`, `prompts`, `tokens`, `cache_tokens`, `projects`, `busiest_day`, `longest_streak_days`, `commits`, `file`). Without `--with-titles` the file holds figures only; with it, the first prompt of each session is included. Report the figures and the `file` path. Do not open the HTML to summarize it, and do not include prompt text unless the owner passed `--with-titles`. When there are no sessions in the year, the output is `brak danych` and no file is written.

## Rules

- Use only the files this skill wrote and the transcripts the owner asked about. Do not read other projects' transcripts for a report.
- Titles in the timeline are the owner's own prompts, cut to one line and masked for secrets. Keep them out of anything the owner has not asked to share.
- A source with no events is reported as no data, never filled in.
- The scripts exit with code 1 and a message on a missing repository or an unreadable file; report the message as it is. Rows of the trails whose first cell is not a timestamp are skipped, not reported.
