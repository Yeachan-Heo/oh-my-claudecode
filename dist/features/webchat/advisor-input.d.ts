/**
 * Loads the path rules and the redaction of the advisor input builder, scripts/provider/lib/advisor-input.cjs.
 * It is a plain CommonJS file in the package scripts/, found from the package root the same way the ask command
 * finds its scripts: beside the bundle (bridge/cli.cjs) or in an ancestor of dist/ or src/.
 */
export interface AdvisorInputLib {
    verifyPath(raw: string, base: string, options: {
        env: NodeJS.ProcessEnv;
    }): {
        real?: string;
        refusal?: string;
    };
    /** The refusal reason of a path that may be written, or null. rel is relative to the repository root, slash-separated. */
    writeRefusal(raw: string, rel: string, env?: NodeJS.ProcessEnv): string | null;
    /** The secrets the patterns find in text, each as the exact text it matches (at most 50 distinct). */
    secretsInText(text: string): string[];
    /** The text with the secrets masked as [REDACTED]: the credential shapes of redact.cjs and the secret patterns of the advisor input. */
    maskSecrets(text: string): string;
    caps(env: NodeJS.ProcessEnv): {
        input: number;
    };
}
/** The loaded module, loaded once. */
export declare function loadAdvisorInput(): AdvisorInputLib;
