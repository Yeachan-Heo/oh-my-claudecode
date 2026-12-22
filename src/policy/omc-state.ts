/**
 * The OMC state that the team and ingress rules of the policy read: the provider of each team role, the permission
 * profile of a team worker, and the reply platforms of the notifications. The rules take it through OmcStateSource, so
 * a test injects a fake and no configuration of the machine is read.
 */

import { loadConfig } from '../config/loader.js';
import { getReplyConfig, getReplyPlatforms, isFeishuReplyEnabled } from '../notifications/config.js';
import type { TeamRoleAssignmentSpec } from '../shared/types.js';
import { getRoleRoutingSpec } from '../team/stage-router.js';
import { resolveWorkerPermission } from '../team/worker-permissions.js';
import { CANONICAL_TEAM_ROLES, type ReplyPlatform, type WorkerProfile } from './vocabulary.js';

export interface ReplyState {
  platforms: ReplyPlatform[];
  /** Whether Feishu replies are enabled. The policy vocabulary has no Feishu platform, so its rules see Feishu only as a channel. */
  feishu?: boolean;
  authorizedDiscordUserIds: string[];
  authorizedSlackUserIds: string[];
}

export interface OmcStateSource {
  /** The provider of every canonical team role, as the runtime routes it. Throws when the configuration cannot be read. */
  roleRouting(): Record<string, string>;
  /** The permission profile a Claude team worker of this role gets under the current environment. */
  workerProfile(role: string): WorkerProfile;
  /** The reply listening state; null when reply listening is off. */
  reply(): ReplyState | null;
}

/** The state of the repository `cwd` and of the environment, read from the OMC configuration files. */
export function defaultOmcState(cwd: string): OmcStateSource {
  const roleRouting = (): Record<string, string> => {
    const team = loadConfig(cwd).team;
    const routing = team?.roleRouting as Record<string, TeamRoleAssignmentSpec | undefined> | undefined;
    const defaultProvider = team?.ops?.defaultAgentType ?? 'claude';
    const providers: Record<string, string> = {};
    for (const role of CANONICAL_TEAM_ROLES) {
      // The runtime's own lookup: an alias such as reviewer counts for its canonical role, and the canonical key wins.
      const spec = getRoleRoutingSpec(routing, role);
      // The orchestrator is pinned to claude; any other role without an entry takes the team's default provider.
      providers[role] = role === 'orchestrator' ? 'claude' : (spec?.provider ?? defaultProvider);
    }
    return providers;
  };
  return {
    roleRouting,
    workerProfile(role) {
      // The worker runs on the provider its role is routed to; only Claude and Codex have profiles, so another provider keeps its bypass.
      const provider = roleRouting()[role];
      if (provider !== 'claude' && provider !== 'codex') return 'bypass';
      return resolveWorkerPermission({ agentType: provider === 'codex' ? 'codex' : 'claude', role, cwd, env: process.env }).profile;
    },
    reply() {
      const config = getReplyConfig();
      if (config === null) return null;
      return {
        platforms: getReplyPlatforms(),
        feishu: isFeishuReplyEnabled(),
        authorizedDiscordUserIds: config.authorizedDiscordUserIds,
        authorizedSlackUserIds: config.authorizedSlackUserIds,
      };
    },
  };
}
