---
name: one-three-one
description: Write a 1-3-1 decision brief when a decision has several viable approaches, with one problem, three options, one recommendation, a definition of done and an implementation plan. Manual only.
argument-hint: "<decision topic>"
disable-model-invocation: true
---

# One-Three-One

<!-- Structure adapted from hermes-agent optional-skills/communication/one-three-one-rule/SKILL.md (MIT). -->

Use this format to give a decision one problem, three options, and one pick. It is for proposals a user can act on or forward, not for everyday answers.

## When to Use

- The user asks for a "1-3-1" response, or for options or choices on a technical decision.
- The task has several viable approaches with real trade-offs (architecture, tooling, migration).

Do not use it for questions with one obvious answer, for debugging, or when the user has already chosen.

## Procedure

1. **Problem.** One sentence stating the decision or the outcome wanted. If you need "and", you describe two problems.
2. **Options.** Exactly three, labelled `Option A`, `Option B`, `Option C`, each with pros and cons. They must be different strategies, not variations of one.
3. **Recommendation.** One option, with the reason taken from the user's priorities.
4. **Definition of Done.** Concrete, checkable outcomes for the recommended option.
5. **Implementation Plan.** Numbered steps with the commands or actions needed.

If the user picks another option, rewrite the Recommendation, Definition of Done and Implementation Plan for it.

## Verification

Before sending, check that there is one Problem sentence, exactly three options A, B and C with pros and cons, one Recommendation with reasoning, and a Definition of Done and Implementation Plan that match the recommended option.

## Example

**Problem:** External API calls fail intermittently under load and need retry handling.

**Option A: Exponential backoff with jitter in a shared helper.** Pros: simple, one implementation. Cons: no circuit breaking.

**Option B: Retry library as a decorator per call.** Pros: per-endpoint settings. Cons: new dependency; decorators hide control flow.

**Option C: Queue-based async retry with a dead-letter store.** Pros: non-blocking, replayable. Cons: needs a queue backend; too much for low volume.

**Recommendation:** Option A. The volume does not justify a queue, and a shared helper needs no new dependency.

**Definition of Done:**
- One helper retries 429, 502, 503 and 504 up to 3 times with backoff and jitter.
- Every external call goes through it.

**Implementation Plan:**
1. Add the helper with configurable retries, base delay and status codes.
2. Wrap the existing API calls in it.
3. Test success, exhaustion, and success after a transient failure.
