# Evaluation

Native owner: [arena](../../arena/SKILL.md). Selection returns experiment-design instructions. It does not run candidates, call a model, spend money, or provision environments.

## Procedure

1. Scale the experiment to the decision. Mechanical fixes need deterministic checks, not a full model evaluation. Before any paid or external run, obtain explicit authorization for its tasks, environments, model set, run count, and cost limit.
2. Preregister the variants, tasks, deterministic checks, exclusions, and promotion threshold. Pair the treatment with an unchanged control on identical task-and-model cells. Include a negative-control task when over-triggering is possible. For multi-part changes, use an ablation to test whether each part earns its place.
3. Define behavioral checks first. Hold those checks and any subjective rubric back from candidates. Use a short rubric only for dimensions deterministic checks cannot decide.
4. Create isolated candidate directories with organic project names and only the context a user task would naturally supply. Candidate-visible directory names, files, and prompts must not contain `eval`, `test`, `judge`, `experiment`, `rubric`, `score`, `compare`, `benchmark`, `candidate`, or `arena`. If task context makes this impossible, report the contamination and do not call the run blinded.
5. Write prompts as real user requests. State the goal, not the experiment. Do not reveal other variants or ask candidates to list applied skills, principles, files, or reasoning chains. Ask for ordinary design notes and grade the resulting behavior and code shape.
6. Pilot the unchanged control once to detect ceiling or floor effects. Under the approved run budget, use native isolated executor or team lanes for the same prompt in each cell. Use at least two independent trials per cell when random variation could change the verdict. Preserve dropouts and failures in assigned-run totals.
7. Grade deterministically first. If subjective judgment remains, use a blinded judge from a different provider family only when that provider is actually available and authorized. Give it sanitized output labels, never model names. For two variants, score both on one scale. For pairwise scoring, swap order in two passes and count order flips as ties. Check whether longer answers merely win for length.
8. Verify adherence from this workspace's actual transcripts and output artifacts, never self-report. Confirm treatment read its variant and control did not read sibling variants, history, or other runs. Do not scan other projects' private sessions. Report intention-to-treat totals before any adherence-filtered subset.
9. Read every output end to end and compare with the judge's reasoning. Investigate disagreements as bias or rubric ambiguity. For prose or judgment work, present blinded control-and-treatment pairs so the operator can assess quality directly.
10. Use [verify](../../verify/SKILL.md) for factual claims. Report spread or repeated-pass results. A gap inside noise is inconclusive. Recommend promotion, trimming, or rejection from the actual outputs.

## Availability and boundaries

Native arena supports isolated candidates but does not guarantee a different-provider judge. Same-provider review is not cross-vendor evidence. Disclose missing providers, transcripts, or isolation rather than relabeling them. Do not install a runtime, alter credentials, change model routing, start a loop, or make a paid call from selection.

Return the variant, checks and rubric, assigned and completed runs, per-output observations, judge verdict if available, blinded pairs where relevant, and the recommendation with limitations.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/eval.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
