import { z } from 'zod';
import type { ToolDefinition } from './types.js';
import { type GeoipEnv } from './geoip/config.js';
import { type FetchLike, type MaxmindModule } from './geoip/db.js';
declare const ipLookupShape: {
    ips: z.ZodArray<z.ZodString, "many">;
};
export interface IpLookupToolOptions {
    /** Environment the settings are read from; defaults to process.env, read on every call. */
    readonly env?: GeoipEnv;
    /** Directory of the downloaded database; defaults to the geoip directory of the OMC config root. */
    readonly storeDir?: () => string;
    readonly fetchImpl?: FetchLike;
    readonly now?: () => number;
    /** Loads the maxmind package; defaults to a dynamic import, so the package loads on first use. */
    readonly loadMaxmind?: () => Promise<MaxmindModule>;
}
export declare function createIpLookupTool(options?: IpLookupToolOptions): ToolDefinition<typeof ipLookupShape>;
/** The tool as the opt-in registry lists it: the default settings, read from process.env when a lookup runs. */
export declare const ipLookupTool: ToolDefinition<{
    ips: z.ZodArray<z.ZodString, "many">;
}>;
export {};
