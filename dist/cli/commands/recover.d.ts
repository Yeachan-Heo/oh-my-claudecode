/**
 * `omc recover`: list and resume the sessions a restart interrupted.
 *
 * A resume starts `claude --resume <sid>` in a detached tmux session in the cwd the session ran in. The host does not
 * restore the plugin dir or the bypass-permissions mode on resume, so the plugin dir is passed again here and the bypass
 * flag only with --allow-bypass. A session resumed three times within five minutes is not resumed again (exit 3).
 */
import { type ProcessLookup } from '../../features/session-recovery/scan.js';
export declare const RESUME_WINDOW_MS: number;
export declare const RESUMES_PER_WINDOW = 3;
export declare const DEFAULT_MAX_RESUMES = 10;
export declare const DEFAULT_RESUME_PROMPT = "Check the state of the active mode and continue. Before repeating a push or a send, check whether its effect already happened (the remote branch, the sent message); do not repeat work that is already finished.";
type Out = (line: string) => void;
export interface ScanSettings {
    globalRoot?: string;
    bootTime?: number;
    processInfo?: ProcessLookup;
}
export interface ResumeOptions extends ScanSettings {
    max?: number;
    prompt?: string;
    allowBypass?: boolean;
    dryRun?: boolean;
}
export declare function recoverListCommand(options?: ScanSettings & {
    json?: boolean;
}, out?: Out): Promise<number>;
/** Both paths are compared as written and with their links resolved: `omc launch` links the plugins folder of its config dir into the host's. */
export declare function isHostPluginDir(root: string, configDir: string | null): boolean;
export declare function recoverResumeCommand(sids: string[], options?: ResumeOptions, out?: Out): Promise<number>;
/** Resumes every session a restart interrupted, after the boot time changed. Needs OMC_RECOVER=1. */
export declare function recoverAutoCommand(options?: ScanSettings & {
    max?: number;
    prompt?: string;
    allowBypass?: boolean;
}, out?: Out): Promise<number>;
export {};
