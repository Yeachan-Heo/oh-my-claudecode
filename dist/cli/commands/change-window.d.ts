export interface ChangeWindowConfig {
    tz: string;
    windows: Array<{
        days: string[];
        from: string;
        to: string;
    }>;
    mode: "hooks" | "strict";
}
export interface ChangeWindowEntry {
    change_id: string;
    kind: "commit" | "push";
    branch: string | null;
    state: "pending" | "landed" | "dropped";
    at: string;
}
type Out = (line: string) => void;
export interface ChangeWindowCommonOptions {
    cwd: string;
    out?: Out;
}
export interface ChangeWindowInstallOptions extends ChangeWindowCommonOptions {
    windows?: string[];
    tz?: string;
    mode?: string;
}
/**
 * Installs the window: with --window the config is written from the given blocked periods and timezone, without it the
 * config already in the repository is used (--mode may change its mode). Exit code 0 only when the hooks are installed.
 */
export declare function changeWindowInstall({ cwd, windows, tz, mode, out }: ChangeWindowInstallOptions): number;
export declare function changeWindowUninstall({ cwd, out }: ChangeWindowCommonOptions): number;
/** Checks the installed wrappers, core.hooksPath, the config and the locator. Exit code 0 only when nothing is wrong. */
export declare function changeWindowVerify({ cwd, out }: ChangeWindowCommonOptions): number;
/** Prints the window state: the schedule, whether it blocks now, and the number of pending changes. */
export declare function changeWindowStatus({ cwd, out }: ChangeWindowCommonOptions): number;
export interface ChangeWindowListOptions extends ChangeWindowCommonOptions {
    state?: string;
}
/** Lists the ledger entries, optionally only those in one state. */
export declare function changeWindowList({ cwd, state, out }: ChangeWindowListOptions): number;
/** Records the current commit as a pending change, as a blocked commit does. */
export declare function changeWindowRecord({ cwd, out }: ChangeWindowCommonOptions): number;
/** Marks pending changes landed when a local branch holds their index tree. */
export declare function changeWindowReconcile({ cwd, out }: ChangeWindowCommonOptions): number;
export interface ChangeWindowResolveOptions extends ChangeWindowCommonOptions {
    id: string;
    as: string;
}
/** Closes one pending change as `landed` or `dropped`. */
export declare function changeWindowResolve({ cwd, id, as, out }: ChangeWindowResolveOptions): number;
export {};
