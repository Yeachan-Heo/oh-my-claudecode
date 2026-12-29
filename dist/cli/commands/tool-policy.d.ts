export interface ToolPolicyContext {
    cwd: string;
    home?: string;
    out?: (line: string) => void;
}
/** Lists every catalog policy, marked on or off as the switch files enable it. */
export declare function toolPolicyList(ctx: ToolPolicyContext): number;
/** Describes one policy, whether it is enabled, and the parameters the switch files give it. */
export declare function toolPolicyShow(name: string, ctx: ToolPolicyContext): number;
/** Enables or disables a policy in one switch file (project, local or user). Disabling fails while another file still enables it. */
export declare function toolPolicySetEnabled(name: string, scope: string, enabled: boolean, ctx: ToolPolicyContext): number;
/** Enables or disables the guard set in the user switch file. Enabling logs the set's rules in observe (per rule) and never changes the global mode. */
export declare function toolPolicyGuardSet(action: string, ctx: ToolPolicyContext): number;
/** Sets the mode of the user switch file: observe logs each hit and lets the call through, enforce refuses or asks. */
export declare function toolPolicyMode(mode: string, ctx: ToolPolicyContext): number;
/** Records the SHA-256 of a custom policy file, so the hook runs it until its bytes change. */
export declare function toolPolicyTrust(file: string, ctx: ToolPolicyContext): number;
export interface PackAddOptions {
    all?: boolean;
    policies?: string[];
    categories?: string[];
    sha256?: string;
}
/** Installs a pack from a directory, a .tar.gz archive or an http(s) URL, and enables the selected policies. */
export declare function toolPolicyPackAdd(source: string, options: PackAddOptions, ctx: ToolPolicyContext): Promise<number>;
/** Prints the manifest of a pack and whether its checksums hold. No policy file is loaded. */
export declare function toolPolicyPackShow(source: string, ctx: ToolPolicyContext): Promise<number>;
/** `show <name-or-source>`: a path, archive or URL that is not a catalog policy name is read as a pack. */
export declare function toolPolicyShowTarget(target: string, ctx: ToolPolicyContext): Promise<number>;
/** Deletes an installed pack and disables its policies. */
export declare function toolPolicyPackRemove(name: string, ctx: ToolPolicyContext): number;
export interface ToolPolicyTestOptions extends ToolPolicyContext {
    event?: string;
    tool: string;
    command?: string;
    path?: string;
    file?: string;
    expect: string;
}
/**
 * Runs one call through the switch (a dry run: enforce mode, no log rows), or through one policy file when --file is given.
 * Exits 0 when the decision is the expected one.
 */
export declare function toolPolicyTest(options: ToolPolicyTestOptions): Promise<number>;
export interface ToolPolicyBacktestOptions extends ToolPolicyContext {
    days?: number;
    session?: string;
}
/**
 * Replays one policy on the Bash calls of the local transcripts from the last --days days (or one session), and prints each call
 * the policy refuses or asks about. The policy is a catalog name, or a policy file (a path ending in .mjs, run without trust). The
 * transcripts are found by the session history search.
 */
export declare function toolPolicyBacktest(name: string, options: ToolPolicyBacktestOptions): Promise<number>;
/** Prints the switch: its files, the mode, the enabled policies, and the number of logged hits. */
export declare function toolPolicyStatus(ctx: ToolPolicyContext): Promise<number>;
/** Summarises the hit log: the count of each decision per policy. */
export declare function toolPolicyReview(ctx: ToolPolicyContext): Promise<number>;
