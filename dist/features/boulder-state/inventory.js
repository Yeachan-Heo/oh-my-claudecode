/**
 * Plan inventory
 *
 * Lists saved planner and ultragoal plans, moves them to and from their archive
 * folders, and prints an assignment template for a worker. Schema version 1, the
 * 20-candidate default page and the 16 KiB output ceiling follow
 * planning-with-files/.agents/skills/planning-with-files/plan-inventory.md (MIT).
 *
 * Plan bodies are read only to count checkboxes and to read ultragoal goal statuses.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { isUltragoalDone, listUltragoalPlanIds, resolveActivePlanId, ULTRAGOAL_BRIEF, ULTRAGOAL_GOALS, ULTRAGOAL_LEDGER, ULTRAGOAL_PLANS_SUBDIR, UltragoalError, } from '../../ultragoal/artifacts.js';
import { PLAN_EXTENSION, PLANNER_PLANS_DIR } from './constants.js';
import { findPlannerPlans, getActivePlanPath, getPlanName, getPlanProgress } from './storage.js';
export const PLAN_INVENTORY_SCHEMA_VERSION = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 999999;
const OUTPUT_LIMIT_BYTES = 16384;
const PLANNER_ARCHIVE_DIR = '.archive';
const ULTRAGOAL_ARCHIVE_DIR = 'plans-archive';
/** Id of the legacy single-plan layout (.omc/ultragoal/goals.json without a planId). */
const LEGACY_ULTRAGOAL_ID = 'ultragoal:default';
/** Same plan id rule as the ultragoal CLI (src/ultragoal/artifacts.ts). */
const PLAN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export class PlanInventoryError extends Error {
}
function plannerFile(directory, id, archived) {
    const dir = archived
        ? join(directory, PLANNER_PLANS_DIR, PLANNER_ARCHIVE_DIR)
        : join(directory, PLANNER_PLANS_DIR);
    return join(dir, `${id}${PLAN_EXTENSION}`);
}
function ultragoalPlanDir(directory, id, archived) {
    return join(getOmcRoot(directory), 'ultragoal', archived ? ULTRAGOAL_ARCHIVE_DIR : ULTRAGOAL_PLANS_SUBDIR, id);
}
function planLocation(directory, kind, id, archived) {
    return kind === 'planner' ? plannerFile(directory, id, archived) : ultragoalPlanDir(directory, id, archived);
}
function assertPlanId(id) {
    if (!PLAN_ID_PATTERN.test(id)) {
        throw new PlanInventoryError(`Invalid plan id: ${id}. Allowed chars: a-z, 0-9, dot, underscore, hyphen.`);
    }
}
/** Path of a plan relative to the project; an absolute path when the plan lives outside it (a centralized ultragoal root). */
function repoRelative(directory, path) {
    const rel = relative(resolve(directory), path).split('\\').join('/');
    return rel === '..' || rel.startsWith('../') ? path : rel;
}
async function modifiedAt(path) {
    return (await stat(path)).mtime.toISOString();
}
async function plannerIds(directory, archived) {
    if (!archived)
        return findPlannerPlans(directory).map((file) => getPlanName(file));
    const names = await readDirectoryNames(join(directory, PLANNER_PLANS_DIR, PLANNER_ARCHIVE_DIR));
    return names.filter((name) => name.endsWith(PLAN_EXTENSION)).map((name) => name.slice(0, -PLAN_EXTENSION.length));
}
async function ultragoalIds(directory, archived) {
    if (!archived)
        return listUltragoalPlanIds(directory);
    const dir = join(getOmcRoot(directory), 'ultragoal', ULTRAGOAL_ARCHIVE_DIR);
    let entries = [];
    try {
        entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    }
    catch {
        entries = [];
    }
    return entries.filter((name) => PLAN_ID_PATTERN.test(name)).sort();
}
async function readDirectoryNames(dir) {
    try {
        return await readdir(dir);
    }
    catch {
        return [];
    }
}
async function plannerEntry(directory, id, archived, activePlanner) {
    const location = plannerFile(directory, id, archived);
    const progress = getPlanProgress(location);
    return {
        candidate: {
            id,
            kind: 'planner',
            path: repoRelative(directory, location),
            status: progress.total > 0 && progress.isComplete ? 'complete' : 'open',
            modified_at: await modifiedAt(location),
            checked: progress.completed,
            total: progress.total,
            pinned: activePlanner !== null && resolve(directory, activePlanner) === resolve(location),
        },
        files: [location],
    };
}
async function readGoals(goalsPath) {
    const parsed = JSON.parse(await readFile(goalsPath, 'utf-8'));
    if (parsed.version !== 1 || !Array.isArray(parsed.goals)) {
        throw new PlanInventoryError(`Invalid ultragoal plan at ${goalsPath}.`);
    }
    return parsed;
}
async function ultragoalEntry(directory, id, dir, location, pinned) {
    const goalsPath = join(dir, ULTRAGOAL_GOALS);
    let status = 'unreadable';
    let checked = 0;
    let total = 0;
    try {
        const plan = await readGoals(goalsPath);
        status = isUltragoalDone(plan) ? 'complete' : 'open';
        checked = plan.goals.filter((goal) => goal.status === 'complete').length;
        total = plan.goals.length;
    }
    catch {
        // An unreadable plan still lists, so it can be found and moved by hand.
    }
    return {
        candidate: {
            id,
            kind: 'ultragoal',
            path: repoRelative(directory, location),
            status,
            modified_at: await modifiedAt(goalsPath).catch(() => modifiedAt(dir)),
            checked,
            total,
            pinned,
        },
        files: [goalsPath, join(dir, ULTRAGOAL_BRIEF), join(dir, ULTRAGOAL_LEDGER)],
    };
}
/** Mirrors the ultragoal resolver: the legacy layout wins, then the single plan; several plans select none. */
async function ultragoalSelection(directory) {
    if (existsSync(join(getOmcRoot(directory), 'ultragoal', ULTRAGOAL_GOALS)))
        return { legacy: true, planId: undefined };
    try {
        return { legacy: false, planId: await resolveActivePlanId(directory) };
    }
    catch (error) {
        if (error instanceof UltragoalError)
            return { legacy: false, planId: undefined };
        throw error;
    }
}
async function collectEntries(directory, archived) {
    const entries = [];
    const activePlanner = archived ? null : getActivePlanPath(directory);
    for (const id of await plannerIds(directory, archived)) {
        entries.push(await plannerEntry(directory, id, archived, activePlanner));
    }
    const selection = archived ? { legacy: false, planId: undefined } : await ultragoalSelection(directory);
    for (const id of await ultragoalIds(directory, archived)) {
        const dir = ultragoalPlanDir(directory, id, archived);
        entries.push(await ultragoalEntry(directory, id, dir, dir, selection.planId === id));
    }
    if (selection.legacy) {
        const dir = join(getOmcRoot(directory), 'ultragoal');
        entries.push(await ultragoalEntry(directory, LEGACY_ULTRAGOAL_ID, dir, join(dir, ULTRAGOAL_GOALS), true));
    }
    return entries.sort((a, b) => {
        if (a.candidate.modified_at !== b.candidate.modified_at)
            return a.candidate.modified_at < b.candidate.modified_at ? 1 : -1;
        return a.candidate.id.localeCompare(b.candidate.id);
    });
}
function findEntry(entries, id) {
    const [only, ...rest] = entries.filter((entry) => entry.candidate.id === id);
    if (!only)
        throw new PlanInventoryError(`Unknown plan: ${id}`);
    if (rest.length > 0)
        throw new PlanInventoryError(`Plan id ${id} names both a planner plan and an ultragoal plan.`);
    return only;
}
/**
 * Lists one page of plans, newest first. The page is cut from the end when its
 * JSON would exceed 16 KiB, and `truncated` is true whenever plans remain unlisted.
 */
export async function listPlanInventory(directory, options = {}) {
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    const offset = options.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw new PlanInventoryError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
        throw new PlanInventoryError(`offset must be an integer from 0 to ${MAX_OFFSET}.`);
    }
    const all = await collectEntries(directory, options.archived === true);
    const project = resolve(directory);
    const activePlan = getActivePlanPath(directory);
    const build = (shown) => ({
        schema_version: PLAN_INVENTORY_SCHEMA_VERSION,
        project,
        active_plan: activePlan,
        candidates: shown.map((entry) => entry.candidate),
        truncated: offset + shown.length < all.length,
    });
    let shown = all.slice(offset, offset + limit);
    let inventory = build(shown);
    while (shown.length > 0 && Buffer.byteLength(JSON.stringify(inventory)) > OUTPUT_LIMIT_BYTES) {
        shown = shown.slice(0, -1);
        inventory = build(shown);
    }
    return inventory;
}
async function movePlan(directory, kind, id, toArchive, yes) {
    const source = planLocation(directory, kind, id, !toArchive);
    const destination = planLocation(directory, kind, id, toArchive);
    if (existsSync(destination)) {
        throw new PlanInventoryError(`Refusing to overwrite existing ${destination}.`);
    }
    if (!yes)
        return { moved: false, source, destination };
    await mkdir(dirname(destination), { recursive: true });
    await rename(source, destination);
    return { moved: true, source, destination };
}
/** Moves an active plan to its archive folder. Without `yes` only previews the move. */
export async function archivePlan(directory, id, options) {
    assertPlanId(id);
    const entry = findEntry(await collectEntries(directory, false), id);
    if (entry.candidate.pinned) {
        throw new PlanInventoryError(`Plan ${id} is pinned as the active plan; it is not archived.`);
    }
    return movePlan(directory, entry.candidate.kind, id, true, options.yes);
}
/** Moves an archived plan back to its active folder. Without `yes` only previews the move. */
export async function restorePlan(directory, id, options) {
    assertPlanId(id);
    const entry = findEntry(await collectEntries(directory, true), id);
    return movePlan(directory, entry.candidate.kind, id, false, options.yes);
}
/** Assignment template for a worker. The two `<...>` slots are filled by the parent. */
export async function planHandoff(directory, id) {
    const entry = findEntry(await collectEntries(directory, false), id);
    return [
        `Project: ${resolve(directory)}`,
        `Assigned plan: ${entry.candidate.id} (${entry.candidate.kind})`,
        `Planning files: ${entry.files.join(', ')}`,
        'Write scope: <files or ledger the worker may write>',
        'Plan owner: <orchestrator>',
    ].join('\n');
}
