/**
 * The vocabulary of the policy file: the team roles, providers, worker permission profiles and reply platforms that its
 * sections name, and the dotted paths that each kind of rule reads. The schema, the comparison, the scopes and the rules
 * share it, so a name is written once.
 */
import { CANONICAL_TEAM_ROLES, type TeamRoleProvider } from '../shared/types.js';
export { CANONICAL_TEAM_ROLES };
/** The built-in providers. A custom provider of team.customProviders is not in the vocabulary, so an allow-list excludes it. */
export declare const TEAM_PROVIDERS: readonly TeamRoleProvider[];
export declare const WORKER_PERMISSION_PROFILES: readonly ["bypass", "guarded", "probe", "read"];
export type WorkerProfile = (typeof WORKER_PERMISSION_PROFILES)[number];
export declare const REPLY_PLATFORMS: readonly ["discord-bot", "slack-bot", "telegram"];
export type ReplyPlatform = (typeof REPLY_PLATFORMS)[number];
/** The settings each kind of rule reads: an allow-list may only shrink, a deny-list may only grow, a required list must keep its entries, a required flag stays true. */
export declare const RULE_PATHS: {
    readonly allowLists: readonly ["permissions.allowModes", "mcp.servers.allow", "plugins.allow", "team.roleRouting.allowProviders", "team.workers.allowPermissionProfiles", "ingress.reply.allowPlatforms"];
    readonly denyLists: readonly ["permissions.denyAllow", "mcp.servers.deny", "plugins.deny", "env.denyVars", "hooks.denyCommands", "team.roleRouting.denyProviders"];
    readonly requireLists: readonly ["permissions.requireDeny", "hooks.requireCommands", "omc.requireSecurity"];
    readonly flags: readonly ["sandbox.requireEnabled", "sandbox.requireStrictAllowlist", "mcp.denyRemote", "env.denyPlaintextSecrets", "ingress.reply.requireAuthorizedUsers"];
};
/** The allow-list path of the worker permission profiles: read is stricter than guarded, so a list that names guarded allows read too. */
export declare const PROFILE_LIST_PATH = "team.workers.allowPermissionProfiles";
/** Whether an allow-list at `path` allows `entry`: a profile list allows read through guarded, every other list only by equality. */
export declare function allowListCovers(path: string, list: readonly string[], entry: string): boolean;
/** The value at a dotted path, or undefined. */
export declare function readPath(data: object, path: string): unknown;
/** Sets the value at a dotted path, creating the objects on the way. */
export declare function writePath(data: object, path: string, value: unknown): void;
