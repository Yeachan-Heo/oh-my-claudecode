/** @deprecated no replacement; removal in the next major */
export interface NonInteractiveEnvConfig {
    disabled?: boolean;
}
/**
 * Shell hook interface for command interception
 * @deprecated no replacement; removal in the next major
 */
export interface ShellHook {
    name: string;
    beforeCommand?(command: string): Promise<{
        command: string;
        warning?: string;
    }>;
}
