# Evidence: slop-warning

The `slop-warning` point has been removed; this report stays as the record of its measurement.

Registry status at removal: `experimental` (opt-in action available, no promotion). The point asked whether a tool input contains fallback or workaround language worth an advisory warning; a fixed word-pattern heuristic decides.

Primary sources: [issue #4928](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/4928) (labelled measurements of three points) and [pull request #5037](https://github.com/Yeachan-Heo/oh-my-claudecode/pull/5037) (the apply variant measured on a live session, closed as a negative result). The negative result is also listed in the [negative results table](../negative-results/README.md).

## Population

- 30,019 `slop-warning` rows in the shadow log; one machine, all points `:active`, 3 to 9 November 2026. Over the wider 16-day window (24 October to 9 November 2026) the point made 44,980 active requests, one per tool call.
- Setup differences from a default install: a 5 s timeout, a local per-minute limit that skipped 571 `slop-warning` requests (not in the data), and the default 200-character excerpt.

## Sampling

- 150 rows, stratified: twin-fired rows; otherwise Jev `noul` below 0.2, 0.2 to 0.5, or 0.5 and up, each split by whether the text contains a fallback word (the twin's English words or their Polish equivalents). Small strata were taken whole and identical inputs were drawn once.
- Estimates are post-stratified by stratum and `noul` band (edges at 0.5, 0.6, 0.7, 0.8, 0.9), with 95% Wilson intervals per sampled stratum and a bootstrap within cells (10,000 resamples) for weighted figures. Sampled rows come from correlated sessions, so the intervals of sampled strata are optimistic; strata labelled in full are exact.

## Labelling

- Two labellers, each a separate run of the same model (Claude Sonnet as a subagent), not humans; a third run of the same model adjudicated disagreements (5 of 6 `slop-warning` disputes resolved to yes). Labeller agreement 96.0%, kappa 0.71. Weighted yes rate: 0.22%.
- Labellers read only the same bounded 200-character state Jev saw; the twin's decisions and Jev's answers were not available to them.

## Thresholds (accuracy against the twin's logged decision; twin 99.8%)

| Decision | Accuracy | Difference vs twin |
|---|---|---|
| twin | 99.8% | - |
| Jev >= 0.5 | 99.0% | -0.8 pp (interval -1.0 to -0.5) |
| Jev >= 0.7 | 99.7% | -0.04 pp (interval -0.19 to 0.12) |
| Jev >= 0.8 | 99.8% | +0.02 pp (interval -0.03 to 0.07) |

- Precision of a Jev warning at threshold 0.7: 42.6% (Wilson interval 22.6 to 64.7); at 0.8: 55.9% (11.8 to 100), on the #4928 sample as recomputed in #5037. Recall is not estimable from this sample (strata without a single yes; the bootstrap cannot see their uncertainty). In the stratum from 0.5 without a fallback word, 10 of 50 sampled rows were labelled yes (20%, 95% interval 11 to 33%).

## Latency

- Median 1,512 ms per active request over the 16-day window; in the apply window of #5037 median 288 ms, 95th percentile 375 ms, maximum 2,005 ms, with per-call waits summing to 1.80 hours in one day.

## Model version

- Labels: Claude Sonnet, three independent runs of the same model (two labellers and one adjudicator), stated in the issue.
- Jev serving model: not recorded (the shadow log carried the model field only under row telemetry).

## Decision

- The opt-in action (`OMC_JEV_SLOP_WARNING_APPLY` with its own threshold variable, proposed default 0.8) was merged upstream, and the labelled evidence argues against promotion: only 0.22% of rows were advisory-worthy. #5037 then ran the apply variant for about 25 hours on a live session (52 of 21,750 answered rows changed the decision, 0.24%) and the point was switched off locally on 2026-11-12. The point stayed `experimental` after that measurement: opt-in without promotion.

## Reconstruction note

- The figures above are quoted from the issue and the pull request. The labelled row sets, the per-stratum counts behind the weighted figures and the bootstrap distributions are not in the repository: the storage path of the labelled sets is not known to this write-up, and the raw texts were not published. Those are the fields that could not be reconstructed beyond the sources.
