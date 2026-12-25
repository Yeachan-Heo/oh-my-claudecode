# Evidence: task-size

The `task-size` point has been removed; this report stays as the record of its measurement.

Registry status at removal: `experimental`. The point asked whether a task is small, medium or large; the built-in heuristic answers the same question without Jev.

## Population

- 2,065 prompts.

## Sampling

- 181 prompts, a stratified sample of the 2,065.

## Labelling

- Two independent labellers and an adjudicator, all three runs of the same model (Claude Sonnet), not humans.

## Accuracy

| Decision | Accuracy | 95% interval |
|---|---|---|
| Jev | 78.9% | 72.3 to 83.5 |
| built-in heuristic | 79.2% | 72.8 to 83.9 |

- Where the two differ (106 prompts): Jev 45.7%, heuristic 47.2%.

## Latency

- Not recorded for this measurement.

## Model version

- Labels: Claude Sonnet, three runs of the same model (two labellers and one adjudicator).
- Jev serving model: not recorded.

## Decision

- No measured advantage over the built-in heuristic. The point is removed.

## Reconstruction note

- The prompt texts, the labelled row set and the per-stratum counts are not in the repository.
