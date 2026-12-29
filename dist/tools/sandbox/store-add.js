/**
 * store_add: indexes a file, the text files of a directory (at most 200) or a URL into the output index as `doc:<label>`
 * sources, so that output_search and the sandbox replies find them. A path must lie inside the project. A URL goes through
 * resolvePinnedAddress: each hop resolves its host name, checks every address it resolves to, and connects to the checked
 * address, so a redirect to an internal address is refused before it is requested.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { ftsStoreUnavailableReason, replaceSource } from '../../../scripts/lib/fts-store.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { toolProjectRoot } from '../../lib/worktree-paths.js';
import { resolvePinnedAddress } from '../../utils/ssrf-guard.js';
import { UNMASKABLE_REFUSAL, withOutputIndex } from '../output-tools.js';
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
const errorReply = (message) => ({ content: [{ type: 'text', text: capToolText(message, 3000) }], isError: true });
// A file is text when its first 8 KB hold no NUL byte.
const isText = (buffer) => !buffer.subarray(0, 8192).includes(0);
// Every regular file under `dir`, hidden entries and node_modules left out. Symbolic links are not followed.
function collectFiles(dir, found) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules')
            continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory())
            collectFiles(full, found);
        else if (entry.isFile())
            found.push(full);
    }
}
function readProjectPath(path, workingDirectory) {
    const root = realpathSync(toolProjectRoot(workingDirectory));
    // A relative path is relative to the project root sandbox_run runs in, the same base for both tools.
    const real = resolveToolFile(resolve(root, path), { insideProject: true, workingDirectory });
    const files = [];
    if (statSync(real).isDirectory())
        collectFiles(real, files);
    else
        files.push(real);
    files.sort();
    const gathered = { docs: [], skipped: 0, notRead: 0 };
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
        gathered.docs.push({ rel: relative(root, file), where: relative(root, file), text: buffer.toString('utf8') });
    }
    return gathered;
}
// One GET to `url`, sent over a connection to `address`: the lookup hook hands the checked address to the socket, so the
// host name is not resolved a second time. The request has no redirect of its own; readUrl follows them hop by hop.
function getPinned(url, address, family, signal) {
    return new Promise((resolve, reject) => {
        const options = {
            method: 'GET',
            headers: { 'accept-encoding': 'identity' },
            signal,
            lookup: (_hostname, lookupOptions, callback) => {
                if (lookupOptions.all)
                    callback(null, [{ address, family }]);
                else
                    callback(null, address, family);
            },
        };
        const request = url.protocol === 'https:' ? httpsRequest(url, options, resolve) : httpRequest(url, options, resolve);
        request.on('error', reject);
        request.end();
    });
}
// The body of a reply, read to its end; the read stops as soon as the body is over the bound, so memory stays bounded.
async function readBounded(response) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
        size += chunk.byteLength;
        if (size > URL_MAX_BYTES) {
            response.destroy();
            throw new Error(`store_add: the URL reply is over ${URL_MAX_BYTES} bytes`);
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
// Fetches a URL. Each hop is resolved, checked and connected to its checked address before the next one, redirects included;
// a reply that is not text, is compressed or is over the bound is refused. The document is named by the URL given; its text
// starts with the address it finally came from.
async function readUrl(url) {
    let current = url;
    for (let hop = 0; hop <= REDIRECTS_MAX; hop += 1) {
        const pinned = await resolvePinnedAddress(current);
        if (!pinned.allowed)
            throw new Error(`store_add: ${pinned.reason}`);
        const response = await getPinned(new URL(current), pinned.address, pinned.family, AbortSignal.timeout(URL_TIMEOUT_MS));
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
            const location = response.headers.location;
            response.resume();
            if (location === undefined)
                throw new Error(`store_add: redirect ${status} without a location`);
            current = new URL(location, current).toString();
            continue;
        }
        if (status < 200 || status > 299) {
            response.resume();
            throw new Error(`store_add: HTTP ${status}`);
        }
        // The request asks for identity, so a compressed reply is refused rather than indexed as the bytes of its compression.
        const encoding = response.headers['content-encoding'] ?? '';
        if (encoding !== '' && encoding.trim().toLowerCase() !== 'identity') {
            response.resume();
            throw new Error(`store_add: content-encoding ${encoding} is not supported; the request asks for identity`);
        }
        const type = response.headers['content-type'] ?? '';
        if (!TEXT_TYPE.test(type)) {
            response.resume();
            throw new Error(`store_add: content type ${type || 'missing'} is not text`);
        }
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > URL_MAX_BYTES) {
            response.resume();
            throw new Error(`store_add: the URL reply is over ${URL_MAX_BYTES} bytes`);
        }
        const buffer = await readBounded(response);
        return { docs: [{ rel: url, where: current, text: buffer.toString('utf8') }], skipped: 0, notRead: 0 };
    }
    throw new Error(`store_add: more than ${REDIRECTS_MAX} redirects`);
}
async function storeAdd(label, path, url, workingDirectory) {
    const unavailable = ftsStoreUnavailableReason();
    if (unavailable !== null)
        return errorReply(`store_add: ${unavailable}`);
    // Checked before the document is read: a document is kept in the index with the stored secret literals masked, or not at all.
    const secrets = loadSecretLiterals();
    if (secrets.notice !== '')
        return errorReply(`store_add: ${UNMASKABLE_REFUSAL}`);
    let gathered;
    try {
        gathered = path !== undefined ? readProjectPath(path, workingDirectory) : await readUrl(url);
    }
    catch (error) {
        return errorReply(error instanceof Error ? error.message : String(error));
    }
    return withOutputIndex((store) => {
        const lines = [];
        let already = 0;
        for (const doc of gathered.docs) {
            // One source per label and document: a changed document replaces its old version in the index. The key carries the document's
            // address, which may hold a secret (a token in the query), so the key is masked too.
            const sourceKey = maskStoredSecretsIn(`doc:${label}:${doc.rel}`, secrets.literals);
            const text = maskStoredSecretsIn(`[${doc.where}]\n${doc.text}`, secrets.literals);
            const stored = replaceSource(store, { sourceKey, kind: `doc:${label}`, tool: 'store_add', text });
            if (!stored)
                return errorReply('store_add: the output index did not keep a document');
            if (!stored.added)
                already += 1;
            // The address is a line of the reply: a stored secret in its query is masked there as in the document.
            lines.push(`sha=${stored.sha} ${maskStoredSecretsIn(doc.rel, secrets.literals)} bytes=${Buffer.byteLength(doc.text, 'utf8')}`);
        }
        const summary = `store_add: ${gathered.docs.length} document(s) under doc:${label}; ${already} already indexed, ${gathered.skipped} skipped (binary or over 1 MB), ${gathered.notRead} not read (beyond ${FILES_MAX} files)`;
        return { content: [{ type: 'text', text: capToolText([summary, ...lines].join('\n'), REPLY_MAX_BYTES) }] };
    }, workingDirectory);
}
export const createStoreAddTool = (workingDirectory) => ({
    name: 'store_add',
    description: 'Index a project file, a project directory (up to 200 text files) or a URL as doc:<label> sources for output_search. Give exactly one of path and url.',
    schema: storeAddSchema,
    annotations: { destructiveHint: true },
    handler: async (args) => {
        const parsed = z.object(storeAddSchema).safeParse(args ?? {});
        if (!parsed.success) {
            return errorReply(`store_add: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`);
        }
        const { path, url, label } = parsed.data;
        if ((path === undefined) === (url === undefined))
            return errorReply('store_add: give exactly one of path and url');
        return storeAdd(label, path, url, workingDirectory);
    },
});
