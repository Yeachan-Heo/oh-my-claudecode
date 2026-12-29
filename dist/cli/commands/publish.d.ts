/** `omc publish <session-id> [--yes]`: prints the outcome and returns the exit code (see publishSession). */
export declare function publishCommand(sessionId: string, options: {
    yes?: boolean;
}): Promise<number>;
