/**
 * The vocabulary of the policy file: the team roles, providers, worker permission profiles and reply platforms that its
 * sections name, and the dotted paths that each kind of rule reads. The schema, the comparison, the scopes and the rules
 * share it, so a name is written once.
 */
import { CANONICAL_TEAM_ROLES } from '../shared/types.js';
import { BUILTIN_AGENT_TYPES } from '../team/providers.js';
export { CANONICAL_TEAM_ROLES };
/** The built-in providers. A custom provider of team.customProviders is not in the vocabulary, so an allow-list excludes it. */
export const TEAM_PROVIDERS = BUILTIN_AGENT_TYPES;
export const WORKER_PERMISSION_PROFILES = ['bypass', 'guarded', 'probe', 'read'];
export const REPLY_PLATFORMS = ['discord-bot', 'slack-bot', 'telegram'];
/** The settings each kind of rule reads: an allow-list may only shrink, a deny-list may only grow, a required list must keep its entries, a required flag stays true. */
export const RULE_PATHS = {
    allowLists: [
        'permissions.allowModes',
        'mcp.servers.allow',
        'plugins.allow',
        'team.roleRouting.allowProviders',
        'team.workers.allowPermissionProfiles',
        'ingress.reply.allowPlatforms',
    ],
    denyLists: [
        'permissions.denyAllow',
        'mcp.servers.deny',
        'plugins.deny',
        'env.denyVars',
        'hooks.denyCommands',
        'team.roleRouting.denyProviders',
    ],
    requireLists: ['permissions.requireDeny', 'hooks.requireCommands', 'omc.requireSecurity'],
    flags: [
        'sandbox.requireEnabled',
        'sandbox.requireStrictAllowlist',
        'mcp.denyRemote',
        'env.denyPlaintextSecrets',
        'ingress.reply.requireAuthorizedUsers',
    ],
};
/** The allow-list path of the worker permission profiles: read is stricter than guarded, so a list that names guarded allows read too. */
export const PROFILE_LIST_PATH = 'team.workers.allowPermissionProfiles';
/** Whether an allow-list at `path` allows `entry`: a profile list allows read through guarded, every other list only by equality. */
export function allowListCovers(path, list, entry) {
    if (path === PROFILE_LIST_PATH && entry === 'read')
        return list.includes('read') || list.includes('guarded');
    return list.includes(entry);
}
/** The value at a dotted path, or undefined. */
export function readPath(data, path) {
    let node = data;
    for (const key of path.split('.')) {
        if (node === null || typeof node !== 'object' || Array.isArray(node))
            return undefined;
        node = node[key];
    }
    return node;
}
/** Sets the value at a dotted path, creating the objects on the way. */
export function writePath(data, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    let node = data;
    for (const key of keys) {
        const child = node[key];
        if (child === null || typeof child !== 'object' || Array.isArray(child))
            node[key] = {};
        node = node[key];
    }
    node[last] = value;
}
