---
name: research
description: Investigate an open question and return grounded, sourced findings
---

# Research

Use this skill when the next step depends on something not yet known. Research
answers questions; it does not implement.

This is the canonical research lane. `deep-dive`, `sciomc`, and `autoresearch`
route here.

## Goal
Replace assumptions with evidence, and say plainly what remains uncertain.

## Workflow
1. State the question precisely enough to know when it is answered.
2. Search the repo and its docs first — local evidence outranks recollection.
3. For external SDKs, frameworks, or APIs, consult official documentation.
4. Sweep more than one way when the answer could hide: by file, by symbol, by caller, by history.
5. Synthesize into findings, each tied to where it came from.

## Scale
- **Narrow lookup** — answer it directly.
- **Multiple independent questions** — investigate in parallel.
- **Unknown-size discovery** — keep going until additional passes surface nothing new.

## Rules
- Cite the source: file and line, or the document consulted.
- Distinguish what was verified from what was inferred.
- Report contradicting evidence rather than picking the tidier story.
- For a claim that depends on freshness or version (project activity, vulnerabilities, compatibility, SDK or API behavior), state the version and the date the source was retrieved, label third-party summaries as supplemental, and flag stale, conflicting, or version-mismatched evidence.
- Do not implement as a side effect of researching.

When the `research_ledger` tool is available, record each claim of the report with `op: claim`, its evidence with `op: evidence`, and run `op: evaluate`. Choose one `researchSessionID` at the start of the research and pass the same value to every ledger call: each id keeps its own ledger file, so a claim written under one id cannot be evaluated under another. Every claim in the report needs a ledger entry and an `accepted` verdict; report a claim with any other verdict as unverified.

## Output
- The question
- Findings, each with its source
- Version and date context: the versions, retrieval dates, and release channel behind the external findings, or `unknown`
- What remains unknown or unverifiable
- Recommended next step, if one follows

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook investigation`: read `../map/playbooks/investigation.md` (native owner `research`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
