/**
 * The directory one call of the memory group runs in (OMC_ONLY_TOOLS=memory). The call takes its directory at its start, and the whole
 * call runs inside it: withTrustedDirectory sets it for the readers of the trusted directory, and withWriteOrigin for the writes. The
 * working directory of the process is never changed, so two calls with two projects do not mix.
 *
 * The directory follows the memory directory rule: OMC_MEMORY_PROJECT when it is set (a value that does not resolve refuses the call).
 * Otherwise it is the one project among the client's roots, when the client lists its roots (protocol revisions before 2026-07-28);
 * with several, the one holding the call's workingDirectory, then the one holding the start directory. Without a decision it is the
 * directory the server started in. A directory in no project (the home directory, a filesystem root, a folder outside git) is not
 * refused here: the memory tools save to the library and say why.
 */
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveClientProject } from '../features/memory/projects.js';
import { withTrustedDirectory } from '../lib/trusted-directory.js';
import { withWriteOrigin } from '../lib/write-origin.js';

export type CallDirectory = { readonly ok: true; readonly directory: string } | { readonly ok: false; readonly reason: string };

/** The first protocol revision whose clients no longer list their roots; they call memory from the directory they started in. */
const START_DIRECTORY_PROTOCOL = '2026-07-28';

/** How long the calls made before the client's roots arrive wait for them, together. A call after that does not wait again for the same read. */
export const CLIENT_ROOTS_WAIT_MS = 2_000;

/**
 * The directory of a call, settled once when the call starts. `startDirectory` is the directory the server started in; without
 * OMC_MEMORY_PROJECT it must still exist, or the call is refused with the reason.
 */
export function callDirectoryOf(env: NodeJS.ProcessEnv, startDirectory: string): CallDirectory {
  if (env.OMC_MEMORY_PROJECT === undefined) {
    if (isDirectory(startDirectory)) return { ok: true, directory: startDirectory };
    return { ok: false, reason: `the folder the server started in does not exist or cannot be read: ${startDirectory}. Restart the server.` };
  }
  const project = resolveClientProject(env, startDirectory);
  return project.ok ? { ok: true, directory: project.project.root } : { ok: false, reason: project.reason };
}

/**
 * The directory of a call, settled when the call starts. Without OMC_MEMORY_PROJECT, the client's roots choose a project first; the
 * workingDirectory of the call only chooses between the client's own roots, so it cannot name a directory of its own.
 */
export async function resolveCallDirectory(
  env: NodeJS.ProcessEnv,
  startDirectory: string,
  roots: ClientRoots,
  workingDirectory: string | undefined,
): Promise<CallDirectory> {
  if (env.OMC_MEMORY_PROJECT !== undefined) return callDirectoryOf(env, startDirectory);
  const root = chooseRootProject(rootProjects(await roots.uris()), workingDirectory, startDirectory);
  return root === undefined ? callDirectoryOf(env, startDirectory) : { ok: true, directory: root };
}

/** Whether a client on this protocol revision lists its roots. Revisions are dates, so they compare as text. */
export function listsRootsAt(protocolVersion: string): boolean {
  return protocolVersion < START_DIRECTORY_PROTOCOL;
}

/** The part of a connected MCP server that reads the client's roots. Both SDK paths provide it. */
export interface RootsPeer {
  getClientCapabilities(): { roots?: unknown } | undefined;
  listRoots(): Promise<{ roots: ReadonlyArray<{ uri: string }> }>;
}

/**
 * Connects the roots of a connection to `roots`. A client that does not declare the roots capability, or a revision that does not list
 * roots, has none, so its calls use the start directory as they did before.
 */
export function connectClientRoots(roots: ClientRoots, peer: RootsPeer, listsRoots: () => boolean): void {
  roots.connect(async () => {
    if (!listsRoots() || peer.getClientCapabilities()?.roots === undefined) return [];
    const answer = await peer.listRoots();
    return answer.roots.map((root) => root.uri);
  });
}

/**
 * The roots a client reports, read from its connection. The calls made before the answer wait for it together, at most
 * CLIENT_ROOTS_WAIT_MS, and then go on without it; a later answer is kept for the calls after it. A roots/list_changed notification makes
 * the next call read them again. A read that fails counts as no roots until the next change.
 */
export class ClientRoots {
  private reader: (() => Promise<readonly string[]>) | undefined;
  private generation = 0;
  private answer: readonly string[] | undefined;
  private reading: Promise<void> | undefined;
  private waiting: Promise<void> | undefined;

  /** Sets how this connection reads its roots. Until then the client has no roots. */
  connect(reader: () => Promise<readonly string[]>): void {
    this.reader = reader;
    this.changed();
  }

  /** The client's roots changed: the next call reads them again. A read still in flight no longer counts. */
  changed(): void {
    this.generation += 1;
    this.answer = undefined;
    this.reading = undefined;
    this.waiting = undefined;
  }

  /** The URIs the client lists, or none when the wait for them ran out. */
  async uris(): Promise<readonly string[]> {
    if (this.reader === undefined) return [];
    if (this.answer !== undefined) return this.answer;
    const reading = this.reading ?? (this.reading = this.start(this.reader, this.generation));
    const waiting = this.waiting ?? (this.waiting = withinLimit(reading, CLIENT_ROOTS_WAIT_MS));
    await waiting;
    return this.answer ?? [];
  }

  private start(reader: () => Promise<readonly string[]>, generation: number): Promise<void> {
    return Promise.resolve()
      .then(reader)
      .then(
        (uris) => {
          if (generation === this.generation) this.answer = uris;
        },
        () => {
          if (generation === this.generation) this.answer = [];
        },
      );
  }
}

/** Resolves when `promise` settles or after `ms`, whichever comes first. */
function withinLimit(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolveLimit) => {
    timer = setTimeout(resolveLimit, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * The local path of a file:// URI a client reports as a root, or undefined for any other URI. A remote host is refused. On Windows
 * the drive letter is kept: file:///C:/work/app is C:\work\app.
 */
export function localPathOfFileUri(uri: string, platform: NodeJS.Platform = process.platform): string | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'file:' || (url.hostname !== '' && url.hostname !== 'localhost')) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (platform !== 'win32') return path;
  const drive = /^\/([A-Za-z]:)(\/.*)?$/.exec(path);
  return drive ? `${drive[1]}${(drive[2] ?? '/').replace(/\//g, '\\')}` : undefined;
}

/** The projects of the client's roots, each as its project root. A root that is not a file:// URI, does not exist, or is in no project is skipped. */
function rootProjects(uris: readonly string[]): string[] {
  const projects: string[] = [];
  for (const uri of uris) {
    const path = localPathOfFileUri(uri);
    if (path === undefined) continue;
    const found = resolveClientProject({ OMC_MEMORY_PROJECT: path }, path);
    if (found.ok && !projects.includes(found.project.root)) projects.push(found.project.root);
  }
  return projects;
}

/** The one project of the roots, or undefined when they do not decide it. */
function chooseRootProject(projects: readonly string[], workingDirectory: string | undefined, startDirectory: string): string | undefined {
  if (projects.length <= 1) return projects[0];
  const holding = (directory: string) => projects.find((project) => isWithin(realDirectory(directory), project));
  return (workingDirectory === undefined ? undefined : holding(resolve(workingDirectory))) ?? holding(startDirectory);
}

/** Whether `child` is `parent` or lies inside it. Both are real paths. */
function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realDirectory(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Runs `run` with `directory` as the trusted directory and the write origin, for everything it starts, including after its awaits. */
export function inCallDirectory<T>(directory: string, run: () => T): T {
  return withTrustedDirectory(directory, () => withWriteOrigin(directory, run));
}
