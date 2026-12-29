import { getOmcRoot } from '../lib/worktree-paths.js';
import { resolveActivePlanId, UltragoalError } from '../ultragoal/artifacts.js';
import { addReplanHint, editReplanHint, listReplanHints, ReplanHintError, retireReplanHint, } from '../../scripts/lib/replan-hints.mjs';
import { replanStateAnchor, replanThresholds } from '../features/replan-hints/config.js';
export const HINT_HELP = `Usage: omc hint <add|list|retire|edit> [options]
  omc hint add --kind prefer|avoid --summary <text> --source-ref <ref> [--source-ref <ref> ...] [--strength low|medium|high] [--expires-after-days <n>] [--json]
  omc hint list [--plan-id <id>] [--json]
  omc hint edit <id> [--plan-id <id>] [--summary <text>] [--strength low|medium|high] [--expires-after-days <n>] [--json]
  omc hint retire <id> [--plan-id <id>]

A hint is advisory: it never overrides a gate, claim, or scope. Hints derived from human_reward
rows (omc ultragoal reward apply) are read-only: retire one and add a manual hint to change it.
Derived hints come from the decisions of one plan: --plan-id <id>, else the plan omc ultragoal selects.
With several plans and no --plan-id, only manual hints and the legacy ledger apply.
OMC_REPLAN_HINTS=1 adds up to three active hints to ralplan starts and ultragoal handoffs.
`;
const ID_VALUE_FLAGS = new Set(['--plan-id', '--summary', '--strength', '--expires-after-days']);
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
    for (let index = 0; index < args.length; index++) {
        if (args[index] === flag && args[index + 1] !== undefined) {
            values.push(args[index + 1]);
            index += 1;
        }
    }
    return values;
}
/** The hint id of retire or edit: the first argument that is neither a flag nor the value of one. */
function hintIdArg(args) {
    for (let index = 0; index < args.length; index++) {
        if (ID_VALUE_FLAGS.has(args[index]))
            index += 1;
        else if (!args[index].startsWith('--'))
            return args[index];
    }
    return undefined;
}
/**
 * The plan whose decisions the derived hints read. --plan-id names it. Without it, the plan omc ultragoal selects. When several
 * plans exist and no legacy goals.json does, ultragoal needs --plan-id; the hints then read no plan (manual hints and the legacy
 * ledger still apply), as the hook does, and a notice says so.
 */
async function hintPlanId(anchor, args) {
    const explicit = readValue(args, '--plan-id');
    if (explicit !== undefined)
        return resolveActivePlanId(anchor, explicit);
    try {
        return await resolveActivePlanId(anchor);
    }
    catch (error) {
        if (!(error instanceof UltragoalError))
            throw error;
        console.error(`[hint] ${error.message}. Derived hints from one plan need --plan-id <id>.`);
        return undefined;
    }
}
function printJson(value) {
    console.log(JSON.stringify(value, null, 2));
}
function printHint(hint) {
    return `${hint.id}  ${hint.hint_kind} (${hint.strength})  ${hint.summary}  [${hint.source_refs.join(', ')}]`;
}
/** Runs `omc hint`. Errors are thrown as ReplanHintError; the CLI entry prints them. */
export async function hintCommand(args, cwd = process.cwd()) {
    const [command = 'help', ...rest] = args;
    const json = hasFlag(rest, '--json');
    const thresholds = replanThresholds();
    const now = new Date();
    if (command === 'help' || command === '--help' || command === '-h') {
        console.log(HINT_HELP);
        return;
    }
    // The same state root as the hook, for a command run from any directory of the repo.
    const anchor = replanStateAnchor(cwd);
    const omcRoot = getOmcRoot(anchor);
    if (command === 'add') {
        const expires = readValue(rest, '--expires-after-days');
        const hint = addReplanHint(omcRoot, {
            hint_kind: readValue(rest, '--kind') ?? '',
            summary: readValue(rest, '--summary') ?? '',
            strength: readValue(rest, '--strength'),
            source_refs: readRepeated(rest, '--source-ref'),
            expires_after_days: expires === undefined ? undefined : Number(expires),
        }, now);
        if (json)
            printJson(hint);
        else
            console.log(`hint added: ${printHint(hint)}`);
        return;
    }
    if (command === 'list') {
        const planId = await hintPlanId(anchor, rest);
        const hints = listReplanHints(omcRoot, { now, thresholds, planId });
        if (json)
            printJson(hints);
        else if (hints.length === 0)
            console.log('no active replan hints');
        else
            for (const hint of hints)
                console.log(printHint(hint));
        return;
    }
    if (command === 'retire' || command === 'edit') {
        const id = hintIdArg(rest);
        if (!id)
            throw new ReplanHintError('invalid_input', `Missing hint id for omc hint ${command}.`);
        const planId = await hintPlanId(anchor, rest);
        if (command === 'retire') {
            retireReplanHint(omcRoot, id, { now, thresholds, planId });
            console.log(`hint retired: ${id}`);
            return;
        }
        const patch = {};
        const summary = readValue(rest, '--summary');
        const strength = readValue(rest, '--strength');
        const expires = readValue(rest, '--expires-after-days');
        if (summary !== undefined)
            patch.summary = summary;
        if (strength !== undefined)
            patch.strength = strength;
        if (expires !== undefined)
            patch.expires_after_days = Number(expires);
        const hint = editReplanHint(omcRoot, id, patch, { now, thresholds, planId });
        if (json)
            printJson(hint);
        else
            console.log(`hint edited: ${printHint(hint)}`);
        return;
    }
    throw new ReplanHintError('invalid_input', `Unknown hint command: ${command}. Run omc hint help.`);
}
