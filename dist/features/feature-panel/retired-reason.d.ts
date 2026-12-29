/**
 * The reason of a retired setting in the feature panel: its row of the retired table, src/config/retired-keys.ts, says what to
 * use instead and what the replacement does not do. The entries call this with the table's name, so the panel and the
 * session notice print the same text.
 */
/** The reason of one retired name (a dotted config path or an environment variable). Throws for a name the table does not hold. */
export declare function retiredReason(name: string): string;
