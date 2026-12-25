# dupcheck: search, scoring, verdicts

## Search

- `gh issue list --search "<query>" --state all --limit 50` for up to six queries: the first six title words as one query, the first three as another, each error code of the draft, and each frame's file name. Also one list without a search. Open pull requests: `gh pr list --state open --limit 50`, only when a candidate exists.
- Up to three `#N` references in the draft that the search missed are read with `gh issue view N --json`.

## Score per issue

- BM25 over the title (counted three times) and the body, divided by its upper bound, so it lies in [0, 1).
- Plus 0.5 times the frame overlap. Frames are the `--frames` lines, then the files of the draft body. A file is a path with a directory or the file of a frame line (`Upload.java:10`, `file:///srv/x.mjs:3:1`); issues are read the same way. Each frame weighs its inverse document frequency over the candidates, divided by its position.
- Plus 0.1 each for a component match, a shared version string, and a shared error code (an errno name or `ERR_*`).
- Plus 0.2 when the draft references the issue with `#N`.
- Title overlap, for the duplicate rule: words shared by both titles, weighted by inverse document frequency, divided by the weight of all words in either title.

## Verdict

- Uncalibrated: `duplicate_of` when the title overlap is at least 0.8 and a frame or an error code is shared. Otherwise `related` when the best score is at least 0.2. Otherwise `none`.
- Calibrated: the logistic probability of each issue. `duplicate_of` at 0.5 or more, `related` at 0.2 or more.
- `fix_in_flight` replaces `duplicate_of` when an open pull request closes the duplicate (`closes`, `fixes`, `resolves` with `#N`; confidence 1). A pull request that closes a related issue is listed with it. One that mentions `--path` is listed with confidence 0.5 and leaves the verdict as it is.

## Calibration

`omc tracker calibrate` reads up to 200 issues labelled `duplicate` and the first 200 issues. The original of a duplicate is the first `duplicate of #N` in its body, else in a comment, that is among those 200 issues. The negative is the highest-scored other issue that is not labelled `duplicate` and does not name the same original. It needs at least 10 pairs. L2 penalty 0.01, 2000 gradient steps. The model goes to `.omc/tracker/fit.json`; a model with other features is refused: run calibrate again.

## Exit codes

0 answered; 1 gh failed (the printed result is `unknown` with `epistemic: degraded`); 2 switch off or unreadable input; 3 gh not installed (`epistemic: unavailable`).
