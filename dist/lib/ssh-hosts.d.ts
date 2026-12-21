/**
 * The ssh host registry: the named hosts that the ssh_exec tool may connect to.
 *
 * Two files hold the entries: the user file in the OMC config root and the project file in the project's OMC state root.
 * Every entry is validated on each read, not only when it is added, because a project file can come from another
 * repository. A registry file must be a regular file of bounded size. When both files name the same host, the user entry
 * wins and the project entry is skipped.
 */
import { z } from 'zod';
export declare const MAX_REGISTRY_BYTES: number;
export declare const sshHostScopeSchema: z.ZodEnum<["user", "project"]>;
export type SshHostScope = z.infer<typeof sshHostScopeSchema>;
declare const sshHostEntrySchema: z.ZodObject<{
    name: z.ZodString;
    host: z.ZodEffects<z.ZodString, string, string>;
    user: z.ZodOptional<z.ZodEffects<z.ZodString, string, string>>;
    port: z.ZodOptional<z.ZodNumber>;
    key: z.ZodOptional<z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, string>>;
}, "strip", z.ZodTypeAny, {
    host: string;
    name: string;
    user?: string | undefined;
    key?: string | undefined;
    port?: number | undefined;
}, {
    host: string;
    name: string;
    user?: string | undefined;
    key?: string | undefined;
    port?: number | undefined;
}>;
/** A registry entry as written in a registry file. */
export type SshHostEntry = z.infer<typeof sshHostEntrySchema>;
/** A valid entry together with the registry file it came from. */
export interface SshHost extends SshHostEntry {
    scope: SshHostScope;
}
export type SshEntryCheck = {
    ok: true;
    entry: SshHostEntry;
} | {
    ok: false;
    reason: string;
};
/** Checks one raw registry entry. A valid entry comes back with only the known fields. */
export declare function validateSshHostEntry(value: unknown): SshEntryCheck;
/** Bracketed IPv6 literals are accepted in the registry, but ssh and ssh-keyscan expect the bare address. */
export declare function bareSshHost(host: string): string;
/** The ssh arguments that name a host: connection options, then "--" and the target. The caller appends the command. */
export declare function sshTargetArgs(entry: SshHostEntry): string[];
export declare function userSshHostsPath(): string;
/**
 * The project registry file, in the state root of the trusted project (the same gate as the other OMC state files).
 * Throws when there is no trusted project root.
 */
export declare function projectSshHostsPath(): string;
/**
 * The raw entries of a registry file, or [] when the file does not exist. Throws with a fixed message when the file is
 * not a regular file, is too large, is not JSON or is not a JSON array. The message never quotes the file content.
 */
export declare function readSshHostFileEntries(path: string): unknown[];
/** Every valid host: the user registry first, then the project registry without the names the user registry holds. */
export declare function loadSshHosts(): SshHost[];
export {};
