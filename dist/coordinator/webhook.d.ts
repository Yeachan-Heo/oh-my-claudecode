/** The webhook address from the environment, or undefined when none is set. Throws webhook_url_refused for an unsafe one. */
export declare function webhookTargetOf(env: NodeJS.ProcessEnv): string | undefined;
/**
 * Sets the position of each key that has none yet to its current end, so a first start does not post the rows already in
 * the logs. A key that has a position keeps it, so rows written while no server ran are posted by the next one. A key first
 * seen later starts at 0: all of its rows are new. Throws when the cursor lock stays held by another process.
 */
export declare function seedWebhookCursors(url: string, keys: string[]): Promise<void>;
/**
 * Posts the rows of each key that are newer than the shared position for this url. Returns the number of rows posted by
 * this run. A run that overlaps a run still posting in this process returns 0 at once.
 */
export declare function deliverWebhookEvents(url: string, keys: string[]): Promise<number>;
