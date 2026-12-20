/**
 * The OMC state that the team and ingress rules of the policy read: the provider of each team role, the permission
 * profile of a team worker, and the reply platforms of the notifications. The rules take it through OmcStateSource, so
 * a test injects a fake and no configuration of the machine is read.
 */

import { loadConfig } from '../config/loader.js';
import { getReplyConfig, getReplyPlatforms } from '../notifications/config.js';
import { resolveWorkerPermission } from '../team/worker-permissions.js';
import type { ReplyPlatform, WorkerProfile } from './vocabulary.js';

export interface ReplyState {
  platforms: ReplyPlatform[];
  authorizedDiscordUserIds: string[];
  authorizedSlackUserIds: string[];
}

export interface OmcStateSource {
  /** The provider of each role that team.roleRouting sets. Throws when the configuration cannot be read. */
  roleRouting(): Record<string, string>;
  /** The permission profile a Claude team worker of this role gets under the current environment. */
  workerProfile(role: string): WorkerProfile;
  /** The reply listening state; null when reply listening is off. */
  reply(): ReplyState | null;
}

/** The state of the repository `cwd` and of the environment, read from the OMC configuration files. */
export function defaultOmcState(cwd: string): OmcStateSource {
  return {
    roleRouting() {
      const routing = loadConfig(cwd).team?.roleRouting ?? {};
      const providers: Record<string, string> = {};
      for (const [role, spec] of Object.entries(routing)) {
        const provider: unknown = spec && typeof spec === 'object' && 'provider' in spec ? spec.provider : undefined;
        if (typeof provider === 'string') providers[role] = provider;
      }
      return providers;
    },
    workerProfile(role) {
      return resolveWorkerPermission({ agentType: 'claude', role, cwd, env: process.env }).profile;
    },
    reply() {
      const config = getReplyConfig();
      if (config === null) return null;
      return {
        platforms: getReplyPlatforms(),
        authorizedDiscordUserIds: config.authorizedDiscordUserIds,
        authorizedSlackUserIds: config.authorizedSlackUserIds,
      };
    },
  };
}
