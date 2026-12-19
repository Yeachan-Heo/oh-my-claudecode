import { existsSync, readFileSync } from 'fs';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { createTermMatcher, type Term, type TermMatcher } from './codec.js';

export const MCP_PAYLOAD_FILTER_CONFIG_FILE = 'mcp-payload-filter.json';

export interface LoadMcpPayloadFilterOptions {
  candidates: string[];
  env: NodeJS.ProcessEnv;
}

function isSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_MCP_PAYLOAD_FILTER === '1';
}

export function defaultMcpPayloadFilterCandidates(): string[] {
  return getGlobalOmcConfigCandidates(MCP_PAYLOAD_FILTER_CONFIG_FILE);
}

function parseTerms(raw: unknown, file: string): Term[] {
  if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as { terms?: unknown }).terms)) {
    throw new Error(`${file}: "terms" must be an array`);
  }
  return (raw as { terms: unknown[] }).terms.map((term) => {
    const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    if (isText(term)) return term;
    if (Array.isArray(term) && term.length > 0 && term.every(isText)) return term;
    throw new Error(`${file}: each entry of "terms" must be a non-empty string or a non-empty list of non-empty strings`);
  });
}

/**
 * Returns the matcher for the proxy, or null when filtering is off: the
 * switch is not set to "1", no config file exists, or the term list is empty.
 */
export function loadMcpPayloadFilterMatcher(options: LoadMcpPayloadFilterOptions): TermMatcher | null {
  if (!isSwitchOn(options.env)) return null;
  const file = options.candidates.find((candidate) => existsSync(candidate));
  if (file === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return createTermMatcher(parseTerms(raw, file));
}
