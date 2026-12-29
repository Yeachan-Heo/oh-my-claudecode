/**
 * The reason of a retired setting in the feature panel: its row of the retired table, src/config/retired-keys.ts, says what to
 * use instead and what the replacement does not do. The entries call this with the table's name, so the panel and the
 * session notice print the same text.
 */

import { RETIRED_KEYS } from '../../config/retired-keys.js';

/** The reason of one retired name (a dotted config path or an environment variable). Throws for a name the table does not hold. */
export function retiredReason(name: string): string {
  const row = RETIRED_KEYS.find((entry) => entry.names.includes(name));
  if (row === undefined) throw new Error(`${name} is not a retired setting in src/config/retired-keys.ts`);
  return `Retired (src/config/retired-keys.ts): use ${row.replacement}. ${row.notReplaced}`;
}
