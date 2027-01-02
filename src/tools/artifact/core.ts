/**
 * Artifacts: publish a folder of files to a public URL through a provider, and keep one receipt per artifact in
 * `.omc/artifacts/<id>.json`. This module holds what every provider shares: the artifact.json parser, the file
 * collection with its refusals, the capability check that runs before any upload, and the receipts.
 *
 * Ported in part from opencode packages/schema/src/artifact.ts and packages/plugins/*-artifacts (MIT): the manifest
 * fields, the public-only rule and the receipt that pins the destination. Written for OMC.
 */

import { randomBytes } from 'crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'fs';
import { join, posix, resolve } from 'path';
import { z } from 'zod';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { redactTokens } from '../../notifications/redact.js';
import { resolveToolFile } from '../tool-output.js';

export type ArtifactCapability = 'static' | 'spa' | 'server' | 'sqlite' | 'kv' | 'blob' | 'cron';

export interface ArtifactFile {
  /** Path inside the published folder, with forward slashes. */
  readonly path: string;
  readonly bytes: Buffer;
  readonly contentType: string;
}

/** A relative path that stays inside its folder. */
function isSafeRelative(value: string): boolean {
  if (value === '' || value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false;
  const normalized = posix.normalize(value);
  return normalized !== '..' && !normalized.startsWith('../') && !normalized.startsWith('/');
}

/** The one spelling of a relative path: no `./`, no doubled slashes, no trailing slash. */
const canonicalRelative = (value: string): string => posix.normalize(value).replace(/\/+$/, '');

const relativePath = z.string().refine(isSafeRelative, 'must be a path inside the folder');

const bindingSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'must be a valid variable name'),
    kind: z.enum(['sqlite', 'kv', 'blob']),
    migrations: z
      .array(relativePath.refine((folder) => canonicalRelative(folder) !== '.', 'must name a folder, not the artifact itself'))
      .optional(),
  })
  .strict();

const cronSchema = z
  .object({
    schedule: z.string().min(1),
    path: z
      .string()
      .regex(/^\//, 'must start with /')
      .optional(),
  })
  .strict();

const manifestSchema = z
  .object({
    assets: relativePath.optional(),
    spa: z.boolean().optional(),
    server: relativePath.optional(),
    bindings: z.array(bindingSchema).optional(),
    crons: z.array(cronSchema).optional(),
  })
  .strict();

export type ArtifactBinding = z.infer<typeof bindingSchema>;
export type ArtifactCron = z.infer<typeof cronSchema>;

/**
 * The pathname a cron path names, as a request to it carries it: the query and the fragment are not part of the path a
 * cron guard compares. The path is read after a fixed origin, so `//tasks` stays a path and `/a/../tasks` resolves.
 */
export function cronPathname(path: string): string {
  return new URL(`http://cron${path}`).pathname;
}

/** What an artifact deploys, from its artifact.json. Without one, every file is a public static file. */
export interface ArtifactManifest {
  /** The folder served as the public files, relative to the published folder. */
  readonly assets?: string;
  readonly spa: boolean;
  /** The server bundle: one ES module, relative to the published folder. */
  readonly server?: string;
  readonly bindings: readonly ArtifactBinding[];
  readonly crons: readonly ArtifactCron[];
}

/** Parses artifact.json. Unknown keys are refused, so a misspelled field never drops silently. */
export function parseArtifactManifest(json: unknown): ArtifactManifest {
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `artifact.json: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}`,
    );
  }
  const bindings = (parsed.data.bindings ?? []).map((binding) => ({
    ...binding,
    migrations: binding.migrations?.map(canonicalRelative),
  }));
  const names = new Set<string>();
  for (const binding of bindings) {
    if (names.has(binding.name)) throw new Error(`artifact.json: binding ${binding.name} is listed twice`);
    names.add(binding.name);
  }
  return {
    assets: parsed.data.assets === undefined ? undefined : canonicalRelative(parsed.data.assets),
    spa: parsed.data.spa ?? false,
    server: parsed.data.server === undefined ? undefined : canonicalRelative(parsed.data.server),
    bindings,
    crons: parsed.data.crons ?? [],
  };
}

const CONTENT_TYPES = new Map<string, string>([
  ['html', 'text/html; charset=utf-8'],
  ['htm', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json'],
  ['map', 'application/json'],
  ['txt', 'text/plain; charset=utf-8'],
  ['xml', 'application/xml'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['ico', 'image/x-icon'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['wasm', 'application/wasm'],
  ['pdf', 'application/pdf'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
]);

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES.get(posix.extname(path).slice(1).toLowerCase()) ?? 'application/octet-stream';
}

/** The limits of one publish: per file and for the whole folder. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

/** Names of files that hold secrets by convention. They are refused wherever they sit in the folder. */
const SECRET_NAME = /^(\.env.*|\.npmrc|id_(rsa|ed25519|ecdsa).*|.*\.pem)$/i;

/** The escapes that a JSON string or source code puts into a key, as the characters they stand for. */
const KEY_ESCAPES = new Map([['r', '\n'], ['n', '\n'], ['t', ' '], ['u000a', '\n'], ['u000d', '\n'], ['u002b', '+'], ['u002f', '/']]);

const KEY_BEGIN = /-{4,5} ?BEGIN [A-Z0-9 -]{0,60}PRIVATE KEY(?: BLOCK)? ?-{4,5}/g;
/** What source code puts between the lines of a key. */
const KEY_JOINT = /[\s"'`,+]*/y;
/** A header line of a key, such as `Comment: ...`. */
const KEY_HEADER = /[A-Za-z][A-Za-z0-9-]*:(?:(?!-{4,5} ?BEGIN )[^\r\n])*[\r\n]/y;
/**
 * The data of a key. Up to an END line it may be cut in any way; 24 capitals, digits or signs tell it
 * from a sentence. Without an END line it is 40 base64 characters on lines of any width, or two runs of 16. A page that only names the BEGIN line has other text there.
 */
const KEY_DATA = new RegExp(
  [
    '(?=(?:[^-A-Z0-9+/]*[A-Z0-9+/]){24})[A-Za-z0-9+/=\\s"\'`,]{64,}-{4,5} ?END ',
    '(?:[A-Za-z0-9+/](?:[ \\t"\'`]*[\\r\\n][\\s"\'`,]*)?){40}',
    '[A-Za-z0-9+/]{16,}[\\s"\'`,][\\s"\'`,+]*[A-Za-z0-9+/]{16}',
  ].join('|'),
  'y',
);

/** Whether the text has a private key block (PEM, PGP or SSH2) with its data. Each part is read once, so a hostile text cannot make this slow. */
function hasKeyBlock(text: string): boolean {
  const endOf = (part: RegExp, at: number): number => {
    part.lastIndex = at;
    return part.test(text) ? part.lastIndex : -1;
  };
  for (const begin of text.matchAll(KEY_BEGIN)) {
    let at = endOf(KEY_JOINT, begin.index + begin[0].length);
    for (let next = endOf(KEY_HEADER, at); next !== -1; next = endOf(KEY_HEADER, at)) at = endOf(KEY_JOINT, next);
    if (endOf(KEY_DATA, at) !== -1) return true;
  }
  return false;
}

/** The text with one level of escapes undone. A backslash at the end of a line joins it to the next one. */
function undoEscapes(text: string): string {
  return text.replace(/\\(u00(?:0[ad]|2[bf])|\r?\n|[^\r\n])/gi, (_, code: string) => (/^[\r\n]/.test(code) ? '' : (KEY_ESCAPES.get(code.toLowerCase()) ?? code)));
}

/** How much text after a BEGIN line is read: headers and the first lines of the data. */
const KEY_WINDOW = 16 * 1024;

/**
 * The text around each BEGIN line is read as it is, and with one to three levels of escapes undone: a source map holds source code
 * in a JSON string. Only parts of the text are copied, so a large file does not need much memory.
 */
function holdsPrivateKey(text: string): boolean {
  for (let at = text.indexOf('PRIVATE KEY'); at !== -1; at = text.indexOf('PRIVATE KEY', at + KEY_WINDOW)) {
    let plain = text.slice(Math.max(0, at - 100), at + 2 * KEY_WINDOW);
    for (let level = 0; level <= 3; level++) {
      if (level > 0) plain = undoEscapes(plain);
      // A key that is commented out, or on the deleted lines of a diff, is still a key.
      const lines = plain.replace(/^[ \t]*(?:#+|\/\/|\*|>|;+|--(?!-)|-(?=[A-Za-z0-9+/]|$))[ \t]*/gm, '');
      // An array of lines has no line breaks: there, the next string is the next line.
      if (hasKeyBlock(lines) || hasKeyBlock(lines.replace(/["'`][ \t]*,\s*["'`]/g, '\n'))) return true;
    }
  }
  return false;
}

/** Folders of version history, tool state and keys. They are refused wherever they sit in the folder. */
const REFUSED_FOLDER = new Set(['.git', '.omc', '.ssh']);

/** Refuses a text file with a private key block, or in which the key-shape redaction would change anything. The message never shows the secret. */
function refuseCredentialText(path: string, bytes: Buffer): void {
  if (bytes.includes(0)) return; // binary
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return; // not UTF-8 text
  if (holdsPrivateKey(text)) throw new Error(`${path} contains a private key; remove it before publishing.`);
  if (redactTokens(text, { keyShapes: true }) !== text) {
    throw new Error(`${path} contains a token that looks like a credential; remove it before publishing.`);
  }
}

/**
 * Every file under `root`, sorted by path, read into memory. Refuses symbolic links, secret-named files, files over
 * 25 MiB, folders over 100 MiB, and text that holds a private key or a credential-shaped token. Nothing is sent before this returns.
 */
export function collectArtifactFiles(root: string): ArtifactFile[] {
  const files: ArtifactFile[] = [];
  let total = 0;
  const walk = (dir: string, rel: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`${path} is a symbolic link; symbolic links are not published.`);
      if (entry.isDirectory()) {
        if (REFUSED_FOLDER.has(entry.name.toLowerCase())) throw new Error(`${path} is a ${entry.name} folder and is not published.`);
        walk(full, path);
        continue;
      }
      if (!entry.isFile()) throw new Error(`${path} is not a regular file.`);
      if (SECRET_NAME.test(entry.name)) {
        throw new Error(`${path} looks like a secret file (.env*, .npmrc, *.pem or an SSH key) and is not published.`);
      }
      const size = lstatSync(full).size;
      if (size > MAX_FILE_BYTES) throw new Error(`${path} is ${size} bytes; the limit is 25 MiB per file.`);
      total += size;
      if (total > MAX_TOTAL_BYTES) throw new Error('The folder is over 100 MiB in total; the limit is 100 MiB.');
      const bytes = readFileSync(full);
      refuseCredentialText(path, bytes);
      files.push({ path, bytes, contentType: contentTypeFor(path) });
    }
  };
  walk(root, '');
  return files;
}

/** The capabilities a manifest needs; a provider that lacks one refuses the publish before any request. */
export function requiredCapabilities(manifest: ArtifactManifest): ArtifactCapability[] {
  const needed: ArtifactCapability[] = [];
  if (manifest.spa) needed.push('spa');
  if (manifest.server !== undefined) needed.push('server');
  for (const binding of manifest.bindings) needed.push(binding.kind);
  if (manifest.crons.length > 0) needed.push('cron');
  return needed;
}

/** What a publish saved: where it went, and the provider's own state for the next update or delete. */
export const artifactReceiptSchema = z.object({
  id: z.string(),
  /**
   * `published` when the provider sent the files; `local` when no credentials let it send anything. A receipt written
   * before this field existed came from a provider that sent the files, so it reads as `published`.
   */
  status: z.enum(['published', 'local']).default('published'),
  provider: z.string(),
  /** The pinned destination. An update or delete against another destination is refused. */
  target: z.string(),
  url: z.string(),
  /** The published objects, by path relative to the artifact. */
  objects: z.array(z.string()),
  state: z.unknown(),
  updated: z.string(),
});
export type ArtifactReceipt = z.infer<typeof artifactReceiptSchema>;

export interface ArtifactPublishRequest {
  readonly id: string;
  /** The file the link opens: index.html when there is one, else the first file. */
  readonly entry: string;
  /** The public files, paths relative to the served folder. */
  readonly files: readonly ArtifactFile[];
  /** Server code and migrations, by path relative to the published folder. Never public. */
  readonly serverFiles: Readonly<Record<string, Buffer>>;
  readonly manifest: ArtifactManifest;
  /** The receipt of the previous publish of this artifact, if any. */
  readonly previous?: ArtifactReceipt;
  /** Saves a result before the provider does work that can fail after the upload, such as deleting earlier versions. */
  readonly record?: (result: ArtifactPublishResult) => void;
}

export interface ArtifactPublishResult {
  readonly status: 'published' | 'local';
  readonly url: string;
  readonly objects: readonly string[];
  readonly state: unknown;
  /** Earlier versions the provider could not delete. They stay public and are named in the publish output. */
  readonly leftPublic?: readonly string[];
}

export interface ArtifactProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly ArtifactCapability[];
  /** The destination this provider publishes to right now, such as s3:host/bucket/prefix. */
  target(): Promise<string>;
  publish(request: ArtifactPublishRequest): Promise<ArtifactPublishResult>;
  /** Removes what the receipt lists. Anything the receipt does not list stays. Throws, naming what stays public, when a removal fails. */
  remove(receipt: ArtifactReceipt): Promise<void>;
}

export type ArtifactProviders = Readonly<Record<string, ArtifactProvider>>;

export interface ArtifactDeps {
  /** The project root: relative folders resolve here, and receipts live under it. */
  readonly root: string;
  readonly providers: ArtifactProviders;
}

export interface ArtifactPublishArgs {
  readonly dir: string;
  readonly provider: string;
  readonly id?: string;
  readonly confirm_public?: boolean;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Refuses an ID that is not a plain name: it becomes a path segment of the receipt and of the provider's names. */
function assertArtifactId(id: string): void {
  if (!ID_PATTERN.test(id)) {
    throw new Error('id must be 1 to 48 characters: lowercase letters, digits and hyphens, starting with a letter or digit.');
  }
}

/** The artifact ID: the given one, checked, or a slug of the folder name with random digits. */
export function resolveArtifactId(given: string | undefined, dir: string): string {
  if (given !== undefined) {
    assertArtifactId(given);
    return given;
  }
  const slug = posix
    .basename(dir.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return `${slug || 'artifact'}-${randomBytes(4).toString('hex')}`;
}

function receiptDir(root: string): string {
  return join(getOmcRoot(root), 'artifacts');
}

function receiptPath(root: string, id: string): string {
  return join(receiptDir(root), `${id}.json`);
}

function readReceipt(root: string, id: string): ArtifactReceipt | undefined {
  const path = receiptPath(root, id);
  if (!existsSync(path)) return undefined;
  const parsed = artifactReceiptSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  if (!parsed.success) throw new Error(`The receipt of ${id} is unreadable: ${path}`);
  return parsed.data;
}

/** The receipt of `id`, or undefined when its file does not parse, so one bad file does not hide the others. */
function tryReadReceipt(root: string, id: string): ArtifactReceipt | undefined {
  try {
    return readReceipt(root, id);
  } catch {
    return undefined;
  }
}

function writeReceipt(root: string, receipt: ArtifactReceipt): void {
  ensureDirSync(receiptDir(root));
  atomicWriteJsonSync(receiptPath(root, receipt.id), receipt);
}

function readManifest(files: readonly ArtifactFile[]): ArtifactManifest {
  const file = files.find((item) => item.path === 'artifact.json');
  if (!file) return { spa: false, bindings: [], crons: [] };
  let json: unknown;
  try {
    json = JSON.parse(file.bytes.toString('utf8')) as unknown;
  } catch {
    throw new Error('artifact.json is not valid JSON.');
  }
  return parseArtifactManifest(json);
}

/** Splits the collected files into the public set and the server set, and checks the server file exists. */
function splitFiles(
  all: readonly ArtifactFile[],
  manifest: ArtifactManifest,
): { served: ArtifactFile[]; serverFiles: Record<string, Buffer> } {
  const migrationFolders = manifest.bindings.flatMap((binding) => binding.migrations ?? []);
  const isServerSide = (path: string): boolean =>
    path === manifest.server || migrationFolders.some((folder) => path.startsWith(`${folder}/`));
  if (manifest.server !== undefined && !all.some((file) => file.path === manifest.server)) {
    throw new Error(`The server file ${manifest.server} is not in the folder.`);
  }
  const assets = manifest.assets === undefined || manifest.assets === '.' ? '' : manifest.assets;
  const served = all
    .filter((file) => file.path !== 'artifact.json' && !isServerSide(file.path))
    .filter((file) => assets === '' || file.path.startsWith(`${assets}/`))
    .map((file) => ({ ...file, path: assets === '' ? file.path : file.path.slice(assets.length + 1) }));
  const serverFiles: Record<string, Buffer> = {};
  for (const file of all) if (isServerSide(file.path)) serverFiles[file.path] = file.bytes;
  return { served, serverFiles };
}

/** Publishes one folder through `args.provider`. Every refusal happens before the provider is called. */
export async function publishArtifact(args: ArtifactPublishArgs, deps: ArtifactDeps): Promise<string> {
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    throw new Error('This session is off-record: nothing is published.');
  }
  if (args.confirm_public !== true) {
    throw new Error(
      'artifact_publish makes the files public: anyone with the link can open them. Set confirm_public to true to confirm.',
    );
  }
  const id = resolveArtifactId(args.id, args.dir);
  const provider = deps.providers[args.provider];
  if (!provider) {
    const configured = Object.keys(deps.providers);
    throw new Error(
      `Provider ${args.provider} is not configured. Configured: ${configured.length > 0 ? configured.join(', ') : 'none'}.`,
    );
  }
  const requested = resolve(deps.root, args.dir);
  if (!existsSync(requested)) throw new Error(`No such folder: ${args.dir}`);
  if (!statSync(requested).isDirectory()) {
    throw new Error(
      requested.endsWith('.md')
        ? 'Markdown is not published: render it to HTML and publish the folder that holds the HTML.'
        : `${args.dir} is not a folder.`,
    );
  }
  const folder = resolveToolFile(requested, { insideProject: false });
  const all = collectArtifactFiles(folder);
  const manifest = readManifest(all);
  const missing = requiredCapabilities(manifest).filter((item) => !provider.capabilities.includes(item));
  if (missing.length > 0) {
    throw new Error(`${provider.name} cannot host ${missing.join(', ')}; the publish was refused before any upload.`);
  }
  if (manifest.crons.length > 0 && manifest.server === undefined) {
    throw new Error('crons run in the server code: add a server file to artifact.json.');
  }
  const { served, serverFiles } = splitFiles(all, manifest);
  if (served.length === 0 && manifest.server === undefined) {
    throw new Error('Nothing to publish: the folder has no public files and no server file.');
  }
  const target = await provider.target();
  const previous = readReceipt(deps.root, id);
  // A local record was never sent anywhere, so it pins no destination.
  if (previous !== undefined && previous.status === 'published') {
    if (previous.provider !== provider.id) {
      throw new Error(`Artifact ${id} was published to ${previous.provider}, not ${provider.id}.`);
    }
    if (previous.target !== target) {
      throw new Error(`Artifact ${id} is pinned to ${previous.target}; it cannot move to ${target}.`);
    }
  }
  const sorted = [...served].sort((a, b) => a.path.localeCompare(b.path));
  const entry = sorted.some((file) => file.path === 'index.html') ? 'index.html' : (sorted[0]?.path ?? '');
  // A local record was never sent, so the provider reads only the receipt of a published artifact.
  const sentBefore = previous?.status === 'published' ? previous : undefined;
  const receiptOf = (saved: ArtifactPublishResult): ArtifactReceipt => ({
    id,
    status: saved.status,
    provider: provider.id,
    target,
    url: saved.url,
    objects: [...saved.objects],
    state: saved.state,
    updated: new Date().toISOString(),
  });
  const result = await provider.publish({
    id,
    entry,
    files: sorted,
    serverFiles,
    manifest,
    previous: sentBefore,
    record: (saved) => writeReceipt(deps.root, receiptOf(saved)),
  });
  writeReceipt(deps.root, receiptOf(result));
  if (result.status === 'local') {
    return `Recorded ${id} locally for ${provider.name}; no credentials, so nothing was sent. Receipt .omc/artifacts/${id}.json`;
  }
  const left = result.leftPublic ?? [];
  const warning =
    left.length > 0
      ? `\nWarning: ${left.length} earlier deployment(s) of ${id} could not be deleted and stay public: ${left.join(', ')}. ` +
        'They stay in the receipt; the next publish or artifact_delete tries them again.'
      : '';
  return `Published ${id} with ${provider.name}: ${result.url}\n${sorted.length} file(s); receipt .omc/artifacts/${id}.json${warning}`;
}

/** Lists the receipts under `.omc/artifacts`. */
export function listArtifacts(deps: ArtifactDeps): string {
  const dir = receiptDir(deps.root);
  if (!existsSync(dir)) return 'No artifacts published from this project.';
  const names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  const lines = names.map((name) => {
    const id = name.slice(0, -'.json'.length);
    const receipt = tryReadReceipt(deps.root, id);
    return receipt
      ? `${id}\t${receipt.provider}\t${receipt.url}\t${receipt.objects.length} object(s)\t${receipt.updated}`
      : `${id}\tunreadable receipt`;
  });
  return lines.length > 0 ? lines.join('\n') : 'No artifacts published from this project.';
}

/** Deletes what the receipt lists, then the receipt. */
export async function deleteArtifact(id: string, deps: ArtifactDeps): Promise<string> {
  assertArtifactId(id);
  const receipt = readReceipt(deps.root, id);
  if (receipt === undefined) throw new Error(`No artifact ${id} is recorded under .omc/artifacts.`);
  if (receipt.status === 'local') {
    unlinkSync(receiptPath(deps.root, id));
    return `Deleted the local record ${id}; nothing was sent, so nothing remote is removed.`;
  }
  const provider = deps.providers[receipt.provider];
  if (!provider) {
    throw new Error(`Provider ${receipt.provider} is not configured, so ${id} cannot be deleted from here.`);
  }
  const target = await provider.target();
  if (receipt.target !== target) {
    throw new Error(`Artifact ${id} is pinned to ${receipt.target}; it cannot be deleted from ${target}.`);
  }
  await provider.remove(receipt);
  unlinkSync(receiptPath(deps.root, id));
  return `Deleted ${id} from ${provider.name}; its receipt is removed.`;
}
