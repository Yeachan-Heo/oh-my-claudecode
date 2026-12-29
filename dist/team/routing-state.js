import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
import { readTrackRecord } from './track-record.js';
export function isTeamRoutingEnabled(env = process.env) {
    return env.OMC_TEAM_TRACK_RECORD === '1';
}
export function teamProfilesPath(cwd) {
    return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'team', 'profiles.json');
}
export async function loadTeamRoutingState(cwd, env = process.env) {
    if (!isTeamRoutingEnabled(env))
        return undefined;
    return { profiles: await readTeamProfiles(cwd), trackRecord: await readTrackRecord(cwd) };
}
/** Profile for a worker: the role's entry wins over the agent type's entry. */
export function workerProfile(routing, role, agentType) {
    return routing?.profiles[role] ?? routing?.profiles[agentType];
}
async function readTeamProfiles(cwd) {
    const path = teamProfilesPath(cwd);
    let raw;
    try {
        raw = await readFile(path, 'utf-8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return {};
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error(`team_profiles_invalid:${path}:not_json (fix or remove the file)`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`team_profiles_invalid:${path}`);
    }
    const profiles = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(`team_profiles_invalid:${path}:${key}`);
        }
        const entry = value;
        profiles[key] = {
            handles: stringList(entry.handles),
            does_not_handle: stringList(entry.does_not_handle),
            example_tasks: stringList(entry.example_tasks),
            anti_examples: stringList(entry.anti_examples),
        };
    }
    return profiles;
}
function stringList(value) {
    if (!Array.isArray(value))
        return undefined;
    return value.filter((item) => typeof item === 'string');
}
