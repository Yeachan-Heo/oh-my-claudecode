export declare function ledgerStatusCommand(): number;
export declare function ledgerQueryCommand(options: {
    project?: string;
    sessionId?: string;
    event?: string;
    since?: string;
    until?: string;
    keywords?: string;
    limit?: string;
}): number;
/** Prints the file name, line and a content-free message for each failure. */
export declare function ledgerVerifyCommand(): number;
