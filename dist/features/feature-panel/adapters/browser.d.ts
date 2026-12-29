/**
 * The `browser` adapter of the feature panel: the user-scope MCP server `omc-browser` that `scripts/browser-mcp.mjs enable`
 * registers. `read` looks at claude's config file and starts no program. `apply` runs the launcher's enable or disable in a
 * child process and returns a short message; the launcher's output is not shown, because it can name values from the file.
 */
import type { FeatureAdapter } from '../types.js';
export declare const NOTE: {
    unreadable: string;
    transport: string;
    variables: string;
    command: string;
    args: string;
    otherScript: string;
};
/** The launcher of this install. Resolved on use, because importing the installer module reads its package.json. */
export declare function browserLauncherPath(): string;
/**
 * The profile the registered omc-browser entry runs with: the value after --profile in its args. Undefined when no entry names one,
 * or when the claude config file cannot be read.
 */
export declare function registeredBrowserProfile(): string | undefined;
export declare const browserAdapter: FeatureAdapter;
