import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import {
  BUNDLED_PANE_RULES,
  MAX_RULES_FILE_BYTES,
  downloadedRulesPath,
  paneRulesUpdateEnabled,
  parsePaneRules,
} from './pane-rules.js';

/** The published rules. The number in the tag is the schema_version of the file. */
export const RULES_URL = 'https://github.com/Yeachan-Heo/oh-my-claudecode/releases/download/pane-rules-v1/pane-rules.json';

/** The request and the read of its body together, counted from the start of the request. */
const FETCH_TIMEOUT_MS = 3_000;
/** The next attempt comes no sooner than this after the last one, failed attempts included. */
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

export type PaneRulesRefresh = 'updated' | 'unchanged' | 'skipped' | 'failed';

function lastCheckPath(): string {
  return getGlobalOmcStatePath('pane-rules', 'last-check.json');
}

// The time of the last attempt, or null when none is recorded or the record does not read.
function lastCheckedAt(): number | null {
  try {
    const record = JSON.parse(readFileSync(lastCheckPath(), 'utf8')) as { checkedAt?: unknown };
    return typeof record.checkedAt === 'number' && Number.isFinite(record.checkedAt) ? record.checkedAt : null;
  } catch {
    return null;
  }
}

// The version of the published file already in place, or 0 when there is none that checks. A FIFO or a directory is not
// read, since reading a FIFO would block.
function storedVersion(): number {
  try {
    const path = downloadedRulesPath();
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_RULES_FILE_BYTES) return 0;
    const parsed = parsePaneRules(readFileSync(path, 'utf8'), { complete: true });
    return parsed.ok ? (parsed.rules.version ?? 0) : 0;
  } catch {
    return 0;
  }
}

function writeStateFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, text);
}

// Reads the body until its end, and stops as soon as it passes the size limit.
async function readBody(response: Response): Promise<string> {
  if (response.body === null) throw new Error('the response has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RULES_FILE_BYTES) {
      await reader.cancel();
      throw new Error('the file is larger than 64 KiB');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
}

// Fetches the published file with no credentials. The deadline covers the request and the read of its body, and it
// rejects even when the fetch ignores the abort signal.
async function fetchPublished(fetchImpl: typeof fetch): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('the fetch did not finish in time'));
    }, FETCH_TIMEOUT_MS);
  });
  const download = async (): Promise<string> => {
    const response = await fetchImpl(RULES_URL, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return readBody(response);
  };
  try {
    return await Promise.race([download(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches the published pane rules into the state directory, but only with OMC_PANE_RULES_UPDATE=1 and with auto-update
 * not disabled; otherwise it returns 'skipped' without a request. A file is kept only when it checks and its version is
 * above both the bundled version and the stored one. A failed attempt leaves the last good file in place. Never throws.
 */
export async function refreshPaneRules(
  options: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<PaneRulesRefresh> {
  if (!paneRulesUpdateEnabled()) return 'skipped';
  const now = options.now ?? Date.now();
  const last = lastCheckedAt();
  if (last !== null && now >= last && now - last < CHECK_INTERVAL_MS) return 'skipped';
  try {
    // The attempt is recorded before the request, so a failed or slow one also waits for the next interval.
    writeStateFile(lastCheckPath(), JSON.stringify({ checkedAt: now }));
    const text = await fetchPublished(options.fetchImpl ?? fetch);
    const parsed = parsePaneRules(text, { complete: true });
    if (!parsed.ok || parsed.rules.version === undefined) return 'failed';
    if (parsed.rules.version <= Math.max(BUNDLED_PANE_RULES.version, storedVersion())) return 'unchanged';
    writeStateFile(downloadedRulesPath(), text);
    return 'updated';
  } catch {
    return 'failed';
  }
}
