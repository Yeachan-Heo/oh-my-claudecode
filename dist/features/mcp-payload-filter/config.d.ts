import { type TermMatcher } from './codec.js';
export declare const MCP_PAYLOAD_FILTER_CONFIG_FILE = "mcp-payload-filter.json";
export interface LoadMcpPayloadFilterOptions {
    candidates: string[];
    env: NodeJS.ProcessEnv;
    /** Told why the filter is off although a config file exists, and about a term that overlaps a protocol word. */
    onNotice?: (message: string) => void;
}
export declare function defaultMcpPayloadFilterCandidates(): string[];
/**
 * Returns the matcher for the proxy, or null when filtering is off: the
 * switch is not set to "1", no config file exists, or the term list is empty.
 * A config file that exists but does not filter is reported through onNotice, so the traffic is not unfiltered in silence.
 */
export declare function loadMcpPayloadFilterMatcher(options: LoadMcpPayloadFilterOptions): TermMatcher | null;
