import { existsSync, readFileSync } from 'fs';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { createTermMatcher, type Term, type TermMatcher } from './codec.js';

export const MCP_PAYLOAD_FILTER_CONFIG_FILE = 'mcp-payload-filter.json';

export interface LoadMcpPayloadFilterOptions {
  candidates: string[];
  env: NodeJS.ProcessEnv;
  /** Told why the filter is off although a config file exists, and about a term that overlaps a protocol word. */
  onNotice?: (message: string) => void;
}

/**
 * Words of the MCP messages the codec must leave readable: keys (`tools`, `content`) and discriminator values (`text`,
 * `tool`). Encoding a term that is inside one of them breaks the reply, so a term that overlaps one is reported.
 */
const PROTOCOL_WORDS = [
  'jsonrpc', 'id', 'method', 'params', 'result', 'error', 'code', 'message', 'data', 'name', 'version', 'type', 'text',
  'uri', 'mimeType', 'blob', 'content', 'isError', 'structuredContent', 'tools', 'tool', 'resources', 'prompts',
  'description', 'inputSchema', 'outputSchema', 'arguments', 'annotations', 'capabilities', 'protocolVersion',
  'serverInfo', 'clientInfo', 'nextCursor', 'role', 'input', 'output',
];

function isSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_MCP_PAYLOAD_FILTER === '1';
}

function protocolWordOf(term: string): string | undefined {
  const lower = term.toLowerCase();
  return PROTOCOL_WORDS.find((word) => word.toLowerCase().includes(lower));
}

export function defaultMcpPayloadFilterCandidates(): string[] {
  return getGlobalOmcConfigCandidates(MCP_PAYLOAD_FILTER_CONFIG_FILE);
}

function parseTerms(raw: unknown, file: string, notice: (message: string) => void): Term[] {
  if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as { terms?: unknown }).terms)) {
    throw new Error(`${file}: "terms" must be an array`);
  }
  return (raw as { terms: unknown[] }).terms.map((term) => {
    const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    const checked = (text: string): string => {
      const word = protocolWordOf(text);
      if (word !== undefined) {
        notice(`${file}: the term "${text}" is inside the MCP word "${word}"; the proxy encodes it there too, and the client may not read the reply.`);
      }
      return text;
    };
    if (isText(term)) return checked(term);
    if (Array.isArray(term) && term.length > 0 && term.every(isText)) return term.map(checked);
    throw new Error(`${file}: each entry of "terms" must be a non-empty string or a non-empty list of non-empty strings`);
  });
}

/**
 * Returns the matcher for the proxy, or null when filtering is off: the
 * switch is not set to "1", no config file exists, or the term list is empty.
 * A config file that exists but does not filter is reported through onNotice, so the traffic is not unfiltered in silence.
 */
export function loadMcpPayloadFilterMatcher(options: LoadMcpPayloadFilterOptions): TermMatcher | null {
  const notice = options.onNotice ?? (() => undefined);
  const file = options.candidates.find((candidate) => existsSync(candidate));
  if (file === undefined) return null;
  if (!isSwitchOn(options.env)) {
    notice(`${file} exists, but OMC_MCP_PAYLOAD_FILTER is not 1: forwarding traffic unfiltered.`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const matcher = createTermMatcher(parseTerms(raw, file, notice));
  if (matcher === null) notice(`${file} has no terms: forwarding traffic unfiltered.`);
  return matcher;
}
