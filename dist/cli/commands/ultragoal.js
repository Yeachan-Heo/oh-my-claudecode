import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPublicBoundarySettings } from '../../../scripts/lib/public-boundary.mjs';
import { applyHumanReward, applyRefusal, parseRewardArgs, previewHumanReward, readHumanRewards, RewardError, } from '../../features/decision-write/reward.js';
import { replanHintsBlock } from '../../features/replan-hints/config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { quotaHorizonEnabled } from '../../../scripts/lib/quota-horizon.mjs';
import { usageSummaryOf } from '../../features/usage-ledger/index.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { ClaudeGoalSnapshotError, formatClaudeGoalReconciliation, readClaudeGoalSnapshotInput, reconcileClaudeGoalSnapshot, } from '../../goal-workflows/claude-goal-snapshot.js';
import { addUltragoalGoal, buildClaudeGoalInstruction, checkpointUltragoal, classifyBlocker, lastBlockerClassification, createUltragoalPlan, isUltragoalDone, listUltragoalPlanIds, planPathFromCwd, readUltragoalPlan, recordFinalReviewBlockers, resolveActivePlanId, recordSessionPlanId, recordUserBlocker, startNextUltragoal, steerUltragoal, summarizeUltragoalPlan, ULTRAGOAL_DONE_LINE, UltragoalError, } from '../../ultragoal/artifacts.js';
import { inspectUltragoal } from '../../ultragoal/inspect.js';
import { buildValidationPlan } from '../../ultragoal/validation-policy.js';
export const ULTRAGOAL_HELP = `omc ultragoal - Durable repo-native multi-goal workflow with Claude Code /goal handoff

Plugin-only installs where omc is not on PATH can use oh-my-claudecode.js or node <plugin-root>/bin/oh-my-claudecode.js instead.

Usage:
  omc ultragoal create-goals [--brief <text> | --brief-file <path> | --from-stdin] [--goal <title::objective>] [--claude-goal-mode <aggregate|per-story>] [--force] [--plan-id <id> | --auto-plan-id] [--json]
  omc ultragoal complete-goals [<goal-id>] [--retry-failed] [--plan-id <id>] [--json]
  omc ultragoal add-goal --title <title> --objective <text> [--evidence <text>] [--plan-id <id>] [--json]
  omc ultragoal record-review-blockers --goal-id <id> --title <title> --objective <text> --evidence <review-findings> --claude-goal-json <active-json-or-path> [--plan-id <id>] [--json]
  omc ultragoal record-user-blocker --goal-id <id> --evidence <text> [--plan-id <id>] [--json]
  omc ultragoal classify-blocker --classification <resolvable|human_blocked> --evidence <text> [--plan-id <id>] [--json]
  omc ultragoal steer --kind <add_subgoal|split_subgoal|reorder_pending|revise_pending_wording|mark_blocked_superseded|unblock_goal|annotate_ledger> --evidence <text> --rationale <text>
                      [--goal-id <id>] [--title <title> --objective <text>] [--child <title::objective>]... [--order <id,id,...>] [--plan-id <id>] [--json]
  omc ultragoal checkpoint --goal-id <id> --status <complete|failed|blocked> [--evidence <text>] [--claude-goal-json <json-or-path>] [--quality-gate-json <json-or-path>] [--strict] [--plan-id <id>] [--json]
  omc ultragoal validation-plan [--base <ref>] [--risk <low|medium|high>] [--json]
  omc ultragoal status [--claude-goal-json <json-or-path>] [--plan-id <id>] [--json]
  omc ultragoal inspect [--plan-id <id>] [--json]   (needs OMC_ULTRAGOAL_INSPECT=1)
  omc ultragoal list-plans [--json]
  omc ultragoal reward preview --goal-id <id> --target <goal_started ts> --reward <n> --reason <text> [--decision <text>] [--follow-up <text>] [--plan-id <id>] [--json]
  omc ultragoal reward apply --preview-id <id> <the same options as preview> [--plan-id <id>] [--json]   (terminal only; exit 2 under an agent)

Aliases:
  create -> create-goals, complete|next|start-next -> complete-goals

Artifacts (single-plan, default for monorepo / single session):
  .omc/ultragoal/brief.md
  .omc/ultragoal/goals.json
  .omc/ultragoal/ledger.jsonl

Artifacts (multi-plan, enabled by --plan-id or --auto-plan-id):
  .omc/ultragoal/plans/{planId}/brief.md
  .omc/ultragoal/plans/{planId}/goals.json
  .omc/ultragoal/plans/{planId}/ledger.jsonl

Multi-plan resolution:
  When --plan-id is omitted, ultragoal selects the legacy plan if present,
  otherwise the single multi-plan if there's exactly one. If multiple plans
  exist, --plan-id becomes required. Use multi-plan mode for parallel
  ultragoal runs in a shared .omc/ (multi-repo workspaces; see .omc-workspace).

Claude /goal integration:
  This command cannot directly invoke the Claude Code /goal slash command from a shell;
  /goal is a model-facing in-session directive that registers a session-scoped Stop hook
  until its condition holds (auto-clears on success). complete-goals writes durable state
  and prints a model-facing handoff that tells the active Claude agent when to invoke
  /goal <condition>, when to clear it, and what snapshot JSON to share back.
  New plans default to aggregate mode: one Claude /goal covers the whole ultragoal run
  while OMC checkpoints G001/G002 stories in the durable ledger.
  Final completion is mandatory-gated: run ai-slop-cleaner, rerun verification,
  run the code-reviewer and architect agents, and pass --quality-gate-json with APPROVE + CLEAR evidence.
  Non-clean final review must use record-review-blockers before clearing the /goal.

Environment:
  OMC_ULTRAGOAL_MAX_CANDIDATES=<n>  create-goals without --goal refuses a brief whose loose
    list yields more than <n> goals (unset or 0: no limit). Explicit --goal values are not limited.
  OMC_ULTRAGOAL_INSPECT=1           enables inspect: a read-only check of goals.json against ledger.jsonl (exit 1 on findings).
  OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS=<n>  record-review-blockers refuses once <n> goals of the plan are review_blocked
    (unset, empty or 0: no limit; a value that is not digits only, negatives included, is invalid: no limit with a warning).
    Past the limit the refused findings stay in the ledger; hand the remaining blockers to the user, who ends the goal
    with checkpoint --status failed. With OMC_JEV_STOP_PROGRESS=1 the Stop hook releases the turn on that refusal.
  OMC_ULTRAGOAL_MAX_STEER_GOALS=<n>  steer refuses a proposal that would take the goals created by steering past <n>
    (unset, empty or 0: no limit; a value that is not digits only, negatives included, is invalid: no limit with a warning).
    Past the limit, hand the decision to the user. A goal that steering blocked is made schedulable again only by
    steer --kind unblock_goal --goal-id <id> on the user's decision.
  OMC_ULTRAGOAL_STRICT_GATE=1       the final checkpoint (and complete-goals handoff) requires code-reviewer
    APPROVE and architect CLEAR records bound to the committed tree; same as checkpoint --strict.
  OMC_ULTRAGOAL_STRICT_REVIEWERS=<list>  roles the strict gate requires, comma-separated from code-reviewer,
    architect and critic (default: code-reviewer,architect; critic needs VERDICT: APPROVE).
  OMC_ULTRAGOAL_BOUNDARY_REVIEW=1   every complete checkpoint, not only the final one, requires the same reviewer
    records bound to the committed tree; the names of the missing roles are printed.
  OMC_ULTRAGOAL_GOAL_MAX_TURNS=<n>  positive <n> adds "or stop after <n> turns" to the aggregate /goal
    condition of new plans (unset or 0: no turn clause).
  OMC_ULTRAGOAL_REFUSE_APPEND_AFTER_AGGREGATE=1  refuse to add a goal, or a blocker story, to a plan already complete
    through aggregate reconciliation (unset: the goal is appended, as before).
`;
function hasFlag(args, flag) {
    return args.includes(flag);
}
function readValue(args, flag) {
    const index = args.indexOf(flag);
    if (index >= 0)
        return args[index + 1];
    const prefix = `${flag}=`;
    return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}
function readRepeated(args, flag) {
    const values = [];
    const prefix = `${flag}=`;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === flag && args[index + 1]) {
            values.push(args[index + 1]);
            index += 1;
        }
        else if (arg.startsWith(prefix)) {
            values.push(arg.slice(prefix.length));
        }
    }
    return values;
}
/** The public-boundary settings of the configuration: the organization markers and the allowed private documentation URLs. */
function publicTextSettings() {
    const settings = readPublicBoundarySettings(join(getClaudeConfigDir(), '.omc-config.json'));
    return { orgMarkers: settings.orgMarkers, allowedUrls: settings.allowPrivateDocUrls };
}
function parseGoalArg(raw) {
    const [title, ...rest] = raw.split('::');
    if (rest.length === 0)
        return { objective: raw.trim() };
    return { title: title.trim(), objective: rest.join('::').trim() };
}
async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf-8');
}
function positionalText(args) {
    const valueTaking = new Set(['--brief', '--brief-file', '--goal', '--goal-id', '--status', '--evidence', '--rationale', '--kind', '--child', '--order', '--classification', '--claude-goal-json', '--claude-goal-mode', '--title', '--objective', '--quality-gate-json', '--plan-id', '--basis']);
    const words = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (valueTaking.has(arg)) {
            i += 1;
            continue;
        }
        if ([...valueTaking].some((flag) => arg.startsWith(`${flag}=`)))
            continue;
        if (arg.startsWith('--'))
            continue;
        words.push(arg);
    }
    return words.join(' ').trim();
}
function printJson(value) {
    console.log(JSON.stringify(value, null, 2));
}
function normalizeClaudeGoalMode(raw) {
    if (!raw)
        return undefined;
    if (raw === 'aggregate')
        return 'aggregate';
    if (raw === 'per-story' || raw === 'per_story')
        return 'per_story';
    throw new UltragoalError('Invalid --claude-goal-mode; expected aggregate or per-story.');
}
function formatUsageLine(label, totals) {
    const cost = totals.costUsd === null ? 'cost n/a' : `cost $${totals.costUsd.toFixed(4)}${totals.costPartial ? ' (partial)' : ''}`;
    return `${label}: input ${totals.input}, output ${totals.output}, cache creation ${totals.cacheCreation}, cache read ${totals.cacheRead}, ${cost}, ${totals.durationMs} ms`;
}
function printUsage(usage) {
    for (const [goalId, totals] of Object.entries(usage.goals))
        console.log(formatUsageLine(`usage ${goalId}`, totals));
    console.log(formatUsageLine('usage total', usage.total));
}
function printStatus(plan) {
    const summary = summarizeUltragoalPlan(plan);
    if (summary.aggregateComplete) {
        console.log('ultragoal aggregate product: complete');
        console.log(`microgoal ledger bookkeeping (progress-only): ${summary.complete}/${summary.total} complete, ${summary.pending} pending, ${summary.inProgress} in progress, ${summary.failed} failed, ${summary.reviewBlocked} review-blocked`);
    }
    else {
        console.log(`ultragoal: ${summary.complete}/${summary.total} complete, ${summary.pending} pending, ${summary.inProgress} in progress, ${summary.failed} failed, ${summary.reviewBlocked} review-blocked`);
    }
    for (const goal of plan.goals) {
        const marker = goal.id === plan.activeGoalId ? '*' : '-';
        console.log(`${marker} ${goal.id} [${goal.status}] ${goal.title}`);
    }
    if (isUltragoalDone(plan))
        console.log(ULTRAGOAL_DONE_LINE);
}
async function parseClaudeGoalJson(raw) {
    if (!raw)
        return undefined;
    return readClaudeGoalSnapshotInput(raw, process.cwd());
}
async function readJsonInput(raw) {
    if (!raw)
        return undefined;
    try {
        const trimmed = raw.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('['))
            return JSON.parse(trimmed);
        return JSON.parse(await readFile(trimmed, 'utf-8'));
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new UltragoalError(`Invalid --quality-gate-json: ${message}`);
    }
}
export async function ultragoalCommand(args) {
    const command = args[0] ?? 'help';
    const rest = args.slice(1);
    const json = hasFlag(rest, '--json');
    const cwd = process.cwd();
    try {
        if (command === 'help' || command === '--help' || command === '-h') {
            console.log(ULTRAGOAL_HELP);
            return;
        }
        if (command === 'create' || command === 'create-goals') {
            const briefFile = readValue(rest, '--brief-file');
            const brief = readValue(rest, '--brief')
                ?? (briefFile ? await readFile(briefFile, 'utf-8') : undefined)
                ?? (hasFlag(rest, '--from-stdin') ? await readStdin() : undefined)
                ?? positionalText(rest);
            if (!brief.trim())
                throw new UltragoalError('Missing brief text. Pass --brief, --brief-file, --from-stdin, or positional text.');
            const goals = readRepeated(rest, '--goal').map(parseGoalArg);
            const plan = await createUltragoalPlan(cwd, {
                brief,
                goals,
                claudeGoalMode: normalizeClaudeGoalMode(readValue(rest, '--claude-goal-mode')),
                force: hasFlag(rest, '--force'),
                planId: readValue(rest, '--plan-id'),
                autoPlanId: hasFlag(rest, '--auto-plan-id'),
            });
            recordSessionPlanId(cwd, plan.planId);
            if (json)
                printJson({ ok: true, plan, planId: plan.planId, summary: summarizeUltragoalPlan(plan) });
            else {
                console.log(`ultragoal plan created: ${plan.goals.length} goal(s)`);
                if (plan.planId)
                    console.log(`plan id: ${plan.planId}`);
                console.log(`brief: ${planPathFromCwd(cwd, plan.planId, 'brief')}`);
                console.log(`goals: ${planPathFromCwd(cwd, plan.planId, 'goals')}`);
                console.log(`ledger: ${planPathFromCwd(cwd, plan.planId, 'ledger')}`);
                if (plan.planId) {
                    console.log('');
                    console.log(`Subsequent commands MUST pass --plan-id ${plan.planId} (or run in a workspace where this is the only plan).`);
                }
            }
            return;
        }
        if (command === 'list-plans') {
            const ids = await listUltragoalPlanIds(cwd);
            if (json)
                printJson({ ok: true, plans: ids });
            else if (ids.length === 0)
                console.log('ultragoal: no multi-plans (use --plan-id or --auto-plan-id with create-goals to create one).');
            else
                for (const id of ids)
                    console.log(id);
            return;
        }
        if (command === 'status') {
            // Read-only: the session's plan_id is not changed by a status call.
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const plan = await readUltragoalPlan(cwd, planId);
            const snapshot = await readClaudeGoalSnapshotInput(readValue(rest, '--claude-goal-json'), cwd);
            const activeGoal = plan.goals.find((goal) => goal.id === plan.activeGoalId || goal.status === 'in_progress');
            const expectedObjective = plan.claudeGoalMode === 'aggregate'
                ? plan.claudeObjective
                : activeGoal?.objective;
            const reconciliation = activeGoal
                ? reconcileClaudeGoalSnapshot(snapshot, {
                    expectedObjective: expectedObjective ?? activeGoal.objective,
                    allowedStatuses: plan.claudeGoalMode === 'aggregate' ? ['active'] : ['active', 'complete'],
                    requireSnapshot: false,
                })
                : null;
            const blockerClassification = await lastBlockerClassification(cwd, planId);
            const usage = await usageSummaryOf(getOmcRoot(cwd), { pricingFile: process.env.OMC_PRICING_FILE || undefined });
            if (json)
                printJson({ plan, summary: summarizeUltragoalPlan(plan), reconciliation, blockerClassification, usage_summary: usage });
            else {
                printStatus(plan);
                for (const reward of await readHumanRewards(cwd, planId)) {
                    console.log(`human reward ${reward.goal_id}: ${reward.reward} (${reward.reason_summary})`);
                }
                if (blockerClassification) {
                    const state = blockerClassification.valid ? 'current' : 'stale: a later event changed the goal';
                    console.log(`blocker classification: ${blockerClassification.classification} for ${blockerClassification.goalId} (${state}): ${blockerClassification.evidence}`);
                }
                printUsage(usage);
                if (reconciliation && !reconciliation.ok)
                    console.log(`claude goal warning: ${formatClaudeGoalReconciliation(reconciliation)}`);
                else if (reconciliation?.warnings.length)
                    console.log(`claude goal warning: ${formatClaudeGoalReconciliation(reconciliation)}`);
            }
            return;
        }
        if (command === 'reward') {
            const parsed = parseRewardArgs(rest);
            if (parsed.action === 'apply') {
                const refusal = applyRefusal(process.env, process.stdin.isTTY === true);
                if (refusal) {
                    console.error(`[ultragoal] reward apply refused: ${refusal}`);
                    process.exitCode = 2;
                    return;
                }
            }
            const planId = await resolveActivePlanId(cwd, parsed.planId);
            const options = { planId, settings: publicTextSettings() };
            if (parsed.action === 'preview') {
                const preview = await previewHumanReward(cwd, parsed.input, options);
                if (json)
                    printJson({ ok: true, preview });
                else {
                    console.log(`ultragoal reward preview: ${preview.goal_id} ${preview.reward} (preview_id ${preview.preview_id})`);
                    console.log('Nothing is written yet. Run reward apply with the same options and --preview-id.');
                }
                return;
            }
            if (!parsed.previewId)
                throw new RewardError('invalid_input', 'Missing --preview-id; run reward preview first.');
            const record = await applyHumanReward(cwd, parsed.input, parsed.previewId, options);
            if (json)
                printJson({ ok: true, record });
            else
                console.log(`ultragoal reward recorded: ${record.goal_id} ${record.reward} (decisions.jsonl)`);
            return;
        }
        if (command === 'inspect' && process.env.OMC_ULTRAGOAL_INSPECT === '1') {
            const report = await inspectUltragoal(cwd, readValue(rest, '--plan-id'));
            if (json)
                printJson(report);
            else {
                console.log(report.findings.length === 0 ? 'ultragoal inspect: none' : `ultragoal inspect: ${report.findings.length} finding(s)`);
                for (const finding of report.findings) {
                    console.log(`${finding.code} ${finding.goalId ?? '-'}: expected ${finding.expected}, actual ${finding.actual}`);
                }
                console.log(`recovery: ${report.recovery_decision}`);
            }
            process.exitCode = report.findings.length === 0 ? 0 : 1;
            return;
        }
        if (command === 'add-goal') {
            const title = readValue(rest, '--title');
            const objective = readValue(rest, '--objective');
            if (!title?.trim())
                throw new UltragoalError('Missing --title.');
            if (!objective?.trim())
                throw new UltragoalError('Missing --objective.');
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const result = await addUltragoalGoal(cwd, { title, objective, evidence: readValue(rest, '--evidence'), planId });
            recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: true, plan: result.plan, addedGoal: result.goal, summary: summarizeUltragoalPlan(result.plan) });
            else {
                console.log(`ultragoal added goal: ${result.goal.id}`);
                printStatus(result.plan);
            }
            return;
        }
        if (command === 'record-review-blockers') {
            const goalId = readValue(rest, '--goal-id');
            const title = readValue(rest, '--title');
            const objective = readValue(rest, '--objective');
            const evidence = readValue(rest, '--evidence');
            if (!goalId)
                throw new UltragoalError('Missing --goal-id.');
            if (!title?.trim())
                throw new UltragoalError('Missing --title.');
            if (!objective?.trim())
                throw new UltragoalError('Missing --objective.');
            if (!evidence?.trim())
                throw new UltragoalError('Missing --evidence.');
            const claudeGoal = await parseClaudeGoalJson(readValue(rest, '--claude-goal-json'));
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const result = await recordFinalReviewBlockers(cwd, { goalId, title, objective, evidence, claudeGoal, planId });
            recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: true, plan: result.plan, blockedGoal: result.blockedGoal, addedGoal: result.addedGoal, summary: summarizeUltragoalPlan(result.plan) });
            else {
                console.log(`ultragoal final review blockers recorded: ${result.blockedGoal.id} -> review_blocked; added ${result.addedGoal.id}`);
                printStatus(result.plan);
            }
            return;
        }
        if (command === 'record-user-blocker') {
            const goalId = readValue(rest, '--goal-id');
            const evidence = readValue(rest, '--evidence');
            if (!goalId)
                throw new UltragoalError('Missing --goal-id.');
            if (!evidence?.trim())
                throw new UltragoalError('Missing --evidence.');
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const result = await recordUserBlocker(cwd, { goalId, evidence, planId });
            recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: true, plan: result.plan, blockedGoal: result.goal, summary: summarizeUltragoalPlan(result.plan) });
            else {
                console.log(`ultragoal user blocker recorded: ${result.goal.id} stays ${result.goal.status}`);
                printStatus(result.plan);
            }
            return;
        }
        if (command === 'classify-blocker') {
            const classification = readValue(rest, '--classification') ?? '';
            const evidence = readValue(rest, '--evidence');
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const result = await classifyBlocker(cwd, { classification, evidence, planId });
            recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: true, goal: result.goal, classification, summary: summarizeUltragoalPlan(result.plan) });
            else {
                console.log(`ultragoal blocker classified: ${result.goal.id} ${classification}`);
                if (classification === 'human_blocked') {
                    console.log('End this turn with the line below; the Stop hook releases the turn only with OMC_JEV_STOP_PROGRESS=1.');
                    console.log(`BLOCKED: ${evidence?.trim() ?? ''}`);
                }
            }
            return;
        }
        if (command === 'steer') {
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const kind = readValue(rest, '--kind') ?? '';
            const orderValue = readValue(rest, '--order');
            const result = await steerUltragoal(cwd, {
                kind,
                goalId: readValue(rest, '--goal-id'),
                title: readValue(rest, '--title'),
                objective: readValue(rest, '--objective'),
                children: readRepeated(rest, '--child').map(parseGoalArg),
                order: orderValue ? orderValue.split(',').map((id) => id.trim()).filter(Boolean) : undefined,
                evidence: readValue(rest, '--evidence'),
                rationale: readValue(rest, '--rationale'),
                planId,
            });
            // A refused steer changes nothing, so it does not change the plan the session works on.
            if (result.accepted)
                recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: result.accepted, accepted: result.accepted, reasons: result.reasons, addedGoal: result.goal, plan: result.plan, summary: summarizeUltragoalPlan(result.plan) });
            else if (result.accepted) {
                console.log(`ultragoal steer accepted: ${kind}${result.goal ? ` -> ${result.goal.id}` : ''}`);
                printStatus(result.plan);
            }
            else {
                console.error(`[ultragoal] steer rejected: ${result.reasons.join(' ')}`);
            }
            if (!result.accepted)
                process.exitCode = 1;
            return;
        }
        if (command === 'complete' || command === 'complete-goals' || command === 'next' || command === 'start-next') {
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const goalId = positionalText(rest);
            if (goalId.split(/\s+/).filter(Boolean).length > 1)
                throw new UltragoalError('Expected at most one positional ultragoal id.');
            // --basis is checked only with OMC_QUOTA_HORIZON=1; without the switch it is not read. A bare --basis or --basis= is refused as a stale basis.
            const basisGiven = rest.some((arg) => arg === '--basis' || arg.startsWith('--basis='));
            const basis = quotaHorizonEnabled() && basisGiven ? readValue(rest, '--basis') ?? '' : undefined;
            const result = await startNextUltragoal(cwd, { retryFailed: hasFlag(rest, '--retry-failed'), goalId: goalId || undefined, planId, basis });
            recordSessionPlanId(cwd, planId);
            if (!result.goal) {
                if (json)
                    printJson({ ok: true, done: result.done, summary: summarizeUltragoalPlan(result.plan) });
                else
                    console.log(result.done ? 'ultragoal: all goals complete' : 'ultragoal: no pending goals (use --retry-failed to retry failed goals)');
                return;
            }
            const instruction = buildClaudeGoalInstruction(result.goal, result.plan, cwd, replanHintsBlock(cwd, planId));
            if (json)
                printJson({ ok: true, resumed: result.resumed, goal: result.goal, instruction });
            else
                console.log(instruction);
            return;
        }
        if (command === 'validation-plan') {
            const risk = readValue(rest, '--risk');
            if (risk !== undefined && !['low', 'medium', 'high'].includes(risk)) {
                throw new UltragoalError(`Unknown --risk "${risk}"; use low, medium or high.`);
            }
            // A flag with no value, or one followed by another flag, is an error: `--base --json` must not make "--json" the base.
            for (const flag of ['--base', '--risk']) {
                const index = rest.indexOf(flag);
                if (index >= 0 && (rest[index + 1] === undefined || rest[index + 1].startsWith('--'))) {
                    throw new UltragoalError(`Missing value for ${flag}.`);
                }
            }
            let plan;
            try {
                plan = buildValidationPlan(cwd, { base: readValue(rest, '--base'), risk: risk });
            }
            catch (error) {
                // A bad base or a directory outside git: a message for the user, not a stack trace.
                throw new UltragoalError(error instanceof Error ? error.message : String(error));
            }
            if (json)
                printJson({ ok: true, ...plan });
            else {
                console.log(`validation level: ${plan.level}`);
                console.log(`lanes: ${plan.lanes.join(', ')}`);
                console.log(`base: ${plan.base}`);
                if (plan.note)
                    console.log(`note: ${plan.note}`);
                for (const path of plan.paths)
                    console.log(`path: ${path}`);
            }
            return;
        }
        if (command === 'checkpoint') {
            const goalId = readValue(rest, '--goal-id');
            const status = readValue(rest, '--status');
            if (!goalId)
                throw new UltragoalError('Missing --goal-id.');
            if (status !== 'complete' && status !== 'failed' && status !== 'blocked')
                throw new UltragoalError('Missing or invalid --status; expected complete, failed, or blocked.');
            const evidence = readValue(rest, '--evidence');
            const claudeGoal = await parseClaudeGoalJson(readValue(rest, '--claude-goal-json'));
            const qualityGate = await readJsonInput(readValue(rest, '--quality-gate-json'));
            const planId = await resolveActivePlanId(cwd, readValue(rest, '--plan-id'));
            const strict = hasFlag(rest, '--strict');
            const plan = await checkpointUltragoal(cwd, { goalId, status, evidence, claudeGoal, qualityGate, planId, strict });
            recordSessionPlanId(cwd, planId);
            if (json)
                printJson({ ok: true, plan, summary: summarizeUltragoalPlan(plan) });
            else {
                const goal = plan.goals.find((candidate) => candidate.id === goalId);
                console.log(`ultragoal checkpoint: ${goalId} -> ${goal?.status ?? status}`);
                printStatus(plan);
            }
            return;
        }
        throw new UltragoalError(`Unknown ultragoal command: ${command}\n\n${ULTRAGOAL_HELP}`);
    }
    catch (error) {
        if (error instanceof UltragoalError || error instanceof ClaudeGoalSnapshotError || error instanceof RewardError) {
            console.error(`[ultragoal] ${error.message}`);
            process.exitCode = 1;
            return;
        }
        throw error;
    }
}
