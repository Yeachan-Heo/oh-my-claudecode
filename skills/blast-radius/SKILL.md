---
name: blast-radius
description: "Find what a change could break beyond the diff. Test safety facts, pinned dependencies, timing and format consumers with real code. Separate confirmed risks, checked-cleared cases, and unverified claims."
aliases: []
metadata:
  credits:
    impact-analysis: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Blast radius

Find breakage outside the diff and test the assumptions that make the change safe. A caller list alone does not establish safety.

## Workflow

1. State the one or two safety facts the change depends on. Read enough of the diff to name them, including changed behavior the diff does not spell out. Treat these facts as hypotheses until checked.
2. Name the changed contracts, including exports, data shapes, persisted formats, CLI flags, API responses, and timing assumptions. Map direct callers and re-exports with symbol search or an available structural search. When the `codegraph` tool is available, count the impact of a change with its `op: impact` instead; on a dirty tree, check `op: status` for pending sync before trusting it. A direct dependency is exposure, not proof of a bug.
3. Go beyond grep. When safety depends on a library, inspect the pinned dependency version's implementation and local patches, not only its declarations or latest docs. Trace lifecycle, unmount, teardown, and microtasks in the framework actually used. Follow wire formats and downstream consumers, including database readers, feature flags, and other languages that read the same bytes. Mark irrelevant paths as not applicable rather than inventing dependents.
4. Challenge each safety fact with a reachable bad case. Cite the real `file:line` or dependency implementation and walk the failure path. Identify the likelihood and cost of each risk. Keep confirmed risks separate from cases checked and cleared, and label remaining claims unverified or unproven.
5. Exercise the real code for the load-bearing facts and likely failures. Use an existing test or an isolated repro that imports the shipped implementation and fails loudly if the fact is false. Record the exact command, output, and exit status. Where appropriate, reproduce in an already authorized running app. Do not edit production code during this analysis. An isolated test or repro is evidence, not permission for a fix.

## Reply

- **Safety facts.** Give each fact's proof and where verification stopped. Distinguish a source citation, a failure path shown unreachable, executed real code, and a running-app reproduction.
- **What changed.** Explain the behavior and contracts, including non-obvious effects.
- **Confirmed risks.** Give the failure mechanism, citation, likelihood, cost, and cheapest check or mitigation.
- **Checked and cleared.** Name each concern examined, why it is clear, and the evidence.
- **Unverified.** Name unproven facts and unavailable checks. Give the smallest remaining check without presenting it as completed.

A search finding nothing is a bounded result, not global safety. A plausible writeup is not execution evidence. Keep any proposed fix in a separate, explicitly requested execution task.
