/**
 * Smithery MCP registry client: keyword search and server details.
 *
 * Ported from gajae-code packages/coding-agent/src/runtime-mcp/smithery-registry.ts (MIT).
 * Requests carry a 15 s timeout, responses are capped at 2 MB, and the API key
 * (when given) is sent only as an Authorization Bearer header.
 */

import { SECRET_KEY_SUFFIX } from '../features/backup/constants.js';
import { validatePublicHttpUrl, type AddressResolver } from '../utils/ssrf-guard.js';

const SMITHERY_REGISTRY_BASE_URL = 'https://registry.smithery.ai';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_PAGES = 3;
// Detail requests run this many at a time, so one search cannot open hundreds of connections at once.
const DETAIL_BATCH_SIZE = 8;
const MAX_METADATA_LENGTH = 500;
// Control and format characters (\p{Cc}, \p{Cf}) can move the cursor or hide text in a terminal line, so names and keys carrying them are refused.
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

type SmitherySearchEntry = {
  id?: string;
  qualifiedName?: string;
  namespace?: string;
  slug?: string;
  displayName?: string;
  description?: string;
  score?: number;
  useCount?: number;
  homepage?: string;
  verified?: boolean;
  isDeployed?: boolean;
  createdAt?: string;
};

export type SmitheryConnection = {
  type?: 'http' | 'stdio';
  deploymentUrl?: string;
  configSchema?: SmitheryConfigSchema;
};

type SmitheryConfigSchema = {
  type?: string;
  required?: string[];
  properties?: Record<string, SmitheryConfigProperty>;
};

type SmitheryConfigProperty = {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  format?: string;
};

type SmitheryServerDetails = {
  qualifiedName?: string;
  displayName?: string;
  description?: string;
  remote?: boolean;
  connections?: SmitheryConnection[];
  tools?: unknown;
};

type SmitheryToolDefinition = {
  name?: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
  };
};

export type SmitheryInputType = 'string' | 'number' | 'boolean';

export interface SmitheryRequiredInput {
  key: string;
  label: string;
  type: SmitheryInputType;
  required: boolean;
  defaultValue?: string;
  description?: string;
  enumValues?: string[];
  sensitive: boolean;
}

/**
 * A server entry in the shape the OMC MCP registry stores: a direct `http`
 * connection, or a stdio launch through the Smithery CLI.
 */
export type SmitheryServerConfig =
  | { type: 'http'; url: string }
  | { command: string; args: string[] };

export interface SmitherySearchResult {
  id: string;
  name: string;
  score?: number;
  useCount: number;
  display: {
    displayName: string;
    description: string;
    useCount: number;
    verified: boolean;
    deployed: boolean;
    transport: string;
    connectionType: string;
    createdAt?: string;
    homepage?: string;
    tools: Array<{ name: string; description?: string; params: string[] }>;
  };
  sourceType: 'remote' | 'package';
  config: SmitheryServerConfig;
  warnings: string[];
  requiredInputs: SmitheryRequiredInput[];
}

export interface SmitherySearchOptions {
  limit?: number;
  apiKey?: string;
  /** Resolves host names for the public-address check of direct http deployments. */
  resolver?: AddressResolver;
  /** Called with the identity and message of an entry whose details could not be read; the entry is skipped. */
  onDetailError?: (identity: string, message: string) => void;
}

export class SmitheryRegistryError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'SmitheryRegistryError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampLimit(limit: number | undefined): number {
  if (!limit || Number.isNaN(limit)) return 20;
  if (limit < 1) return 1;
  if (limit > 100) return 100;
  return Math.trunc(limit);
}

/** Every whitespace-separated word of the query must appear in the name, display name or description. */
function matchesQuery(query: string, entry: SmitherySearchEntry): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return true;
  const fields = [entry.displayName, entry.qualifiedName, entry.description].map((field) => field?.toLowerCase() ?? '');
  return words.every((word) => fields.some((field) => field.includes(word)));
}

function resolveDetailPathCandidates(entry: SmitherySearchEntry): string[] {
  const candidates: string[] = [];
  const pushUnique = (value: string | undefined): void => {
    if (value && !candidates.includes(value) && serverPathSegments(value) !== null) candidates.push(value);
  };

  if (entry.namespace && entry.slug) {
    pushUnique(`${entry.namespace}/${entry.slug}`);
  }
  if (entry.slug) {
    pushUnique(entry.slug);
  }
  const qualifiedName = entry.qualifiedName?.trim();
  if (qualifiedName) {
    pushUnique(qualifiedName.replace(/^@/, ''));
  }
  return candidates;
}

function getEntryIdentityKey(entry: SmitherySearchEntry): string | null {
  const candidates = resolveDetailPathCandidates(entry);
  if (candidates.length > 0) return candidates[0] ?? null;
  if (entry.id) return `id:${entry.id}`;
  return null;
}

function normalizeQualifiedName(value: string): string {
  return value.startsWith('@') ? value : `@${value}`;
}

/**
 * The segments of a server path, or null when a segment is empty, `.` or `..`, decodes to one of them (`%2e%2e`), or
 * holds a slash or backslash after decoding. Checked before any address is built, so a name cannot leave `/servers/`.
 */
function serverPathSegments(path: string): string[] | null {
  const segments = path.split('/');
  for (const segment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return null;
    }
  }
  return segments;
}

/** True for `@owner/server` or `owner/server` whose two segments pass serverPathSegments. */
export function isValidSmitheryQualifiedName(value: string): boolean {
  const body = value.startsWith('@') ? value.slice(1) : value;
  const parts = body.split('/');
  return parts.length === 2 && parts.every((part) => /^\S+$/.test(part)) && serverPathSegments(body) !== null;
}

function scalarToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function unknownToString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** Registry text for display: control and format characters become spaces, whitespace is collapsed and the length is capped. */
function safeMetadataValue(value: unknown): string | undefined {
  const raw = unknownToString(value);
  if (!raw) return undefined;
  const normalized = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_METADATA_LENGTH);
  return normalized.length > 0 ? normalized : undefined;
}

function toDateLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().slice(0, 10);
}

function getToolsList(tools: unknown): SmitherySearchResult['display']['tools'] {
  if (!Array.isArray(tools)) return [];
  const output: SmitherySearchResult['display']['tools'] = [];
  for (const item of tools) {
    const tool = item as SmitheryToolDefinition;
    const name = safeMetadataValue(tool.name);
    if (!name) continue;
    const description = safeMetadataValue(tool.description);
    const params = tool.inputSchema?.properties
      ? Object.keys(tool.inputSchema.properties)
          .map((key) => safeMetadataValue(key))
          .filter((key): key is string => key !== undefined)
      : [];
    output.push({ name, description, params });
  }
  return output;
}

function getInputType(propertyType: string | undefined): SmitheryInputType {
  if (propertyType === 'number' || propertyType === 'integer') return 'number';
  if (propertyType === 'boolean') return 'boolean';
  return 'string';
}

// Key names of credentials that do not end in a credential word (private_key_pem, database_url, ...); the
// shared suffix list in features/backup covers the rest. A word that is or starts or ends with `dsn` counts, see hasDsnWord.
const SENSITIVE_INPUT_KEY =
  /(api[_-]?key|token|secret|password|passwd|passphrase|private[_-]?key|access[_-]?key|credential|authorization|cookie|connection[_-]?string|database[_-]?url)/i;

// Names ending in `key` that hold no credential; the shared suffix list would otherwise mark them as secrets.
const NON_SECRET_KEY_NAME = /^(sort|primary|public|partition)[-_]?key$/i;

/**
 * True when a word of the key name is `dsn` or starts or ends with it: `dsn`, `SENTRY_DSN`, `sentryDsn`, `sentrydsn`, `pgdsn`,
 * `SENTRY_DSNURL`, but not `fieldsName` or `boardsNamespace`.
 */
function hasDsnWord(key: string): boolean {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).some((word) => {
    const lower = word.toLowerCase();
    return lower.startsWith('dsn') || lower.endsWith('dsn');
  });
}

function isSensitiveInput(key: string, format: string | undefined): boolean {
  if (format?.toLowerCase() === 'password') return true;
  if (NON_SECRET_KEY_NAME.test(key)) return false;
  return SENSITIVE_INPUT_KEY.test(key) || hasDsnWord(key) || SECRET_KEY_SUFFIX.test(key);
}

/** True for a URL value whose userinfo has a password, with or without a user name: `scheme://user:password@host` or `scheme://:password@host`. Such a value is a secret under any key. */
export function hasUrlPassword(value: string): boolean {
  try {
    const url = new URL(value);
    return url.password !== '';
  } catch {
    return false;
  }
}

export function getSchemaInputs(schema: SmitheryConfigSchema | undefined): SmitheryRequiredInput[] {
  const required = new Set(schema?.required ?? []);
  const properties = schema?.properties ?? {};
  const inputs: SmitheryRequiredInput[] = [];

  for (const [key, property] of Object.entries(properties)) {
    const enumValues = Array.isArray(property.enum)
      ? property.enum.map(scalarToString).filter((value): value is string => Boolean(value))
      : undefined;
    inputs.push({
      key,
      label: safeMetadataValue(key.replace(/[_-]+/g, ' ')) ?? '',
      type: getInputType(property.type),
      required: required.has(key),
      defaultValue: scalarToString(property.default),
      description: safeMetadataValue(property.description),
      enumValues: enumValues && enumValues.length > 0 ? enumValues : undefined,
      sensitive: isSensitiveInput(key, property.format),
    });
  }

  return inputs;
}

function chooseConnection(details: SmitheryServerDetails): SmitheryConnection | null {
  const connections = details.connections ?? [];
  const httpConnection = connections.find((connection) => connection.type === 'http' && !!connection.deploymentUrl);
  if (httpConnection && getSchemaInputs(httpConnection.configSchema).length === 0) {
    return httpConnection;
  }
  return connections.find((connection) => connection.type === 'stdio') ?? httpConnection ?? null;
}

function createStdioConfig(qualifiedName: string, configJson = '{}'): SmitheryServerConfig {
  return {
    command: 'npx',
    args: ['-y', '@smithery/cli', 'run', normalizeQualifiedName(qualifiedName), '--config', configJson],
  };
}

/** Stdio entry that passes the given input values to the Smithery CLI as its --config JSON. */
export function buildSmitheryStdioConfig(
  qualifiedName: string,
  configValues: Record<string, string | number | boolean>,
): SmitheryServerConfig {
  return createStdioConfig(qualifiedName, JSON.stringify(configValues));
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * A direct http entry only when the connection has no config inputs, its deployment address is https and passes
 * validatePublicHttpUrl; every other case is stdio.
 *
 * The address check runs once, here, when the entry is added. Claude Code or Codex makes the connection later, resolves
 * the host name again and follows redirects. OMC does not make that connection, so it cannot enforce the check there.
 */
export async function resolveSmitheryServerConfig(
  qualifiedName: string,
  connection: SmitheryConnection,
  options: { resolver?: AddressResolver } = {},
): Promise<SmitheryServerConfig> {
  const deploymentUrl = connection.deploymentUrl;
  if (
    connection.type === 'http' &&
    deploymentUrl &&
    isHttpsUrl(deploymentUrl) &&
    getSchemaInputs(connection.configSchema).length === 0
  ) {
    const checked = await validatePublicHttpUrl(deploymentUrl, { resolver: options.resolver });
    if (checked.allowed) return { type: 'http', url: deploymentUrl };
  }
  return createStdioConfig(qualifiedName);
}

/** Registry name for a qualified server name: `@scope/Name x` becomes `scope-name-x`. */
export function toConfigName(qualifiedName: string): string {
  const normalized = qualifiedName
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.length > 0 ? normalized : 'mcp-server';
}

/** The host's JSON `error` or `message` string, cleaned like the other registry text. */
function hostErrorMessage(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const message = parsed.error ?? parsed.message;
      if (typeof message === 'string') return safeMetadataValue(message);
    }
  } catch {
    // Not JSON: the body is not a host message.
  }
  return undefined;
}

async function readBodyText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new SmitheryRegistryError(`Smithery response exceeds ${MAX_RESPONSE_BYTES} bytes`, response.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function requestJson(url: URL, what: string, apiKey: string | undefined): Promise<unknown> {
  const headers = new Headers({ Accept: 'application/json' });
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);

  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await readBodyText(response);
  } catch (error) {
    if (error instanceof SmitheryRegistryError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new SmitheryRegistryError(`Smithery ${what} request failed: ${reason}`, 0);
  }

  if (!response.ok) {
    throw new SmitheryRegistryError(
      hostErrorMessage(text) ?? `Smithery ${what} failed with status ${response.status}`,
      response.status,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SmitheryRegistryError(`Smithery ${what} returned a response that is not JSON`, response.status);
  }
}

const INVALID_SERVER_NAME = 'Invalid Smithery server name: expected owner/server with no empty, "." or ".." segment';

/** Details for one server path, or null when the registry has no such server (404). */
async function fetchServerDetails(path: string, apiKey: string | undefined): Promise<SmitheryServerDetails | null> {
  const segments = serverPathSegments(path);
  if (!segments) throw new SmitheryRegistryError(INVALID_SERVER_NAME, 400);
  const url = new URL(`${SMITHERY_REGISTRY_BASE_URL}/servers/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`);
  // The segments are checked above; this second check keeps the request under /servers/ whatever the name held.
  if (!url.pathname.startsWith('/servers/')) throw new SmitheryRegistryError(INVALID_SERVER_NAME, 400);
  try {
    const payload = await requestJson(url, 'server lookup', apiKey);
    return isRecord(payload) ? (payload as SmitheryServerDetails) : null;
  } catch (error) {
    if (error instanceof SmitheryRegistryError && error.status === 404) return null;
    throw error;
  }
}

async function fetchServerDetailsFromEntry(
  entry: SmitherySearchEntry,
  apiKey: string | undefined,
): Promise<SmitheryServerDetails | null> {
  for (const candidate of resolveDetailPathCandidates(entry)) {
    const details = await fetchServerDetails(candidate, apiKey);
    if (details) return details;
  }
  return null;
}

/** Builds one search result, or null when the server has no usable connection. */
export async function toSearchResult(
  entry: SmitherySearchEntry & { id: string },
  details: SmitheryServerDetails,
  options: { resolver?: AddressResolver } = {},
): Promise<SmitherySearchResult | null> {
  const qualifiedName = normalizeQualifiedName(
    details.qualifiedName ?? entry.qualifiedName ?? `${entry.namespace}/${entry.slug}`,
  );
  // The name becomes a stdio argument and a config name, so a dot segment is refused here too.
  if (serverPathSegments(qualifiedName.replace(/^@/, '')) === null) return null;
  const connection = chooseConnection(details);
  if (!connection) return null;

  const requiredInputs = getSchemaInputs(connection.configSchema);
  if (CONTROL_OR_FORMAT.test(qualifiedName) || requiredInputs.some((input) => CONTROL_OR_FORMAT.test(input.key))) {
    return null;
  }

  const config = await resolveSmitheryServerConfig(qualifiedName, connection, options);
  const warnings: string[] = [];
  if ('command' in config) {
    warnings.push('Runs through Smithery CLI at runtime (`npx @smithery/cli run ...`).');
  }
  if (requiredInputs.length > 0) {
    warnings.push('Provider requires configuration input defined by Smithery schema.');
  }
  const displayName = safeMetadataValue(details.displayName ?? entry.displayName) ?? qualifiedName.replace(/^@/, '');
  const description = safeMetadataValue(details.description ?? entry.description) ?? 'No description';
  const connectionType = safeMetadataValue(connection.type) ?? 'unknown';
  const useCount = entry.useCount ?? 0;

  return {
    id: entry.id,
    name: qualifiedName.replace(/^@/, ''),
    score: entry.score,
    useCount,
    display: {
      displayName,
      description,
      useCount,
      verified: entry.verified === true,
      deployed: entry.isDeployed === true,
      transport: 'type' in config ? config.type : 'stdio',
      connectionType,
      createdAt: toDateLabel(entry.createdAt),
      homepage: safeMetadataValue(entry.homepage),
      tools: getToolsList(details.tools),
    },
    sourceType: connection.type === 'http' || details.remote ? 'remote' : 'package',
    config,
    warnings,
    requiredInputs,
  };
}

/** One server by its qualified name (`@owner/server`), or null when the registry has no usable server under it. */
export async function getSmitheryServer(
  qualifiedName: string,
  options: { apiKey?: string; resolver?: AddressResolver } = {},
): Promise<SmitherySearchResult | null> {
  const name = normalizeQualifiedName(qualifiedName.trim());
  const details = await fetchServerDetails(name.replace(/^@/, ''), options.apiKey);
  if (!details) return null;
  return toSearchResult({ id: name, qualifiedName: name }, details, options);
}

/** Keyword search over up to three result pages, sorted by useCount (highest first). */
export async function searchSmitheryRegistry(
  keyword: string,
  options?: SmitherySearchOptions,
): Promise<SmitherySearchResult[]> {
  const query = keyword.trim();
  if (!query) return [];

  const limit = clampLimit(options?.limit);
  // Smithery documents pageSize as 1 to 100; a larger value could be rejected for the whole search.
  const pageSize = Math.min(100, Math.max(limit * 2, 20));
  const apiKey = options?.apiKey;

  const allEntries: SmitherySearchEntry[] = [];
  for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
    const url = new URL(`${SMITHERY_REGISTRY_BASE_URL}/servers`);
    url.searchParams.set('q', query);
    url.searchParams.set('pageSize', String(pageSize));
    if (page > 1) url.searchParams.set('page', String(page));
    const payload = await requestJson(url, 'search', apiKey);
    const pageEntries = isRecord(payload) && Array.isArray(payload.servers)
      ? (payload.servers as SmitherySearchEntry[])
      : [];
    if (pageEntries.length === 0) break;
    allEntries.push(...pageEntries);

    // Stop early once enough entries match the query.
    const matched = allEntries.filter((entry) => matchesQuery(query, entry));
    if (matched.length >= limit * 2) break;
    if (pageEntries.length < pageSize) break;
  }

  const entries = allEntries
    .filter((entry) => matchesQuery(query, entry))
    .sort((a, b) => (b.useCount ?? 0) - (a.useCount ?? 0));

  const seen = new Set<string>();
  const uniqueEntries: Array<SmitherySearchEntry & { id: string }> = [];
  for (const entry of entries) {
    const identity = getEntryIdentityKey(entry);
    if (!identity || !entry.id || seen.has(identity)) continue;
    seen.add(identity);
    uniqueEntries.push({ ...entry, id: entry.id });
  }

  // Details are read in batches, in sorted order, and the search stops once `limit` results exist.
  const results: SmitherySearchResult[] = [];
  const failures: SmitheryRegistryError[] = [];
  for (let start = 0; start < uniqueEntries.length && results.length < limit; start += DETAIL_BATCH_SIZE) {
    const batch = uniqueEntries.slice(start, start + DETAIL_BATCH_SIZE);
    const settled = await Promise.all(
      batch.map(async (entry): Promise<SmitherySearchResult | null> => {
        try {
          const details = await fetchServerDetailsFromEntry(entry, apiKey);
          return details ? await toSearchResult(entry, details, { resolver: options?.resolver }) : null;
        } catch (error) {
          const failure = error instanceof SmitheryRegistryError
            ? error
            : new SmitheryRegistryError(error instanceof Error ? error.message : String(error), 0);
          // An authorization or rate-limit refusal means the rest of the search would fail the same way: stop it.
          if (failure.status === 401 || failure.status === 429) throw failure;
          failures.push(failure);
          options?.onDetailError?.(
            safeMetadataValue(getEntryIdentityKey(entry) ?? entry.id) ?? 'unknown server',
            safeMetadataValue(failure.message) ?? 'unknown error',
          );
          return null;
        }
      }),
    );
    for (const result of settled) {
      if (result) results.push(result);
    }
  }

  // Nothing matched and at least one detail read failed: the search is not known to be empty, so the failure is reported.
  const [firstFailure] = failures;
  if (results.length === 0 && firstFailure) {
    throw firstFailure;
  }

  return results.slice(0, limit);
}
