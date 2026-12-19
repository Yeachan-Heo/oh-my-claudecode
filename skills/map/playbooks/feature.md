# Feature

Native owner: [execute](../../execute/SKILL.md). Selection returns a recipe, not an execution claim. Existing native workflows retain scheduling, state, and permission ownership.

## Procedure

1. Trace the affected subsystem and define the observable behavior to add. Identify existing APIs and data structures before writing logic.
2. Use [architect](../../architect/SKILL.md) to choose the core types, signatures, and module shape. Use [plan](../../plan/SKILL.md) when planning is needed. A planning request alone never authorizes implementation.
3. Record four throughput items before fan-out. Keep a non-applicable item with its reason.
   - Blocking prerequisites and checks that must finish first.
   - Independent workstreams with disjoint writable locations.
   - Shared mutable state and how to split it before serializing unavoidable shared writes.
   - The smallest safe decomposition, including why a single owner is appropriate when it is.
4. Give an authorized native executor a brief with the goal, exact files, named data structure, contract, and success criteria. Prefer a state model to scattered booleans and a table to repeated branches. Keep one owner for coupled code. The owner may partition independent implementation work through [team](../../team/SKILL.md) only when that mode is explicitly authorized.
5. If several implementation shapes carry a real tradeoff, use [arena](../../arena/SKILL.md) for isolated alternatives before locking one in. Do not invoke unavailable providers or spend a paid evaluation budget without approval. A host that cannot delegate can implement the owned slice directly and disclose the unavailable separation. It cannot self-approve.
6. Check each unit before the next. Review source-derived changes against their actual source, update all affected consumers, and inspect the diff. Keep authoring separate from [review](../../review/SKILL.md) and [verify](../../verify/SKILL.md).
7. Prove the behavior on the actual CLI, UI, or API. Inconclusive or wrong-interface evidence is not a pass. Record exact commands, exit codes, and artifacts. Run regression checks as well.
8. If the design remains contested, route it to [interrogate](../../interrogate/SKILL.md) before shipping. Use that native review lane only within the operator's authorization and available reviewer capabilities. If unavailable or not authorized, disclose the unresolved design and the missing review instead of claiming the dispute is settled. This handoff does not grant arena opt-in, paid-provider use, new permissions, publication, or merge approval.
9. If publication is separately authorized, arrange small ordered changes and use [opening a PR](opening-a-pr.md). Do not commit, push, open a PR, or start monitoring merely because implementation finished.

## Availability and boundaries

Use available native roles and controls. The recipe adds no model slug, scheduler, mode-state file, host-plugin dependency, watcher, or permission grant. If a required live driver or independent verifier is unavailable, disclose the gap and stop short of a verified-complete claim.

Return what was built, the chosen shape and its reason, the four throughput decisions, verification evidence, and open decisions.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/feature.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
