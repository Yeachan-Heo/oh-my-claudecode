/**
 * `omc session stuck [target]`: read-only diagnosis of Claude Code sessions that look stuck.
 *
 * - A target made only of digits is a PID and is diagnosed alone.
 * - Any other text is a description of the symptom. It is printed, never passed to a command.
 * - With no target every session that `claude agents --json` lists is diagnosed.
 *
 * The command never sends a signal. It reads /proc, so it runs on Linux only.
 */
import { type SessionRunner } from '../../features/session-diagnosis/collect.js';
export interface SessionStuckDeps {
    procRoot?: string;
    platform?: NodeJS.Platform;
    runner?: SessionRunner;
    sleep?: (ms: number) => Promise<void>;
    /** Claude Code's configuration directory. Defaults to getClaudeConfigDir(). */
    configDir?: string;
    write?: (line: string) => void;
}
/** Resolves to the process exit code: 0 done, 1 the target is missing or unreadable, 2 unsupported platform. */
export declare function sessionStuckCommand(target: string | undefined, deps?: SessionStuckDeps): Promise<number>;
