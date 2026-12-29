import { Command } from 'commander';
import type { NotificationConfig } from '../../notifications/types.js';
export interface NotifySendOptions {
    message?: string;
    /** A file to read the message from; `-` reads stdin. */
    file?: string;
    /** A first line put before the message. */
    subject?: string;
    /** Comma-separated platform ids. */
    to?: string;
    list?: boolean;
    quiet?: boolean;
    json?: boolean;
}
export interface NotifySendDeps {
    config: NotificationConfig | null;
    /** The session the command runs in (CLAUDE_CODE_SESSION_ID); an off-record session sends nothing. */
    sessionId?: string;
    /** Checks a --file path and returns the path to read; a refusal throws. Used only when OMC_NOTIFY_SEND_FILE_IN_PROJECT=1. */
    checkFile(path: string): string;
    readFile(path: string): string;
    readStdin(): Promise<string>;
    stdinIsTTY: boolean;
}
export interface NotifySendOutcome {
    /** 0 sent to every platform, 1 a delivery failed, 2 a usage or configuration error. */
    code: 0 | 1 | 2;
    stdout: string[];
    stderr: string[];
}
/** Runs `omc notify send`. The command is off unless OMC_NOTIFY_SEND=1, because a model can call it through Bash. */
export declare function runNotifySend(options: NotifySendOptions, deps: NotifySendDeps): Promise<NotifySendOutcome>;
export declare function notifyCommand(): Command;
