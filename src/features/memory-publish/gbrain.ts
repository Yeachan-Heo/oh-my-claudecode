/**
 * The gbrain sink of the publish queue. Each queued page is written with `gbrain put <slug>`, the command for gbrain's put_page, after
 * the project page it links to. The page goes on stdin; `--force` is never passed, and a fixed request id makes a replay safe. The
 * design follows claude-mem's gbrain export (src/services/integrations/GbrainExporter.ts, Apache-2.0): the same arguments, the same
 * answers that count as written, and the same cut of a long page.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import { commandInvocation, findWindowsCommand } from '../../../scripts/lib/windows-shim.mjs';
import { killProcessTreeSync } from '../../platform/process-utils.js';
import type { PublishResult, PublishSink } from './drain.js';
import { projectSegment, type PublishEntry } from './queue.js';

/** One `gbrain put` may run this long before it is killed and retried. */
export const GBRAIN_REQUEST_TIMEOUT_MS = 30_000;
/** A longer page is cut here, keeping the link to the project page. The cut is logged. */
export const GBRAIN_MAX_CONTENT_CHARS = 100_000;

const DEFAULT_BIN = 'gbrain';
const DEFAULT_PREFIX = 'omc';
const MAX_OUTPUT_BYTES = 1_000_000;
const SLUG_SEGMENT = /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u;
/** Answers that mean the page or the request is already in the brain: the write counts as done. */
const ALREADY_PRESENT = new Set(['revision_required', 'idempotency_conflict']);
/** The reason an entry is held while disableExternalLLM applies: no `gbrain` process is started for it. */
const HELD_UNDER_SWITCH = 'security.disableExternalLLM is set: no gbrain command is started';
/** Start errors that will not change by waiting: the sink stops. */
const NOT_STARTED = new Set(['ENOENT', 'ENOTDIR', 'EACCES']);
/** Refusals of the page content itself: the entry is skipped and the sink goes on. Any other failure stops the sink. */
const CONTENT_REFUSAL = /slug|content|frontmatter|validation|too_large/i;

export interface GbrainCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not be started. */
  spawnCode?: string;
}

export type GbrainCommandRunner = (bin: string, args: string[], stdin: string) => Promise<GbrainCommandResult>;

/** A command name or an absolute path; shell syntax and relative paths are refused. */
export function normalizeGbrainBin(value: string): string | null {
  const raw = value.trim();
  if (!raw || raw.length > 4096 || /[|&;<>`$"'\n\r]/.test(raw)) return null;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) return raw;
  const absolute = raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  if (!absolute || raw.split(/[\\/]/).includes('..')) return null;
  return raw;
}

/** A slug prefix such as `omc` or `notes/omc`: one or more slug segments, no leading or trailing slash. */
export function normalizeGbrainPrefix(value: string): string | null {
  const raw = value.trim().replace(/^\/+|\/+$/g, '');
  if (!raw || raw.length > 80) return null;
  return raw.split('/').every(part => SLUG_SEGMENT.test(part)) ? raw : null;
}

/** One slug segment from any text: letters and digits of any script, lower case, separators collapsed to `-`. */
function slugSegment(value: string, fallback: string): string {
  const parts = value.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}._-]+/u).filter(Boolean);
  const segment = parts.join('-').replace(/^[-._]+/, '').replace(/[-._]+$/, '').slice(0, 80);
  return SLUG_SEGMENT.test(segment) ? segment : fallback;
}

function isPageSlug(slug: string): boolean {
  return slug.length <= 255 && slug.split('/').every(part => SLUG_SEGMENT.test(part));
}

/** A UUID-shaped request id that is the same for the same key, so a replayed write is recognised. */
function requestId(key: string): string {
  const bytes = Uint8Array.from(createHash('sha256').update(key).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function oneLine(value: string, max = 200): string {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

interface GbrainPage {
  slug: string;
  requestId: string;
  markdown: string;
  reason: string;
}

/** The project page: `<prefix>/projects/<name>-<8 hex>`. The hash is of the full path, so two projects with one name stay apart. */
function projectPage(project: string, prefix: string): GbrainPage {
  const name = basename(project) || 'project';
  const hash = createHash('sha256').update(`gbrain-project\0${project}`).digest('hex').slice(0, 8);
  const slug = `${prefix}/projects/${slugSegment(name, 'project')}-${hash}`;
  const markdown = [
    '---',
    'type: note',
    `title: ${JSON.stringify(`OMC: ${oneLine(name)}`)}`,
    '---',
    '',
    `# ${oneLine(name)}`,
    '',
    'Memory pages published from OMC for this project.',
    '',
  ].join('\n');
  return { slug, requestId: requestId(`gbrain-project\0${prefix}\0${project}`), markdown, reason: 'OMC memory publish: project page' };
}

/** The observation page: `<prefix>/obs/<source>/<key>`, linked to the project page. */
function observationPage(entry: PublishEntry, prefix: string, sourceId: string): GbrainPage {
  const link = `[[${projectPage(entry.project, prefix).slug}]]`;
  const title = oneLine(entry.title) || entry.key;
  const slug = `${prefix}/obs/${slugSegment(sourceId, 'source')}/${projectSegment(entry.project)}/${slugSegment(entry.key.replace(/\.md$/, ''), 'page')}`;
  const body = entry.body.trimEnd();
  const text = [
    '---',
    'type: note',
    `title: ${JSON.stringify(title)}`,
    '---',
    '',
    `# ${title}`,
    '',
    body,
    '',
    `Published from OMC: ${oneLine(entry.key, 200)} (${oneLine(entry.created, 40)})`,
    '',
    link,
    '',
  ].join('\n');
  let markdown = text;
  if (text.length > GBRAIN_MAX_CONTENT_CHARS) {
    const suffix = `\n\n${link}\n`;
    markdown = `${text.slice(0, GBRAIN_MAX_CONTENT_CHARS - suffix.length)}${suffix}`;
    console.error(`[memory-publish] gbrain page ${slug} is cut to ${GBRAIN_MAX_CONTENT_CHARS} characters`);
  }
  return { slug, requestId: requestId(`gbrain-obs\0${prefix}\0${sourceId}\0${entry.project}\0${entry.key}`), markdown, reason: 'OMC memory publish: observation page' };
}

function putArgs(page: GbrainPage, extendedFlags: boolean): string[] {
  const args = ['put', page.slug, '--request-id', page.requestId];
  if (extendedFlags) args.push('--content-origin', 'inferred', '--reason', page.reason);
  return args;
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    const value = JSON.parse(stdout.slice(start)) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

type PutOutcome = PublishResult | { kind: 'strip-flags' };

/** Turns one `gbrain put` answer into the next step of the queue. */
function classifyPut(result: GbrainCommandResult, sentExtendedFlags: boolean): PutOutcome {
  if (result.spawnCode !== undefined) {
    // cmd.exe refused an argument before it started: the same page would be refused again, so the sink stops.
    if (result.spawnCode === 'EREFUSED') return { kind: 'stop', reason: result.stderr };
    if (NOT_STARTED.has(result.spawnCode)) return { kind: 'stop', reason: `gbrain command failed to start (${result.spawnCode})` };
    return { kind: 'retry', reason: `gbrain command failed to start (${result.spawnCode})` };
  }
  if (result.timedOut) return { kind: 'retry', reason: `timed out after ${GBRAIN_REQUEST_TIMEOUT_MS} ms` };
  const doc = parseJsonObject(result.stdout);
  const stderrCode = /Error \[([A-Za-z0-9_]+)\]/.exec(result.stderr)?.[1];
  const code = typeof doc?.code === 'string' ? doc.code : typeof doc?.error === 'string' ? doc.error : stderrCode;
  const message = typeof doc?.message === 'string' ? doc.message.slice(0, 200) : '';
  const reason = code ? (message ? `${code}: ${message}` : code) : (message || `gbrain exited ${result.exitCode ?? 'unknown'}`);
  if (code !== undefined && ALREADY_PRESENT.has(code)) return { kind: 'done' };
  if (sentExtendedFlags && code === 'unknown_flag' && /--(?:content-origin|reason)\b/.test(`${message}\n${result.stderr}`)) {
    return { kind: 'strip-flags' };
  }
  if (result.exitCode === 0) return { kind: 'done' };
  const retryAfter = typeof doc?.retry_after_ms === 'number' && doc.retry_after_ms >= 0 ? doc.retry_after_ms : undefined;
  if (doc?.retryable === true || doc?.class === 'transient' || result.exitCode === null
      || /locked|busy|timeout|ECONNRESET|EAGAIN/i.test(`${message}\n${result.stderr}`)) {
    return { kind: 'retry', reason, retryAfterMs: retryAfter };
  }
  // A failure that is not about the page stops the sink, so the entries stay queued; the page itself is skipped.
  if (CONTENT_REFUSAL.test(`${code ?? ''} ${message}`)) return { kind: 'skip', reason };
  return { kind: 'stop', reason };
}

/**
 * The program and arguments that start `bin`. On Windows a bare name is looked up on PATH only, never in the working directory:
 * commandInvocation reads a .cmd or .bat file from the path it is given, so the name must resolve to an absolute file first.
 */
export function launchOf(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  pathValue = process.env.PATH ?? '',
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (platform !== 'win32') return { file: bin, args, windowsVerbatimArguments: false };
  if (/[\\/]/.test(bin)) {
    // Only an absolute path is started, as normalizeGbrainBin accepts it: a relative one would read a file of the working directory.
    if (!isAbsolute(bin)) throw new Error(`${bin} is not an absolute path`);
    return commandInvocation(bin, args, { platform });
  }
  const file = findWindowsCommand(bin.replace(/\.(?:com|exe|bat|cmd)$/i, ''), pathValue);
  if (file === null) throw Object.assign(new Error(`${bin} is not on PATH`), { code: 'ENOENT' });
  return commandInvocation(file, args, { platform });
}

/** Runs one command without a shell. The page goes on stdin; output is kept up to a fixed size. The command is killed after timeoutMs. */
export function runGbrainCommand(bin: string, args: string[], stdin: string, timeoutMs = GBRAIN_REQUEST_TIMEOUT_MS): Promise<GbrainCommandResult> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      const start = launchOf(bin, args);
      child = spawn(start.file, start.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments });
    } catch (error) {
      // Nothing was started: a bare name missing from PATH (ENOENT), or an argument cmd.exe would read (no code: EREFUSED).
      resolve({ exitCode: null, stdout: '', stderr: (error as Error).message, timedOut: false, spawnCode: (error as NodeJS.ErrnoException).code ?? 'EREFUSED' });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const keep = (chunks: Buffer[], used: number, chunk: Buffer): number => {
      if (used >= MAX_OUTPUT_BYTES) return used;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - used);
      chunks.push(slice);
      return used + slice.length;
    };
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const text = (): { stdout: string; stderr: string } => ({
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    });
    const finish = (result: GbrainCommandResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      // The timeout is settled before the process is killed: a failed kill emits 'error' synchronously, and that must not replace this result.
      finish({ exitCode: null, ...text(), timedOut: true });
      // A .cmd runs under cmd.exe, which does not pass the kill on. While the wrapper still runs, Node holds its process handle, so its
      // PID is still its own and the tree under it is ended with it. An exited wrapper is not killed by PID: the PID may belong to another process.
      if (process.platform === 'win32' && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        killProcessTreeSync(child.pid, 'SIGKILL');
      }
      // Our end of the pipes is released, so a grandchild that keeps them open does not keep this process alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => { stdoutBytes = keep(stdout, stdoutBytes, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderrBytes = keep(stderr, stderrBytes, chunk); });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ exitCode: null, ...text(), timedOut: false, spawnCode: error.code ?? 'spawn' });
    });
    child.on('close', (code: number | null) => {
      finish({ exitCode: code, ...text(), timedOut: false });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

export interface GbrainSinkOptions {
  bin: string;
  prefix: string;
  sourceId: string;
  /** The egress of the entry about to be written: under disableExternalLLM no command starts and the entry is held. */
  egressFor: (entry: PublishEntry) => MemoryEgress;
  run?: GbrainCommandRunner;
}

/** The queue sink. The project page is written once per run before the first observation of the project. */
export function createGbrainSink(options: GbrainSinkOptions): PublishSink {
  const run = options.run ?? runGbrainCommand;
  const readyProjects = new Set<string>();
  let omitExtendedFlags = false;

  async function put(egress: MemoryEgress, page: GbrainPage): Promise<PublishResult> {
    if (!isPageSlug(page.slug)) return { kind: 'skip', reason: `invalid gbrain slug: ${page.slug}` };
    if (egress.disabled()) return { kind: 'hold', reason: HELD_UNDER_SWITCH };
    let outcome = classifyPut(await run(options.bin, putArgs(page, !omitExtendedFlags), page.markdown), !omitExtendedFlags);
    if (outcome.kind === 'strip-flags') {
      // An older gbrain rejects the documented flags; later writes leave them out.
      omitExtendedFlags = true;
      outcome = classifyPut(await run(options.bin, putArgs(page, false), page.markdown), false);
    }
    return outcome.kind === 'strip-flags' ? { kind: 'skip', reason: 'gbrain rejected its write flags' } : outcome;
  }

  return {
    name: 'gbrain',
    async publish(entry: PublishEntry): Promise<PublishResult> {
      const egress = options.egressFor(entry);
      const project = projectPage(entry.project, options.prefix);
      if (!readyProjects.has(project.slug)) {
        const result = await put(egress, project);
        if (result.kind === 'stop' || result.kind === 'retry' || result.kind === 'hold') return result;
        // A refused project page does not hold back the observation page that links to it.
        if (result.kind === 'done') readyProjects.add(project.slug);
      }
      return put(egress, observationPage(entry, options.prefix, options.sourceId));
    },
  };
}

/** The gbrain sink from the environment: `OMC_GBRAIN_BIN` (default `gbrain`), `OMC_GBRAIN_SLUG_PREFIX` (default `omc`). */
export function gbrainSinkFromEnv(env: NodeJS.ProcessEnv, sourceId: string, egressFor: GbrainSinkOptions['egressFor']): PublishSink {
  const bin = normalizeGbrainBin(env.OMC_GBRAIN_BIN ?? DEFAULT_BIN);
  const prefix = normalizeGbrainPrefix(env.OMC_GBRAIN_SLUG_PREFIX ?? DEFAULT_PREFIX);
  if (bin === null || prefix === null) {
    return {
      name: 'gbrain',
      async publish(): Promise<PublishResult> {
        return { kind: 'stop', reason: 'OMC_GBRAIN_BIN or OMC_GBRAIN_SLUG_PREFIX is not valid' };
      },
    };
  }
  return createGbrainSink({ bin, prefix, sourceId, egressFor });
}
