# Handoff templates

Use exactly one template, the one for the verdict the script printed. Replace every `<bracket>` with concrete content from the audit. Quote the verdict sentence from `03-verdict.md` and the top three to five moves verbatim, each with its evidence anchor. Leave no bare reference to another file: the session that reads the prompt has no access to the audit.

Adapted from the handoff templates of claude-mem `plugin/skills/design-is/SKILL.md` (Apache-2.0), with `/oh-my-claudecode:plan` in place of `/make-plan`.

## NEW

````
/oh-my-claudecode:plan Design <product, screen or component> from scratch.

Primary user: <who>
Primary task: <one sentence>
Constraints: <brand, stack, deadline, accessibility floor>

Non-goals (do not design these now):
- <out-of-scope item 1>
- <out-of-scope item 2>
- <out-of-scope item 3>

Principles to optimise for, in order:
1. Useful (#2): <what useful looks like for this task>
2. Understandable (#4): <what clarity looks like here>
3. As little design as possible (#10): <what restraint looks like here>

Deliverables for the plan:
- Information architecture: one screen map or component tree
- Primary flow: a low-fidelity wireframe with labelled steps
- Token decisions: type scale, spacing scale, colour count cap
- States checklist: empty, loading, error, success, focus, disabled
- Honesty check on every user-facing string before shipping

Anti-patterns to guard against:
- Decoration without function
- Novel interactions without precedent
- Copy that overpromises
- Designing for anything the non-goals exclude
````

## REFINE

````
/oh-my-claudecode:plan Refine <product, screen or component> based on a Rams design audit (total <X>/30).

Verdict (quoted from 03-verdict.md):
> <the one-sentence verdict>

Keep (scored 3, do NOT touch in this pass):
- Principle #<N> (<name>), evidence <file:line or anchor>. Regression check: <what to re-test to confirm it still scores 3>.
- <repeat for every principle scored 3>

Fix in priority order:
1. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.
2. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.
3. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.
4. <optional fourth move>
5. <optional fifth move>

Out of scope for this pass: <explicit list of what not to touch>

Deliverables for the plan:
- Per fix: target files, exact change, verification step
- Token and spec changes consolidated in one place
- Regression checklist for every Keep item

Anti-patterns to guard against:
- New abstractions where a direct change suffices
- Restyling areas that already scored 3
- Structural redesign hiding inside a refinement: if the structure must change, the verdict should have been REDESIGN
- Fixes that change principles outside the priority list
````

## REDESIGN

````
/oh-my-claudecode:plan Redesign <product, screen or component>. The current design failed the Rams audit at <X>/30, with critical gaps in principles <comma-separated list of the 0 and 1 scores that drove the verdict>.

Verdict (quoted from 03-verdict.md):
> <the one-sentence verdict>

Why redesign and not refine: <one sentence: a load-bearing principle (#2, #4 or #6) scored 0, a zero blocked a passing total, or the total is below 20>

Preserve from the current design (must be non-empty; at minimum the brand tokens):
- <specific element 1, with file:line>
- <specific element 2, with file:line>
- If nothing structural survives, write: "Brand tokens only: colour palette and logo. Discard everything else."

Discard (must be non-empty; name the structural patterns behind the failures):
- <pattern 1>. Evidence: <file:line>. Caused the failure on principle #<N>.

Top moves from the audit, in priority order:
1. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.
2. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.
3. <Principle # and name>: <specific move>. Evidence: <file:line or anchor>.

Deliverables for the plan:
- New information architecture, not derived from the old one
- New primary flow: a low-fidelity wireframe, labelled, compared side by side with the current flow
- States checklist: empty, loading, error, success, focus, disabled
- Migration path for users on the old design
- Cutover criteria: when the old design is retired

Anti-patterns to guard against:
- Porting the old structure under new styling
- Keeping both designs behind a flag indefinitely
- Redesigning to follow a trend rather than the principles above
- Treating the preserve list as optional: it must be filled before this handoff is valid
````
