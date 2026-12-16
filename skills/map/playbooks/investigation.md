# Investigation

Native owner: [research](../../research/SKILL.md). This recipe returns routing instructions, not an executed investigation. Selection grants no tool permission or external-action authority.

## Procedure

1. Keep the investigation read-only. Trace the subsystem named in the question and cite the actual files and symbols. For a motivation or regression-history question, use [why](../../why/SKILL.md).
2. Record `throughput checkpoint: n/a, read-only investigation`. Delegate independent reading only through the available native research lane, with the current permissions and exclusive output locations.
3. Explain the overview, key concepts, execution path, file locations, and gotchas. For a choice between designs, give a recommendation and a tradeoff table. Disagree with an unsupported premise and give the evidence.
4. Use [technical-writing](../../technical-writing/SKILL.md) with its unslop mode for the final answer. Label inference and uncertainty. Do not replace evidence with confidence.
5. Stop with the cited answer. Do not edit code, open a PR, start babysitting, or run an architecture exercise unless a separate implementation request requires it. Route that request to [bug fix](bug-fix.md) or [feature](feature.md).

## Availability and evidence

Use repository artifacts first. Check whether an external source and its host tools are available before requesting it. Missing access is a disclosed limit, not permission to install a provider, change credentials, or make a paid call. An unavailable source stays unverified.

Return the answer, source locations, the recommendation if requested, and unresolved facts. No PR or execution claim follows from selecting this recipe.

## Source

Adapted in OMC's own words from pstack 0.15.51, `skills/poteto-mode/playbooks/investigation.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. The source notice is in [Credits](../../../docs/CREDITS.md).
