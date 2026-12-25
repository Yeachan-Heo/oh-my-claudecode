# Evidence: learner-extraction

The `learner-extraction` point has been removed; this report stays as the record of its measurement.

Registry status at removal: `opt-in-evidenced` (positive labelled evidence). The point asked whether an assistant message contains an extractable, memory-worthy moment; an explicit opt-in could turn the answer into a non-blocking hint.

Primary source: [issue #4928](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/4928) (labelled measurements of three points). The measurement background is listed in the [negative results table](../negative-results/README.md), which this point is not part of: it is the only point of the three with a positive signal.

## Population

- 492 `learner-extraction` rows in the shadow log; one machine, all points `:active`, 3 to 9 November 2026, measured with up to 2000 characters of the message, not the default 200.
- The heuristic twin did not fire in any of the 863 active rows up to the sampling cutoff.

## Sampling

- 149 rows, stratified by `noul` band: below 0.2, 0.2 to 0.5, 0.5 to 0.8, and 0.8 and up; small strata were taken whole and identical inputs were drawn once. Estimates are post-stratified by stratum and `noul` band (edges at 0.5, 0.6, 0.7, 0.8, 0.9), with 95% Wilson intervals per sampled stratum and a bootstrap within cells (10,000 resamples) for weighted figures.

## Labelling

- Two labellers, each a separate run of the same model (Claude Sonnet as a subagent), not humans; a third run of the same model adjudicated all 16 disputes to yes, so the final yes rate (46.4% weighted) is above either labeller's (32.3% and 43.3%). Labeller agreement 89.3%, kappa 0.71.

## Thresholds (against the twin's logged decision; the twin never fired in this population)

| Threshold | Result |
|---|---|
| Jev >= 0.8 | Jev beats the twin's never-fire baseline by 27.6 pp (interval 16.0 to 36.9); precision 81.5% (68.3 to 92.1), recall 77.1% (68.6 to 86.4) |
| Jev >= 0.7 | gain 23.8 pp (9.8 to 36.9) |
| Jev >= 0.5 | Jev flags 82% of messages; the gain is not significant, and under the first labeller's labels alone Jev falls below the twin (50.6% against 67.7%) |

- At threshold 0.8 Jev stays above the twin under both labellers (76.8% against 67.7%, and 82.0% against 56.7%).

## Latency

- Not recorded for this point in the sources: the issue reports latency only for `slop-warning` (per request) and for the keyword-detector group (per prompt).

## Model version

- Labels: Claude Sonnet, three independent runs of the same model (two labellers and one adjudicator), stated in the issue.
- Jev serving model: not recorded (the shadow log carried the model field only under row telemetry).

## Decision

- Opt-in evidence: at threshold 0.8 the answer is precise enough (81.5%, interval 68.3 to 92.1) to drive a non-blocking, opt-in hint pointing at the memory command, at most once per session. Before any promotion beyond explicit opt-in, the sources require: a measurement at the default 200-character excerpt (the `noul` distribution and the threshold are unmeasured there, so the excerpt setting and the threshold must be documented together), labels beyond three runs of a single model (there is no human gold standard), and a latency budget for the Stop hook. The traffic caveat stands: 97% of the sampled messages contained Polish characters while the twin matches English and Spanish patterns, so the twin comparison is specific to this traffic and should not be read as a general claim.

## Reconstruction note

- The figures above are quoted from the issue. The labelled row sets, the per-stratum counts behind the weighted figures and the bootstrap distributions are not in the repository: the storage path of the labelled sets is not known to this write-up, and the raw texts were not published. Those are the fields that could not be reconstructed beyond the source.
