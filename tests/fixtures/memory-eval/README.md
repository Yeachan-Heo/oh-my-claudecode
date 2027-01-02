# Memory evaluation data

Synthetic data for measuring how well memory search finds the right entry. It holds no user data. Four invented
projects (`port-booking`, `bakery`, `weather-station`, `choir-site`) are written in eight languages: English, Polish,
German, Spanish, Turkish, Arabic, Japanese and Chinese.

The data has not yet been reviewed by a native speaker of each language. Until it has, treat the results for a
language as a sample.

## Files

- `<lang>.json` for `en`, `pl`, `de`, `es`, `tr`, `ar`, `ja`, `zh`: the entries and questions of one language.
- `tests/memory-eval/fixtures.test.ts` checks every file against the shape below.
- `tests/memory-eval/run.ts` writes the entries into temporary projects, searches every question, runs the ordinary prompts through the local recall gate and prints the scores.
- `tests/memory-eval/ordinary-prompts.json` holds 13 ordinary coding prompts per language; `tests/memory-eval/ordinary-prompts.test.ts` checks them.
- `tests/memory-eval/run.test.ts` measures one language, checks that the umbrella and publishing switches change nothing, and checks that both are cleared while each page is written.
- `tests/memory-eval/metrics.ts` scores the hits; it does no I/O.

## File shape

```json
{
  "language": "en",
  "entries": [
    {
      "id": "en-e01",
      "project": "bakery",
      "title": "Sourdough starter feeding",
      "body": "Feed the starter twice a day at 22 °C.",
      "tags": ["starter"],
      "created": "2026-03-04",
      "validFrom": "2026-03-04"
    }
  ],
  "queries": [
    {
      "id": "en-q01",
      "project": "bakery",
      "text": "how often feed starter",
      "kind": "same-words",
      "expected": ["en-e01"],
      "split": "tune"
    }
  ]
}
```

Each language has 60 entries (`<lang>-e01` to `<lang>-e60`) and 30 questions (`<lang>-q01` to `<lang>-q30`).

Entry fields:

- `id`, `project`, `title`, `body`, `tags`, `created` are required.
- `created` and `validFrom` are `YYYY-MM-DD` dates. `validFrom` is the date from which the decision holds.
- `supersedes` names the older entry of the same project that this entry replaces.

Question fields:

- `id`, `project`, `text`, `kind`, `expected`, `split` are required.
- `expected` lists the entry ids of a correct answer. It is empty for `no-answer`.
- `asOf` is an optional `YYYY-MM-DD` date. The question asks what held on that day.
- `answer` is optional: a short string that appears literally in the body of the expected entry, answers the question and appears in no other entry of its file; questions with an empty `expected` have no `answer`, and the `en`, `de`, `es` and `ar` files do not have the field yet.

## Question kinds

Each language has five questions of each kind.

| Kind | Meaning |
| --- | --- |
| `same-words` | The question uses the words of the entry. |
| `inflection-typo` | Inflected forms or typos of the entry's words. |
| `other-words` | Different words, in the same language, for the same entry. |
| `other-project` | The correct entry belongs to a project other than the question's. |
| `changed-decision` | A decision that was later replaced. Questions without `asOf` expect the newer entry. |
| `no-answer` | No entry answers the question; `expected` is empty. |

The fixture test requires:

- An `other-project` question expects entries of another project.
- Every other kind except `no-answer` expects entries of the question's own project.
- A `changed-decision` question without `asOf` expects no entry that a later entry supersedes.
- Each language has at least one `changed-decision` question with `asOf` and one without.
- A `supersedes` target is in the same project and is replaced at most once.
- Page names derived from titles are unique within a project.

## Splits

Each question has `split`: `tune` or `eval`. Each kind has at least one question of each split, and each language has
15 of each. Use `tune` questions to adjust the search. Report the `eval` questions as the measurement; do not tune on
them.

## Ordinary prompts

`ordinary-prompts.json` holds 13 prompts per language: everyday coding requests, not questions about the fixtures. A
prompt is a hit when the local recall gate (`OMC_MEMORY_RECALL_GATE=local`) injects memory for it; memory-rank.ts decides
which pages it keeps. The gate reads the index as it is on disk, so the run builds each project's index before the prompts.
The prompt runs in each of the language's four projects and is a hit when one of them gives memory. The result is
`ordinary` in each language's measurement. It is not split into tune and eval.

## Limitations

The search has no time parameter yet. A question with `asOf` is searched as if it were asked today. Its result is
reported apart as `changedAsOf`, and `topThree['changed-decision']` counts only questions without `asOf`. Superseded
pages are not indexed, and the entry such a question expects is a superseded one. So `changedAsOf.count` and
`replacedAsCurrent` are 0 by construction. Time-aware search, which reads superseded pages for a past date, will change
this.

The search reads only the wiki of the question's own project. The global library is empty in the measurement and
`OMC_MEMORY_SCOPE` is cleared. So an `other-project` question always misses, and `foreign`, `foreignBeforeOwn` and
`unlabeled` are zero by construction. The checks stay in place for a search that reads more than one project.

Entry dates are written as they are, and every search runs on 2026-12-31, so an entry has the same age on every run,
whatever day the measurement runs.

## Running the measurement

From the repository root:

```sh
npx tsx tests/memory-eval/run.ts > baseline.json
```

The command writes the scores as JSON to standard output. It creates temporary projects in the system temporary
directory and removes them afterwards. It enables the memory index, clears the search-related environment variables
(including `OMC_MEMORY` and `OMC_MEMORY_PUBLISH`, so no page is published) and runs without embeddings, so the result is the default lexical search. Do not commit the output unless it is meant as a
new baseline.

The fixture checks and the metric tests run with:

```sh
npx vitest run tests/memory-eval
```
