/** Heavy-check labels of Bash commands (scripts/lib/heavy-check.mjs). */

/**
 * The label of the first simple command in the command text that runs a test suite, a build or a type check, such as `npm test` or
 * `pytest`. Null when every command is light, or when the text cannot be read exactly.
 */
export function heavyCheckLabel(command: string): string | null;
