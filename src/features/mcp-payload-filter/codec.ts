/**
 * Stateless term codec for MCP payload filtering.
 *
 * Each configured term that occurs in a text is replaced with
 * `[[x:<hex of its UTF-8 bytes>]]`. The token carries the original bytes, so
 * a client that sends the token back gets the exact text restored without a
 * session map. Tokens whose content matches no configured term are left as
 * they are.
 *
 * Adapted from the MCP model-payload filtering design in qwen-code
 * (Apache-2.0, docs/design/mcp-payload-filter.md).
 */

export type Term = string | string[];

export interface TermMatcher {
  /** Matches every occurrence of a configured term (case-insensitive). */
  readonly occurrence: RegExp;
  /** Matches a complete decoded token content. */
  readonly whole: RegExp;
}

const TOKEN = /\[\[x:([0-9a-fA-F]*)\]\]/g;
const TOKEN_PREFIX = '[[x:';
const ESCAPED_TOKEN_PREFIX = '[[x::';

/**
 * Words of the MCP messages: keys (`tools`, `content`, `inputSchema`), discriminator values (`text`, `image`) and JSON Schema
 * words. A key that is one of these words is never rewritten, so the client still finds it. A term inside one of them is
 * reported when the config loads (config.ts); a value that equals one is still filtered.
 */
export const MCP_PROTOCOL_WORDS: readonly string[] = [
  'jsonrpc', 'id', 'method', 'params', 'result', 'error', 'code', 'message', 'data', 'name', 'version', 'type', 'text',
  'uri', 'mimeType', 'blob', 'content', 'isError', 'structuredContent', 'tools', 'tool', 'resources', 'prompts',
  'description', 'inputSchema', 'outputSchema', 'arguments', 'annotations', 'capabilities', 'protocolVersion',
  'serverInfo', 'clientInfo', 'nextCursor', 'role', 'input', 'output',
  'properties', 'required', 'items', 'enum', 'title', 'default', 'object', 'string', 'number', 'boolean', 'array', 'integer',
  'image', 'audio', 'resource', 'resource_link', '_meta', 'instructions', 'listChanged', 'progressToken', 'level', 'logger',
  'cursor', 'messages', 'model', 'stopReason', 'uriTemplate', 'resourceTemplates', 'size', 'audience', 'priority',
  // Remaining MCP message fields and opaque correlation fields.
  'contents', 'requestId', 'progress', 'total', 'roots', 'root', 'prompt', 'hints', 'costPriority', 'speedPriority',
  'intelligencePriority', 'modelPreferences', 'maxTokens', 'temperature', 'stopSequences', 'includeContext', 'metadata',
  'systemPrompt', 'ref', 'argument', 'values', 'hasMore', 'completion', 'requestedSchema', 'url', 'icons', 'websiteUrl',
  'author', 'registry', 'execution', 'taskSupport', 'lastModified',
  // JSON Schema keywords.
  '$schema', '$id', '$ref', '$defs', '$anchor', '$dynamicRef', '$dynamicAnchor', '$comment', 'definitions',
  'additionalProperties', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'pattern', 'patternProperties',
  'propertyNames', 'additionalItems', 'prefixItems', 'contains', 'minContains', 'maxContains', 'minItems', 'maxItems',
  'uniqueItems', 'minProperties', 'maxProperties', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'multipleOf', 'maximum', 'exclusiveMaximum', 'minimum', 'exclusiveMinimum', 'maxLength', 'minLength', 'format',
  'contentEncoding', 'contentMediaType', 'contentSchema', 'examples', 'readOnly', 'writeOnly', 'deprecated', 'const',
  'unevaluatedProperties', 'unevaluatedItems', 'nullable', 'example',
];

const PROTOCOL_KEYS: ReadonlySet<string> = new Set(MCP_PROTOCOL_WORDS);
const OPAQUE_VALUE_KEYS: ReadonlySet<string> = new Set(['requestId', 'progressToken']);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termPattern(term: Term): string {
  if (typeof term === 'string') return escapeRegExp(term);
  // A part list also matches its parts joined by nothing, '-', '_' or a space.
  return term.map(escapeRegExp).join('[-_ ]?');
}

/** Returns null when there are no terms, so callers can pass text through. */
export function createTermMatcher(terms: Term[]): TermMatcher | null {
  if (terms.length === 0) return null;
  const alternation = terms
    .map(termPattern)
    .sort((a, b) => b.length - a.length)
    .join('|');
  return {
    occurrence: new RegExp(alternation, 'giu'),
    whole: new RegExp(`^(?:${alternation})$`, 'iu'),
  };
}

export function encodeString(text: string, matcher: TermMatcher): string {
  // Protect literal tokens that would decode under this matcher, and literal token prefixes, before introducing tokens.
  const pattern = new RegExp(`\\[\\[x:[0-9a-fA-F]*\\]\\]|\\[\\[x:|${matcher.occurrence.source}`, matcher.occurrence.flags);
  return text.replace(pattern, (match) => {
    const token = /^\[\[x:([0-9a-fA-F]*)\]\]$/.exec(match);
    if (token !== null) {
      const hex = token[1];
      if (hex.length > 0 && hex.length % 2 === 0 && matcher.whole.test(Buffer.from(hex, 'hex').toString('utf8'))) {
        return `${ESCAPED_TOKEN_PREFIX}${match.slice(TOKEN_PREFIX.length)}`;
      }
      return match;
    }
    if (match.length > TOKEN_PREFIX.length && match.endsWith(']]')) return match;
    if (match.length === TOKEN_PREFIX.length && match.toLowerCase() === TOKEN_PREFIX) return match === TOKEN_PREFIX ? ESCAPED_TOKEN_PREFIX : match;
    return `[[x:${Buffer.from(match, 'utf8').toString('hex')}]]`;
  });
}

export function decodeString(text: string, matcher: TermMatcher): string {
  const decoded = text.replace(TOKEN, (token, hex: string) => {
    if (hex.length === 0 || hex.length % 2 !== 0) return token;
    const content = Buffer.from(hex, 'hex').toString('utf8');
    return matcher.whole.test(content) ? content : token;
  });
  return decoded.split(ESCAPED_TOKEN_PREFIX).join(TOKEN_PREFIX);
}

function isBinaryBlock(record: Record<string, unknown>): boolean {
  return record.type === 'image' || record.type === 'audio';
}

type MapContext = 'resourceContents' | null;

/** Base64 payloads are kept whole: a term match inside one would corrupt the bytes. */
function isBinaryField(record: Record<string, unknown>, key: string, context: MapContext): boolean {
  if (key === 'data') return isBinaryBlock(record);
  // `blob` is a base64 payload only in a BlobResourceContents object (or an EmbeddedResource's resource), never in ordinary tool data.
  return key === 'blob' && context === 'resourceContents' && typeof record.uri === 'string';
}

function mapValue(value: unknown, transform: (text: string) => string, context: MapContext = null): unknown {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map((item) => mapValue(item, transform, context));
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      const outKey = PROTOCOL_KEYS.has(key) ? key : transform(key);
      const childContext: MapContext = key === 'contents' && Array.isArray(item)
        ? 'resourceContents'
        : key === 'resource' && record.type === 'resource' && item !== null && typeof item === 'object' && !Array.isArray(item)
          ? 'resourceContents'
          : null;
      const keepWhole = typeof item === 'string' && (OPAQUE_VALUE_KEYS.has(key) || isBinaryField(record, key, context));
      const outValue = keepWhole ? item : mapValue(item, transform, childContext);
      // Define the key as an own data property so an own `__proto__` key stays a field instead of changing the prototype.
      Object.defineProperty(out, outKey, { value: outValue, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

/**
 * Encodes every string in a payload, including object keys, except a protocol key. A base64 string under `blob` of a resource
 * content, or under `data` of an image or audio block, is kept whole; an object there is filtered like any other value.
 */
export function encodeValue(value: unknown, matcher: TermMatcher): unknown {
  return mapValue(value, (text) => encodeString(text, matcher));
}

/** Decodes every string in a payload, including object keys, except a protocol key (see encodeValue). */
export function decodeValue(value: unknown, matcher: TermMatcher): unknown {
  return mapValue(value, (text) => decodeString(text, matcher));
}
