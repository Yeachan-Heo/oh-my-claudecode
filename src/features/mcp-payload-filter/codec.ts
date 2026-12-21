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

function encodeMatch(match: string, matcher: TermMatcher, regex: boolean): string {
  const token = /^\[\[x:([0-9a-fA-F]*)\]\]$/.exec(match);
  if (token !== null) {
    // A literal token in a regex keeps its regexp meaning and is not decoded: only the delimiters made here are escaped.
    if (regex) return match;
    const hex = token[1];
    if (hex.length > 0 && hex.length % 2 === 0 && matcher.whole.test(Buffer.from(hex, 'hex').toString('utf8'))) {
      return `${ESCAPED_TOKEN_PREFIX}${match.slice(TOKEN_PREFIX.length)}`;
    }
    return match;
  }
  if (match.length > TOKEN_PREFIX.length && match.endsWith(']]')) return match;
  if (match.length === TOKEN_PREFIX.length && match.toLowerCase() === TOKEN_PREFIX) {
    if (regex) return match;
    return match === TOKEN_PREFIX ? ESCAPED_TOKEN_PREFIX : match;
  }
  const opens = regex ? '\\[\\[x:' : TOKEN_PREFIX;
  const closes = regex ? '\\]\\]' : ']]';
  return `${opens}${Buffer.from(match, 'utf8').toString('hex')}${closes}`;
}

function encodeText(text: string, matcher: TermMatcher, regex: boolean): string {
  // Protect literal tokens that would decode under this matcher, and literal token prefixes, before introducing tokens.
  const pattern = new RegExp(`\\[\\[x:[0-9a-fA-F]*\\]\\]|\\[\\[x:|${matcher.occurrence.source}`, matcher.occurrence.flags);
  return text.replace(pattern, (match) => encodeMatch(match, matcher, regex));
}

/** Encodes the terms of an ordinary text. */
export function encodeString(text: string, matcher: TermMatcher): string {
  return encodeText(text, matcher, false);
}

/** Encodes the terms of a regular expression, escaping the delimiters of each token it generates so the regex still matches. */
export function encodeRegexString(text: string, matcher: TermMatcher): string {
  return encodeText(text, matcher, true);
}

export function decodeString(text: string, matcher: TermMatcher): string {
  const decoded = text.replace(TOKEN, (token, hex: string) => {
    if (hex.length === 0 || hex.length % 2 !== 0) return token;
    const content = Buffer.from(hex, 'hex').toString('utf8');
    return matcher.whole.test(content) ? content : token;
  });
  return decoded.split(ESCAPED_TOKEN_PREFIX).join(TOKEN_PREFIX);
}

const ESCAPED_TOKEN = /\\\[\\\[x:([0-9a-fA-F]*)\\\]\\\]/g;

/** Decodes the tokens of a regular expression written by encodeRegexString, with their escaped delimiters. */
export function decodeRegexString(text: string, matcher: TermMatcher): string {
  return text.replace(ESCAPED_TOKEN, (token, hex: string) => {
    if (hex.length === 0 || hex.length % 2 !== 0) return token;
    const content = Buffer.from(hex, 'hex').toString('utf8');
    return matcher.whole.test(content) ? content : token;
  });
}

function decodePointerSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~');
  } catch {
    return null;
  }
}

function encodePointerSegment(text: string): string {
  const pointer = text.replace(/~/g, '~0').replace(/\//g, '~1');
  let encoded = '';
  for (const char of pointer) {
    if (/^[A-Za-z0-9\-._~!$&'()*+,;=:@?]$/.test(char)) {
      encoded += char;
    } else {
      for (const byte of Buffer.from(char, 'utf8')) encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return encoded;
}

// A local JSON Pointer reference ("#/...") names schema members by their keys. Decode each segment with the URI fragment
// and JSON Pointer escaping rules, transform the segment as a key, then escape it again, so a reference to an encoded key
// stays valid. Other references are filtered as ordinary text.
function rewriteReference(ref: string, matcher: TermMatcher, encode: boolean): string {
  if (!ref.startsWith('#/')) return encode ? encodeString(ref, matcher) : decodeString(ref, matcher);
  let changed = false;
  const segments = ref.slice(2).split('/').map((raw) => {
    const decoded = decodePointerSegment(raw);
    if (decoded === null || PROTOCOL_KEYS.has(decoded) || /^(?:0|[1-9]\d*)$/.test(decoded)) return raw;
    const transformed = encode ? encodeString(decoded, matcher) : decodeString(decoded, matcher);
    if (transformed === decoded) return raw;
    changed = true;
    return encodePointerSegment(transformed);
  });
  return changed ? `#/${segments.join('/')}` : ref;
}

/** Encodes the terms of a local JSON Pointer $ref / $dynamicRef alongside the keys it names. */
export function encodeRefString(text: string, matcher: TermMatcher): string {
  return rewriteReference(text, matcher, true);
}

/** Decodes the terms of a local JSON Pointer $ref / $dynamicRef written by encodeRefString. */
export function decodeRefString(text: string, matcher: TermMatcher): string {
  return rewriteReference(text, matcher, false);
}

function isBinaryBlock(record: Record<string, unknown>): boolean {
  return record.type === 'image' || record.type === 'audio';
}

type MapContext =
  | 'root'
  | 'plain'
  | 'protocolParams'
  | 'protocolMeta'
  | 'resourceContents'
  | 'schema'
  | 'schemaMap'
  | 'schemaArray'
  | 'schemaRegex'
  | 'schemaRef'
  | 'patternProperties';

type TextKind = 'plain' | 'regex' | 'ref';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Base64 payloads are kept whole: a term match inside one would corrupt the bytes. */
function isBinaryField(record: Record<string, unknown>, key: string, context: MapContext): boolean {
  if (key === 'data') return isBinaryBlock(record);
  // `blob` is a base64 payload only in a BlobResourceContents object (or an EmbeddedResource's resource), never in ordinary tool data.
  return key === 'blob' && context === 'resourceContents' && typeof record.uri === 'string';
}

/** Correlation fields are opaque only where the MCP protocol carries them, not in application data that uses the same name. */
function isOpaqueField(key: string, context: MapContext): boolean {
  if (key === 'requestId') return context === 'root' || context === 'protocolParams';
  if (key === 'progressToken') return context === 'root' || context === 'protocolParams' || context === 'protocolMeta';
  return false;
}

const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const SCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_KEYS = new Set([
  'items', 'additionalProperties', 'additionalItems', 'contains', 'propertyNames', 'if', 'then', 'else', 'not',
  'unevaluatedProperties', 'unevaluatedItems', 'contentSchema',
]);
const SCHEMA_ROOT_KEYS = new Set(['inputSchema', 'outputSchema', 'requestedSchema']);

function childContextOf(record: Record<string, unknown>, key: string, item: unknown, context: MapContext): MapContext {
  if (context === 'schema') {
    if (key === 'patternProperties') return isObject(item) ? 'patternProperties' : 'plain';
    if (key === 'pattern' && typeof item === 'string') return 'schemaRegex';
    if ((key === '$ref' || key === '$dynamicRef') && typeof item === 'string') return 'schemaRef';
    if (SCHEMA_MAP_KEYS.has(key)) return isObject(item) ? 'schemaMap' : 'plain';
    if (SCHEMA_ARRAY_KEYS.has(key) || (key === 'items' && Array.isArray(item))) return 'schemaArray';
    if (SCHEMA_KEYS.has(key)) return isObject(item) ? 'schema' : 'plain';
    return 'plain';
  }
  if (context === 'schemaMap') return isObject(item) ? 'schema' : 'plain';
  if (context === 'patternProperties') return isObject(item) ? 'schema' : 'plain';
  if (context === 'schemaArray') return 'plain';
  if (SCHEMA_ROOT_KEYS.has(key)) return isObject(item) ? 'schema' : 'plain';
  if (context === 'root') {
    if (key === 'params' && isObject(item)) return 'protocolParams';
    if (key === '_meta' && isObject(item)) return 'protocolMeta';
    if (key === 'contents' && Array.isArray(item)) return 'resourceContents';
  }
  if (context === 'protocolParams' && key === '_meta' && isObject(item)) return 'protocolMeta';
  if (key === 'resource' && record.type === 'resource' && isObject(item)) return 'resourceContents';
  return 'plain';
}

function longestString(value: unknown, length = 0): number {
  if (typeof value === 'string') return Math.max(length, value.length);
  if (Array.isArray(value)) return value.reduce<number>((max, item) => longestString(item, max), length);
  if (isObject(value)) return Object.values(value).reduce<number>((max, item) => longestString(item, max), length);
  return length;
}

/** Keeps schema constraints satisfiable after string enum/const/default/example values grow into encoded tokens. */
function adjustSchemaConstraints(record: Record<string, unknown>, out: Record<string, unknown>): void {
  if (typeof record.maxLength !== 'number') return;
  let needed = 0;
  const outEnum = out.enum;
  if (Array.isArray(outEnum)) needed = Math.max(needed, longestString(outEnum));
  for (const key of ['const', 'default', 'examples'] as const) {
    const value = out[key];
    if (value !== undefined) needed = Math.max(needed, longestString(value));
  }
  if (needed <= record.maxLength) return;
  // Keep the property a plain own data property, as every other decoded/encoded key.
  Object.defineProperty(out, 'maxLength', { value: needed, enumerable: true, writable: true, configurable: true });
}

function mapValue(value: unknown, transform: (text: string, kind: TextKind) => string, context: MapContext = 'root'): unknown {
  if (typeof value === 'string') {
    const kind: TextKind = context === 'schemaRegex' ? 'regex' : context === 'schemaRef' ? 'ref' : 'plain';
    return transform(value, kind);
  }
  if (Array.isArray(value)) {
    const itemContext: MapContext = context === 'schemaArray' ? 'schema' : context;
    return value.map((item) => mapValue(item, transform, itemContext));
  }
  if (isObject(value)) {
    const record = value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      const outKey = PROTOCOL_KEYS.has(key) ? key : transform(key, context === 'patternProperties' ? 'regex' : 'plain');
      const childContext = childContextOf(record, key, item, context);
      const keepWhole = typeof item === 'string' && (isOpaqueField(key, context) || isBinaryField(record, key, context));
      const outValue = keepWhole ? item : mapValue(item, transform, childContext);
      // Define the key as an own data property so an own `__proto__` key stays a field instead of changing the prototype.
      Object.defineProperty(out, outKey, { value: outValue, enumerable: true, writable: true, configurable: true });
    }
    if (context === 'schema') adjustSchemaConstraints(record, out);
    return out;
  }
  return value;
}

/**
 * Encodes every string in a payload, including object keys, except a protocol key. A base64 string under `blob` of a resource
 * content, or under `data` of an image or audio block, is kept whole; an object there is filtered like any other value.
 */
export function encodeValue(value: unknown, matcher: TermMatcher): unknown {
  return mapValue(value, (text, kind) => (
    kind === 'regex' ? encodeRegexString(text, matcher) : kind === 'ref' ? encodeRefString(text, matcher) : encodeString(text, matcher)
  ));
}

/** Decodes every string in a payload, including object keys, except a protocol key (see encodeValue). */
export function decodeValue(value: unknown, matcher: TermMatcher): unknown {
  return mapValue(value, (text, kind) => (
    kind === 'regex' ? decodeRegexString(text, matcher) : kind === 'ref' ? decodeRefString(text, matcher) : decodeString(text, matcher)
  ));
}
