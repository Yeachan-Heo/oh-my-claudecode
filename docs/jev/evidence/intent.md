# Evidence: intent

Registry status: `retired` (kept for compatibility, off by default, no plan to promote). The point was removed from the registry later, so that status no longer applies; this page stays as the record of the negative result. The point asks whether a prompt is an Intent-intake request.

Primary sources: [issue #4928](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/4928) (labelled measurements of three points) and [pull request #5039](https://github.com/Yeachan-Heo/oh-my-claudecode/pull/5039) (negative result). The negative result is also listed in the [negative results table](../negative-results/README.md).

## Population

- 576 eligible `intent` rows in the shadow log; one machine, all points `:active`, 3 to 9 November 2026, 1000-character excerpt.
- 256 of the 576 rows (44%) had an empty sanitized prompt (the submitted prompt held only tags), and Jev was still asked for each of them.

## Sampling

- 143 rows, stratified: empty sanitized prompt; otherwise Jev `noul` below 0.2, 0.2 to 0.5, or 0.5 and up. The strata were labelled in full, so every figure that depends only on them is exact for this population and is shown without an interval.

## Labelling

- Two labellers, each a separate run of the same model (Claude Sonnet as a subagent), not humans; agreement 100%. Weighted yes rate: 0 of 143. No yes occurred, so there was nothing to adjudicate.

## Thresholds (accuracy against the twin's logged decision; twin 100%)

| Decision | Accuracy | Difference vs twin |
|---|---|---|
| twin | 100% | - |
| Jev >= 0.5 | 96.7% | -3.3 pp (exact) |
| Jev >= 0.7 | 99.0% | -1.0 pp (exact) |
| Jev >= 0.8 | 99.7% | -0.35 pp (exact) |

- In the sampled strata below 0.5 the upper 95% bound for yes is 6.5% (stratum 0.2 to 0.5) and 5.5% (stratum below 0.2).
- All 19 rows with an answer of 0.5 or more were labelled no: acting on the answer at that threshold would have been wrong 19 of 19 times on this traffic.

## Latency

- On a second, small log (31 rows, 24 prompts) the three keyword-detector points together summed to a median of 7.2 s of logged request time per prompt, with 6 of 24 above the 8 s cap the hook runner puts on the hook. The waiting time of the 576-row population was not recorded.

## Model version

- Labels: Claude Sonnet, two independent runs of the same model, stated in the issue.
- Jev serving model: not recorded (the shadow log carried the model field only under row telemetry).

## Decision

- The data argue against acting on the answer, so no opt-in action was proposed for this point; the local `intent` hint was turned off. The already merged opt-in switch (`OMC_JEV_INTENT_APPLY`) has no supporting evidence and is retired and has no effect (#5039); the registry status was `retired` until the point was removed from the registry.

## Reconstruction note

- The figures above are quoted from the issue and the pull request. The labelled row set and its texts are not in the repository: the storage path of the labelled sets is not known to this write-up, and the raw prompts were not published. Those are the fields that could not be reconstructed beyond the sources; the strata were labelled in full, so the quoted rates are exact for the population as the issue states.
