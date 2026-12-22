import { getOmcRoot } from '../lib/worktree-paths.js';
import { resolveActivePlanId } from '../ultragoal/artifacts.js';
import {
  addReplanHint,
  editReplanHint,
  listReplanHints,
  ReplanHintError,
  retireReplanHint,
  type ReplanHint,
  type ReplanHintPatch,
} from '../../scripts/lib/replan-hints.mjs';
import { replanThresholds } from '../features/replan-hints/config.js';

export const HINT_HELP = `Usage: omc hint <add|list|retire|edit> [options]
  omc hint add --kind prefer|avoid --summary <text> --source-ref <ref> [--source-ref <ref> ...] [--strength low|medium|high] [--expires-after-days <n>] [--json]
  omc hint list [--json]
  omc hint edit <id> [--summary <text>] [--strength low|medium|high] [--expires-after-days <n>] [--json]
  omc hint retire <id>

A hint is advisory: it never overrides a gate, claim, or scope. Hints derived from human_reward
rows (omc ultragoal reward apply) are read-only: retire one and add a manual hint to change it.
Derived hints come from the plan that omc ultragoal uses by default, or from the legacy ledger when there is no plan.
OMC_REPLAN_HINTS=1 adds up to three active hints to ralplan starts and ultragoal handoffs.
`;

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1];
  const prefix = `${flag}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function readRepeated(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function printHint(hint: ReplanHint): string {
  return `${hint.id}  ${hint.hint_kind} (${hint.strength})  ${hint.summary}  [${hint.source_refs.join(', ')}]`;
}

/** Runs `omc hint`. Errors are thrown as ReplanHintError; the CLI entry prints them. */
export async function hintCommand(args: string[], cwd: string = process.cwd()): Promise<void> {
  const [command = 'help', ...rest] = args;
  const json = hasFlag(rest, '--json');
  const thresholds = replanThresholds();
  const now = new Date();

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HINT_HELP);
    return;
  }

  const omcRoot = getOmcRoot(cwd);

  if (command === 'add') {
    const expires = readValue(rest, '--expires-after-days');
    const hint = addReplanHint(omcRoot, {
      hint_kind: readValue(rest, '--kind') ?? '',
      summary: readValue(rest, '--summary') ?? '',
      strength: readValue(rest, '--strength'),
      source_refs: readRepeated(rest, '--source-ref'),
      expires_after_days: expires === undefined ? undefined : Number(expires),
    }, now);
    if (json) printJson(hint);
    else console.log(`hint added: ${printHint(hint)}`);
    return;
  }

  if (command === 'list') {
    const planId = await resolveActivePlanId(cwd);
    const hints = listReplanHints(omcRoot, { now, thresholds, planId });
    if (json) printJson(hints);
    else if (hints.length === 0) console.log('no active replan hints');
    else for (const hint of hints) console.log(printHint(hint));
    return;
  }

  if (command === 'retire' || command === 'edit') {
    const id = rest[0];
    if (!id || id.startsWith('--')) throw new ReplanHintError('invalid_input', `Missing hint id for omc hint ${command}.`);
    const planId = await resolveActivePlanId(cwd);
    if (command === 'retire') {
      retireReplanHint(omcRoot, id, { now, thresholds, planId });
      console.log(`hint retired: ${id}`);
      return;
    }
    const patch: ReplanHintPatch = {};
    const summary = readValue(rest, '--summary');
    const strength = readValue(rest, '--strength');
    const expires = readValue(rest, '--expires-after-days');
    if (summary !== undefined) patch.summary = summary;
    if (strength !== undefined) patch.strength = strength;
    if (expires !== undefined) patch.expires_after_days = Number(expires);
    const hint = editReplanHint(omcRoot, id, patch, { now, thresholds, planId });
    if (json) printJson(hint);
    else console.log(`hint edited: ${printHint(hint)}`);
    return;
  }

  throw new ReplanHintError('invalid_input', `Unknown hint command: ${command}. Run omc hint help.`);
}
