// Tool policy packs: a directory, a .tar.gz archive or an http(s) URL holding manifest.json, the policy files and SHA256SUMS. `add`
// checks every file against SHA256SUMS and the minOmcVersion of the manifest, installs the pack under ~/.omc/tool-policy-packs/<name>/
// and enables the selected policies in the user switch file, where they are named pack/policy. The pack format follows failproofai
// docs/policies/packs.mdx (MIT); no code is copied. A URL must be https, name a public host (every redirect is checked the same way) and is downloaded only when OMC_TOOL_POLICY_NO_DOWNLOAD is not 1.
// SHA256SUMS sits in the same archive, so it shows that the files match each other, not who sent them: an https origin or a pinned
// digest (--sha256) does that.

import { spawnSync } from 'child_process';
import { promises as dnsPromises } from 'dns';
import { isIP } from 'net';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { gunzipSync } from 'zlib';
import { packFilePath, packageRootOf, packsRoot, readJsonObject, readSums, sha256 } from './tool-policy-custom.mjs';
import { SCOPES, scopePath, setPolicyEnabled } from './tool-policy.mjs';

const PACK_NAME = /^[a-z0-9][a-z0-9-]*$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const DOWNLOAD_TIMEOUT_MS = 30000;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

// The package.json of the running OMC. The source tree (scripts/lib) and the bundled CLI (bridge/) both sit under the package root.
function omcVersion() {
  const root = packageRootOf(dirname(fileURLToPath(import.meta.url)));
  const pkg = root === null ? null : readJsonObject(join(root, 'package.json'));
  if (typeof pkg?.version !== 'string') throw new Error('cannot read the OMC version from package.json');
  return pkg.version;
}

// Compares dotted numbers: negative when a is older than b, zero when equal, positive when newer.
function compareVersions(a, b) {
  const left = String(a).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = String(b).split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// The manifest, checked: a name that is safe as a directory name, and for each policy a name, a .mjs file inside the pack, and the
// tools it covers. Policies get the defaults of an absent category, description and safeUnattended.
function readManifest(dir) {
  const manifest = readJsonObject(join(dir, 'manifest.json'));
  if (manifest === null) throw new Error('manifest.json is missing or is not a JSON object');
  if (typeof manifest.name !== 'string' || !PACK_NAME.test(manifest.name)) {
    throw new Error('manifest name must be lowercase letters, digits and dashes');
  }
  if (typeof manifest.version !== 'string') throw new Error('manifest version must be a string');
  if (!Array.isArray(manifest.policies)) throw new Error('manifest policies must be an array');
  const policies = manifest.policies.map((policy) => {
    if (!isObject(policy) || typeof policy.name !== 'string' || !PACK_NAME.test(policy.name)) {
      throw new Error('each manifest policy needs a name of lowercase letters, digits and dashes');
    }
    if (typeof policy.file !== 'string' || !policy.file.endsWith('.mjs') || packFilePath(dir, policy.file) === null) {
      throw new Error(`policy ${policy.name}: file must be a .mjs path inside the pack`);
    }
    if (!Array.isArray(policy.tools) || !policy.tools.every((tool) => typeof tool === 'string')) {
      throw new Error(`policy ${policy.name}: tools must be a list of tool names`);
    }
    return {
      name: policy.name,
      file: policy.file,
      tools: policy.tools,
      category: typeof policy.category === 'string' ? policy.category : '',
      description: typeof policy.description === 'string' ? policy.description : '',
      safeUnattended: policy.safeUnattended === true,
    };
  });
  return { name: manifest.name, version: manifest.version, minOmcVersion: manifest.minOmcVersion, policies };
}

// Every regular file of the pack, relative to its root. A link or other special file is refused, since it would install unchecked.
function listFiles(root, rel = '') {
  const files = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listFiles(root, path));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`${path} is a link or a special file; a pack may hold regular files only`);
  }
  return files;
}

// Every file of the pack, except SHA256SUMS itself, must have a line in SHA256SUMS with its SHA-256, and every policy file of the
// manifest must be in the pack. Throws on the first file that fails.
function verifyPack(dir, manifest) {
  const sums = readSums(dir);
  if (sums === null) throw new Error('SHA256SUMS is missing: the checksums of the pack cannot be verified');
  const files = listFiles(dir);
  for (const file of files) {
    if (file === 'SHA256SUMS') continue;
    if (sums.get(file) !== sha256(readFileSync(join(dir, file)))) throw new Error(`checksum missing or mismatched for ${file}`);
  }
  for (const policy of manifest.policies) {
    if (!files.includes(policy.file)) throw new Error(`policy file ${policy.file} is missing from the pack`);
  }
}

function checkMinVersion(manifest) {
  if (typeof manifest.minOmcVersion !== 'string') return;
  const version = omcVersion();
  if (compareVersions(version, manifest.minOmcVersion) < 0) {
    throw new Error(`the pack needs OMC ${manifest.minOmcVersion} or newer (minOmcVersion); this is ${version}`);
  }
}

// What `add` enables: with --all every policy; with --policy or --category the named policies and those of the categories; otherwise
// the policies the manifest marks safeUnattended.
function selectPolicies(available, { all, policies: wanted, categories }) {
  const known = new Set(available.map((policy) => policy.category));
  for (const category of categories) {
    if (!known.has(category)) throw new Error(`the pack has no category ${category}`);
  }
  for (const name of wanted) {
    if (!available.some((policy) => policy.name === name)) throw new Error(`the pack has no policy ${name}`);
  }
  if (all) return available;
  if (wanted.length === 0 && categories.length === 0) return available.filter((policy) => policy.safeUnattended);
  return available.filter((policy) => wanted.includes(policy.name) || categories.includes(policy.category));
}

function installPack(dir, name, home) {
  const root = packsRoot(home);
  const target = join(root, name);
  const staging = `${target}.staging`;
  mkdirSync(root, { recursive: true });
  rmSync(staging, { recursive: true, force: true });
  cpSync(dir, staging, { recursive: true });
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
}

// Removes the enabled entries of one pack from every switch file where they are, except the names in keep (the policies its manifest
// still has, which keep their scope). An empty keep removes every entry of the pack. Resolves to the names removed.
function dropPackPolicies(name, keep, { cwd, home }) {
  const removed = new Set();
  for (const scope of SCOPES) {
    const path = scopePath(scope, cwd, home);
    const data = readJsonObject(path);
    if (data === null || !Array.isArray(data.enabledPolicies)) continue;
    const isDropped = (item) => typeof item === 'string' && item.startsWith(`${name}/`) && !keep.has(item);
    const kept = data.enabledPolicies.filter((item) => !isDropped(item));
    if (kept.length === data.enabledPolicies.length) continue;
    for (const item of data.enabledPolicies) if (isDropped(item)) removed.add(item);
    writeFileSync(path, `${JSON.stringify({ ...data, enabledPolicies: kept }, null, 2)}\n`);
  }
  return [...removed];
}

// The members of an archive, checked before anything is extracted: regular files and directories only, names that are relative and
// have no '..'. The unpacked tar stream is capped at MAX_ARCHIVE_BYTES while the gzip is read, so a gzip bomb cannot fill the disk.
// The names and the types come from two listings in the same order. The size of the extracted files is checked after extraction.
function checkArchive(archive) {
  try {
    gunzipSync(readFileSync(archive), { maxOutputLength: MAX_ARCHIVE_BYTES });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new Error(`archive ${basename(archive)} unpacks to more than ${MAX_ARCHIVE_BYTES} bytes`);
    throw new Error(`cannot read ${basename(archive)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const names = spawnSync('tar', ['-tzf', archive]);
  const entries = spawnSync('tar', ['-tvzf', archive]);
  if (names.status !== 0 || entries.status !== 0) throw new Error(`cannot list ${basename(archive)}: ${String(names.stderr)}`);
  const memberNames = String(names.stdout).split('\n').filter(Boolean);
  for (const name of memberNames) {
    if (name.startsWith('/') || name.split('/').includes('..')) {
      throw new Error(`archive member ${name} is an absolute path or has ..; an archive may hold regular files and directories inside its root`);
    }
  }
  String(entries.stdout).split('\n').filter(Boolean).forEach((line, index) => {
    if (line[0] !== '-' && line[0] !== 'd') {
      throw new Error(`${memberNames[index] ?? line} is a link or a special file; an archive may hold regular files and directories only`);
    }
  });
}

// The bytes of the extracted tree, read with lstat so a link is not followed. A file counts by its apparent size, so a sparse member
// counts its full length whatever its stored extents are. Checked before the manifest is read.
function extractedBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const info = lstatSync(path);
    total += info.isDirectory() ? extractedBytes(path) : info.size;
  }
  return total;
}

function unpack(archive, into) {
  checkArchive(archive);
  const extracted = join(into, 'extracted');
  mkdirSync(extracted);
  const result = spawnSync('tar', ['-xzf', archive, '-C', extracted, '--no-same-owner']);
  if (result.status !== 0) throw new Error(`cannot extract ${basename(archive)}: ${String(result.stderr)}`);
  if (extractedBytes(extracted) > MAX_ARCHIVE_BYTES) {
    throw new Error(`archive ${basename(archive)} unpacks to more than ${MAX_ARCHIVE_BYTES} bytes`);
  }
  if (existsSync(join(extracted, 'manifest.json'))) return extracted;
  const dirs = readdirSync(extracted, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (dirs.length === 1 && existsSync(join(extracted, dirs[0].name, 'manifest.json'))) return join(extracted, dirs[0].name);
  throw new Error('the archive has no manifest.json at its top level or in its one directory');
}

const MAX_REDIRECTS = 5;

// True when an address is not public: unspecified, loopback, private, link-local, shared (100.64/10), multicast or reserved IPv4, or the
// IPv6 equivalents. An IPv4-mapped IPv6 address is judged by the IPv4 address it holds.
function isPrivateAddress(address) {
  const mapped = /^::ffff:(.+)$/i.exec(address);
  if (mapped) {
    const tail = mapped[1];
    if (tail.includes('.')) return isPrivateAddress(tail);
    const [high, low] = tail.split(':').map((part) => Number.parseInt(part, 16));
    return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  const ip = address.toLowerCase();
  return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff');
}

// Throws unless the URL is https and its host is public: a literal IP address, or every address the name resolves to.
async function assertPublicUrl(href) {
  const url = new URL(href);
  if (url.protocol !== 'https:') throw new Error(`download of ${href} is not https; only https:// responses are accepted`);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const addresses = isIP(host) ? [host] : (await dnsPromises.lookup(host, { all: true })).map((item) => item.address);
  if (addresses.some(isPrivateAddress)) {
    throw new Error(`download of ${href} reaches ${host}, which is not a public address; only public hosts are accepted`);
  }
}

// The bytes of an https download, under a timeout that also covers the body and a cap on its size: a response over the cap is refused
// while it is read, so a server cannot fill the memory. Redirects are followed by hand, so each hop is checked before it is requested.
async function download(url) {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let target = url;
  let response;
  for (let hop = 0; ; hop += 1) {
    await assertPublicUrl(target);
    response = await fetch(target, { signal, redirect: 'manual' });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location === null) break;
    if (hop === MAX_REDIRECTS) throw new Error(`download of ${url} redirects more than ${MAX_REDIRECTS} times`);
    target = new URL(location, target).href;
  }
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status} for ${url}`);
  // The final URL is https too: checked per hop above, and kept for a response that names its own URL.
  if (response.url && !response.url.startsWith('https://')) {
    throw new Error(`download of ${url} ended at ${response.url}: only https:// responses are accepted`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_DOWNLOAD_BYTES) throw new Error(`download of ${url} is larger than ${MAX_DOWNLOAD_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The directory that holds a pack for the source, with a cleanup for the temporary files that a download or an archive leaves.
// A pinned digest, when given, must match the downloaded archive.
async function resolvePackSource(source, env, sha256Pin) {
  const into = mkdtempSync(join(tmpdir(), 'omc-tool-pack-'));
  const cleanup = () => rmSync(into, { recursive: true, force: true });
  try {
    if (/^https?:\/\//.test(source)) {
      if (!source.startsWith('https://')) throw new Error(`${source} is not an https URL: only https:// downloads are accepted`);
      if (env.OMC_TOOL_POLICY_NO_DOWNLOAD === '1') {
        throw new Error('downloads are off (OMC_TOOL_POLICY_NO_DOWNLOAD=1): give a directory or a local archive');
      }
      const bytes = await download(source);
      if (sha256Pin !== undefined && sha256(bytes) !== sha256Pin.toLowerCase()) {
        throw new Error(`the download of ${source} does not match the pinned --sha256`);
      }
      const archive = join(into, 'pack.tar.gz');
      writeFileSync(archive, bytes);
      return { dir: unpack(archive, into), cleanup };
    }
    if (existsSync(source) && statSync(source).isDirectory()) {
      cleanup();
      return { dir: source, cleanup: () => {} };
    }
    if (existsSync(source) && /\.(tar\.gz|tgz)$/.test(source)) return { dir: unpack(source, into), cleanup };
    throw new Error(`${source} is not a directory, a .tar.gz archive or an http(s) URL`);
  } catch (error) {
    cleanup();
    throw error;
  }
}

// `omc tool-policy add`: installs a pack and enables the selected policies in the user switch file. Resolves to { name, enabled }.
// sha256Pin (--sha256) is a 64-digit hex digest of the archive and needs an https URL as the source.
export async function addPack({
  source,
  home = homedir(),
  cwd = process.cwd(),
  env = process.env,
  all = false,
  policies = [],
  categories = [],
  sha256Pin,
}) {
  if (sha256Pin !== undefined && (!source.startsWith('https://') || !/^[0-9a-f]{64}$/i.test(sha256Pin))) {
    throw new Error('--sha256 takes a 64-digit hex SHA-256 and applies to an https URL only');
  }
  const { dir, cleanup } = await resolvePackSource(source, env, sha256Pin);
  try {
    const manifest = readManifest(dir);
    verifyPack(dir, manifest);
    checkMinVersion(manifest);
    const selected = selectPolicies(manifest.policies, { all, policies, categories });
    installPack(dir, manifest.name, home);
    // A re-add keeps the entries of the policies the new manifest still has, in the scope where they are; the ones it dropped are removed.
    const current = new Set(manifest.policies.map((policy) => `${manifest.name}/${policy.name}`));
    const removed = dropPackPolicies(manifest.name, current, { cwd, home });
    const enabled = selected.map((policy) => `${manifest.name}/${policy.name}`);
    for (const name of enabled) setPolicyEnabled({ cwd, home, scope: 'user', name, enabled: true });
    return { name: manifest.name, enabled, removed };
  } finally {
    cleanup();
  }
}

// `omc tool-policy show`: the manifest of a pack and whether its checksums hold. Reads the manifest only; no policy file is loaded.
export async function showPack({ source, env = process.env }) {
  const { dir, cleanup } = await resolvePackSource(source, env);
  try {
    const manifest = readManifest(dir);
    let checksums = 'ok';
    try {
      verifyPack(dir, manifest);
    } catch {
      checksums = 'mismatch';
    }
    return { name: manifest.name, version: manifest.version, minOmcVersion: manifest.minOmcVersion, checksums, policies: manifest.policies };
  } finally {
    cleanup();
  }
}

// `omc tool-policy remove`: deletes an installed pack and disables its policies in every switch file.
export function removePack({ name, home = homedir(), cwd = process.cwd() }) {
  if (!PACK_NAME.test(name)) throw new Error(`invalid pack name ${name}`);
  const dir = join(packsRoot(home), name);
  if (!existsSync(dir)) throw new Error(`pack ${name} is not installed`);
  rmSync(dir, { recursive: true, force: true });
  dropPackPolicies(name, new Set(), { cwd, home });
  return { name };
}
