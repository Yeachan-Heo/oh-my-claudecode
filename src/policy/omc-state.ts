/**
 * The OMC state that the team and ingress rules of the policy read: the provider of each team role, the permission
 * profile of a team worker, and the reply platforms of the notifications. The rules take it through OmcStateSource, so
 * a test injects a fake and no configuration of the machine is read.
 */

import { loadConfig } from '../config/loader.js';
import { getReplyConfig, getReplyListenerConfig, getReplyPlatforms, isFeishuReplyEnabled } from '../notifications/config.js';
import { isAdapterActivated, platformAdapters } from '../notifications/platforms/registry.js';
import type { TeamRoleAssignmentSpec } from '../shared/types.js';
import { getRoleRoutingSpec } from '../team/stage-router.js';
import { resolveWorkerPermission } from '../team/worker-permissions.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import { CANONICAL_TEAM_ROLES, type ReplyPlatform, type WorkerProfile } from './vocabulary.js';

export interface ReplyState {
  platforms: ReplyPlatform[];
  /** Whether Feishu replies are enabled. The policy vocabulary has no Feishu platform, so its rules see Feishu only as a channel. */
  feishu?: boolean;
  /** Other inputs that take replies and have no policy platform: the active inbound chat adapters and the X adapter. */
  adapters?: string[];
  authorizedDiscordUserIds: string[];
  authorizedSlackUserIds: string[];
}

export interface OmcStateSource {
  /** The provider of every canonical team role, as the runtime routes it. Throws when the configuration cannot be read. */
  roleRouting(): Record<string, string>;
  /** The permission profile a Claude team worker of this role gets under the current environment. */
  workerProfile(role: string): WorkerProfile;
  /** The reply listening state; null when no input takes replies (reply listening is off and no relay runs). */
  reply(): ReplyState | null;
}

/** The provider of each canonical team role, as the runtime routes it. Reads the configuration of `cwd` once per call. */
function readRoleProviders(cwd: string): Record<string, string> {
  const team = loadConfig(cwd).team;
  const routing = team?.roleRouting as Record<string, TeamRoleAssignmentSpec | undefined> | undefined;
  const defaultProvider = team?.ops?.defaultAgentType ?? 'claude';
  const providers: Record<string, string> = {};
  for (const role of CANONICAL_TEAM_ROLES) {
    // The runtime's own lookup: an alias such as reviewer counts for its canonical role, and the canonical key wins.
    const spec = getRoleRoutingSpec(routing, role);
    if (role === 'orchestrator') {
      // Pinned to claude whatever its entry says (resolveRoleAssignment).
      providers[role] = 'claude';
    } else if (spec === undefined) {
      // No entry: the team's default agent type, which the runtime's task routing falls back to (resolveTaskAssignment).
      providers[role] = defaultProvider;
    } else {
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
export function defaultOmcState(cwd: string): OmcStateSource {
  let providers: Record<string, string> | undefined;
  let omcAvailable: boolean | undefined;
  const roleRouting = (): Record<string, string> => {
    if (providers === undefined) providers = readRoleProviders(cwd);
    return providers;
  };
  const isOmcAvailable = (): boolean => {
    if (omcAvailable === undefined) omcAvailable = resolveOmcCliPrefix() === 'omc';
    return omcAvailable;
  };
  return {
    roleRouting,
    workerProfile(role) {
      // The worker runs on the provider its role is routed to; only Claude and Codex have profiles, so another provider keeps its bypass.
      const provider = roleRouting()[role];
      if (provider !== 'claude' && provider !== 'codex') return 'bypass';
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
      if (config === null) {
        // Reply listening is off, but a relay-only daemon still takes the relay's inbound messages.
        if (getReplyListenerConfig()?.relayOnly !== true) return null;
        return { platforms: [], adapters: ['relay'], authorizedDiscordUserIds: [], authorizedSlackUserIds: [] };
      }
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
