# Reading verdicts

Read this file when a debate or panel summary must be turned into a recommendation.

## Where a verdict comes from

Each seat's answer ends with one line `VERDICT: <word>`. The tally reads the first `VERDICT:` line of the answer file the summary names in `seats[].answer`.

- Words: `APPROVE`, `REJECT`, `ABSTAIN`, `REVISE`. Case and trailing punctuation are ignored.
- A missing line, or a word outside that list, is `ABSTAIN` with `malformed: true`.
- A seat without an answer file (failed or excluded) is `ABSTAIN`.

## Run the tally

```bash
node scripts/debate-tally.mjs --summary <run-dir>/summary.json
```

The output is JSON. The fields a reader needs:

- `line`: the counts, for example `APPROVE 1, REJECT 1, ABSTAIN 1`.
- `quorum`: `met` is true with at least two non-ABSTAIN votes and at least half of the seats.
- `status`: `ok`, `no_quorum`, `invalid_panel` (voters from one family), `unverified_panel` (a voter of unknown family).
- `recommendation`: see the table below.
- `strongest_dissent`: the longest sentence of the dissenting seats' answers, quoted verbatim, or `null`.
- `warnings`: for example a one-family panel.

Exit codes: 0 ok, 1 no quorum or an invalid summary, 2 input error, 3 one family, 4 unknown family.

## Recommendation

| Votes | Recommendation | What the host reports |
| --- | --- | --- |
| Every voter approved | `act` | The panel supports the change. |
| Approve majority, some dissent | `act-with-note` | The change is supported; quote the dissent next to it. |
| Reject majority | `do-not-act` | The panel does not support the change. |
| No majority, no quorum, or no vote | `inconclusive` | No decision. Settle the disputed fact and run again. |

A recommendation applies only when the summary's `quorum.met` is true. Without it the status is `no_quorum` and the recommendation is `inconclusive`.

## Limits

- A dispute about facts, not judgment, cannot be detected from the words. When seats split on a fact, the host treats the run as `inconclusive`.
- The strongest dissent is chosen by length, not by quality. Read the dissenting answer before relying on it.
- A verdict never changes code. It is advice to the user, and it is applied only when the user orders it.
