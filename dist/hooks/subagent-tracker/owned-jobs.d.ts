/** A background job as the host lists it in a Stop or SubagentStop payload. */
export interface HostBackgroundTask {
    id: string;
    type?: string;
    status?: string;
    command?: string;
}
/**
 * A job the stopping agent started, as the PreToolUse hook recorded it. `id` is the tool-use id when the call carried one. For a shell
 * job `command_sha256` is the hash of the whole command; `description` is a bounded, masked prefix for display.
 */
export interface OwnedTask {
    id?: string;
    type: "shell" | "task";
    description: string;
    command_sha256?: string;
}
/** A job the stopping agent still owns, under the id the host reports. */
export interface OwnedJob {
    id: string;
    description: string;
}
export declare function commandSha256(command: string): string;
export declare function confirmedOwnedJobs(ownedTasks: readonly OwnedTask[], hostTasks: readonly HostBackgroundTask[] | undefined): OwnedJob[];
