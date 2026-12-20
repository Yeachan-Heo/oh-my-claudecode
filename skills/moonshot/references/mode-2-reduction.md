# Mode 2: reduction

Goal: remove about half the code in one area without changing its behavior.

1. Write behavior tests first. Pin the current outputs for the inputs that callers rely on, and run them before the first cut. If the area has no tests, the first commit adds them.
2. Cut in this order, one commit per cut:
   1. Dead code: remove a symbol only after a search shows no caller, export, test, or config reference.
   2. Duplicates: merge copies that a single shared function can express.
   3. Consolidation: replace several functions that answer the same question with one function.
3. After each cut, run the behavior tests. A cut that changes an expected value is a behavior change: stop and plan it separately.
4. Report the real line difference with `git diff --stat` for the touched files: lines removed, lines added, and net change. Do not report an estimate as the result.

Keep formatting changes out of the cuts. A reduction that only moves code is not a reduction.
