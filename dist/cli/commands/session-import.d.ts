import type { ImportProviderOption } from '../../features/session-import/types.js';
export interface SessionImportCommandOptions {
    cwd: string;
    provider?: ImportProviderOption;
    conversationId?: string;
    discover?: 'codex' | 'claude';
    nextSession?: boolean;
    json?: boolean;
}
/** `omc session import <file>` or `omc session import --discover <kind>`: returns the process exit code. */
export declare function sessionImportCommand(file: string | undefined, options: SessionImportCommandOptions): Promise<number>;
