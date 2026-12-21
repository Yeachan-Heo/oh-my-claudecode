---
name: repo-health
description: "Manual repository health report from a metrics time series. Finds the most important trend, tests competing hypotheses with gh evidence, weighs maintainer workload, and reports only. It never changes files."
argument-hint: "[--date YYYY-MM-DD]"
disable-model-invocation: true
---

<!-- Source: gemini-cli/tools/gemini-cli-bot/.gemini/skills/metrics/SKILL.md (Apache-2.0). Ported as a report-only skill; the CSV collector is original code. -->

# Repo Health

Analyze the repository's health metrics over time and report what matters most. Find the trend, form competing hypotheses, check them with evidence, and name the likely cause and the cheapest next step. This skill only reports. It does not edit, stage, commit, or open anything.

## Data

- The metrics series is `repo-health/<repository-id>/metrics-timeseries.csv` under the OMC state root (`.omc/` in the repository), with the header `date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues`. The repository id is the repository name plus a short hash of the effective GitHub repository selected from `GH_REPO`, `gh repo set-default`, ranked remotes, or `gh repo view`; or the repository directory name and path hash when there is no repository, so sibling repositories sharing a workspace state root keep separate series.
- Append a row by resolving the skill directory, then running the collector. `--date YYYY-MM-DD` selects the UTC day; the default is the last completed UTC day. `--out FILE` writes to another file, and the collector prints the file it wrote. A rerun for a date that already has a row replaces that row atomically. The lookup falls back to the plugin root in marketplace installs, where this body is a file and `${CLAUDE_SKILL_DIR}` is not substituted. When no candidate has the script, the lookup exits 1 and nothing runs.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/repo-health" "${OMC_PLUGIN_ROOT:-}/skills/repo-health"; do [ -f "$H/scripts/collect-metrics.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/collect-metrics.mjs" --date YYYY-MM-DD
```

- The script calls `gh issue list` and `gh pr list`, so `gh` must be installed and logged in. On any failure, when a list reaches the 1000-row limit (a truncated count), or when the series lock cannot be acquired, it exits with code 2 and leaves the file unchanged. Concurrent runs are serialized by a state lock and reread the file before replacing or appending the row.
- Each row covers the 7 UTC days that end on `--date` for the merge counts and merge times. Open counts are the state at run time.

## Priorities

Rank findings in this order:

1. Security and quality, including release blockers.
2. Maintainer workload.
3. Collaboration with external contributors.
4. Productivity and maintainability, even when no anomaly is visible.

## Procedure

1. Read the whole series, not only the last row. Count the distinct dates; if there are fewer than three distinct dates, say the trend cannot be measured yet and stop.
2. Pick the single most significant trend, or a small set of closely related ones. Examples: open issues growing faster than they close, or merge time rising for several days.
3. Write at least two competing hypotheses for the cause, for example a review bottleneck, a triage gap, or a slow CI.
4. Gather evidence for each hypothesis with `gh`: issues, pull requests, reviews, timelines, and workflow runs. Record what supports or refutes it. Do not stop at the first match.
5. Assess maintainer workload before you blame anyone or recommend anything that depends on maintainers. Compare untriaged issues and open review requests with the number of active maintainers.
6. Identify the blocking actor for the trend: the author, a maintainer, or the system (CI or infrastructure). Recommend only for that actor.
7. Review the existing workflows under `.github/workflows/` and any repository scripts that already act on this trend. State whether each one achieves its goal.
8. Write the report.

## Recommendations

- Do not recommend anything that only creates more pings for maintainers. Prefer routing, automated triage, aggregated reports, or closure after a warning.
- Each recommendation names the blocking actor, the evidence, and the expected effect on the metric.
- Changes to workflows or scripts are proposals only. This skill never edits them.

## Report

Write the report in this order:

- Trend: the metric, the window, and the values.
- Hypotheses: each with its evidence and a verdict of supported, refuted, or unresolved.
- Blocking actor and maintainer workload.
- Recommendation: one next step, its cost, and its expected effect on the metric.
- Limits: what the data cannot show.
