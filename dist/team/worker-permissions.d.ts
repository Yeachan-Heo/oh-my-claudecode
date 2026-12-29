import { type EvidenceOptions } from '../policy/evidence.js';
import type { WorkerProfile } from '../policy/vocabulary.js';
import type { CliHome } from '../shared/types.js';
import type { CliAgentType } from './model-contract.js';
export type WorkerPermissionSwitch = 'bypass' | 'guarded' | 'probe';
export interface WorkerPermissionRequest {
    agentType: CliAgentType;
    /** Role of the worker, set only when the task names it explicitly. A role guessed from the task text never selects a profile. */
    role?: string;
    /** Worker name; the read profile lets the worker write its protocol files in `<stateRoot>/workers/<workerName>`. */
    workerName?: string;
    cwd?: string;
    stateRoot?: string;
    outputFile?: string;
    /**
     * CLI account of the worker. Its CLI home holds the policy that the probe reads and the Codex config that decides which
     * MCP servers a read role switches off.
     */
    cliHome?: CliHome;
    env?: NodeJS.ProcessEnv;
    omcAvailable?: boolean;
    /** Where the probe reads the Claude Code settings from; the defaults are the platform and config directory locations. */
    evidence?: EvidenceOptions;
}
/**
 * `bypass` keeps the provider's bypass flag. `profile` and `native` drop it and launch with `flags`. `profile` names the
 * profile the policy compares with: bypass, guarded, probe (a host mode kept) or read (the read profile of a role).
 */
export interface WorkerPermission {
    mode: 'bypass' | 'profile' | 'native';
    profile: WorkerProfile;
    flags: string[];
    reason: string;
}
/**
 * Roles whose agent definition denies both Write and Edit, counted from the agent files on first use, except the
 * roles that must run commands. A role outside this set keeps the guarded profile.
 */
export declare function readOnlyAgentRoles(): ReadonlySet<string>;
/**
 * Whether a team worker runs as a read role: a Claude worker whose explicit role is one of readOnlyAgentRoles(). Such a worker
 * cannot run mkdir or touch (the read guard refuses them), so the leader creates its protocol files before the launch and the
 * worker changes them with Edit (writeWorkerOverlay in worker-bootstrap.ts). Other providers have no Edit tool and keep the old overlay.
 */
export declare function isReadOnlyTeamWorker(agentType: string, role: string | undefined): boolean;
/**
 * Whether the launch guards a read-role worker: `guarded` gives it the read profile, and `probe` keeps the host mode with the
 * PreToolUse check still judging it. The answer comes from the switch, not from the probe result, so a probe without a policy
 * (a bypass launch) is guarded too. Under `bypass` the worker is not guarded here. getWorkerEnv writes the answer as OMC_TEAM_READ_GUARD=1.
 */
export declare function isReadRoleGuarded(agentType: string, role: string | undefined, env: NodeJS.ProcessEnv): boolean;
export declare function parseWorkerPermissionSwitch(value: string | undefined): WorkerPermissionSwitch;
export declare function resolveWorkerPermission(request: WorkerPermissionRequest): WorkerPermission;
/** The Codex home a worker starts with, as an env that carries its CODEX_HOME, or the reason that home cannot be told. */
export type CodexWorkerHome = {
    env: NodeJS.ProcessEnv;
} | {
    unknown: string;
};
/**
 * The Codex home a worker reads its config from. An account names it: the worker's provider env sets CODEX_HOME to the
 * account dir over any passthrough value. Without an account the leader's CODEX_HOME never reaches the worker, so the Codex
 * default applies, unless OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME: the pane shell then takes the leader's value
 * and a login rc may replace it. That home is not known from here, so nothing is guessed (see the callers).
 */
export declare function codexWorkerHome(env: NodeJS.ProcessEnv, cliHome: CliHome | undefined): CodexWorkerHome;
