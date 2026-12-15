---
name: how
description: "Explain how a subsystem works in one read-only, layered walkthrough. For \"how does X work\", onboarding on unfamiliar code, or before changing a subsystem you cannot yet explain."
aliases: []
metadata:
  credits:
    explorer-explainer: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# How

Explain how a subsystem works, layered so each layer stands alone. If the
scope is ambiguous, state the interpretation you are taking before
exploring; the user can redirect.

## Workflow

Use the existing role's read-only restrictions and the session's delegation
permissions. If delegation is unavailable or forbidden, report the delegation
gap instead of substituting a lead-written answer.

1. **Explain**: use one `general-purpose` read-only explainer, realized by
   dispatching one `oh-my-claudecode:architect` subagent in **explanation mode**
   from the existing registry. Here `general-purpose` describes the
   explanation brief, not a second registered role. Let it explore and explain in one pass.
   Give it the user's question, the layered guidance below, and this
   brief:

> You are writing an architectural explanation for a senior engineer
> unfamiliar with this area. Read the code and explore and explain in one
> pass so they can build a solid mental model and start working
> confidently. Read-only access: Do not edit files, delegate further, or
> run state-changing commands. Return the complete explanation in your
> final response, with `file:line` citations, uncertainty, and any coverage
> gaps, rather than a search map or design review.

2. Present the subagent's explanation. Light edits for clarity or
   conversation context are fine. Do not substantially rewrite it.
   Preserve its citations, uncertainty, and stated coverage gaps.

## Layered guidance

Adapt these layers to the question rather than enforcing a fixed report format:

- Start with **one paragraph**: what the subsystem does and for whom, no jargon.
- **Walkthrough**: the main path end to end, step by step, each step citing
  `file:line`. Diverge into how errors and retries are handled at the point
  they occur.
- Explain **edge cases and invariants**: what must stay true for the walkthrough to
  hold, and what happens when it does not.
- **Boundaries**: what this subsystem deliberately does not do.

## Rules

- Every behavioral claim cites code the explanation subagent read this session;
  an uncited claim is labeled a guess.
- The walkthrough explains the code as it is, not as it should be; design
  critique belongs to `why` and `review`.
- Size the depth to the ask: a routing question gets one paragraph plus the
  relevant slice, not the full walkthrough.
