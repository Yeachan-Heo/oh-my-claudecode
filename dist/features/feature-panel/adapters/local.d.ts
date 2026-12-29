/**
 * The `telemetry`, `hud` and `wait` adapters of the feature panel. They act on files and on the OMC state directory, not on
 * the session. `telemetry` writes its key through config-store. `hud` runs scripts/hud-setup.mjs to turn the HUD on, and turns
 * it off by removing only its own statusLine under the settings.json lock. `wait` runs `omc wait daemon` in a child process.
 */
import type { FeatureAdapter } from '../types.js';
import { type SiteOf } from './command.js';
/** Resolved on use, because importing the installer module reads its package.json. */
export declare function hudSetupPath(): string;
export declare function settingsMergePath(): string;
export declare const telemetryAdapter: FeatureAdapter;
export declare const hudAdapter: FeatureAdapter;
export declare function waitAdapter(siteOf?: SiteOf): FeatureAdapter;
