/* global Buffer, fetch */
/**
 * Model catalog and model files of the local decision server. Files live in <omcRoot>/models/onnx/<model>/ under the
 * name each file has in the catalog. Nothing is fetched except by an explicit download: download pins a revision, a
 * size and a SHA-256 per file, and a file whose bytes differ is refused, never overwritten.
 *
 * The catalog follows OpenClaw's ONNX plugin (MIT), extensions/onnx/src/catalog.ts, and its local-export helper
 * extensions/onnx/scripts/export-gliclass-instruct.py (ported as export-gliclass-instruct.py next to this file).
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MODEL_ID = 'gliclass-edge-v3.0';
const MAX_MODEL_BYTES = 1_500_000_000;
const MAX_SUPPORT_BYTES = 16_777_216;
const MAX_MANIFEST_BYTES = 32_768;
const HUB = 'https://huggingface.co';

/** A model file the server reads or the download fetches: name in the model directory, path in the repository, pins. */
function file(bytes, sha256, path = 'model.onnx') {
  return { name: basename(path), path, bytes, sha256 };
}

function preset(id, name, repository, revision, files, family = 'gliclass') {
  const source = files
    ? { kind: 'hub', repository, revision, files }
    : { kind: 'local-export', repository, revision };
  return { id, name, family, maxTokens: 512, source };
}

const GLINER_TOKENIZER_FILES = [
  file(8341713, 'cbc8ae6037812709c9c26f2a160f8dc48b0440bcb79c8141804259ae2d6adac3', 'tokenizer.json'),
  file(646, 'fd4a31dc2f1f17e31638c5f0e783b81cdb2fbe6bddd116a8d9e5d50d78148cf1', 'tokenizer_config.json'),
];

export const MODELS = Object.freeze([
  preset('gliclass-edge-v3.0', 'GLiClass Edge v3', 'cnmoro/gliclass-edge-v3.0-onnx', '1167c26c90183f20165120292dc5c7684af406ae', [
    file(131130181, '5289497ae11bb612806e56eefa168c6338e3e5d9f548e8012f1e10560e19fa8f'),
    file(3583864, 'b6e09abceac75851eae141e7d51224a9da835c0c03684282fe2d5c42c745754f', 'tokenizer.json'),
  ]),
  preset('gliclass-base-v3.0', 'GLiClass Base v3', 'cnmoro/gliclass-base-v3.0-onnx', '8acca975fd47e89e15f13a4f5446f2ccd1dcf7bb', [
    file(747316021, '1395fde4ae8de8e41f51080c18a09c48c704b5a1dd34d78950b6c9a11efddd7b'),
    file(8649499, '9db2e87fbab9819100edd8d6dc7a54f82167045d04bfb752039dae4efb9cd85c', 'tokenizer.json'),
  ]),
  preset('gliner2.5-small-v1', 'GLiNER 2.5 Small', 'nicolasembleton/gliner2.5-small-v1-onnx', '5e2e3f51adfb0eeb7c1f83464400b4d498d41659', [
    file(288521577, '12dda5cf4b0e9ed3af17596cef1cdbd22185a32fcc230af4f476353b5e4ade1f', 'onnx/model.onnx'),
    ...GLINER_TOKENIZER_FILES,
  ], 'gliner'),
  preset('gliner2.5-base-v1', 'GLiNER 2.5 Base', 'nicolasembleton/gliner2.5-base-v1-onnx', 'b29dcb3c273644e833837933533ac37274fe585e', [
    file(746400205, 'db56fe723c14e856ab5618a5bceb66b55a1e8d2cf5f3026202c45e6ff4b86f42', 'onnx/model.onnx'),
    ...GLINER_TOKENIZER_FILES,
  ], 'gliner'),
  preset('deberta-v3-base-zeroshot-v2.0', 'DeBERTa Zero-shot v2', 'MoritzLaurer/deberta-v3-base-zeroshot-v2.0', '8e7e5af5983a0ddb1a5b45a38b129ab69e2258e8', [
    file(738563249, 'd46fa6c1addc598abd34af8651120291f51417ddfce45b9d5f70bc32d3efa81c', 'onnx/model.onnx'),
    file(1016, 'a1c8011b852ae46d6ac26160d358fa595861d261352885f8f7bfcd2811030d9f', 'config.json'),
    file(8656646, '05402ffae6dd382a8491b1d29bfc139bec5d332662e86a026f433ce54c25c202', 'tokenizer.json'),
    file(1256, 'f5a1a74a632c0e9225e09a21ddf60c2e70ef5d3bfc1f261a24fd8ddab27254d2', 'tokenizer_config.json'),
  ], 'deberta'),
  preset('gliclass-instruct-edge-v1.0', 'GLiClass Instruct Edge (local export)', 'knowledgator/gliclass-instruct-edge-v1.0', '727be8a417f6a7718e591b025e07054c146d8139'),
  preset('gliclass-instruct-base-v1.0', 'GLiClass Instruct Base (local export)', 'knowledgator/gliclass-instruct-base-v1.0', '4f6a108b08a5537f395521d19b5073e197923dd3'),
]);

/** The catalog entry of a model id, or undefined. */
export function findModel(id) {
  return MODELS.find((model) => model.id === id);
}

/** A model file that is missing, of the wrong size or hash, or not a regular file. The message names the file. */
export class JevOnnxIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JevOnnxIntegrityError';
  }
}

/** The directory the ONNX artifacts live in, under the OMC root. */
export function onnxRootOf(omcRoot) {
  return join(omcRoot, 'models', 'onnx');
}

export function modelDirOf(onnxRoot, model) {
  return join(onnxRoot, model.id);
}

function limitOf(name) {
  return name === 'model.onnx' ? MAX_MODEL_BYTES : MAX_SUPPORT_BYTES;
}

/**
 * Open a file for reading only when it is a regular file of at most maxBytes. A FIFO or another special file is refused
 * without waiting for a writer (O_NONBLOCK, then fstat). A symlink to a regular file is followed.
 */
async function openRegular(path, name, maxBytes) {
  let handle;
  try {
    handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new JevOnnxIntegrityError(`${name} is missing`);
    throw new JevOnnxIntegrityError(`${name} cannot be read: ${error.code ?? error.message}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new JevOnnxIntegrityError(`${name} is not a regular file`);
    if (stat.size < 1 || stat.size > maxBytes) throw new JevOnnxIntegrityError(`${name} has an unexpected size`);
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** The SHA-256 and the byte count of an open file, read in chunks. */
async function digestOf(handle) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1 << 20);
  let bytes = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    bytes += bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** The file list of a model: the catalog's files for a hub model; for a local export, the manifest model.json. */
export async function resolveModelFiles(onnxRoot, model) {
  if (model.source.kind === 'hub') return model.source.files;
  const manifestPath = join(modelDirOf(onnxRoot, model), 'model.json');
  const { handle } = await openRegular(manifestPath, 'model.json', MAX_MANIFEST_BYTES);
  let manifest;
  try {
    manifest = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
  } catch {
    throw new JevOnnxIntegrityError('model.json is not valid JSON');
  } finally {
    await handle.close();
  }
  const files = manifest?.files;
  const names = Array.isArray(files) ? files.map((entry) => entry?.name) : [];
  const valid = manifest?.modelId === model.id
    && manifest?.sourceRevision === model.source.revision
    && Array.isArray(files)
    && new Set(names).size === names.length
    && names.includes('model.onnx')
    && names.includes('tokenizer.json')
    && files.every((entry) => typeof entry.name === 'string' && /^[A-Za-z0-9._-]+$/.test(entry.name)
      && Number.isSafeInteger(entry.size) && entry.size > 0
      && typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256));
  if (!valid) throw new JevOnnxIntegrityError('model.json does not describe this model');
  return files.map((entry) => ({ name: entry.name, bytes: entry.size, sha256: entry.sha256 }));
}

/** Check one file of a model directory against its pins; throws JevOnnxIntegrityError naming the file. */
async function verifyFile(path, file) {
  const { handle, size } = await openRegular(path, file.name, limitOf(file.name));
  try {
    if (size !== file.bytes) throw new JevOnnxIntegrityError(`${file.name} has ${size} bytes, expected ${file.bytes}`);
    const digest = await digestOf(handle);
    if (digest.bytes !== file.bytes || digest.sha256 !== file.sha256) {
      throw new JevOnnxIntegrityError(`${file.name} does not match its pinned SHA-256`);
    }
  } finally {
    await handle.close();
  }
}

/** Verify every file of a model (streamed, one file at a time). Returns the verified names; throws on the first bad file. */
export async function verifyModel(onnxRoot, model) {
  const dir = modelDirOf(onnxRoot, model);
  const files = await resolveModelFiles(onnxRoot, model);
  for (const file of files) await verifyFile(join(dir, file.name), file);
  return files.map((file) => file.name);
}

/** A verified file's bytes, for the classifier to load: the file is read in full and checked against its pins. */
export async function readVerifiedModelFile(onnxRoot, model, file) {
  const path = join(modelDirOf(onnxRoot, model), file.name);
  const { handle, size } = await openRegular(path, file.name, limitOf(file.name));
  try {
    if (size !== file.bytes) throw new JevOnnxIntegrityError(`${file.name} has ${size} bytes, expected ${file.bytes}`);
    const data = await handle.readFile();
    if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) {
      throw new JevOnnxIntegrityError(`${file.name} does not match its pinned SHA-256`);
    }
    return data;
  } finally {
    await handle.close();
  }
}

/**
 * Stream one pinned file from the hub into a temporary name, check its size and hash while writing, then link it to its
 * name. A file that fails leaves no bytes behind; an existing file is verified and kept, never replaced.
 */
async function fetchFile(dir, model, file, fetchFn, signal) {
  const target = join(dir, file.name);
  if (await fs.lstat(target).then(() => true, () => false)) {
    await verifyFile(target, file);
    return;
  }
  const url = `${HUB}/${model.source.repository}/resolve/${model.source.revision}/${file.path}`;
  const response = await fetchFn(url, { redirect: 'follow', signal });
  if (!response.ok || !response.body) {
    throw new Error(`download of ${file.name} failed: HTTP ${response.status}`);
  }
  const temp = join(dir, `.${file.name}.${randomUUID()}.partial`);
  const hash = createHash('sha256');
  let size = 0;
  const out = await fs.open(temp, 'wx', 0o600);
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > file.bytes) throw new JevOnnxIntegrityError(`${file.name} is larger than its pinned size`);
      hash.update(chunk);
      await out.write(chunk);
    }
    if (size !== file.bytes || hash.digest('hex') !== file.sha256) {
      throw new JevOnnxIntegrityError(`${file.name} does not match its pinned size or SHA-256; nothing was kept`);
    }
    await out.close();
    try {
      await fs.link(temp, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await verifyFile(target, file);
    }
  } finally {
    await out.close().catch(() => {});
    await fs.rm(temp, { force: true });
  }
}

/**
 * Download a hub model's files into its directory. Only the explicit download command calls this. A local-export model
 * is not downloaded: see exportInstructModel.
 */
export async function downloadModel(onnxRoot, model, { fetchFn = fetch, signal } = {}) {
  if (model.source.kind !== 'hub') {
    throw new Error(`${model.id} is a local export: create it with download --source <checkpoint>`);
  }
  const dir = modelDirOf(onnxRoot, model);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const file of model.source.files) {
    signal?.throwIfAborted();
    await fetchFile(dir, model, file, fetchFn, signal);
  }
}

/**
 * Path of the Python export helper for a module file. The CLI bundle (bridge/cli.cjs) inlines this module, and
 * scripts/build-cli.mjs defines import.meta.url as that bundle, so from bridge/ the helper sits in the package's scripts/.
 */
export function exportScriptPathFor(moduleFile) {
  const dir = dirname(moduleFile);
  const libDir = basename(dir) === 'bridge' ? join(dir, '..', 'scripts', 'lib', 'jev-onnx') : dir;
  return join(libDir, 'export-gliclass-instruct.py');
}

const EXPORT_SCRIPT = exportScriptPathFor(fileURLToPath(import.meta.url));

/**
 * Export a local GLiClass Instruct checkpoint into the model directory with the bundled Python helper. The helper checks the
 * checkpoint's hashes, refuses an existing output directory and writes a model.json manifest; the result is verified before
 * it is reported as installed.
 */
export async function exportInstructModel(onnxRoot, model, { source, python = 'python3', spawnFn = spawnSync } = {}) {
  const match = /^gliclass-instruct-(edge|base)-v1\.0$/.exec(model.id);
  if (!match) throw new Error(`${model.id} has no local export`);
  if (!source) throw new Error(`${model.id} needs --source <checkpoint>`);
  const output = modelDirOf(onnxRoot, model);
  await fs.mkdir(onnxRoot, { recursive: true, mode: 0o700 });
  const run = spawnFn(python, [EXPORT_SCRIPT, '--model', match[1], '--source', source, '--output', output], {
    encoding: 'utf8',
  });
  if (run.error) throw new Error(`cannot run ${python}: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`export of ${model.id} failed: ${(run.stderr || run.stdout || '').trim() || `exit ${run.status}`}`);
  }
  await verifyModel(onnxRoot, model);
}
