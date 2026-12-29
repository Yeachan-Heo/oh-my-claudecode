/**
 * The `guard-set` and `policy` adapters of the feature panel: the switch files of the tool policies (`omc tool-policy`). `read`
 * parses the files and starts no program. `apply` runs `omc tool-policy` in a child process, at the same site, so the file it
 * writes is the one `read` sees. A disable is refused before the command runs when a project or local file still enables one of
 * the rules: the command would refuse it too. The message gives that cause and does not name the file.
 */
import type { FeatureAdapter } from '../types.js';
import { type SiteOf } from './command.js';
/** The guard set: its rules are enabled together in observe mode, so they log what they would refuse. */
export declare function guardSetAdapter(siteOf?: SiteOf): FeatureAdapter;
/** One catalog policy, switched in the user's switch file. */
export declare function policyAdapter(siteOf?: SiteOf): FeatureAdapter;
