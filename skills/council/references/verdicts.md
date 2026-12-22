# Reading verdicts

Read this file when a debate or panel summary must be turned into a recommendation.

## Where a verdict comes from

Each seat's answer ends with one line `VERDICT: <word>`. The tally reads the last line that starts with `VERDICT:` of the answer file the summary names in `seats[].answer`. A quoted `VERDICT:` inside a sentence does not count.

- Words: `APPROVE`, `COMMENT` or `REJECT` for a panel seat; a debate seat may also give `ABSTAIN` or `REVISE`. Case, trailing punctuation and markdown emphasis (`**`, `_`, backticks) around the line or the word are ignored.
- `COMMENT` is a counted vote that is not an approval: the seat approves with a reservation. It shows in `line`, and its sentence can be the `strongest_dissent`.
- A missing line, or a word outside that list, is `ABSTAIN` with `malformed: true`. An answer that exists but has no parsable line also adds a warning to `warnings`.
- A seat without an answer file (failed or excluded) is `ABSTAIN`. A blind seat (`seats[].blind` true) does not vote: it is `ABSTAIN`, its answer is not read, and a warning names it.
- An answer path that leaves the run directory, through `..`, an absolute path or a symlink, is an input error (exit 2) and is never read.

## Run the tally

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/debate-tally.mjs" --summary <run-dir>/summary.json
```

The output is JSON. The fields a reader needs:

- `line`: the counts, for example `APPROVE 1, COMMENT 1, REJECT 0, ABSTAIN 1`. `COMMENT` and `REVISE` appear only when a seat gave them.
- `quorum`: `met` is true with at least two non-ABSTAIN votes and at least half of the seats.
- `status`: `ok`, `no_quorum`, `invalid_panel` (voters from one family), `unverified_panel` (a voter of unknown family). Only `ok` supports a recommendation.
- `recommendation`: see the table below.
- `strongest_dissent`: the longest sentence of the dissenting seats' answers, quoted verbatim, or `null`. A sentence is read per line; lines in a fenced code block and VERDICT lines are not read.
- `vetoes`: the summary's `vetoes[]`, each with `seat`, `persona` and `reason`.
- `unratified`: the veto-role seats of `ratified[]` whose verdict is not approve, comment or reject (`none`, or a word such as `rejected`). The chair and a blind seat are not listed.
- `warnings`: for example a one-family panel, an answer with no parsable VERDICT line, a blind seat, a veto, or a veto role without a usable verdict.

Exit codes: 0 ok, 1 no quorum or an invalid summary, 2 input error, 3 one family, 4 unknown family.

## Recommendation

| Votes | Recommendation | What the host reports |
| --- | --- | --- |
| Every voter approved | `act` | The panel supports the change. |
| Approve majority, some dissent (a `COMMENT`, `REJECT` or `REVISE` voter) | `act-with-note` | The change is supported; quote the dissent next to it. |
| Reject majority | `do-not-act` | The panel does not support the change. |
| No majority, no quorum, no vote, a status other than `ok`, or an approve majority (`act` or `act-with-note`) with a veto standing | `inconclusive` | No decision. Settle the disputed fact, or find a second model family, and run again. |

A recommendation applies only when the summary's `quorum.met` is true and the status is `ok`. Without quorum the status is `no_quorum`; with voters from one family or from an unknown family the status is `invalid_panel` or `unverified_panel`. In each of these cases the recommendation is `inconclusive`.

A non-empty `vetoes[]` keeps the recommendation from being `act` or `act-with-note`: an approve count becomes `inconclusive`, and the host lists each veto for the user at gate A. `do-not-act` stays as the counts give it, with the veto in `warnings`. A veto role in `unratified` is only a warning: the host reports that the role gave no usable verdict.

## Limits

- A dispute about facts, not judgment, cannot be detected from the words. When seats split on a fact, the host treats the run as `inconclusive`.
- The strongest dissent is chosen by length, not by quality. Read the dissenting answer before relying on it.
- A verdict never changes code. It is advice to the user, and it is applied only when the user orders it.
