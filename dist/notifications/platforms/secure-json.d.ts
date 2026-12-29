/** Owner-only JSON state files: written to a temporary file with mode 0600, then renamed into place. */
export declare function writeSecureJson(file: string, value: unknown): void;
