/**
 * AT-SPI backend for the desktop tools (Linux X11 only).
 *
 * The accessibility tree and the actions run in scripts/desktop/atspi_dump.py, which needs python3-gi and
 * gir1.2-atspi-2.0. This module starts it with spawn (arguments and the action JSON go over stdin, not argv), reads
 * one JSON object from stdout and turns it into a WindowSnapshot or a DesktopError. It never shells out to a string.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_ERROR_CODES,
  DesktopError,
  type ActRequest,
  type DesktopBackend,
  type DesktopErrorCode,
  type NativeIdentity,
  type SnapshotNode,
  type WindowSnapshot,
} from './types.js';

const SNAPSHOT_TIMEOUT_MS = 10_000;
const ACT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Time limits of the helper. Tests pass shorter ones; the tools use the defaults. */
export interface AtspiBackendOptions {
  snapshotTimeoutMs?: number;
  actTimeoutMs?: number;
}

/**
 * Finds scripts/desktop/atspi_dump.py from src/tools/desktop or dist/tools/desktop (three levels below the package root), and
 * from the bundled bridge/mcp-server.cjs (one level below it). The bundle has __dirname, and its import.meta.url is shimmed.
 */
function dumpScriptPath(): string {
  const here = typeof __dirname !== 'undefined' && __dirname ? __dirname : dirname(fileURLToPath(import.meta.url));
  const root = basename(here) === 'bridge' ? join(here, '..') : join(here, '..', '..', '..');
  const script = join(root, 'scripts', 'desktop', 'atspi_dump.py');
  if (!existsSync(script)) {
    throw new DesktopError('backend_unavailable', 'The AT-SPI helper script is missing from this installation.');
  }
  return script;
}

function isIdentity(value: unknown): value is NativeIdentity {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as NativeIdentity).owner === 'string' &&
    typeof (value as NativeIdentity).path === 'string'
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseNode(value: unknown): SnapshotNode {
  const node = value as Record<string, unknown>;
  if (
    !isIdentity(node?.identity) ||
    (node.parent !== null && typeof node.parent !== 'string') ||
    typeof node.role !== 'string' ||
    typeof node.name !== 'string' ||
    !isStringArray(node.actions) ||
    !isStringArray(node.states) ||
    (node.text !== undefined && typeof node.text !== 'string') ||
    (node.text_truncated !== undefined && typeof node.text_truncated !== 'boolean') ||
    (node.text_digest !== undefined && typeof node.text_digest !== 'string') ||
    (node.name_truncated !== undefined && typeof node.name_truncated !== 'boolean') ||
    (node.name_digest !== undefined && typeof node.name_digest !== 'string')
  ) {
    throw new DesktopError('backend_unavailable', 'The AT-SPI helper returned a node of an unexpected shape.');
  }
  const identity = node.identity as NativeIdentity;
  return {
    identity,
    // The helper names the parent by its path; every node of a window has the owner of the window.
    parent: node.parent === null ? null : { owner: identity.owner, path: node.parent as string },
    role: node.role,
    name: node.name,
    ...(node.name_truncated !== undefined ? { nameTruncated: node.name_truncated as boolean } : {}),
    ...(node.name_digest !== undefined ? { nameDigest: node.name_digest as string } : {}),
    ...(node.text !== undefined ? { text: node.text as string } : {}),
    ...(node.text_truncated !== undefined ? { textTruncated: node.text_truncated as boolean } : {}),
    ...(node.text_digest !== undefined ? { textDigest: node.text_digest as string } : {}),
    actions: node.actions,
    states: node.states,
  };
}

/** Checks the JSON of a dump and returns the snapshot. Exported for tests: no process is started here. */
export function parseSnapshot(value: unknown): WindowSnapshot {
  const dump = value as Record<string, unknown>;
  if (!isIdentity(dump?.root) || typeof dump.complete !== 'boolean' || !Array.isArray(dump.nodes)) {
    throw new DesktopError('backend_unavailable', 'The AT-SPI helper returned a snapshot of an unexpected shape.');
  }
  return { root: dump.root, complete: dump.complete, nodes: dump.nodes.map(parseNode) };
}

/** Maps the error JSON of the helper to a DesktopError. Codes outside the closed list become backend_unavailable. */
function helperError(stdout: string, exitCode: number | null): DesktopError {
  try {
    const parsed = JSON.parse(stdout) as { error?: unknown; message?: unknown };
    const code = DESKTOP_ERROR_CODES.find((candidate) => candidate === parsed.error) as DesktopErrorCode | undefined;
    if (code !== undefined) {
      return new DesktopError(code, typeof parsed.message === 'string' ? parsed.message : code);
    }
  } catch {
    // Not JSON: the helper crashed before it could answer.
  }
  return new DesktopError('backend_unavailable', `The AT-SPI helper failed (exit ${exitCode ?? 'signal'}).`);
}

interface HelperResult {
  stdout: string;
  exitCode: number | null;
}

/**
 * Runs the helper with one command and an optional JSON input on stdin. Resolves with the stdout text. A helper that is
 * still running at the time limit is killed and rejects with the error onTimeout returns.
 */
function runHelper(
  command: string,
  input: unknown,
  timeoutMs: number,
  onTimeout: () => DesktopError,
): Promise<HelperResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [dumpScriptPath(), command], { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      action();
    };
    timer = setTimeout(() => {
      settle(() => reject(onTimeout()));
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_OUTPUT_BYTES) {
        settle(() => reject(new DesktopError('backend_unavailable', 'The AT-SPI helper wrote too much output.')));
        child.kill('SIGKILL');
        return;
      }
      stdout += chunk;
    });
    child.on('error', () => settle(() => reject(new DesktopError('backend_unavailable', 'python3 is not available.'))));
    child.on('close', (exitCode) => settle(() => resolve({ stdout, exitCode })));
    // A process that never started closes its stdin with an error; 'error' on the child reports it, so this one is not left unhandled.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}

/** The AT-SPI backend. Each call starts one helper process; nothing is kept between calls. */
export function createAtspiBackend(options: AtspiBackendOptions = {}): DesktopBackend {
  const snapshotTimeoutMs = options.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS;
  const actTimeoutMs = options.actTimeoutMs ?? ACT_TIMEOUT_MS;
  return {
    async snapshot(window: string): Promise<WindowSnapshot> {
      const result = await runHelper('dump', { window }, snapshotTimeoutMs, () =>
        new DesktopError('backend_unavailable', `The AT-SPI helper did not finish in ${snapshotTimeoutMs / 1000} s; the window may be too large.`),
      );
      if (result.exitCode !== 0) throw helperError(result.stdout, result.exitCode);
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        throw new DesktopError('backend_unavailable', 'The AT-SPI helper returned output that is not JSON.');
      }
      return parseSnapshot(parsed);
    },

    async act(request: ActRequest): Promise<void> {
      // The helper may have applied the action before the limit: the caller must observe before it repeats the action.
      const result = await runHelper('act', request, actTimeoutMs, () =>
        new DesktopError('action_unknown', `The action did not finish in ${actTimeoutMs / 1000} s and may have been applied. Observe the window before repeating it.`),
      );
      if (result.exitCode !== 0) throw helperError(result.stdout, result.exitCode);
    },
  };
}
