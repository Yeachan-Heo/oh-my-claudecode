/**
 * Memory sync through a git remote. The device folders of the memory bundle are kept in `refs/omc/memory` of a repository the user
 * chooses; the merge rules are those of the shared-folder sync (sync.ts), which this module drives with a staging folder.
 *
 * The remote is untrusted: whoever can push to it controls its content. So the address is checked before the first network exchange, the
 * tree of the remote is checked before anything is unpacked, and a skill or a directive of a device is imported only after the user approves
 * it (`approved.json`). A device that is new, or a skill or directive that is new or changed, is held until then.
 *
 * The sync repository lives in `<memory .omc>/state/memory-sync/git` (memoryOmcRootOf), apart from the project's own repository. Git runs with
 * the inherited `GIT_*` variables dropped, so the project's index and branches are never read or written by it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLock } from '../../lib/file-lock.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { commandInvocation, findWindowsCommand } from '../../../scripts/lib/windows-shim.mjs';
import { type BundleElement, CONCEPT_DIRS, elementsOf, readBundleDir, versionOf, writeBundleDir } from './bundle.js';
import { memoryOmcRootOf } from './collect.js';
import { checkoutFoldersOf, deviceIdOf, GLOBAL_FOLDER, syncMemory } from './sync.js';

export interface MemoryGitSyncOptions {
  projectRoot: string;
  /** A remote name of the project, or an address. */
  remote: string;
  /** Approves the first push and the import of the new or changed devices, skills and directives this run lists. */
  yes?: boolean;
  /** Takes the entries this device deleted that an approved device folder carries again, instead of holding them. */
  acceptReturned?: boolean;
  /** Allows an address that is a remote of the project. */
  allowProjectRemote?: boolean;
  /** Allows an address that is public, not confirmed private on GitHub, or not on GitHub. */
  allowNonPrivate?: boolean;
  now?: Date;
}

export interface MemoryGitSyncReport {
  /** 0 done, 1 error, 2 rejected bundle, 3 approval needed. */
  code: 0 | 1 | 2 | 3;
  /** What happened, one line each. Credentials in an address are removed. */
  messages: string[];
  /** Devices and elements held by this run, for the user to approve with `yes`. */
  held: string[];
  /** The held lines this run approved with `yes`. */
  approved: string[];
  /** Device folders the import or the tree check refused, with the reason. */
  rejected: Array<{ device: string; reason: string }>;
  /** The files of a first push that waits for `yes`. */
  files: string[];
  /** Whether this run pushed a new commit. */
  pushed: boolean;
}

export interface MemorySyncStatus {
  /** The sync repository. */
  repo: string;
  initialised: boolean;
  /** The commit of the local sync branch, or null. */
  head: string | null;
  /** The devices with approved skills and directives, by device id. */
  approvedDevices: string[];
  /** When the last run that did not fail finished, as an ISO time, or null. */
  lastExchange: string | null;
  /** The other devices in the sync checkout, by device id. */
  devices: string[];
  /** Conflict copies kept under `state/memory-sync/conflicts`. */
  conflicts: number;
  /** The lines a sync would hold, as in `held`, from the checkout. */
  held: string[];
  /** Whether the checkout has uncommitted files, or the sync branch is not the commit the last exchange left. Project memory is not compared. */
  unsentChanges: boolean;
}

const REMOTE_REF = 'refs/omc/memory';
const LOCAL_BRANCH = 'refs/heads/memory';
const FETCHED_REF = 'refs/omc/fetched';
const COMMIT_MESSAGE = 'omc memory sync';
const FIRST_PUSH_NOTICE = 'first push: deletions do not travel, and git history keeps what was sent';
const LAST_EXCHANGE = 'last-exchange.json';
const MAX_PUSH_RETRIES = 3;
const MAX_FILES = 20_000;
const MAX_BYTES = 50 * 1024 * 1024;
const GIT_TIMEOUT_MS = 300_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GH_TIMEOUT_MS = 30_000;
const LOCK_TIMEOUT_MS = 30_000;
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GIT_NAME = /^[A-Za-z0-9_.-]+$/;
const GATED_KINDS = new Set(['skill', 'directive']);
/** The repository settings that keep a remote from running code or rewriting files of the sync repository. */
const REPO_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.symlinks', 'false'],
  ['core.autocrlf', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['commit.gpgsign', 'false'],
  ['user.name', 'omc memory sync'],
  ['user.email', 'memory-sync@omc.invalid'],
];

/** The approvals in `approved.json`: per device folder, the version of each skill and directive the user approved, by approval key. */
type Approvals = Record<string, Record<string, string>>;

/** A device folder of the remote, read and checked, with its skill and directive versions. */
interface Incoming {
  device: string;
  files: Map<string, string>;
  versions: Record<string, string>;
}

interface RunContext {
  projectRoot: string;
  memoryDir: string;
  repo: string;
  address: string;
  yes: boolean;
  acceptReturned: boolean;
  now: Date;
  report: MemoryGitSyncReport;
  approved: Set<string>;
  /** Set when the remote is empty and the first push waits for `yes`. */
  firstPushWaits: boolean;
}

interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Removes the user and password of an address from text that may be shown. */
export function redact(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@');
}

function emptyReport(): MemoryGitSyncReport {
  return { code: 0, messages: [], held: [], approved: [], rejected: [], files: [], pushed: false };
}

/** The sync state of the memory location: a linked worktree shares the state of its main worktree. The device id stays per worktree. */
function memoryDirOf(projectRoot: string): string {
  return join(memoryOmcRootOf(projectRoot), 'state', 'memory-sync');
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** The environment of every git run: the inherited `GIT_*` variables dropped, the protocols and prompts fixed. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith('GIT_')) env[name] = value;
  }
  return { ...env, GIT_ALLOW_PROTOCOL: 'file:https:ssh', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
}

function git(cwd: string, args: string[]): GitResult {
  const run = spawnSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  return {
    status: run.error || run.status === null ? 1 : run.status,
    stdout: run.stdout ?? '',
    stderr: redact(`${run.stderr ?? ''}${run.error ? run.error.message : ''}`),
  };
}

/** The remote names of the project; none when the project is not a repository. */
function remoteNamesOf(projectRoot: string): string[] {
  const run = git(projectRoot, ['remote']);
  return run.status === 0 ? run.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
}

/** Every fetch and push address configured for the project. */
function projectAddressesOf(projectRoot: string): string[] {
  const run = git(projectRoot, ['config', '--local', '--get-regexp', '^remote\\..*\\.(url|pushurl)$']);
  if (run.status !== 0) return [];
  return run.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(' ') + 1));
}

/**
 * Whether an address is a URL (`scheme://`, `user@host:path`, or `host:path` of an SSH alias) rather than a local path. A one-letter host is
 * a drive letter, so `C:\repo` stays a local path.
 */
function isUrlAddress(address: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(address) || /^[^/\s]+@[^/\s]+:/.test(address) || /^[^/\\\s:]{2,}:/.test(address);
}

/** An address as it compares with another: a local path made absolute from the project, without a trailing slash or `.git`. */
function comparable(address: string, projectRoot: string): string {
  const trimmed = address.trim();
  const text = isUrlAddress(trimmed) ? trimmed : resolve(projectRoot, trimmed);
  return text.replace(/\/+$/, '').replace(/\.git$/, '');
}

/** The owner and repository of a GitHub address, or undefined for any other address. */
export function githubRepoOf(address: string): { owner: string; repo: string } | undefined {
  const match = /^(?:(?:https?|ssh|git):\/\/)?(?:[^@/\s]+@)?github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(address.trim());
  if (!match || !GIT_NAME.test(match[1]) || !GIT_NAME.test(match[2])) return undefined;
  return { owner: match[1], repo: match[2] };
}

/** Whether a GitHub repository is private, checked with `gh api` on every run. Anything but a clear answer is unknown. */
function githubVisibilityOf(owner: string, repo: string): 'private' | 'public' | 'unknown' {
  const args = ['api', `repos/${owner}/${repo}`, '--jq', '.private'];
  // On Windows gh is found on PATH with its extension, and a gh.cmd shim starts as windows-shim.mjs says: spawn starts neither by name.
  let start: { file: string; args: string[]; windowsVerbatimArguments: boolean };
  try {
    start = process.platform === 'win32'
      ? commandInvocation(findWindowsCommand('gh') ?? 'gh', args)
      : { file: 'gh', args, windowsVerbatimArguments: false };
  } catch {
    return 'unknown';
  }
  const run = spawnSync(start.file, start.args, {
    encoding: 'utf8',
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    timeout: GH_TIMEOUT_MS,
    windowsHide: true,
    windowsVerbatimArguments: start.windowsVerbatimArguments,
  });
  if (run.error || run.status !== 0) return 'unknown';
  const answer = (run.stdout ?? '').trim();
  if (answer === 'true') return 'private';
  if (answer === 'false') return 'public';
  return 'unknown';
}

type AddressResolution = { ok: true; address: string } | { ok: false; code: 1 | 3; message: string };

/**
 * The address to sync with: a remote name through `remote get-url --push`, an address through `ls-remote --get-url`. Refused before any
 * network exchange when it is a remote of the project, public, unknown or not on GitHub, unless the matching flag is given.
 */
function resolveAddress(options: MemoryGitSyncOptions): AddressResolution {
  const { projectRoot, remote } = options;
  if (remote.trim() === '' || remote.startsWith('-')) {
    return { ok: false, code: 1, message: 'refused the address: it is empty or starts with "-"' };
  }
  const names = remoteNamesOf(projectRoot);
  const run = names.includes(remote)
    ? git(projectRoot, ['remote', 'get-url', '--push', remote])
    : git(projectRoot, ['ls-remote', '--get-url', remote]);
  const raw = run.stdout.trim();
  if (run.status !== 0 || raw === '' || raw.startsWith('-')) {
    return { ok: false, code: 1, message: `cannot resolve the address "${redact(remote)}": ${run.stderr.trim()}` };
  }
  // A relative local path is made absolute here: the fetch and the push run in the sync repository, not in the project.
  const address = isUrlAddress(raw) ? raw : resolve(projectRoot, raw);
  const shown = redact(address);
  const own = projectAddressesOf(projectRoot).some((url) => comparable(url, projectRoot) === comparable(address, projectRoot));
  if (own && options.allowProjectRemote !== true) {
    return {
      ok: false,
      code: 3,
      message: `${shown} is a remote of this project: pass allowProjectRemote to sync with it`,
    };
  }
  const github = githubRepoOf(address);
  if (github !== undefined) {
    const visibility = githubVisibilityOf(github.owner, github.repo);
    if (visibility === 'private') return { ok: true, address };
    if (options.allowNonPrivate !== true) {
      const reason = visibility === 'public' ? 'a public GitHub repository' : 'a GitHub repository whose privacy could not be checked';
      return { ok: false, code: 3, message: `${shown} is ${reason}: pass allowNonPrivate to sync with it` };
    }
    return { ok: true, address };
  }
  if (options.allowNonPrivate !== true) {
    return { ok: false, code: 3, message: `${shown} is not a GitHub repository confirmed private: pass allowNonPrivate to sync with it` };
  }
  return { ok: true, address };
}

/** The sha of `refs/omc/memory` at the remote, or null when the ref is missing. A failure is an error: nothing is changed. */
function remoteHeadOf(cwd: string, address: string): { ok: true; sha: string | null } | { ok: false; message: string } {
  const run = git(cwd, ['ls-remote', address, REMOTE_REF]);
  if (run.status !== 0) return { ok: false, message: `cannot read the remote: ${run.stderr.trim() || 'ls-remote failed'}` };
  const line = run.stdout.split('\n').find((entry) => entry.endsWith(`\t${REMOTE_REF}`));
  return { ok: true, sha: line === undefined ? null : line.split('\t')[0] };
}

/** Creates the sync repository if needed and applies the settings of `REPO_CONFIG`. Returns the error, or undefined. */
function ensureRepo(repo: string): string | undefined {
  if (lstatOrNull(repo)?.isSymbolicLink() || lstatOrNull(join(repo, '.git'))?.isSymbolicLink()) {
    return `${repo} is a symbolic link`;
  }
  if (!existsSync(join(repo, '.git'))) {
    mkdirSync(repo, { recursive: true });
    const init = git(repo, ['init', '--quiet']);
    if (init.status !== 0) return init.stderr.trim();
  }
  for (const [key, value] of REPO_CONFIG) {
    const set = git(repo, ['config', '--local', key, value]);
    if (set.status !== 0) return set.stderr.trim();
  }
  const head = git(repo, ['symbolic-ref', 'HEAD', LOCAL_BRANCH]);
  return head.status === 0 ? undefined : head.stderr.trim();
}

/** The paths of a tree listing that the bundle format allows: a device folder with an index, a log or concept files. */
function allowedPath(path: string): boolean {
  const parts = path.split('/');
  if (parts.length < 2 || !DEVICE_ID.test(parts[0])) return false;
  // The global library of a device folder is a bundle of its own in `global/`, with the files of a device folder.
  const inner = parts[1] === GLOBAL_FOLDER ? parts.slice(2) : parts.slice(1);
  if (inner.length === 1) return inner[0] === 'index.md' || inner[0] === 'log.md';
  if (inner.length !== 2 || !CONCEPT_DIRS.includes(inner[0])) return false;
  const name = inner[1];
  return name.length > 3 && name.endsWith('.md') && !name.startsWith('.') && ![...name].some((char) => char === '\\' || char.charCodeAt(0) < 32);
}

/** Why the tree of a commit is refused, or undefined when every entry is a regular file at an allowed path, within the limits. */
function treeRefusalOf(repo: string, commit: string): string | undefined {
  const listing = git(repo, ['ls-tree', '-r', '-l', '-z', commit]);
  if (listing.status !== 0) return `cannot list the tree: ${listing.stderr.trim()}`;
  const entries = listing.stdout.split('\0').filter((entry) => entry !== '');
  if (entries.length > MAX_FILES) return `more than ${MAX_FILES} files`;
  let bytes = 0;
  for (const entry of entries) {
    const match = /^(\d{6}) (\S+) [0-9a-f]+ +(\S+)\t([\s\S]*)$/.exec(entry);
    if (match === null) return 'an entry that cannot be read';
    const [, mode, type, size, path] = match;
    if (mode !== '100644' || type !== 'blob') return `${mode} ${type} at ${JSON.stringify(path.slice(0, 200))}`;
    if (!allowedPath(path)) return `path ${JSON.stringify(path.slice(0, 200))}`;
    bytes += Number(size);
    if (bytes > MAX_BYTES) return `more than ${MAX_BYTES} bytes`;
  }
  return undefined;
}

/** Moves the sync branch and the work tree to `head` (or to an empty tree), and removes what the tree does not track. */
function checkout(repo: string, head: string | null): string | undefined {
  if (head === null) {
    git(repo, ['update-ref', '-d', LOCAL_BRANCH]);
    const empty = git(repo, ['read-tree', '--empty']);
    if (empty.status !== 0) return empty.stderr.trim();
  } else {
    const update = git(repo, ['update-ref', LOCAL_BRANCH, head]);
    if (update.status !== 0) return update.stderr.trim();
    const reset = git(repo, ['reset', '--quiet', '--hard']);
    if (reset.status !== 0) return reset.stderr.trim();
  }
  const clean = git(repo, ['clean', '-ffd', '--quiet']);
  return clean.status === 0 ? undefined : clean.stderr.trim();
}

/** Why the checked-out tree is not plain, or undefined: each device folder and concept folder must be a real folder, not a link. */
function plainTreeError(repo: string): string | undefined {
  for (const name of readdirSync(repo)) {
    if (name === '.git') continue;
    if (!DEVICE_ID.test(name) || lstatOrNull(join(repo, name))?.isDirectory() !== true) return `${name} is not a device folder`;
    const globalFolder = lstatOrNull(join(repo, name, GLOBAL_FOLDER));
    if (globalFolder !== null && !globalFolder.isDirectory()) return `${name}/${GLOBAL_FOLDER} is not a folder`;
    for (const folder of [name, `${name}/${GLOBAL_FOLDER}`]) {
      for (const concept of CONCEPT_DIRS) {
        const dir = lstatOrNull(join(repo, ...folder.split('/'), concept));
        if (dir !== null && !dir.isDirectory()) return `${folder}/${concept} is not a folder`;
      }
    }
  }
  return undefined;
}

/** The approval key of a skill (by its location) or a directive (by its id). */
function approvalKeyOf(element: BundleElement): string {
  return element.kind === 'skill' ? `skill:${String(element.meta.location)}` : `directive:${element.id}`;
}

/**
 * The version of each skill and directive of a bundle, by approval key. A checkout of this memory on this machine has no directive to approve: its
 * directives are the memory's own and are not taken from its folder (see syncMemory). Throws when a concept cannot be read.
 */
function gatedVersionsOf(files: Map<string, string>, checkoutFolder: boolean): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const element of elementsOf(files)) {
    if (!GATED_KINDS.has(element.kind) || (checkoutFolder && element.kind === 'directive')) continue;
    versions[approvalKeyOf(element)] = versionOf(element);
  }
  return versions;
}

function readApprovals(memoryDir: string): Approvals {
  const file = join(memoryDir, 'approved.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { devices?: unknown };
    if (parsed.devices === null || typeof parsed.devices !== 'object' || Array.isArray(parsed.devices)) return {};
    return parsed.devices as Approvals;
  } catch {
    // A file that cannot be read approves nothing: every device is held again.
    return {};
  }
}

function writeApprovals(memoryDir: string, approvals: Approvals): void {
  atomicWriteFileSync(join(memoryDir, 'approved.json'), `${JSON.stringify({ devices: approvals }, null, 2)}\n`);
}

/** The commit of the local sync branch, or null when there is none. */
function headOf(repo: string): string | null {
  const run = git(repo, ['rev-parse', '--verify', '--quiet', LOCAL_BRANCH]);
  return run.status === 0 ? run.stdout.trim() : null;
}

/** The time and the sync branch commit that the last run which did not fail left, or null when there was none. */
function readLastExchange(memoryDir: string): { at: string; head: string | null } | null {
  const file = join(memoryDir, LAST_EXCHANGE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { at?: unknown; head?: unknown };
    if (typeof parsed.at !== 'string') return null;
    return { at: parsed.at, head: typeof parsed.head === 'string' ? parsed.head : null };
  } catch {
    return null;
  }
}

function recordExchange(memoryDir: string, repo: string, at: Date): void {
  atomicWriteFileSync(join(memoryDir, LAST_EXCHANGE), `${JSON.stringify({ at: at.toISOString(), head: headOf(repo) }, null, 2)}\n`);
}

/** The device id of this project as it is recorded, without making one. Undefined when there is none yet. */
function ownDeviceOf(projectRoot: string): string | undefined {
  const file = join(getOmcRoot(projectRoot), 'state', 'device-id');
  if (!existsSync(file)) return undefined;
  const id = readFileSync(file, 'utf8').split('\n')[0].trim();
  return id === '' ? undefined : id;
}

function sameVersions(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  if (a === undefined) return false;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((key) => a[key] === b[key]);
}

/** The lines that hold a device: a device that is not approved, or a skill or directive that is new or changed for it. Empty when none. */
function heldLinesOf(item: Incoming, approvals: Approvals): string[] {
  const known = approvals[item.device];
  if (known === undefined) return [`${item.device}: new device`];
  const lines: string[] = [];
  for (const key of Object.keys(item.versions).sort()) {
    if (known[key] === undefined) lines.push(`${item.device}: ${key} is new`);
    else if (known[key] !== item.versions[key]) lines.push(`${item.device}: ${key} changed`);
  }
  return lines;
}

/**
 * The device folders of the checkout, except this device's own, read and described. A folder that cannot be read is rejected. `checkouts` holds the
 * folders of the other checkouts of this memory on this machine (see checkoutFoldersOf).
 */
function readIncoming(repo: string, own: string, checkouts: ReadonlySet<string>, report: MemoryGitSyncReport): Incoming[] {
  const incoming: Incoming[] = [];
  for (const device of readdirSync(repo).filter((name) => DEVICE_ID.test(name) && name !== own).sort()) {
    try {
      const files = readBundleDir(join(repo, device));
      incoming.push({ device, files, versions: gatedVersionsOf(files, checkouts.has(device)) });
    } catch (error) {
      report.rejected.push({ device, reason: `unreadable: ${(error as Error).message}` });
    }
  }
  return incoming;
}

/**
 * Imports the approved device folders: they are copied to an empty staging folder, which the shared-folder sync pulls. The approvals are
 * recorded for the devices the sync accepted.
 */
async function importApproved(ctx: RunContext, items: Incoming[], approvals: Approvals): Promise<void> {
  const staging = mkdtempSync(join(ctx.memoryDir, 'staging-'));
  try {
    for (const item of items) writeBundleDir(join(staging, item.device), item.files);
    const pulled = await syncMemory({ projectRoot: ctx.projectRoot, dir: staging, pull: true, push: false, now: ctx.now, acceptReturned: ctx.acceptReturned });
    ctx.report.rejected.push(...pulled.rejected);
    ctx.report.messages.push(...pulled.warnings);
    for (const item of pulled.returned) {
      ctx.report.held.push(`returned ${item.key} from ${item.device}: deleted on this device, not imported (run with --accept-returned to take it)`);
    }
    for (const item of pulled.restored) ctx.approved.add(`restored ${item.key} from ${item.device}`);
    let changed = false;
    for (const item of items) {
      if (pulled.rejected.some((entry) => entry.device === item.device)) continue;
      if (!sameVersions(approvals[item.device], item.versions)) {
        approvals[item.device] = item.versions;
        changed = true;
      }
    }
    if (changed) writeApprovals(ctx.memoryDir, approvals);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function failWith(ctx: RunContext, message: string): 'error' {
  ctx.report.code = 1;
  ctx.report.messages.push(redact(message));
  return 'error';
}

function refuse(ctx: RunContext, message: string): 'done' {
  if (ctx.report.code === 0) ctx.report.code = 2;
  ctx.report.messages.push(redact(message));
  return 'done';
}

/**
 * One pass of the sync: fetch the remote head, check its tree, check out, import the approved devices, push this device's folder.
 * `moved` when the push was rejected because the remote head changed: the caller repeats the pass.
 */
async function attempt(ctx: RunContext): Promise<'done' | 'moved' | 'error'> {
  const { repo, address, report } = ctx;
  report.held = [];
  report.rejected = [];
  report.files = [];
  ctx.firstPushWaits = false;

  const probe = remoteHeadOf(ctx.projectRoot, address);
  if (!probe.ok) return failWith(ctx, probe.message);
  const remoteSha = probe.sha;
  const setup = ensureRepo(repo);
  if (setup !== undefined) return failWith(ctx, `cannot prepare the sync repository: ${setup}`);

  let head: string | null = null;
  if (remoteSha !== null) {
    const fetched = git(repo, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', address, `+${REMOTE_REF}:${FETCHED_REF}`]);
    if (fetched.status !== 0) return failWith(ctx, `fetch failed: ${fetched.stderr.trim()}`);
    const fetchedHead = git(repo, ['rev-parse', '--verify', '--quiet', `${FETCHED_REF}^{commit}`]);
    if (fetchedHead.status !== 0) return failWith(ctx, 'the fetched ref is not a commit');
    head = fetchedHead.stdout.trim();
    // Checked before anything is unpacked: a refused tree leaves the work tree and the sync branch as they were.
    const refusal = treeRefusalOf(repo, head);
    if (refusal !== undefined) return refuse(ctx, `refused the remote tree: ${refusal}`);
  }

  const checkoutError = checkout(repo, head);
  if (checkoutError !== undefined) return failWith(ctx, `cannot check out the remote tree: ${checkoutError}`);
  const plain = plainTreeError(repo);
  if (plain !== undefined) return refuse(ctx, `refused the checked-out tree: ${plain}`);

  const own = deviceIdOf(ctx.projectRoot).id;
  const approvals = readApprovals(ctx.memoryDir);
  const toImport: Incoming[] = [];
  for (const item of readIncoming(repo, own, checkoutFoldersOf(ctx.projectRoot), report)) {
    const lines = heldLinesOf(item, approvals);
    if (lines.length === 0) {
      toImport.push(item);
    } else if (ctx.yes) {
      toImport.push(item);
      for (const line of lines) ctx.approved.add(line);
    } else {
      report.held.push(...lines);
    }
  }
  if (toImport.length > 0) {
    try {
      await importApproved(ctx, toImport, approvals);
    } catch (error) {
      return failWith(ctx, `import failed: ${(error as Error).message}`);
    }
  }

  const pushed = await syncMemory({ projectRoot: ctx.projectRoot, dir: repo, push: true, pull: false, now: ctx.now });
  report.messages.push(...pushed.warnings);
  if (git(repo, ['add', '-A']).status !== 0) return failWith(ctx, 'cannot stage the device folder');
  const files = git(repo, ['diff', '--cached', '--name-only', '-z']).stdout.split('\0').filter((file) => file !== '');
  if (files.length === 0) return 'done';
  if (head === null) report.messages.push(FIRST_PUSH_NOTICE);
  if (head === null && !ctx.yes) {
    report.files = files;
    ctx.firstPushWaits = true;
    report.messages.push(`the first push to ${redact(address)} needs yes: ${files.length} files`);
    return 'done';
  }

  const commit = git(repo, ['commit', '--quiet', '--no-verify', '-m', COMMIT_MESSAGE]);
  if (commit.status !== 0) return failWith(ctx, `cannot commit: ${commit.stderr.trim()}`);
  // No force: a push onto a moved head is rejected, and the caller starts again from the new head.
  const push = git(repo, ['push', '--quiet', '--no-verify', address, `${LOCAL_BRANCH}:${REMOTE_REF}`]);
  if (push.status === 0) {
    report.pushed = true;
    return 'done';
  }
  const after = remoteHeadOf(ctx.projectRoot, address);
  if (!after.ok) return failWith(ctx, after.message);
  if (after.sha !== remoteSha) return 'moved';
  return failWith(ctx, `push failed: ${push.stderr.trim()}`);
}

async function runLocked(options: MemoryGitSyncOptions, memoryDir: string): Promise<MemoryGitSyncReport> {
  const report = emptyReport();
  const resolved = resolveAddress(options);
  if (!resolved.ok) {
    report.code = resolved.code;
    report.messages.push(resolved.message);
    return report;
  }
  const ctx: RunContext = {
    projectRoot: options.projectRoot,
    memoryDir,
    repo: join(memoryDir, 'git'),
    address: resolved.address,
    yes: options.yes === true,
    acceptReturned: options.acceptReturned === true,
    now: options.now ?? new Date(),
    report,
    approved: new Set(),
    firstPushWaits: false,
  };
  for (let retries = 0; ; retries++) {
    const outcome = await attempt(ctx);
    if (outcome !== 'moved') break;
    if (retries === MAX_PUSH_RETRIES) {
      failWith(ctx, `the remote head moved in every one of ${MAX_PUSH_RETRIES + 1} attempts`);
      break;
    }
  }
  if (report.code !== 1) recordExchange(memoryDir, ctx.repo, ctx.now);
  report.approved = [...ctx.approved].sort();
  report.messages = [...new Set(report.messages)];
  if (report.code === 0) {
    if (report.rejected.length > 0) report.code = 2;
    else if (report.held.length > 0 || ctx.firstPushWaits) report.code = 3;
  }
  return report;
}

/**
 * Syncs the memory bundles with a git remote. Returns the code: 0 done, 1 error (nothing of the remote was checked out), 2 a rejected bundle
 * or tree, 3 approval needed (`yes` is missing for a held device or the first push, or a consent flag is missing for the address).
 */
export async function syncMemoryGit(options: MemoryGitSyncOptions): Promise<MemoryGitSyncReport> {
  try {
    const memoryDir = memoryDirOf(options.projectRoot);
    mkdirSync(memoryDir, { recursive: true });
    return await withFileLock(join(memoryDir, 'git.lock'), () => runLocked(options, memoryDir), { timeoutMs: LOCK_TIMEOUT_MS });
  } catch (error) {
    return { ...emptyReport(), code: 1, messages: [redact(`error: ${(error as Error).message}`)] };
  }
}

/** The state of the git sync of a project. Makes no network exchange. */
export function memorySyncStatus(projectRoot: string): MemorySyncStatus {
  const memoryDir = memoryDirOf(projectRoot);
  const repo = join(memoryDir, 'git');
  const initialised = existsSync(join(repo, '.git'));
  const head = initialised ? headOf(repo) : null;
  const approvals = readApprovals(memoryDir);
  const last = readLastExchange(memoryDir);
  const devices: string[] = [];
  const held: string[] = [];
  let uncommitted = false;
  if (initialised) {
    const scratch = emptyReport();
    for (const item of readIncoming(repo, ownDeviceOf(projectRoot) ?? '', checkoutFoldersOf(projectRoot), scratch)) {
      devices.push(item.device);
      held.push(...heldLinesOf(item, approvals));
    }
    held.push(...scratch.rejected.map((entry) => `${entry.device}: ${entry.reason}`));
    uncommitted = git(repo, ['status', '--porcelain']).stdout.trim() !== '';
  }
  const conflictsDir = join(memoryDir, 'conflicts');
  return {
    repo,
    initialised,
    head,
    approvedDevices: Object.keys(approvals).sort(),
    lastExchange: last?.at ?? null,
    devices,
    conflicts: existsSync(conflictsDir) ? readdirSync(conflictsDir).length : 0,
    held,
    unsentChanges: uncommitted || head !== (last?.head ?? null),
  };
}
