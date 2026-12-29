# Evidence: skill-trigger

The `skill-trigger` point has been removed; this report stays as the record of its measurement.

Registry status at removal: `experimental`. The point asked which skill or mode a user prompt should trigger; the keyword rule answers the same question without Jev.

## Sampling

- 180 prompts.

## Labelling

- Two labellers, both runs of the same model, not humans. They agree on 178 of the 180 prompts.

## Accuracy

| Decision | Accuracy |
|---|---|
| Jev | 97.9% |
| keyword rule | 97.7% |

- On the 101 prompts where the two differ, Jev is right on 51 and the rule on 46.

## Latency

- Not recorded for this measurement.

## Model version

- Labelling model: not recorded.
- Jev serving model: not recorded.

## Decision

- No meaningful advantage over the keyword rule. The point is removed.

## Reconstruction note

- The prompt texts and the labelled row set are not in the repository.
