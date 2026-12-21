import { existsSync, readFileSync } from 'fs';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { createTermMatcher, MCP_PROTOCOL_WORDS } from './codec.js';
export const MCP_PAYLOAD_FILTER_CONFIG_FILE = 'mcp-payload-filter.json';
function isSwitchOn(env) {
    return env.OMC_MCP_PAYLOAD_FILTER === '1';
}
function protocolWordOf(term) {
    const lower = term.toLowerCase();
    return MCP_PROTOCOL_WORDS.find((word) => word.toLowerCase().includes(lower));
}
export function defaultMcpPayloadFilterCandidates() {
    return getGlobalOmcConfigCandidates(MCP_PAYLOAD_FILTER_CONFIG_FILE);
}
function parseTerms(raw, file, notice) {
    if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.terms)) {
        throw new Error(`${file}: "terms" must be an array`);
    }
    return raw.terms.map((term) => {
        const isText = (value) => typeof value === 'string' && value.length > 0;
        const checked = (text) => {
            const word = protocolWordOf(text);
            if (word !== undefined) {
                notice(`${file}: the term "${text}" is inside the MCP word "${word}"; a value that holds it is encoded, and the client may not read the reply.`);
            }
            return text;
        };
        if (isText(term))
            return checked(term);
        if (Array.isArray(term) && term.length > 0 && term.every(isText))
            return term.map(checked);
        throw new Error(`${file}: each entry of "terms" must be a non-empty string or a non-empty list of non-empty strings`);
    });
}
/**
 * Returns the matcher for the proxy, or null when filtering is off: the
 * switch is not set to "1", no config file exists, or the term list is empty.
 * A config file that exists but does not filter is reported through onNotice, so the traffic is not unfiltered in silence.
 */
export function loadMcpPayloadFilterMatcher(options) {
    const notice = options.onNotice ?? (() => undefined);
    const file = options.candidates.find((candidate) => existsSync(candidate));
    if (file === undefined)
        return null;
    if (!isSwitchOn(options.env)) {
        notice(`${file} exists, but OMC_MCP_PAYLOAD_FILTER is not 1: forwarding traffic unfiltered.`);
        return null;
    }
    let raw;
    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch (error) {
        throw new Error(`${file}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const matcher = createTermMatcher(parseTerms(raw, file, notice));
    if (matcher === null)
        notice(`${file} has no terms: forwarding traffic unfiltered.`);
    return matcher;
}
