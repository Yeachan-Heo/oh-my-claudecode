---
name: repo-recap
description: "Recap one GitHub repository for sharing with a team: open PRs sized and sorted into own, reviewable and problematic, overlaps and author clusters, open issues, recent releases, merged PRs, rendered as Markdown with links. Read-only. Explicit invocation only."
argument-hint: "[--lang en|fr|pl] [--repo owner/repo] [--copy]"
disable-model-invocation: true
metadata:
  credits:
    repo-recap: rtk
    source: ".claude/skills/repo-recap/SKILL.md"
    license: Apache-2.0
---

# Repo Recap

Recap a repository from its live GitHub state, ready to paste into a team channel. The recap reads only: it never comments, labels, merges, closes or edits anything on the tracker.

## Arguments

- `--lang en|fr|pl`: output language. Default: the language of the conversation.
- `--repo owner/repo`: repository to read. Default: the repository of the working directory.
- `--copy`: copy the finished Markdown to the clipboard. Only with this flag or an explicit request, never by default.

## Steps

1. **Collect.** Run `omc repo-recap collect --json` (add `--repo owner/repo` when given). If it exits 1, stop and show its message; it usually means `gh auth login` is needed. Do not work around it with other gh calls.
2. **Use the classification as given.** The collector already sets, per open PR: `category` (`own`, `reviewable`, `problematic`), `size` (XS, S, M, L, XL), `problems` and `overlaps`. It also lists `clusters`: authors with three or more open PRs, smallest first. Copy these fields; do not recompute sizes or thresholds.
3. **Cross-reference.** Name the overlapping PR in each overlap row. For an open issue, mark it:
   - **In progress**: an open PR matches it by title or topic. Say when the match is topical only.
   - **Covered by PR**: an open PR addresses it. Link the PR.
   - **Quick fix**: a small, actionable bug report or enhancement.
   - **Feature request**: a larger scope that needs design discussion.
4. **Own PRs.** If `ownAuthors.source` is `merged-authors`, state in one line that the own-PR list is inferred from recently merged PRs, and print the collector's `note`.
5. **Summary.** Write 5 to 6 bullets: open PR and issue counts; the most active authors; main risks (oversized PRs, changes requested, overlaps); quick wins (reviewable PRs of size XS or S); bug fixes needed; status of own PRs. If the collector sets `truncated` to true for a list, print that count with a `+` (for example `50+`) and say in the same bullet that the list is cut at the collector's limit.
6. **Render** the template below in the chosen language.

## Language headings

| Part | en | fr | pl |
| ---- | -- | -- | -- |
| Title | `# {repo} — Recap {date}` | `# {repo} — Récap au {date}` | `# {repo} — Podsumowanie {date}` |
| Releases | Recent releases | Releases récentes | Ostatnie wydania |
| Own PRs | Our PRs | Nos PRs | Nasze PR |
| Reviewable | External — reviewable | Contributeurs externes — à revoir | Zewnętrzne — do przeglądu |
| Problematic | External — problematic | Contributeurs externes — problématiques | Zewnętrzne — problematyczne |
| Issues | Open issues | Issues ouvertes | Otwarte issues |
| Summary | Executive summary | Résumé exécutif | Podsumowanie wykonawcze |
| No PRs | No open PRs. | Aucune PR ouverte. | Brak otwartych PR. |
| No issues | No open issues. | Aucune issue ouverte. | Brak otwartych issues. |
| Issues off | Issues are turned off for this repository. | Les issues sont désactivées pour ce dépôt. | Issues są wyłączone dla tego repozytorium. |
| No releases | No recent releases. | Aucune release récente. | Brak ostatnich wydań. |
| Copied | Copied to clipboard. | Copié dans le presse-papier. | Skopiowano do schowka. |

## Output template

Sections separated by `---`. Every PR and issue number is a link to its `url` field, written as `[#12](url)`.

- **Releases**: table `| Version | Date | Name |`, the collector's releases (`tagName`, `publishedAt`, `name`).
- **Our PRs**: `| PR | Title | Size | Status |`.
- **Reviewable**: `| PR | Author | Title | Size | Status | Action |`. Size text: `+{additions}, {changedFiles} files ({size})`. Action: "To review" or "Waiting on author".
- **Problematic**: `| PR | Author | Title | Size | Problem | Action |`. Problem: the collector's `problems`, joined with `; `. Action: "Split requested", "Trim requested", "Rebase requested", "Covered by PR" or "Waiting on author".
- **Open issues**: `| # | Author | Title | Status |`, with the status from step 3.
- **Summary**: the 5 to 6 bullets from step 5.

Status for PRs: `draft` when `isDraft`; otherwise `changes requested`, `approved`, `review required`, or `—` for an empty `reviewDecision`.

Empty sections show only the "No ..." line from the language table. When the collector output has `issuesDisabled: true`, the Open issues section shows the "Issues off" line instead of "No issues", and the summary says issues are turned off. Never report such a repository as having zero open issues.

Titles longer than 60 characters are cut with `…`. Keep each table compact; the whole recap fits one screen.

## Clipboard

Only with `--copy` or an explicit request. Use the first tool found: `pbcopy`, then `xclip -selection clipboard`, then `wl-copy`. Pipe the Markdown into it. If none is found, say so and do not claim the copy happened.

## Rules

- Read-only. Never run a gh write subcommand (create, edit, close, comment, merge, label) for this skill.
- Every count and number comes from the collector output. Do not invent or estimate one.
- No inflation: a PR that overlaps another is named as overlapping, not hidden.
- A count with a `+` is a floor. Never present it as the total.
- Clusters are reported with their suggested review order (smallest first), not as a verdict on the author.
