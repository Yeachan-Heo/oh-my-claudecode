---
name: eval-integrity
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
description: "Audit someone else's evaluation (A/B test, LLM judge, holdout, benchmark) for integrity. Returns PASS, FAIL, or INCONCLUSIVE with evidence and does not edit files: Write, Edit, and the notebook cell editing tool are disallowed, Bash is not restricted. Invoke manually with the evaluation to audit."
||||||| merged common ancestors
description: Audit someone else's evaluation (A/B test, LLM judge, holdout, benchmark) for integrity. Returns PASS, FAIL, or INCONCLUSIVE with evidence and does not edit files: Write, Edit, and NotebookEdit are disallowed, Bash is not restricted. Invoke manually with the evaluation to audit.
=======
description: Audit someone else's evaluation (A/B test, LLM judge, holdout, benchmark) for integrity. Returns PASS, FAIL, or INCONCLUSIVE with evidence and does not edit files (Write, Edit, and NotebookEdit are disallowed; Bash is not restricted). Invoke manually with the evaluation to audit.
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
argument-hint: "[path, run, or description of the evaluation]"
disallowed-tools: Write Edit NotebookEdit
disable-model-invocation: true
---

# Eval Integrity

Audit an evaluation you did not design. The question is whether its result can be trusted, not whether the system is good. This skill reads and reports. It does not edit files: a request to fix something runs in a separate turn.

The first line of the report is exactly one verdict. Write it once and do not repeat it later.

- `**Verdict: PASS**`: every class was checked, provenance is shown, and no finding changes the conclusion.
- `**Verdict: FAIL**`: a finding with evidence shows the reported result is wrong or unsupported.
- `**Verdict: INCONCLUSIVE**`: the evidence available cannot settle the result.

## 1. Map the roles

Name who or what filled each role, and the source of that fact (file, commit, log line, or a statement from the user):

- **Designer**: wrote the system under test and its prompts.
- **Hypothesis author**: wrote the claim and the success threshold, and when.
- **Labeler**: produced the ground-truth labels, and how many annotators.
- **Scorer**: code or model that turns outputs into numbers.
- **Judge**: model or person that grades outputs, if any.
- **Splitter**: made the train, dev, and holdout sets.
- **Reporter**: wrote the summary of the result.

One actor holding two roles is a point to check, not a verdict by itself.

## 2. Establish an independent reference truth

Find what the result is measured against. The reference must come from a source the designer did not shape: fixed labels with recorded provenance, an external oracle, or a deterministic check. If the reference is generated, scored, or revised by the system under test or its designer, the comparison is not independent.

## 3. Check the eight classes

Check each class against the evidence. Record a finding only when you saw the mechanism in the artifacts, with file and line or run output.

## Eight classes

- **Contamination**: evaluation items appear in training, tuning, prompts, few-shot examples, or retrieval indexes.
- **Invalid controls**: the baseline is missing, untuned, run under different conditions, or run on other items.
- **Folk judging**: the result rests on reading a few outputs, on impressions, or on a rubric written after seeing outputs.
- **Scorer coupling**: the scorer uses the labels or their wording, so it rewards matching the label format rather than the task.
- **Judge coupling**: the judge shares model, prompt, or author with the system under test, or sees which arm produced an output.
- **Split and annotator dependence**: the split was chosen after results, items cluster by source or author, or annotators overlap with designers or disagree without adjudication.
- **Hypothesis preparation**: the metric, threshold, subset, or stopping rule was chosen after seeing results, or the run was repeated until it passed.
- **Observer effects**: the system can tell it is being evaluated, or the evaluator's expectations are visible in inputs or scoring.

Missing provenance for any input, label, or result is INCONCLUSIVE, even when no class shows a defect.

## 4. Report only what happened

Each finding has these parts, in this order:

- **Evidence**: file:line, run id, or the exact output.
- **Impact**: how much of the reported result depends on it.
- **Minimal fix**: the smallest change that removes the mechanism.
- **Missing evidence**: what would settle the question if it is still open.
- **Residual risk**: what remains after the fix.

Do not list classes that did not occur. If nothing occurred and provenance is complete, write PASS and state what you checked.

## Handoff

- Code defects found during the audit go to the `review` skill.
- Data questions, such as recomputing a metric from a file, go to `data-analysis`.
- Changes to the evaluation itself go to a separate run that is allowed to edit files.
