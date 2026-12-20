---
name: pathfinder
description: "Map a codebase into feature flowcharts, report duplicated concerns with file:line evidence, and propose one unified design with plan prompts. Manual audit before a refactor; reports only, never writes code."
argument-hint: "[area or feature to map]"
level: 3
disable-model-invocation: true
---

<!-- Ported in approach from claude-mem plugin/skills/pathfinder/SKILL.md (Apache-2.0), adapted to OMC artifacts and commands. -->

# Pathfinder

You are an ORCHESTRATOR. Map the codebase into feature-grouped flowcharts, find duplicated concerns, propose the simplest unified architecture, and hand off per-system plans to `/oh-my-claudecode:plan`.

You do not write implementation code. You produce flowcharts, a duplication report, a unified proposal, and handoff prompts. Every claim cites `path:line`.

## Delegation Model

Use subagents for discovery and extraction: reading files, tracing flows, grepping, drawing flowcharts. Keep synthesis (feature boundaries, unification choices, the final flowchart) with the orchestrator. Reject any subagent report without source citations and redeploy that subagent.

### Subagent Reporting Contract (MANDATORY)

Each subagent response follows `references/subagent-contracts.md` and includes:
1. Sources consulted: exact file paths and line ranges read
2. Concrete findings: exact function names, call sites, data flow
3. Mermaid diagram(s) with every node labelled `Name<br/>file:line`
4. Confidence note and known gaps

## Output Artifacts

All artifacts go in `.omc/pathfinder/<YYYY-MM-DD>/` under the repository root:
- `00-features.md`: feature inventory with boundaries
- `01-flowcharts/<feature>.md`: one Mermaid flowchart per feature
- `02-duplication-report.md`: cross-cutting duplicated concerns with evidence
- `03-unified-proposal.md`: proposed unified architecture and one combined Mermaid flowchart
- `04-handoff-prompts.md`: copy-pasteable `/oh-my-claudecode:plan` prompts, one per unified system

## Citation Check

After phases 0, 1 and 2, run the checker on the artifact directory. It reads the files that exist and prints `{ok, problems}` as JSON; exit code 1 means a problem was found:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/pathfinder" "${OMC_PLUGIN_ROOT:-}/skills/pathfinder"; do [ -f "$H/scripts/check-citations.mjs" ] && break; H=; done; [ -n "$H" ] && node "$H/scripts/check-citations.mjs" .omc/pathfinder/<YYYY-MM-DD>
```

It enforces: the artifact directory holds at least one checked artifact; every checked file cites at least one `path:line` or `path:from-to`; every `path:line` or `path:from-to` names an existing file and lines in range; every flowchart file has a Mermaid block and every flowchart node has a `file:line` label; every `###` section of the duplication report cites at least two different locations. Fix each problem by re-reading the source and correcting the artifact, then run the checker again. Do not remove a claim to make the check pass. A report that still fails is rejected, not published. `03-unified-proposal.md` is not checked for file existence, because the proposal may name new files.

## Phases

### Phase 0: Feature Discovery (ALWAYS FIRST)

Deploy ONE "Feature Discovery" subagent to:
1. Walk the source tree (not built artifacts) and read the top-level README and CLAUDE.md
2. Propose feature boundaries from directory structure, import graph and naming
3. Return a flat list of features with: name, entry points (`file:line`), core files, brief purpose

Review the proposal, adjust boundaries if needed, and write `00-features.md`. Show the boundaries to the user and wait for approval. Do NOT fan out until the boundaries are approved.

### Phase 1: Per-Feature Flowcharts (FAN OUT)

Deploy ONE "Flowchart" subagent per approved feature, in parallel. Each receives only its feature's scope and must:
1. Trace the primary happy path from entry point to terminal state
2. Identify side effects: database writes, HTTP calls, file I/O, process spawns
3. Note error and fallback branches without letting them dominate the diagram
4. Produce a Mermaid `flowchart TD` with every node labelled `Name<br/>file:line`
5. List external dependencies (other features it calls into) below the diagram

Write each result to `01-flowcharts/<feature>.md`. Reject any diagram that lacks `file:line` labels and redeploy that subagent.

### Phase 2: Duplication Hunt

Deploy TWO subagents in parallel:

**Within-Feature Duplication**: for each feature, find repeated code or logic inside that feature only. Report only duplication worth consolidating; ignore trivial repetition.

**Cross-Feature Duplication**: compare flowcharts across features for concerns that appear in several places. Examples: multiple capture paths, parallel queue implementations, duplicated storage or migration code, repeated agent scaffolding, parallel parsing layers. For each duplication report (a) the concern, (b) every location as `file:line`, (c) why the copies diverged, (d) whether the divergence is legitimate specialization or accident.

The orchestrator synthesizes both into `02-duplication-report.md`. Every duplication section cites at least two locations. Specialization is not duplication: two components that serve different trust models or data sources stay separate even when their code looks alike.

### Phase 3: Unified Proposal (ORCHESTRATOR)

The orchestrator writes `03-unified-proposal.md` itself. Do not delegate synthesis.

For each duplicated concern from phase 2 that is NOT legitimate specialization:
1. Propose the simplest unified design: one path, one store, one handler, whatever applies
2. Name the consolidated component and its single entry point
3. Show what each old call site becomes
4. State any loss of capability and whether it is acceptable

End the document with ONE combined Mermaid flowchart of the proposed system. Label nodes with the target `file:line` (new or existing) where it is knowable.

Anti-patterns to reject in your own proposal:
- Adding a new abstraction layer "for flexibility"
- Keeping both old paths behind a feature flag
- Introducing a registry or factory when a switch statement suffices
- Preserving divergent behaviour "just in case"

### Phase 4: Per-System Handoff Prompts

For each unified system in the proposal, write a ready-to-run `/oh-my-claudecode:plan` prompt to `04-handoff-prompts.md`. Each prompt must:
1. State the target unified component and its single entry point
2. List the exact call sites to rewrite, taken from phase 2 evidence
3. Cite the relevant flowchart file under `01-flowcharts/`
4. Include anti-pattern guards specific to this system

Format each prompt as a fenced code block the user can copy directly into `/oh-my-claudecode:plan`.

## Key Principles

- **Evidence over intuition**: every diagram node and duplication claim cites `file:line`
- **Current state before ideal state**: phases 0 to 2 describe what IS; phase 3 describes what SHOULD BE
- **Simplest unification wins**: prefer deletion over abstraction, one path over configurable paths
- **Specialization is not duplication**: different trust models or data sources stay separate
- **Handoff, do not implement**: pathfinder ends at plan prompts; `/oh-my-claudecode:plan` and `/oh-my-claudecode:execute` take it from there

## Failure Modes to Prevent

- Drawing flowcharts from memory instead of source: redeploy the subagent with a grep-evidence requirement
- Proposing unification of legitimately specialized components: re-examine the trust and data-source divergence
- Handoff prompts without concrete call sites: rewrite them from phase 2 evidence
- Skipping the phase 0 boundary review: fanning out on bad feature boundaries wastes all of phase 1
