/**
 * The adapters of the feature panel, one for each adapter name a `Switch` can use. `createAdapters` takes the site the commands
 * run in, so a test can point them at its own project and home; the panel uses `ADAPTERS`.
 */
import type { AdapterName, FeatureAdapter } from '../types.js';
import { type SiteOf } from './command.js';
export declare function createAdapters(siteOf?: SiteOf): Record<AdapterName, FeatureAdapter>;
export declare const ADAPTERS: Record<AdapterName, FeatureAdapter>;
