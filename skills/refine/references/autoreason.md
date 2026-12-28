# Autoreason: ranking the incumbent, a challenger and a synthesis

Source: autoreason methodology notes in hermes-agent, `optional-skills/research/research-paper-writing/references/autoreason-methodology.md` (MIT). The roles, the Borda points, the tie rule and the convergence and pass limits below come from that source. The controller enforces the numbers; the roles are run by the host.

## When to use it

Use this strategy when two or more candidates pass the rubric, or none does and the rubric cannot tell which is closer.
Do not use it to replace a failing criterion: fix the criterion first (phase 3).

For code, the tests decide, not the judges. A ranking never overrides a failing test or a failing guard.

## Labels

- `A` is the incumbent: the kept best copy.
- `B` is the challenger: a revision of A that addresses a specific criticism.
- `AB` is the synthesis: the strongest elements of A and B, not a compromise between them.

## Roles

Each role runs as a fresh agent with no shared history. Give each one only its own input.

| Role | Input | Output | Rule |
|---|---|---|---|
| Critic | the task and A | a list of problems | Find problems only. No fixes, no suggestions. |
| Author B | the task, A and the critique | revision B | Address each problem and say which problem each change fixes. |
| Synthesizer | the task and two labelled versions | AB | Keep the strongest parts of both. Do not average them. |
| Judge panel | the task and A, AB, B with labels and order randomized | a ranking, best first | Rank only. The judges have no stake in authorship. |

Every role is a new agent each round, with no shared history.

## Scoring

The controller gives each judge's ranking 3, 2 and 1 points for its first, second and third label, and sums them.
The label with the highest sum wins. A tie that includes A goes to A, so the incumbent is replaced only when it is
actually beaten. A tie between AB and B goes to AB (this controller's choice; the source does not name it).

The presentation order is drawn from a seed and written to `borda.jsonl` before the panel judges (`borda-open`), so the order the panel saw is on record and a round can be replayed exactly.

## Convergence and limits

- The run converges when A wins two rounds in a row (k = 2). The source reports that k = 1 is premature (94% of the
  results were displaced later), and that k = 3 costs more with no quality gain.
- A panel is three judges inside the loop. The final comparison uses seven judges, for more statistical power. The controller refuses any other panel size with `invalid-ranking`.
- The run stops at 25 rounds. Past that, the controller refuses the round with `borda-ceiling`.

## Choice tree

1. A failing criterion or guard exists: go to phase 3, not to ranking.
2. Every candidate passes the rubric and they differ only by taste: rank with the panel and let Borda decide.
3. Two candidates tie on the rubric and a test separates them: the test decides; record the result.
4. A and B are both kept and the panel cannot separate them after k rounds: report both and let the user choose.
