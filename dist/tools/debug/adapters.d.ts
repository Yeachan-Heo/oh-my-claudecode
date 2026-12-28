import { type ConnectMode } from './dap-client.js';
export interface AttachTarget {
    pid?: number;
    port?: number;
    host?: string;
}
/** The attach arguments of a target, in the names the adapter's DAP server reads. Merged over the attach defaults. */
export type AttachArguments = (target: AttachTarget) => Record<string, unknown>;
export interface AdapterSpec {
    command: string;
    args: string[];
    connectMode: ConnectMode;
    fileTypes: string[];
    rootMarkers: string[];
    launchDefaults: Record<string, unknown>;
    attachDefaults: Record<string, unknown>;
    attachArguments: AttachArguments;
    acceptsDirectoryProgram: boolean;
    skipAttachRequest: boolean;
    /** What to install, shown when the adapter is missing. */
    installHint?: string;
}
/** An adapter whose command was found on this machine. */
export interface ResolvedAdapter extends AdapterSpec {
    name: string;
    executable: string;
}
export interface AdapterConfig {
    adapters: Record<string, AdapterSpec>;
    /** Lines that say what was ignored in a file. The tool prints them on stderr. */
    warnings: string[];
}
/**
 * The adapters for a user directory (`userRoot` holds the user file, dap.json). `projectRoot` only names the project whose
 * .omc/dap.json is ignored: the tool warns about that file. A missing user file is skipped.
 * @throws Error when the user file is not valid JSON of the right shape.
 */
export declare function loadAdapterConfig(projectRoot: string, userRoot: string): AdapterConfig;
/**
 * The executable for `command`: an absolute or relative path (resolved against `cwd`), or a name looked up on PATH.
 * Returns null when it is not there.
 */
export declare function findExecutable(command: string, cwd: string): string | null;
/**
 * The adapter `name`, with its command and its arguments resolved.
 * @throws Error when the name is unknown, or the command is not installed.
 */
export declare function resolveAdapter(name: string, cwd: string, config: AdapterConfig): ResolvedAdapter;
/**
 * The adapters that handle the file type of `program` (an absolute path), the ones with a root marker above the
 * program first, then the table order. Empty when the file has no extension or no adapter lists it.
 */
export declare function adaptersForProgram(program: string, config: AdapterConfig): string[];
/**
 * The adapter for a launch whose adapter is not named: the first matching one that resolves. When matches exist and
 * none resolves, the error of the first is thrown, so the install advice reaches the user.
 */
export declare function resolveAdapterForProgram(program: string, cwd: string, config: AdapterConfig): ResolvedAdapter;
/**
 * The adapter for an attach whose adapter is not named. A pid picks the adapter of its runtime; a port picks debugpy.
 * Then the native debuggers, then any adapter.
 */
export declare function selectAttachAdapter(target: AttachTarget, cwd: string, config: AdapterConfig): ResolvedAdapter;
