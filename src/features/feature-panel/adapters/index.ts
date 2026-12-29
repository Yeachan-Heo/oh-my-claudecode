/**
 * The adapters of the feature panel, one for each adapter name a `Switch` can use. `createAdapters` takes the site the commands
 * run in, so a test can point them at its own project and home; the panel uses `ADAPTERS`.
 */

import type { AdapterName, FeatureAdapter } from '../types.js';
import { browserAdapter } from './browser.js';
import { defaultSite, type SiteOf } from './command.js';
import { guardSetAdapter, policyAdapter } from './policies.js';
import { guiAdapter, mobileAdapter } from './servers.js';
import { hudAdapter, telemetryAdapter, waitAdapter } from './local.js';

export function createAdapters(siteOf: SiteOf = defaultSite): Record<AdapterName, FeatureAdapter> {
  return {
    browser: browserAdapter,
    'guard-set': guardSetAdapter(siteOf),
    policy: policyAdapter(siteOf),
    mobile: mobileAdapter(siteOf),
    gui: guiAdapter(siteOf),
    telemetry: telemetryAdapter,
    hud: hudAdapter,
    wait: waitAdapter(siteOf),
  };
}

export const ADAPTERS: Record<AdapterName, FeatureAdapter> = createAdapters();
