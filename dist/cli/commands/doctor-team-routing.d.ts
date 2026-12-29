/** Check configured team providers and report launch failures as diagnostic warnings. */
import { type WorkerPermissionSwitch } from '../../team/worker-permissions.js';
import type { TeamRoleProvider } from '../../shared/types.js';
/**
 * Permission posture of the team workers: the switch, the providers with a profile and the configured providers that
 * keep the bypass. The guarded profile of Claude uses acceptEdits until the owner host probe confirms auto mode.
 */
export declare function permissionPostureLines(mode: WorkerPermissionSwitch, providers: ReadonlySet<TeamRoleProvider>): string[];
/**
 * Restricted surface of the read roles: for the default Codex home and for each read role whose account names another
 * home, one line with the Codex MCP servers that a read-only run switches off, then one line per server or config the
 * restriction skips. Empty when OMC_RESTRICTED_SURFACE=0. An unreadable Codex config is reported in the skipped lines; only
 * an explicit OMC_RESTRICTED_SURFACE=1 makes it an error line. A home that cannot be told is reported instead of counted.
 */
export declare function readRoleLines(env?: NodeJS.ProcessEnv, cwd?: string): string[];
export declare function doctorTeamRoutingCommand(options: {
    json?: boolean;
}): Promise<number>;
