/**
 * The OMC state that the team and ingress rules of the policy read: the provider of each team role, the permission
 * profile of a team worker, and the reply platforms of the notifications. The rules take it through OmcStateSource, so
 * a test injects a fake and no configuration of the machine is read.
 */
import { loadConfig } from '../config/loader.js';
import { getReplyConfig, getReplyPlatforms, isFeishuReplyEnabled } from '../notifications/config.js';
import { isAdapterActivated, platformAdapters } from '../notifications/platforms/registry.js';
import { getRoleRoutingSpec } from '../team/stage-router.js';
import { resolveWorkerPermission } from '../team/worker-permissions.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import { CANONICAL_TEAM_ROLES } from './vocabulary.js';
/** The provider of each canonical team role, as the runtime routes it. Reads the configuration of `cwd` once per call. */
function readRoleProviders(cwd) {
    const team = loadConfig(cwd).team;
    const routing = team?.roleRouting;
    const defaultProvider = team?.ops?.defaultAgentType ?? 'claude';
    const providers = {};
    for (const role of CANONICAL_TEAM_ROLES) {
        // The runtime's own lookup: an alias such as reviewer counts for its canonical role, and the canonical key wins.
        const spec = getRoleRoutingSpec(routing, role);
        if (role === 'orchestrator') {
            // Pinned to claude whatever its entry says (resolveRoleAssignment).
            providers[role] = 'claude';
        }
        else if (spec === undefined) {
            // No entry: the team's default agent type, which the runtime's task routing falls back to (resolveTaskAssignment).
            providers[role] = defaultProvider;
        }
        else {
            // An entry without a provider is routed to claude (resolveRoleAssignment), not to the default agent type.
            providers[role] = spec.provider ?? 'claude';
        }
    }
    return providers;
}
/**
 * The state of the repository `cwd` and of the environment, read from the OMC configuration files. The role routing and
 * the omc lookup are read once per state object, not once per role.
 */
export function defaultOmcState(cwd) {
    let providers;
    let omcAvailable;
    const roleRouting = () => {
        if (providers === undefined)
            providers = readRoleProviders(cwd);
        return providers;
    };
    const isOmcAvailable = () => {
        if (omcAvailable === undefined)
            omcAvailable = resolveOmcCliPrefix() === 'omc';
        return omcAvailable;
    };
    return {
        roleRouting,
        workerProfile(role) {
            // The worker runs on the provider its role is routed to; only Claude and Codex have profiles, so another provider keeps its bypass.
            const provider = roleRouting()[role];
            if (provider !== 'claude' && provider !== 'codex')
                return 'bypass';
            return resolveWorkerPermission({
                agentType: provider === 'codex' ? 'codex' : 'claude',
                role,
                cwd,
                env: process.env,
                omcAvailable: isOmcAvailable(),
            }).profile;
        },
        reply() {
            const config = getReplyConfig();
            if (config === null)
                return null;
            return {
                platforms: getReplyPlatforms(),
                feishu: isFeishuReplyEnabled(),
                adapters: [
                    ...platformAdapters()
                        .filter((adapter) => adapter.startInbound !== undefined && isAdapterActivated(adapter.id))
                        .map((adapter) => adapter.id),
                    ...(config.x === undefined ? [] : ['x']),
                ],
                authorizedDiscordUserIds: config.authorizedDiscordUserIds,
                authorizedSlackUserIds: config.authorizedSlackUserIds,
            };
        },
    };
}
