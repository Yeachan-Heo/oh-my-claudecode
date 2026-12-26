/**
 * Canonical workflow registry and compatibility policy — epic #3698, issue #3703.
 *
 * Single source of truth for:
 *   - Tier-0 public workflows (exactly: plan, execute, review, verify)
 *   - Tier-0 public roles (exactly: planner, executor, reviewer, verifier)
 *   - the keep/merge/alias-deprecate/delete decision for every public skill
 *     and command, with canonical target, risk class, owner, warning, and
 *     removal milestone
 *   - the release maintainer-only boundary (`release` -> maintainer-only
 *     `omc release`; this epic performs no tag/publish/release mutation)
 *   - the structured alias retirement evidence policy
 *
 * This module builds on the merged #3706 alias resolver (alias-resolver.ts):
 * it reuses its Tier-0 constants, warning/telemetry/retirement machinery, and
 * exposes `registryAliasLookup` through the resolver's documented adapter seam
 * (`AliasRegistryLookup`). It does not re-implement resolution, warning
 * dedupe, or telemetry.
 *
 * Planning contract: docs/design/ISSUE-3698-LIGHTWEIGHT-WORKFLOW-PLAN.md
 * Rollback boundary: set OMC_WORKFLOW_REGISTRY=0 (or the legacy
 * OMC_ALIAS_RESOLVER_ENABLED=0); legacy keyword/skill resolution paths are
 * untouched by this module.
 */

import {
  type Tier0Workflow,
  type AliasEntry,
  type AliasRegistryLookup,
} from './alias-resolver.js';
import { RETIREMENT_POLICY } from '../alias-retirement/policy.js';


export const REGISTRY_SCHEMA_VERSION = 1;
export const REGISTRY_VERSION = '0.1.0';

/** Owning group per plan §4.1: maintainers of src/hooks/bridge.ts, skills/, commands/. */
export const REGISTRY_OWNER = 'workflow-registry-maintainers';

// ---------------------------------------------------------------------------
// Tier-0 roles (owner decision 1)
// ---------------------------------------------------------------------------

export const TIER0_ROLES = ['planner', 'executor', 'reviewer', 'verifier'] as const;
export type Tier0Role = (typeof TIER0_ROLES)[number];

// ---------------------------------------------------------------------------
// Risk classes and gate policy (plan §5 / owner decision 6)
// ---------------------------------------------------------------------------

export const RISK_CLASSES = [
  'secrets-privacy',
  'destructive-mutation',
  'release-authority',
  'corruption-integrity',
  'security-boundary',
  'advisory',
] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];

/** Only these classes fail closed. Everything else is advisory and fails open. */
export const HARD_RISK_CLASSES: readonly RiskClass[] = [
  'secrets-privacy',
  'destructive-mutation',
  'release-authority',
  'corruption-integrity',
  'security-boundary',
];

export type FailMode = 'fail-closed' | 'fail-open';

export function isHardRisk(riskClass: RiskClass): boolean {
  return HARD_RISK_CLASSES.includes(riskClass);
}

export function failModeForRisk(riskClass: RiskClass): FailMode {
  return isHardRisk(riskClass) ? 'fail-closed' : 'fail-open';
}

// ---------------------------------------------------------------------------
// Structured retirement evidence policy (owner decision 4)
// Re-exported from the canonical source in src/alias-retirement/policy.ts.
// ---------------------------------------------------------------------------

export { RETIREMENT_POLICY };

export type RetirementPolicy = typeof RETIREMENT_POLICY;

/** Human-readable milestone string attached to every removable alias. */
export const REMOVAL_MILESTONE =
  '≥2 minor releases AND 90 days (whichever longer), ≥95% canonical-use share over 2 consecutive releases, zero known critical integrations';

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export type SurfaceKind = 'skill' | 'command';

export type Decision =
  | 'keep' // canonical public surface with a unique contract
  | 'merge' // behavior moves to canonical target; name stays a bounded alias
  | 'alias-deprecate' // compatibility wrapper only; no second implementation
  | 'delete'; // ceremony-only; actual removal still gated by RETIREMENT_POLICY evidence

export interface WorkflowEntry {
  readonly name: string;
  readonly kind: SurfaceKind;
  /** 0 for the four Tier-0 workflows only. */
  readonly tier?: 0;
  readonly decision: Decision;
  /**
   * Canonical resolution target for merge/alias-deprecate entries. Must
   * resolve (transitively) to a `keep` entry.
   */
  readonly canonicalTarget?: string;
  readonly riskClass: RiskClass;
  readonly owner: string;
  /** Maintainer-only authority; not a general public workflow (release boundary). */
  readonly maintainerOnly?: boolean;
  /** Internal/routable module; never a Tier-0 public workflow (specialists, lanes). */
  readonly internalOnly?: boolean;
  /** True when no installed file exists yet (defined target or legacy alias name). */
  readonly declaredOnly?: boolean;
  readonly removalMilestone?: string;
  readonly notes?: string;
}

function entry(e: WorkflowEntry): WorkflowEntry {
  if (e.decision !== 'keep' && !e.canonicalTarget && e.decision !== 'delete') {
    throw new Error(`registry entry ${e.kind}:${e.name} is ${e.decision} without canonicalTarget`);
  }
  return e;
}

const ALIAS_MILESTONE = REMOVAL_MILESTONE;

// ---------------------------------------------------------------------------
// Skills — all 81 installed surfaces + defined Tier-0 targets + legacy alias
// names. Classification per plan §4.2 with the owner's authoritative Tier-0
// decision (plan/execute/review/verify; specialists remain internal).
// ---------------------------------------------------------------------------

const SKILL_ENTRIES: readonly WorkflowEntry[] = [
  // Tier-0 canonical workflows — owner direction for #3708: deep-interview and
  // ralplan remain independent Tier-0 workflow semantics; other duplicated
  // injection/procedure collapses behind the dispatcher. So Tier-0 is six.
  entry({ name: 'plan', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Canonical planning workflow.' }),
  entry({ name: 'deep-interview', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Independent Tier-0 requirements interview — not a plan alias (owner direction #3708).' }),
  entry({ name: 'ralplan', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Independent Tier-0 consensus planning — not a plan alias (owner direction #3708).' }),
  entry({ name: 'execute', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Absorbs ultrawork, ultrapilot, swarm, pipeline; autopilot, ralph, and ultragoal remain directly invocable.' }),
  entry({ name: 'review', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Absorbs review routing incl. the merge-readiness advisory lane. Installs as omc-review (native-command collision).' }),
  entry({ name: 'verify', kind: 'skill', tier: 0, decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Absorbs ultraqa / verification routing.' }),

  // Internal lanes / optional modules (not Tier-0 public workflows)
  entry({ name: 'team', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, internalOnly: true, notes: 'Optional coordinated execution; an implementation detail of execute.' }),
  entry({ name: 'research', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, internalOnly: true, notes: 'Optional research lane absorbing deep-dive/sciomc/autoresearch.' }),

  // Retired in 5.0.0 under the major-version carve-out (policy.isMajorBoundaryRemoval).
  // The following names were removed outright rather than kept as aliases:
  //   ultrapilot, swarm, pipeline, setup, local-build-reminder.
  // Eleven more names were retired too, but ship as manual retired-name stubs
  // (entries below): ultrawork, ultraqa, merge-readiness, deep-dive, sciomc,
  // mcp-setup, omc-reference, omc-teams, learner, writer-memory, ccg. Each stub
  // SKILL.md only points to its successor and keeps no state; its entry is
  // `keep`, so it is not an alias. Their behavior lives in execute / verify /
  // review / research / omc-setup / wiki / remember / team.
  // Owner direction: `autopilot`, `autoresearch`,
  // `ultragoal`, and `ralph` survive as directly-invocable workflows, so they
  // are `keep`.
  entry({ name: 'ultrawork', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'ultraqa', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'merge-readiness', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'deep-dive', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'sciomc', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'ccg', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'omc-teams', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'mcp-setup', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'omc-reference', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'learner', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'writer-memory', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retired-name stub; points to the successor, no behavior.' }),
  entry({ name: 'autopilot', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retained as a directly-invocable end-to-end workflow alongside execute (owner direction, 5.0.0).' }),
  entry({ name: 'autoresearch', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retained as its own research lane entrypoint alongside research (owner direction, 5.0.0).' }),
  entry({ name: 'ultragoal', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retained as the durable multi-goal workflow with its own .omc/ultragoal artifacts (owner direction, 5.0.0).' }),
  entry({ name: 'ralph', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retained: src/hooks/ralph is a live subsystem, `ralph` is a wired KeywordType and slash skill, and it is autopilot\'s verification engine (owner direction, 5.0.0).' }),

  // Release maintainer boundary (owner decision 2): compatibility alias to
  // maintainer-only `omc release`; fail-closed. Explicitly exempt from the
  // 5.0.0 retirement sweep — never auto-removed without owner approval.
  entry({ name: 'release', kind: 'skill', decision: 'alias-deprecate', canonicalTarget: 'omc-release', riskClass: 'release-authority', owner: REGISTRY_OWNER, maintainerOnly: true, removalMilestone: 'compatibility alias during migration; never auto-removed without owner approval' }),
  entry({ name: 'omc-release', kind: 'skill', decision: 'keep', riskClass: 'release-authority', owner: REGISTRY_OWNER, maintainerOnly: true, declaredOnly: true, notes: 'Maintainer-only release authority target; not a Tier-0 workflow.' }),

  // Kept utilities / opt-in tools
  entry({ name: 'cancel', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'ask', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'aside', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'skill', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'skillify', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Authoring utility, not a runtime workflow.' }),
  entry({ name: 'omc-setup', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'omc-doctor', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'wiki', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'remember', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'accounts', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Provider account pool: list, pin, reset and next; add and remove are terminal-only.' }),
  entry({ name: 'configure-notifications', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'Opt-in integration handling secrets; hard boundary retained.' }),
  entry({ name: 'import-session', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'User-invoked import of a Codex or Claude transcript; secrets are masked before the document is written, and the document is read in ranges.' }),
  entry({ name: 'bot-webhook-ui', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'Manual page sending one confirmed action to a server-held webhook; the sender key never leaves server secrets.' }),
  entry({ name: 'project-session-manager', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Utility only; workflow-gate behavior removed per plan.' }),
  entry({ name: 'migrate-config', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'Imports MCP server config that may hold secrets; manual invocation only.' }),
  entry({ name: 'pr', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Advisory PR-body assembly from existing verify evidence; never recollects evidence or gates delivery.' }),
  entry({ name: 'refit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked retrospective; only lands findings approved by the user.' }),
  entry({ name: 'follow-through', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'User-invoked tracking of the owner\'s own promises in authorized private chats; reads messages through omc commitments and proposes entries, the owner accepts or rejects them.' }),
  entry({ name: 'compress-file', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only prompt compression; the checker script blocks losses and apply overwrites the file only after user approval, with a backup (rules adapted from oh-my-pi, MIT).' }),
  entry({ name: 'session-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked premise audit by a critic in a fresh context; writes only its own verdict files under the OMC state root.' }),
  entry({ name: 'session-flow', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked session reorientation; updates only its own session-flow Tasks.' }),
  entry({ name: 'semantic-grep-install', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked zvec-grep installer; installs and connects only after explicit consent, never a default gate.' }),
  entry({ name: 'handoff', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked handoff file for a fresh session; writes one file, loaded once after /clear when OMC_HANDOFF=1.' }),
  entry({ name: 'tune', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked offline tuners, off by default; a skill change keeps a backup and a preference correction waits for confirmation.' }),
  entry({ name: 'manager', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked manager: reads owner repositories for status and periodic reports, writes only its report state, routes corrections to the owning session; never merges.' }),
  entry({ name: 'map', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Router over shipped skills; routes and never executes.' }),
  entry({ name: 'merge-gate', kind: 'skill', decision: 'keep', riskClass: 'release-authority', owner: REGISTRY_OWNER, notes: 'Manual merge decision on the reviewed and verified head; merges only with OMC_PR_MERGE=1 and --execute, never on its own.' }),
  entry({ name: 'doc-sync', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual post-ship documentation sync: scanner JSON plus user-approved edits; never commits or edits a PR without approval (idea credit: claude-octopus).' }),
  entry({ name: 'docs-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual docs/ audit against code, skill frontmatter, hooks and the env inventory; edits docs/ only, never README.' }),
  entry({ name: 'tdd', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Test-first discipline at pre-agreed seams; opt-in, never a default gate.' }),
  entry({ name: 'test-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in test-lane pruning: rates each test R, F, C, or D in a ledger and confirms kept contracts by mutation; never a default gate.' }),
  entry({ name: 'ai-slop-cleaner', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in review tool; --comments and --agent-docs use local deterministic contract validation (pstack design re-expression), semantic audit unproven; never a default gate.' }),
  entry({ name: 'bash-stats', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual only (disable-model-invocation): shows the tool-result compression savings from omc compress stats.' }),
  entry({ name: 'agent-quality', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual only (disable-model-invocation): diagnoses a session that feels less capable; adapted from hermes-agent (MIT); never a default gate.' }),
  entry({ name: 'mem-search', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Forked context, not in the background: answers a question about past Claude Code sessions of the project through session_search (masked excerpts, current session left out). Read-only, never a default gate.' }),
  entry({ name: 'minimal-code-discipline', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in writing-time discipline; never a default gate.' }),
  entry({ name: 'principles', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in cross-cutting principle library (idea credit: pstack); travels with lane delegation briefs; never a default gate.' }),
  entry({ name: 'benchmark-checklist', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in measurement discipline before reporting or acting on any measured number (idea credit: pstack); never a default gate.' }),
  entry({ name: 'api-debug', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'Manual-only layered API diagnosis (connectivity, TLS, auth, request, response, semantics); tokens only from the environment; adapted from hermes-agent (MIT).' }),
  entry({ name: 'attach-debugger', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only debugger attach procedure for Node (inspector, CDP probe script) and Python (pdb, debugpy); loopback only (adapted from hermes-agent, MIT).' }),
  entry({ name: 'perf-diagnosis', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only local profiling diagnosis: plans a profiler run and reads back Speedscope or V8 CPU profiles (ported from loopx, Apache-2.0); never runs the target.' }),
  entry({ name: 'curate-skills', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only review of learned skills: proposes merges and patches, applies only after the user agrees, backs up and archives instead of deleting.' }),
  entry({ name: 'actions-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only audit of staged scripts and GitHub Actions workflows; checklist ported from gemini-cli (Apache-2.0); never a default gate.' }),
  entry({ name: 'repo-health', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only repository health report from a metrics series; report-only, ported from gemini-cli (Apache-2.0); never a default gate.' }),
  entry({ name: 'one-three-one', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only 1-3-1 decision brief: one problem, three options, one recommendation (idea credit: hermes-agent, MIT); never picks for the user.' }),
  entry({ name: 'hillclimb', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in single-metric climbing loop with a fixed baseline, one commit per verified win, and a decision trail (idea credit: pstack); never a default gate.' }),
  entry({ name: 'moonshot', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only four-mode plan for one large bounded change (speed, reduction, properties, invariants); idea credit: gjc-superkit; speed lens adapted from loopx (Apache-2.0); speed mode runs the target itself to measure and re-measure.' }),
  entry({ name: 'reflect', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in transcript mining for durable learnings routed to skill edits; proposes only, applies with user go (idea credit: pstack).' }),
  entry({ name: 'personal-mode', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in user-level behavior profile drafted from transcripts with cited evidence; layers under project skills, never holds secrets (idea credit: pstack).' }),
  entry({ name: 'stacked-delivery', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in linear stacked-PR delivery with patch-id verdicts and bottom-up landing; never merges (idea credit: pstack).' }),
  entry({ name: 'arena', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in multi-candidate bakeoff on Task fan-out or team worktree isolation (idea credit: pstack); never a default gate.' }),
  entry({ name: 'interrogate', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in adversarial multi-reviewer panel (idea credit: pstack); advisory verdict to review, never gates or merges on its own.' }),
  entry({ name: 'babysit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in PR watch-and-fix loop on the watch-pr verdict policy (idea credit: pstack); never merges, rebases, force-pushes, or self-approves.' }),
  entry({ name: 'verify-pr', kind: 'skill', decision: 'keep', riskClass: 'security-boundary', owner: REGISTRY_OWNER, notes: 'Container verification of one PR behind OMC_ENABLE_VERIFY_PR; publishes only on an explicit request; never approves, merges, or closes.' }),
  entry({ name: 'beads', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in task memory with the bd tracker for multi-session work; manual entrypoint, never a default gate (ported from beads, MIT).' }),
  entry({ name: 'models', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in setup wizard for team.roleRouting role-based model routing (idea credit: pstack setup-pstack); writes config only, never routes a live team.' }),
  entry({ name: 'create-formal-verification-skill', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in generator of project-local formal verification skills, TLA+/Lean/Kani by property shape (idea credit: pstack); one property per generated skill.' }),
  entry({ name: 'maintain-formal-verification-skill', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in drift re-sync for existing formal verification skills (idea credit: pstack); the rerun is the resync.' }),
  entry({ name: 'create-verification-skill', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in generator of the project-local verify skill, commands discovered by execution with a feature map (idea credit: pstack).' }),
  entry({ name: 'maintain-verification-skill', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in re-sync of the project verify skill when its commands drift (idea credit: pstack); the rerun is the resync.' }),
  entry({ name: 'statechart', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in TLA+ model checker with a Mermaid statechart and shortest bug paths per broken rule (idea credit: pstack); scratch-folder analysis, never edits the repo.' }),
  entry({ name: 'why', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in evidence-first investigation with human-rulings epistemics (idea credit: pstack); answers, never edits.' }),
  entry({ name: 'how', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in explorer/explainer subsystem walkthrough (idea credit: pstack); cites file:line.' }),
  entry({ name: 'correct', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in repeated-mistake elimination ladder, lint over type over runtime over script over text (idea credit: pstack).' }),
  entry({ name: 'blast-radius', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in impact analysis with executed proof per certain/likely dependent (idea credit: pstack); reports, never edits.' }),
  entry({ name: 'blocked-page-recovery', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual recovery ladder for a blocked page from archive copies, dated and cited as snapshots (port of hermes-agent, MIT); sends the page address to third-party archives.' }),
  entry({ name: 'brainstorm', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in thought-partner session with four questioning techniques and an exported file; asks one question at a time (idea credit: claude-octopus).' }),
  entry({ name: 'architect', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in two-shape design sketch before cross-boundary code (idea credit: pstack); records decision with rejected alternatives.' }),
  entry({ name: 'figure-it-out', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in bespoke playbook designer stored under .omc/playbooks/ and validated by check-omc-playbooks (idea credit: pstack).' }),
  entry({ name: 'show-me-your-work', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in TSV decision trail for auditable autonomous work (idea credit: pstack); append-only.' }),
  entry({ name: 'technical-writing', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in layered prose standard for shipping surfaces (idea credit: pstack); --unslop uses local deterministic contract validation, semantic audit unproven; composes with minimal-prose-discipline.' }),
  entry({ name: 'typescript-best-practices', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in TS syntax grounding for type-system discipline (idea credit: pstack).' }),
  entry({ name: 'stuck', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Explicit invocation only: read-only diagnosis of stuck Claude Code sessions; never signals a process.' }),
  entry({ name: 'teach', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in how+why composition with a landing check (idea credit: pstack).' }),
  entry({ name: 'bro', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in plain-language restatement keeping every fact (idea credit: pstack).' }),
  entry({ name: 'sharpen', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in task aiming: consumer, done-check, non-goals (idea credit: pstack).' }),
  entry({ name: 'discipline', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in discipline mode: plan, verify, review and root-cause gates, and a Stop gate on unverified edits (idea credit: claude-octopus).' }),
  entry({ name: 'refine', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in point-and-fix loop: snapshots the shipped rubric profile at the first scoring call and the script computes the verdict; never a default gate, never applies the fix.' }),
  entry({ name: 'reframe', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in expert vocabulary for what the user is building: disambiguate, 8-12 terms, neighboring fields, rewrite (idea credit: pstack).' }),
  entry({ name: 'knowledge-agent', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in answers from observation corpora (omc memory corpus); manual entry point.' }),
  entry({ name: 'in-your-own-words', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in goal playback before work starts (idea credit: pstack).' }),
  entry({ name: 'recall', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in artifact-first context recovery (idea credit: pstack); complements native session state.' }),
  entry({ name: 'ketchup', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in session catch-up summary (idea credit: pstack).' }),
  entry({ name: 'ketchup-video', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in session catch-up as a short subtitled slide video on ketchup content (idea credit: pstack); read-only outside its scratch render.' }),
  entry({ name: 'webchat', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in clipboard bridge to web chats (OMC_WEBCHAT=1); writes files only after an explicit paste and an Enter.' }),
  entry({ name: 'agent-mailbox', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in manual setup of the agent mailbox (himalaya, email channel source behind OMC_EMAIL=1, sender checks).' }),
  entry({ name: 'km', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual Knowledge Work context mode (dev, knowledge, auto) that runs omc km; writes only the mode file.' }),
  entry({ name: 'what-did-i-get-done', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in authored-commit summary grouped by theme (idea credit: pstack).' }),
  entry({ name: 'team-report', kind: 'skill', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER, notes: 'Manual-only team activity report: counts from gh and an optional Discord channel, summary written from counts; reads the notification bot token.' }),
  entry({ name: 'owner-goals', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual goal map and request ledger built from the prompts the owner typed; transcripts are read only on request (idea credit: claude-mem).' }),
  entry({ name: 'whats-new', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in consent for switches that wait for a decision; writes only the switch the user accepts.' }),
  entry({ name: 'project-journey', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual project history report, weekly chapters and local year review from commits and owner sessions; transcripts are read only on request (idea credit: claude-mem).' }),
  entry({ name: 'repo-recap', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in read-only repository recap over gh; explicit invocation only (rules ported from rtk, Apache-2.0).' }),
  entry({ name: 'fix-ci', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in CI failure triage: real/flaky/environmental before any fix (idea credit: pstack).' }),
  entry({ name: 'fix-merge-conflicts', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in both-intent-preserving conflict resolution (idea credit: pstack); no force-push to shared branches.' }),
  entry({ name: 'get-pr-comments', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in review-thread dedupe and fix/dismiss/ask triage (idea credit: pstack); reports, never edits.' }),
  entry({ name: 'pr-reviewers', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual reviewer ranking and request behind OMC_PR_REVIEWERS=1 (rules credit: loopx, Apache-2.0); a request is written only with --execute after the user agrees.' }),
  entry({ name: 'annotate', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in feedback from numbered notes on a file or the last reply; renders text, never edits unless asked.' }),
  entry({ name: 'api-design', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in API review lens (ported from cline, Apache-2.0); lists violations by section, never edits.' }),
  entry({ name: 'string-review', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in user-facing string review (ported from gemini-cli, Apache-2.0); suggests changes, never edits without approval.' }),
  entry({ name: 'debate', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in multi-model debate with read-only seats, verdict tally and panel-independence checks (idea credit: claude-octopus); reports, never applies a verdict.' }),
  entry({ name: 'extragoal', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in external review gate for a finished branch: exit codes decide, never merges.' }),
  entry({ name: 'council', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual multi-model council behind OMC_COUNCIL=1: seats run read-only, the chair synthesis is read from the run directory.' }),
  entry({ name: 'media-gen', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual only (disable-model-invocation): routes one speech, music or video request to the tts, generate_music or video_generate tool of Letta Cloud.' }),
  entry({ name: 'hook-author', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in hook authoring and debugging guide with a sample-event probe (idea credit: crush); never edits settings.' }),
  entry({ name: 'browser', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in controlled Chrome through Playwright MCP with named profiles and a dialog guard; registered only by an explicit enable command.' }),
  entry({ name: 'effort-estimate', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in SMALL/MEDIUM/LARGE effort estimate with OMC categories; read-only, never SMALL for intermittent or platform-bound bugs (rules credit: gemini-cli, Apache-2.0).' }),
  entry({ name: 'issue-create', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in issue drafting from the repository template; a public issue is created only after the user agrees (rules credit: gemini-cli, Apache-2.0).' }),
  entry({ name: 'contribute-fix', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual: routes a defect to its owning repository and prepares an upstream fix; nothing is pushed or opened until the user agrees (rules credit: loom and qwen-code, Apache-2.0).' }),
  entry({ name: 'ux-adversary', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual hostile-user QA in a browser; drafts tickets through issue-create only after the user agrees (rules credit: hermes-agent, MIT).' }),
  entry({ name: 'web-dogfood', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual exploratory web QA in a browser; writes a report under .omc/dogfood and creates no issues (rules credit: hermes-agent, MIT).' }),
  entry({ name: 'agent-doc-discipline', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in writing-time discipline for agent-facing documents; mandatory at drydock seed generation and launch C5 sediment; never a default gate.' }),
  entry({ name: 'agent-topology', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only audit of whether a multi-agent setup earns its coordination cost (idea credit: claude-octopus, MIT); advisory, never changes a topology.' }),
  entry({ name: 'minimal-prose-discipline', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in writing-time discipline for the prose an agent speaks to a human; suspends itself for security warnings, irreversible-action confirmations, and multi-step sequences; never a default gate.' }),
  entry({ name: 'prompt-craft', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in prompt-writing discipline and tool-prompt probe; the probe reads prompts and answers, never edits them.' }),
  entry({ name: 'sdd', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in spec-driven development workflow (lite by default, full via phases/); never a default gate.' }),
  entry({ name: 'screenpipe', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only search of local Screen/audio history via a Screenpipe service; sends retrieved text to the model provider (ported from claude-mem, Apache-2.0).' }),
  entry({ name: 'launch', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in governed delivery pipeline (spec -> tickets -> frontier); never a default gate.' }),
  entry({ name: 'integration-branch', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in integration branch rebuild from ordered source branches (OMC_INTEGRATION_BRANCH=1); local only, never pushes, never opens a PR.' }),
  entry({ name: 'learn-codebase', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only priming: reads every text source file in pages with a resumable progress file; never a default gate.' }),
  entry({ name: 'intent', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in internal requirements intake for non-engineer contributors; never a default gate, never implements.' }),
  entry({ name: 'ask-navigator', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in navigator: charts foggy efforts into decision-ticket maps; never a default gate, never builds.' }),
  entry({ name: 'loft', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in shape-before-steel discipline: throwaway artifacts answer design questions; never a default gate, never lands.' }),
  entry({ name: 'guard', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in session guard: careful mode asks before destructive Bash or Monitor commands, freeze refuses writes outside one directory; never a default gate.' }),
  entry({ name: 'healthcheck', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only read-only host audit; staged hardening waits for approval; never a default gate.' }),
  entry({ name: 'harbor', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in intake gate for external issues and PRs: verifies claims, drafts dispositions; never a default gate, never merges.' }),
  entry({ name: 'adversarial-qa', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in hostile end-to-end QA: eight-class scenario matrix, bounded repair cycles, report; never a default gate.' }),
  entry({ name: 'blue-green-deploy', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual two-colour deploy procedure: read-only preflight, operator-run swap and rollback; never runs a swap or rollback itself.' }),
  entry({ name: 'instructions-promote', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in (OMC_INSTRUCTIONS=1): proposes project-memory rules as a reviewed PR; never merges; manual invocation only.' }),
  entry({ name: 'drydock', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in harness scaffold (shipyard keel); never a default gate.' }),
  entry({ name: 'eval-integrity', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in manual audit of an evaluation: verdict PASS, FAIL, or INCONCLUSIVE with evidence; does not edit files (Write, Edit, NotebookEdit disallowed; Bash not restricted).' }),
  entry({ name: 'architecture-survey', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in periodic architecture survey; reports ranked deepening candidates with evidence, never refactors on its own.' }),
  entry({ name: 'release-watch', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual 24-hour watch of a published release; reports each surface with evidence, never publishes or repairs on its own.' }),
  entry({ name: 'plan-clusters', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in backlog clustering into plan masters; drafts locally and writes to the tracker only after per-cluster approval.' }),
  entry({ name: 'design-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in design audit against the ten Rams principles; the verdict comes from a script, the audit never edits the design.' }),
  entry({ name: 'pathfinder', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual codebase map: feature flowcharts, duplication report with citation check, unified proposal; writes artifacts only, never code.' }),
  entry({ name: 'code-wiki', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual repo reference wiki with Mermaid diagrams and a verifier script; writes to .omc/code-wiki/ unless asked, never edits the repo.' }),
  entry({ name: 'data-analysis', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in data analysis with DuckDB and Polars through Bash; computes before loading and reports query, input, rows, and time.' }),
  entry({ name: 'tech-debt-audit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in whole-repo debt audit; writes a cited report, never edits source.' }),
  entry({ name: 'find-simplifications', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Maintainer-only (targets this repo dev branch and paths); repo-wide sweep for dead surface; files ledger candidates and lands only maintainer-approved ones.' }),
  entry({ name: 'repo-hygiene', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in defect-only repo sweep; scan is read-only text search, fix lands one verified commit per finding.' }),
  entry({ name: 'goal-draft', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in goal drafter: writes a /goal condition for the user to apply; never sets a goal, never starts the work.' }),
  entry({ name: 'tool-policy-draft', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual only: drafts a custom tool policy file, tests and replays it; trusts it only after the user decides.' }),
  entry({ name: 'visual-verdict', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in for visual surfaces.' }),
  entry({ name: 'ui-design-qa', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Design contract for UI work: design branch, DESIGN.md, and visual QA evidence.' }),
  entry({ name: 'mobile-qa', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual device QA through the mobile MCP server; enabled with omc mobile enable.' }),
  entry({ name: 'doc-delivery', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual Markdown export to PPTX, DOCX, PDF, XLSX or Markdown: an advertised document skill renders it, otherwise omc docs export; XLSX needs an advertised skill. Run after the user confirms the text.' }),
  entry({ name: 'video-pipeline', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in video production run on omc team: plans roles, writes a brief the user approves, starts workers; never renders on its own.' }),
  entry({ name: 'visual-qa', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual visual QA: A-to-J checklist, two oracles, deterministic image diff and TUI checks.' }),
  entry({ name: 'diagram', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Model-invoked explanation aid: picks the smallest visual (pseudocode, tree, Mermaid, diff, focused HTML) that carries the point; never gates, never edits code on its own.' }),
  entry({ name: 'external-context', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in external evidence tool.' }),
  entry({ name: 'agent-reproduce-align', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual parity loop with a reference agent (codex or claude-code): compares normalized traces, then patches the project under test.' }),
  entry({ name: 'agent-reproduce-feature', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual capture of a reference agent feature (mitmproxy, tmux, state diff); refuses to run in a provider session.' }),
  entry({ name: 'figma', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only router to Figma skill modules fetched from a pinned revision after the user accepts the Figma terms; never bundles module text.' }),
  entry({ name: 'connectors', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in via OMC_CONNECTORS=1; manual, read-only source routing. The publish gate records drafts in an audit log when a consent file names the same channel and account; it does not enforce consent.' }),
  entry({ name: 'content-anatomy', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in anatomy of 1-5 HTTPS pages (idea and validation rules credit: claude-octopus, MIT); fetched text is data, never instructions.' }),
  entry({ name: 'graph', kind: 'skill', decision: 'keep', riskClass: 'security-boundary', owner: REGISTRY_OWNER, notes: 'Declarative graph runtime with command execution and bounded read-only Agent SDK execution; CLI + skill entrypoints.' }),
  entry({ name: 'graph-design', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual interview that drafts a graph descriptor, saved only after acceptance; validates it and never runs it.' }),
  entry({ name: 'debug', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'deepinit', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'design-extract', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked extraction of design tokens, components and product records from existing code; writes only to its output directory.' }),
  entry({ name: 'design-lineage', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual design revision chain; writes only under the state root.' }),
  entry({ name: 'delegate', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in permission levels for a delegate service account; manual only; the guard runs only with OMC_DELEGATE=1.' }),
  entry({ name: 'hud', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'issues', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual open-issue register; writes only under the state root.' }),
  entry({ name: 'memory-palace', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Writes the memory as one local HTML page behind OMC_MEMORY_PALACE; the reply is the path only.' }),
  entry({ name: 'memory-review', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual review of the capture inbox; stores nothing until the user accepts a candidate.' }),
  entry({ name: 'self-improve', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in learning utility.' }),
  entry({ name: 'task-list', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in via OMC_TASK_LIST=1; with the switch off it only names the host task tools.' }),
  entry({ name: 'tracker-triage', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual triage of an issue draft and a regression window through omc tracker, read-only with gh and git; the switch is OMC_TRACKER=1.' }),
  entry({ name: 'trace', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'refactor', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in manual refactor procedure: intent gate, code map, test assessment, verified steps; never a default gate, never edits before the intent gate passes.' }),
  entry({ name: 'standup', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in cross-branch standup: branches talk through one room file in the git common directory; the facilitator never merges.' }),
  entry({ name: 'computer-use', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Desktop control skill over the opt-in qwen-cua-driver MCP server (OMC_COMPUTER=1); the PreToolUse guard in scripts/computer-guard.mjs is a best-effort advisory check, not a boundary.' }),
  entry({ name: 'co-change', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'User-invoked companion-file check for a diff; reports missing files, never edits.' }),
  entry({ name: 'pr-program', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Opt-in PR program inventory across repositories with a stored baseline; read-only on GitHub, reports material changes, never merges (ported from loopx, Apache-2.0).' }),
  entry({ name: 'native-first', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Routes init, code review and security review to Claude Code native commands first; OMC only when the user wants other models or adversarial review.' }),
  entry({ name: 'mcp-call', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual MCP call skill: calls server tools through omc mcp from the shell; never registers a server; mcporter only for OAuth, a daemon or code generation.' }),
  entry({ name: 'streamdeck-cmux', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual Stream Deck operator skill for interactive cmux sessions; answers through omc deck only.' }),
  entry({ name: 'dream', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual only (disable-model-invocation): read-only dreaming pass over recent work that returns advisory proposals; off unless OMC_DREAM=1; never a default gate.' }),
  entry({ name: 'plan-attest', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Records a local hash of an approved plan; the hash is not a human approval.' }),
  entry({ name: 'test-failures', kind: 'skill', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Manual-only guide to the testreport tools (OMC_ENABLE_TOOLS=testreport); reads reports, never runs tests.' }),
];

// ---------------------------------------------------------------------------
// Commands — all 28 installed surfaces (plan §4.3)
// ---------------------------------------------------------------------------

const COMMAND_ENTRIES: readonly WorkflowEntry[] = [
  entry({ name: 'accounts', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'ask', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'compact', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'configure-notifications', kind: 'command', decision: 'keep', riskClass: 'secrets-privacy', owner: REGISTRY_OWNER }),
  entry({ name: 'debug', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'deepinit', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'external-context', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'hud', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'omc-doctor', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'omc-setup', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'project-session-manager', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'remember', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'self-improve', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'skill', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'skillify', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'trace', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'visual-verdict', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'wiki', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER }),
  entry({ name: 'verify', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Command form of the Tier-0 verify workflow.' }),
  entry({ name: 'autoresearch', kind: 'command', decision: 'keep', riskClass: 'advisory', owner: REGISTRY_OWNER, notes: 'Retained alongside the research lane (owner direction, 5.0.0).' }),
  // Retired in 5.0.0: ccg, deep-dive, learner, mcp-setup, omc-teams, sciomc,
  // writer-memory command files were removed with their skills.
  entry({ name: 'psm', kind: 'command', decision: 'alias-deprecate', canonicalTarget: 'project-session-manager', riskClass: 'advisory', owner: REGISTRY_OWNER, removalMilestone: 'short-name convenience alias; retained by owner direction' }),
  entry({ name: 'release', kind: 'command', decision: 'alias-deprecate', canonicalTarget: 'omc-release', riskClass: 'release-authority', owner: REGISTRY_OWNER, maintainerOnly: true, removalMilestone: 'compatibility alias during migration; never auto-removed without owner approval' }),
];

export const WORKFLOW_ENTRIES: readonly WorkflowEntry[] = [...SKILL_ENTRIES, ...COMMAND_ENTRIES];

// ---------------------------------------------------------------------------
// Roles — Tier-0 public roles + internal specialists (plan §4.2, §7)
// ---------------------------------------------------------------------------

export interface RoleEntry {
  readonly name: string;
  readonly tier?: 0;
  /** Internal specialists stay routable but never become Tier-0 public roles. */
  readonly internalOnly?: boolean;
  /** Tier-0 role this specialist maps to. */
  readonly tier0Role?: Tier0Role;
  readonly owner: string;
}

export const WORKFLOW_ROLES: readonly RoleEntry[] = [
  { name: 'planner', tier: 0, owner: REGISTRY_OWNER },
  { name: 'executor', tier: 0, owner: REGISTRY_OWNER },
  { name: 'reviewer', tier: 0, owner: REGISTRY_OWNER },
  { name: 'verifier', tier: 0, owner: REGISTRY_OWNER },
  // Internal specialists (current src/agents/definitions.ts keys minus Tier-0)
  { name: 'analyst', internalOnly: true, tier0Role: 'planner', owner: REGISTRY_OWNER },
  { name: 'architect', internalOnly: true, tier0Role: 'reviewer', owner: REGISTRY_OWNER },
  { name: 'critic', internalOnly: true, tier0Role: 'reviewer', owner: REGISTRY_OWNER },
  { name: 'code-reviewer', internalOnly: true, tier0Role: 'reviewer', owner: REGISTRY_OWNER },
  { name: 'security-reviewer', internalOnly: true, tier0Role: 'reviewer', owner: REGISTRY_OWNER },
  { name: 'test-engineer', internalOnly: true, tier0Role: 'verifier', owner: REGISTRY_OWNER },
  { name: 'qa-tester', internalOnly: true, tier0Role: 'verifier', owner: REGISTRY_OWNER },
  { name: 'debugger', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'explore', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'designer', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'writer', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'scientist', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'tracer', internalOnly: true, tier0Role: 'verifier', owner: REGISTRY_OWNER },
  { name: 'git-master', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'code-simplifier', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
  { name: 'document-specialist', internalOnly: true, tier0Role: 'executor', owner: REGISTRY_OWNER },
];

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------

const BY_KEY = new Map<string, WorkflowEntry>(
  WORKFLOW_ENTRIES.map((e) => [`${e.kind}:${e.name}`, e]),
);

export function getEntry(name: string, kind: SurfaceKind): WorkflowEntry | undefined {
  return BY_KEY.get(`${kind}:${name}`);
}

export function getRole(name: string): RoleEntry | undefined {
  return WORKFLOW_ROLES.find((r) => r.name === name);
}

/**
 * Resolve a name to its canonical `keep` entry, following merge/alias chains.
 * Chained targets may live on either surface kind (e.g. command -> skill lane).
 * Returns undefined for unknown names or broken chains.
 */
export function resolveCanonical(name: string, kind: SurfaceKind): WorkflowEntry | undefined {
  let current = getEntry(name, kind);
  const seen = new Set<string>([`${kind}:${name}`]);
  while (current && current.decision !== 'keep') {
    if (!current.canonicalTarget) return undefined;
    // Prefer same-kind target; a self-referential target (e.g. command
    // `verify` -> `verify`) falls through to the skill lane of the same name.
    const sameKind = getEntry(current.canonicalTarget, kind);
    const next =
      (sameKind !== current ? sameKind : undefined) ??
      getEntry(current.canonicalTarget, kind === 'skill' ? 'command' : 'skill');
    if (!next || seen.has(`${next.kind}:${next.name}`)) return undefined;
    seen.add(`${next.kind}:${next.name}`);
    current = next;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Registry feature flag (rollback: registry disabled while legacy resolver remains)
// ---------------------------------------------------------------------------

export function isRegistryEnabled(): boolean {
  const env = process.env.OMC_WORKFLOW_REGISTRY;
  if (env !== undefined) {
    const v = env.trim().toLowerCase();
    if (v === '0' || v === 'false' || v === 'off' || v === 'disabled') return false;
    if (v === '1' || v === 'true' || v === 'on' || v === 'enabled') return true;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Adapter into the merged #3706 resolver seam
// ---------------------------------------------------------------------------

/** Internal lanes and their Tier-0 workflow for adapter mapping. */
const LANE_TIER0: Record<string, Tier0Workflow> = {
  team: 'execute',
  research: 'plan',
};

function tier0For(entry0: WorkflowEntry, canonical: WorkflowEntry): Tier0Workflow | undefined {
  if (canonical.tier === 0) return canonical.name as Tier0Workflow;
  return LANE_TIER0[canonical.name];
}

/**
 * `AliasRegistryLookup` implementation backed by this registry, for use with
 * `resolveWorkflowAliasViaRegistry` from the merged #3706 resolver.
 *
 * Only workflow-surface aliases are served here (aliases whose ultimate
 * canonical target is a Tier-0 workflow, an internal lane mapping to one, or
 * maintainer-only omc-release). Utility-to-utility aliases return undefined so
 * the resolver falls back to its own merged table. Returns undefined for every
 * name when the registry is disabled (rollback).
 */
export const registryAliasLookup: AliasRegistryLookup = (normalized: string) => {
  if (!isRegistryEnabled()) return undefined;
  const e = getEntry(normalized, 'skill') ?? getEntry(normalized, 'command');
  if (!e || e.decision === 'keep' || e.decision === 'delete') return undefined;
  const canonical = resolveCanonical(e.name, e.kind);
  if (!canonical) return undefined;

  let target: AliasEntry['canonical'];
  let tier0: Tier0Workflow | undefined;
  if (canonical.maintainerOnly && canonical.name === 'omc-release') {
    target = 'omc-release';
    tier0 = undefined;
  } else {
    const t = tier0For(e, canonical);
    if (!t) return undefined; // utility-to-utility alias: resolver's own table handles it
    target = t;
    tier0 = t;
  }

  return {
    alias: e.name,
    canonical: target,
    tier0,
    owner: e.owner,
    description: e.notes ?? `${e.decision} -> ${canonical.name}`,
    removalMilestone: e.removalMilestone ?? ALIAS_MILESTONE,
    isWorkflowAlias: true,
  };
};

