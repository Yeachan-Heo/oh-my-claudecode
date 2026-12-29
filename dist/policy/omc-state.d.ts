/**
 * The OMC state that the team and ingress rules of the policy read: the provider of each team role, the permission
 * profile of a team worker, and the reply platforms of the notifications. The rules take it through OmcStateSource, so
 * a test injects a fake and no configuration of the machine is read.
 */
import { type ReplyPlatform, type WorkerProfile } from './vocabulary.js';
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
    /** The reply listening state; null when reply listening is off. */
    reply(): ReplyState | null;
}
/**
 * The state of the repository `cwd` and of the environment, read from the OMC configuration files. The role routing and
 * the omc lookup are read once per state object, not once per role.
 */
export declare function defaultOmcState(cwd: string): OmcStateSource;
