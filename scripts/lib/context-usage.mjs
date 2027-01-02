/* global Buffer */
import { existsSync, openSync, readFileSync, readSync, statSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TRANSCRIPT_TAIL_BYTES = 4096;
const HUD_CACHE_FILENAME = 'hud-stdin-cache.json';

// Same priority order as SESSION_ID_ENV_VARS in src/hud/stdin.ts, so this
// resolver picks the same session identity the HUD itself would use.
const SESSION_ID_ENV_VARS = ['CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID'];

/**
 * List candidate session ids in the same priority order the HUD uses: the
 * current hook event's own payload first, then the session-id env vars in
 * priority order. Each candidate is tried in order by the caller — an
 * invalid or cache-less candidate must not stop the search, mirroring
 * src/hud/stdin.ts's getStdinCachePath, which skips an invalid env
 * candidate and tries the next one rather than giving up.
 */
function getSessionIdentityCandidates(data) {
  const candidates = [];
  const fromPayload = data?.session_id || data?.sessionId;
  if (typeof fromPayload === 'string' && fromPayload.trim()) {
    candidates.push(fromPayload.trim());
  }
  for (const envVar of SESSION_ID_ENV_VARS) {
    const candidate = process.env[envVar];
    if (typeof candidate === 'string' && candidate.trim()) {
      candidates.push(candidate.trim());
    }
  }
  return candidates;
}

function clampPercent(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Resolve context usage reported directly by a hook event payload.
 * This preserves the #2412 fallback semantics used by the PostToolUse hook.
 */
export function resolveHookContextPercent(data) {
  const contextWindow = data?.context_window;
  if (!contextWindow || typeof contextWindow !== 'object') {
    return null;
  }

  const usedPercentage = contextWindow.used_percentage;
  if (Number.isFinite(usedPercentage) && usedPercentage >= 0) {
    return clampPercent(usedPercentage);
  }

  const size = contextWindow.context_window_size;
  if (!Number.isFinite(size) || size <= 0) {
    return null;
  }

  const usage = contextWindow.current_usage;
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const inputTokens = Number(usage.input_tokens || 0);
  const cacheCreationTokens = Number(usage.cache_creation_input_tokens || 0);
  const cacheReadTokens = Number(usage.cache_read_input_tokens || 0);
  const totalTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
  if (!Number.isFinite(totalTokens) || totalTokens < 0) {
    return null;
  }

  return clampPercent((totalTokens / size) * 100);
}

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function hasContextWindowObject(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.prototype.hasOwnProperty.call(data, 'context_window') &&
    data.context_window &&
    typeof data.context_window === 'object' &&
    !Array.isArray(data.context_window),
  );
}

/**
 * The parsed HUD stdin cache of this session with the HUD's own getContextPercent, or null. The HUD remains the source of truth
 * for percent calculation; this helper only locates and parses its cache.
 */
async function readHudStdinCache(data, directory) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) return null;

  try {
    const worktreePaths = await import(
      pathToFileURL(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js')).href,
    );
    const hudStdin = await import(
      pathToFileURL(join(pluginRoot, 'dist', 'hud', 'stdin.js')).href,
    );
    const { getWorktreeRoot, getSessionStateDir, listSessionIds, resolveOmcPath } = worktreePaths;
    const { getContextPercent } = hudStdin;
    if (
      typeof getWorktreeRoot !== 'function' ||
      typeof getSessionStateDir !== 'function' ||
      typeof listSessionIds !== 'function' ||
      typeof resolveOmcPath !== 'function' ||
      typeof getContextPercent !== 'function'
    ) {
      return null;
    }

    const root = getWorktreeRoot(directory || undefined) || directory || process.cwd();
    // Mirror the HUD's own session-identity resolution exactly
    // (src/hud/stdin.ts getStdinCachePath): walk the candidates — payload
    // session id first, then the env-var candidates in priority order —
    // and skip only a candidate that FAILS VALIDATION (getSessionStateDir
    // throws). The FIRST candidate that validates is authoritative and the
    // search stops there, exactly like getStdinCachePath: if that
    // identity's own cache is missing or unusable, return null immediately
    // rather than falling through to another (possibly concurrent,
    // unrelated) session's cache — matching readStdinCache's behavior of
    // returning null once a real session-scoped path was determined. Only
    // when NO candidate validates at all do we fall through to the
    // identity-less legacy/mtime recovery path below.
    for (const candidate of getSessionIdentityCandidates(data)) {
      let candidatePath;
      try {
        candidatePath = join(getSessionStateDir(candidate, root), HUD_CACHE_FILENAME);
      } catch {
        continue;
      }
      const cached = readJsonFile(candidatePath);
      return hasContextWindowObject(cached) ? { cached, getContextPercent } : null;
    }

    // No candidate validated to a real identity at all: fall back exactly
    // as the HUD does for a fully identity-less reader — the legacy flat
    // cache first, then the most recently updated session-scoped cache as
    // a last resort (e.g. a detached watcher that never inherited session
    // env vars).
    let cached = readJsonFile(resolveOmcPath('state/' + HUD_CACHE_FILENAME, root));

    if (cached === null) {
      let bestPath = null;
      let bestMtime = -Infinity;
      let sessionIds;
      try {
        sessionIds = listSessionIds(root);
      } catch {
        sessionIds = [];
      }
      for (const sid of sessionIds) {
        let path;
        try {
          path = join(getSessionStateDir(sid, root), HUD_CACHE_FILENAME);
          const stats = statSync(path);
          if (!stats.isFile() || stats.mtimeMs <= bestMtime) continue;
          bestPath = path;
          bestMtime = stats.mtimeMs;
        } catch {
          // Skip missing, invalid, or unreadable session entries.
        }
      }
      if (bestPath) cached = readJsonFile(bestPath);
    }

    return hasContextWindowObject(cached) ? { cached, getContextPercent } : null;
  } catch {
    return null;
  }
}

/**
 * Resolve context usage from the persisted HUD stdin cache.
 * The HUD's own getContextPercent implementation remains the source of truth
 * for percent calculation; this helper only locates and parses its cache.
 */
export async function resolveHudCacheContextPercent(data, directory) {
  try {
    const hud = await readHudStdinCache(data, directory);
    return hud ? clampPercent(hud.getContextPercent(hud.cached)) : null;
  } catch {
    return null;
  }
}

/**
 * The anchor of the pressure stage: the input tokens of this session from the HUD stdin cache, and the window size the user sets in
 * OMC_PRESSURE_WINDOW_TOKENS. The window is not derived from used_percentage: whether that field is the share of the auto-compaction
 * window is an owner probe, so until it passes only the window the user sets counts. The input tokens are the current usage, as the
 * HUD's getContextPercent takes them. Null when either is missing or the current usage is zero.
 * total_input_tokens is the cumulative count of the session, not the window occupancy, so it is never the anchor: right after a clear or a
 * compact the current usage can be zero, and then nothing is cut until the next response.
 */
export async function resolveAutoCompactAnchor(data, directory) {
  const windowTokens = Number(process.env.OMC_PRESSURE_WINDOW_TOKENS);
  if (!Number.isInteger(windowTokens) || windowTokens <= 0) return null;
  const hud = await readHudStdinCache(data, directory);
  const contextWindow = hud?.cached?.context_window;
  const usage = contextWindow?.current_usage ?? {};
  // A missing part counts as zero; a part that is present must be a finite, non-negative count, else there is no anchor.
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens];
  if (parts.some((value) => value !== undefined && value !== null && !(Number.isFinite(value) && value >= 0))) return null;
  const currentTokens = parts.reduce((sum, value) => sum + (value ?? 0), 0);
  if (!(currentTokens > 0)) return null;
  return { totalInputTokens: currentTokens, windowTokens };
}

/**
 * Resolve context usage from the tail of a Claude transcript.
 * Transcript fixtures must include an explicit numeric context_window field;
 * real Claude transcripts commonly omit that field, in which case callers
 * should continue to the hook payload and HUD cache fallbacks.
 */
export function resolveTranscriptContextPercent(transcriptPath, tailBytes = TRANSCRIPT_TAIL_BYTES) {
  if (!transcriptPath) return null;

  let fd = -1;
  try {
    const stat = statSync(transcriptPath);
    if (stat.size === 0) return null;

    let readSize = Math.min(tailBytes, stat.size, 1024 * 1024);
    if (readSize <= 0) return null;
    const maxReadSize = Math.min(stat.size, 1024 * 1024);
    fd = openSync(transcriptPath, 'r');
    while (true) {
      const offset = stat.size - readSize;
      const buffer = Buffer.alloc(readSize);
      const bytesRead = readSync(fd, buffer, 0, readSize, offset);
      // The first line can begin inside a frame or UTF-8 sequence. Discard it
      // unless the read reaches the file start, then expand until a complete
      // usage frame is found. Never read more than 1 MiB from the snapshot tail.
      const frames = buffer.subarray(0, bytesRead).toString('utf-8').split(/\r?\n/);
      for (let i = frames.length - 1; i >= (offset > 0 ? 1 : 0); i--) {
        let frame;
        try {
          frame = JSON.parse(frames[i]);
        } catch {
          // Ignore invalid or unfinished JSONL records.
          continue;
        }
        const usage = frame?.message?.usage ?? frame?.usage ?? frame;
        const window = usage?.context_window ?? frame?.message?.context_window ?? frame?.context_window;
        const input = usage?.input_tokens;
        const cacheCreation = usage?.cache_creation_input_tokens ?? 0;
        const cacheRead = usage?.cache_read_input_tokens ?? 0;
        if (!Number.isFinite(window) || window <= 0) continue;
        if (![input, cacheCreation, cacheRead].every(value => Number.isFinite(value) && value >= 0)) continue;
        return clampPercent(((input + cacheCreation + cacheRead) / window) * 100);
      }
      if (readSize >= maxReadSize) break;
      readSize = Math.min(readSize * 2, maxReadSize);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Resolve context usage from the best available source, in priority order.
 */
export async function resolveContextPercent(data, transcriptPath, directory) {
  const transcriptPercent = resolveTranscriptContextPercent(transcriptPath);
  if (transcriptPercent !== null) return transcriptPercent;

  const hookPercent = resolveHookContextPercent(data);
  if (hookPercent !== null) return hookPercent;

  return resolveHudCacheContextPercent(data, directory);
}

/**
 * The context fill at which a Stop is released by the Stop hooks budget-guard and persistent-mode.
 * The template of persistent-mode keeps its own copy of this threshold and reading, because the installer does not copy this file.
 */
export const CRITICAL_CONTEXT_STOP_PERCENT = 95;

/** The context fill of the last assistant row of the transcript, in percent; 0 when unknown. */
export function estimateContextPercent(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  let fd = -1;
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) return 0;

    // Read only the last 4KB to avoid OOM on large transcripts (10-100MB)
    const readSize = Math.min(4096, size);
    const buf = Buffer.alloc(readSize);
    fd = openSync(transcriptPath, "r");
    readSync(fd, buf, 0, readSize, size - readSize);
    closeSync(fd);
    fd = -1;

    const content = buf.toString("utf-8");
    const windowMatch = content.match(/"context_window"\s{0,5}:\s{0,5}(\d+)/g);
    const inputMatch = content.match(/"input_tokens"\s{0,5}:\s{0,5}(\d+)/g);
    if (!windowMatch || !inputMatch) return 0;

    const lastWindow = parseInt(windowMatch[windowMatch.length - 1].match(/(\d+)/)[1], 10);
    const lastInput = parseInt(inputMatch[inputMatch.length - 1].match(/(\d+)/)[1], 10);
    if (!Number.isFinite(lastWindow) || lastWindow <= 0 || !Number.isFinite(lastInput)) return 0;
    return Math.round((lastInput / lastWindow) * 100);
  } catch {
    if (fd !== -1) try { closeSync(fd); } catch { /* best-effort */ }
    return 0;
  }
}
