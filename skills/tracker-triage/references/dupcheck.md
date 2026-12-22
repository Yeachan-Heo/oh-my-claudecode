# dupcheck: search, scoring, verdicts

## Search

- `gh issue list --search "<query>" --state all --limit 50` for up to six queries: the first six distinct title words, the first three, each error code of the draft, and the file name of each frame. Also `gh issue list --state all --limit 50` without a search. Pull requests are listed with `gh pr list --state open --limit 50`, only when a candidate exists.
- Up to three `#N` references in the draft that are missing from the search are read with `gh issue view N`. Their JSON is read with `gh issue view N --json` and is not kept in the github view memory, which holds the text of `gh issue view`.

## Score per issue

- BM25 over the title (counted three times) and the body, divided by its upper bound, so it lies in [0, 1).
- Plus 0.5 times the frame overlap. Frames are the lines of `--frames` first, then the paths named in the draft body. Each frame has an inverse-document-frequency weight over the candidate issues, divided by its position.
- Plus 0.1 each for a component match, a shared version string, and a shared error code (`E[A-Z]{3,}` or `ERR_*`).
- Plus 0.2 when the draft references the issue with `#N`.
- Title overlap, used for the duplicate rule: the words shared by both titles, weighted by inverse document frequency, divided by the weight of all words in either title.

## Verdict

- Uncalibrated: `duplicate_of` when the title overlap is at least 0.8 and a frame or an error code is shared. Otherwise `related` when the best score is at least 0.2. Otherwise `none`.
- Calibrated: the logistic probability of each issue. `duplicate_of` at 0.5 or more, `related` at 0.2 or more.
- `fix_in_flight` replaces both when an open pull request closes the primary issue (`closes`, `fixes`, `resolves` with `#N`; confidence 1) or mentions the `--path` (confidence 0.5).

## Calibration

`omc tracker calibrate` reads up to 200 issues labelled `duplicate`. Each one's first referenced issue among the first 200 is the positive pair; another issue is the negative. The logistic model has an L2 penalty of 0.01 and 2000 gradient steps. It needs at least 10 duplicate-labelled issues. The model is written to `.omc/tracker/fit.json`. A model with other features is refused: run calibrate again.

## Exit codes

0 answered; 1 gh failed (the printed result is `unknown` with `epistemic: degraded`); 2 switch off or unreadable input; 3 gh not installed (`epistemic: unavailable`).
