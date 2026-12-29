/** A websocket subscription read from `eventWatch.subscriptions[]`. */
export interface SubscriptionConfig {
    name: string;
    /** Name of the environment variable that holds the endpoint URL; the URL itself never lives in the config. */
    endpointEnv: string;
    /** A frame passes when the value at `pointer` equals `value`. */
    filter: {
        pointer: string;
        value: unknown;
    };
    /** JSON pointers copied from a passing frame to the adapter's stdin. */
    projection: string[];
    /** Program and arguments of the adapter. Its environment is empty. */
    adapter: string[];
}
export interface EventWatchConfig {
    tmuxKeywords: string[];
    subscriptions: SubscriptionConfig[];
}
/**
 * Reads the `eventWatch` section of `.omc-config.json`. A missing file or
 * section gives empty settings; a malformed value is an error that names its path.
 */
export declare function readEventWatchConfig(file?: string): EventWatchConfig;
