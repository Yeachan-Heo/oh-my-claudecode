# Mode 4: invariants

Goal: find the implicit invariants the code relies on and check each one.

1. List every invariant as one sentence. Examples: "X is never called before Y", "the list stays sorted by key", "this cache key covers every input that changes the result".
2. For each sentence, pick one check: a test, an assertion, a search over callers, or a reproduction. Prefer the check that can fail.
3. Record each invariant in one row:

| Invariant | Status | Evidence |
| --- | --- | --- |
| The sentence from step 1 | Proved | The check that passed and covers the full input range |
| The sentence from step 1 | Falsified | The input and the output that broke it |
| The sentence from step 1 | Unverified | What is missing to run the check |

4. A counterexample is not consent to fix. Report it with the minimal input. A fix goes to a separate plan.
5. Do not mark an invariant `Proved` from a single passing example. Name the range the check covers.
