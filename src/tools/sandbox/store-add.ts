/**
 * store_add: indexes a file, the text files of a directory (at most 200) or a URL into the output index as `doc:<label>`
 * sources, so that output_search and the sandbox replies find them. A path must lie inside the project. A URL goes through
 * validateUrlForSSRF, and each redirect hop is checked the same way before it is followed.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { add, ftsStoreUnavailableReason } from '../../../scripts/lib/fts-store.mjs';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { validateUrlForSSRF } from '../../utils/ssrf-guard.js';
import { withOutputIndex } from '../output-tools.js';
import { capToolText, resolveToolFile } from '../tool-output.js';

const FILES_MAX = 200;
const FILE_MAX_BYTES = 1024 * 1024;
const URL_MAX_BYTES = 2 * 1024 * 1024;
const URL_TIMEOUT_MS = 15_000;
const REDIRECTS_MAX = 5;
/** The list of indexed sources in a reply: one line each, within the bound of a batch reply. */
const REPLY_MAX_BYTES = 16584;
export const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const TEXT_TYPE = /^(text\/|application\/(json|xml|javascript)|application\/xhtml\+xml)/;

const storeAddSchema = {
  path: z.string().min(1).max(1000).optional().describe('Project file or directory'),
  url: z.string().min(1).max(2000).optional().describe('http or https URL'),
  label: z.string().regex(LABEL_PATTERN).describe('doc:<label> kind'),
};

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type Doc = { rel: string; text: string };
type Gathered = { docs: Doc[]; skipped: number; notRead: number };

const errorReply = (message: string): Reply => ({ content: [{ type: 'text', text: capToolText(message, 3000) }], isError: true });

// A file is text when its first 8 KB hold no NUL byte.
const isText = (buffer: Buffer): boolean => !buffer.subarray(0, 8192).includes(0);

// Every regular file under `dir`, hidden entries and node_modules left out. Symbolic links are not followed.
function collectFiles(dir: string, found: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, found);
    else if (entry.isFile()) found.push(full);
  }
}

function readProjectPath(path: string): Gathered {
  const root = realpathSync(validateWorkingDirectory());
  const real = resolveToolFile(path, { insideProject: true });
  const files: string[] = [];
  if (statSync(real).isDirectory()) collectFiles(real, files);
  else files.push(real);
  files.sort();
  const gathered: Gathered = { docs: [], skipped: 0, notRead: 0 };
  for (const [index, file] of files.entries()) {
    if (gathered.docs.length >= FILES_MAX) {
      gathered.notRead = files.length - index;
      break;
    }
    if (statSync(file).size > FILE_MAX_BYTES) {
      gathered.skipped += 1;
      continue;
    }
    const buffer = readFileSync(file);
    if (!isText(buffer)) {
      gathered.skipped += 1;
      continue;
    }
    gathered.docs.push({ rel: relative(root, file), text: buffer.toString('utf8') });
  }
  return gathered;
}

// The body of a reply, read to its end; the read stops as soon as the body is over the bound, so memory stays bounded.
async function readBounded(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > URL_MAX_BYTES) {
      await reader.cancel();
      throw new Error(`store_add: the URL reply is over ${URL_MAX_BYTES} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// Fetches a URL. Each hop is checked before it is requested, redirects included; a non-text reply or one over the bound is refused.
async function readUrl(url: string): Promise<Gathered> {
  let current = url;
  for (let hop = 0; hop <= REDIRECTS_MAX; hop += 1) {
    const check = validateUrlForSSRF(current);
    if (!check.allowed) throw new Error(`store_add: ${check.reason}`);
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(URL_TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (location === null) throw new Error(`store_add: redirect ${response.status} without a location`);
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new Error(`store_add: HTTP ${response.status}`);
    const type = response.headers.get('content-type') ?? '';
    if (!TEXT_TYPE.test(type)) throw new Error(`store_add: content type ${type || 'missing'} is not text`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > URL_MAX_BYTES) throw new Error(`store_add: the URL reply is over ${URL_MAX_BYTES} bytes`);
    const buffer = await readBounded(response);
    return { docs: [{ rel: current, text: buffer.toString('utf8') }], skipped: 0, notRead: 0 };
  }
  throw new Error(`store_add: more than ${REDIRECTS_MAX} redirects`);
}

async function storeAdd(label: string, path: string | undefined, url: string | undefined): Promise<Reply> {
  const unavailable = ftsStoreUnavailableReason();
  if (unavailable !== null) return errorReply(`store_add: ${unavailable}`);

  let gathered: Gathered;
  try {
    gathered = path !== undefined ? readProjectPath(path) : await readUrl(url as string);
  } catch (error) {
    return errorReply(error instanceof Error ? error.message : String(error));
  }

  return withOutputIndex((store) => {
    const lines: string[] = [];
    let already = 0;
    for (const doc of gathered.docs) {
      const contentHash = createHash('sha256').update(doc.text).digest('hex');
      const stored = add(store, { sourceKey: `doc:${label}:${doc.rel}:${contentHash}`, kind: `doc:${label}`, tool: 'store_add', text: `[${doc.rel}]\n${doc.text}` });
      if (!stored) return errorReply('store_add: the output index did not keep a document');
      if (!stored.added) already += 1;
      lines.push(`sha=${stored.sha} ${doc.rel} bytes=${Buffer.byteLength(doc.text, 'utf8')}`);
    }
    const summary = `store_add: ${gathered.docs.length} document(s) under doc:${label}; ${already} already indexed, ${gathered.skipped} skipped (binary or over 1 MB), ${gathered.notRead} not read (beyond ${FILES_MAX} files)`;
    return { content: [{ type: 'text', text: capToolText([summary, ...lines].join('\n'), REPLY_MAX_BYTES) }] };
  });
}

export const storeAddTool = {
  name: 'store_add',
  description: 'Index a project file, a project directory (up to 200 text files) or a URL as doc:<label> sources for output_search. Give exactly one of path and url.',
  schema: storeAddSchema,
  annotations: { destructiveHint: true },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(storeAddSchema).safeParse(args ?? {});
    if (!parsed.success) {
      return errorReply(`store_add: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`);
    }
    const { path, url, label } = parsed.data;
    if ((path === undefined) === (url === undefined)) return errorReply('store_add: give exactly one of path and url');
    return storeAdd(label, path, url);
  },
};
