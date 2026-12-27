# Deep Interview: Reference

Reference for SKILL.md. Apply the threshold values from Phase 0 of SKILL.md in this file.

## Frontier Rounds Mode (`--frontier`)

Opt-in mode, absorbed from mattpocock/skills grilling (`--frontier` flag or explicit user request). The design tree replaces weakest-dimension targeting for the round loop; everything else (threshold gating, scoring, state, spec phases) is unchanged.

- Map the interview as a **design tree**: every decision branches into the decisions that hang off it. The **frontier** is every decision whose prerequisites are already settled — the questions answerable *now* without guessing at answers not yet heard.
- **Ask the whole frontier in one round.** `AskUserQuestion` batches up to 4 numbered questions per call; each carries its recommended answer. If the frontier exceeds 4, queue the remainder for the next call in the same round. Then wait for the user's answers before the next round.
- A question whose answer depends on another question still open in this round belongs to a **later** round, not this one. Settled answers push the frontier outward — recompute it each round and ask again until the frontier is empty.
- **Facts are never frontier questions.** When a frontier question needs a fact from the environment, dispatch an `explore` subagent instead of asking the user. Don't block on it: a running exploration is an unsettled prerequisite — only questions downstream of it wait for the subagent to report; ask the rest of the frontier now.
- Entering this mode sets `frontier_mode: true` in the next `state_write`; a state without the field counts as `frontier_mode: false`, which allows one question per round.
- Ambiguity scoring still runs after each round (Step 2c), over all answers received. `weakest_dimension` is still computed and recorded but does not gate which questions are asked while the mode is active.
- The interview is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed.

## Phase 3: Challenge Agents

At specific round thresholds, shift the questioning perspective:

### Round 4+: Contrarian Mode
Inject into the question generation prompt:
> You are now in CONTRARIAN mode. Your next question should challenge the user's core assumption. Ask "What if the opposite were true?" or "What if this constraint doesn't actually exist?" The goal is to test whether the user's framing is correct or just habitual.

### Round 6+: Simplifier Mode
Inject into the question generation prompt:
> You are now in SIMPLIFIER mode. Your next question should probe whether complexity can be removed. Ask "What's the simplest version that would still be valuable?" or "Which of these constraints are actually necessary vs. assumed?" The goal is to find the minimal viable specification.

### Round 8+: Ontologist Mode (if ambiguity still > 0.3)
Inject into the question generation prompt:
> You are now in ONTOLOGIST mode. The ambiguity is still high after 8 rounds, suggesting we may be addressing symptoms rather than the core problem. The tracked entities so far are: {current_entities_summary from latest ontology snapshot}. Ask "What IS this, really?" or "Looking at these entities, which one is the CORE concept and which are just supporting?" The goal is to find the essence by examining the ontology.

Challenge modes are used ONCE each, then return to normal Socratic questioning. Track which modes have been used in state.

## Phase 5 Rationale

**Why 3 stages?** Each stage provides a different quality gate:
1. **Deep Interview** gates on *clarity* — does the user know what they want?
2. **omc-plan consensus** gates on *feasibility* — is the approach architecturally sound?
3. **Separate approval** gates on *consent* — does the user explicitly choose an execution path?

Skipping any stage is possible but reduces quality assurance:
- Skip Stage 1 → autopilot may build the wrong thing (vague requirements)
- Skip Stage 2 → autopilot may plan poorly (no Architect/Critic challenge)
- Skip Stage 3 → no execution (just a refined plan), by design

<Advanced>
## Configuration

Optional settings in `.claude/settings.json`:

```json
{
  "omc": {
    "deepInterview": {
      "ambiguityThreshold": <resolvedThreshold>,
      "maxRounds": 20,
      "softWarningRounds": 10,
      "minRoundsBeforeExit": 3,
      "enableChallengeAgents": true,
      "autoExecuteOnComplete": false,
      "defaultExecutionMode": null,
      "scoringModel": "opus"
    }
  }
}
```

## Resume

If interrupted, run `/deep-interview` again. The skill reads state from `.omc/state/deep-interview-state.json` and resumes from the last completed round.

## Integration with Autopilot

When autopilot receives a vague input (no file paths, function names, or concrete anchors), it can redirect to deep-interview:

```
User: "autopilot build me a thing"
Autopilot: "Your request is quite open-ended. Would you like to run a deep interview first to clarify requirements?"
  [Yes, interview first] [No, expand directly]
```

If the user chooses interview, autopilot invokes `/deep-interview`. When the interview completes and the user selects "Execute with autopilot", the spec becomes Phase 0 output and autopilot continues from Phase 1 (Planning).

## Approval-Gated Pipeline: deep-interview → omc-plan → pending approval

The recommended refinement path chains clarity and feasibility gates, then stops for explicit execution approval:

```
/deep-interview "vague idea"
  → Socratic Q&A until ambiguity ≤ <resolvedThresholdPercent>
  → Spec written to .omc/specs/deep-interview-{slug}.md
  → User explicitly selects "Refine with omc-plan consensus"
  → Skill("oh-my-claudecode:plan") with --consensus --direct (spec as input, skip interview)
    → Planner creates implementation plan from spec
    → Architect reviews for architectural soundness
    → Critic validates quality and testability
    → Loop until consensus (max 5 iterations)
    → Consensus plan written to .omc/plans/
  → Stop with the consensus plan marked pending approval
  → Only a separate explicit execution approval may invoke team/ralph/autopilot
```

**The omc-plan skill receives the spec with `--consensus --direct` flags** because the deep interview already did the requirements gathering. The `--direct` flag (supported by the omc-plan skill, which ralplan aliases) skips the interview phase and goes straight to Planner → Architect → Critic consensus. The consensus plan includes:
- RALPLAN-DR summary (Principles, Decision Drivers, Options)
- ADR (Decision, Drivers, Alternatives, Why chosen, Consequences)
- Testable acceptance criteria (inherited from deep-interview spec)
- Implementation steps with file references

**Execution is a separate approval-gated step.** The deep-interview and omc-plan skills must not auto-invoke autopilot, team, ralph, or any other execution skill merely because a spec or plan exists.

## Integration with Ralplan Gate

On the TypeScript hook bridge path, the ralplan pre-execution gate redirects vague execution prompts (ralph/autopilot/team) to planning; on plugin installs the hook gates vague ralph prompts only. Deep interview can serve as an alternative redirect target for prompts that are too vague even for ralplan:

```
Vague prompt → ralplan gate → deep-interview (if extremely vague) → omc-plan (with clear spec) → pending approval → explicitly approved execution
```

> **Note:** The full gate (`ralph`/`autopilot`/`team`) applies only on the TypeScript hook bridge path (`src/hooks/keyword-detector/index.ts`, `applyRalplanGate`). The plugin `UserPromptSubmit` hook (`scripts/keyword-detector.mjs`, `applyRalphRalplanGate`) gates vague `ralph` prompts only; vague `autopilot` prompts are not redirected on plugin installs.

## Brownfield vs Greenfield Weights

| Dimension | Greenfield | Brownfield |
|-----------|-----------|------------|
| Goal Clarity | 40% | 35% |
| Constraint Clarity | 30% | 25% |
| Success Criteria | 30% | 25% |
| Context Clarity | N/A | 15% |

Brownfield adds Context Clarity because modifying existing code safely requires understanding the system being changed.

## Challenge Agent Modes

| Mode | Activates | Purpose | Prompt Injection |
|------|-----------|---------|-----------------|
| Contrarian | Round 4+ | Challenge assumptions | "What if the opposite were true?" |
| Simplifier | Round 6+ | Remove complexity | "What's the simplest version?" |
| Ontologist | Round 8+ (if ambiguity > 0.3) | Find essence | "What IS this, really?" |

Each mode is used exactly once, then normal Socratic questioning resumes. Modes are tracked in state to prevent repetition.

## Ambiguity Score Interpretation

| Score Range | Meaning | Action |
|-------------|---------|--------|
| 0.0 - 0.1 | Crystal clear | Proceed immediately |
| At or below the resolved threshold | Clear enough | Proceed |
| Above the resolved threshold with minor gaps | Some gaps | Continue interviewing |
| Moderate ambiguity | Significant gaps | Focus on weakest dimensions |
| High ambiguity | Very unclear | May need reframing (Ontologist) |
| Extreme ambiguity | Almost nothing known | Early stages, keep going |
</Advanced>
