import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getContextPercent } from '../hud/stdin.js';
import type { StatuslineStdin } from '../hud/types.js';
import { getOmcRoot } from '../lib/worktree-paths.js';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { resolveAutoCompactAnchor, resolveContextPercent, resolveHookContextPercent, resolveHudCacheContextPercent, resolveTranscriptContextPercent } from '../../scripts/lib/context-usage.mjs';

const HUD_CACHE_FILENAME = 'hud-stdin-cache.json';

function writeTranscript(payload: unknown): string {
  const filePath = join(tempDir, `transcript-${Date.now()}-${Math.random()}.jsonl`);
  writeFileSync(filePath, `${JSON.stringify(payload)}\n`, 'utf-8');
  return filePath;
}

function writeHudCache(sessionId: string, payload: unknown): string {
  const sessionDir = join(getOmcRoot(tempDir), 'state', 'sessions', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const filePath = join(sessionDir, HUD_CACHE_FILENAME);
  writeFileSync(filePath, JSON.stringify(payload), 'utf-8');
  return filePath;
}

function makeHudPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cwd: tempDir,
    transcript_path: join(tempDir, 'session.jsonl'),
    context_window: {
      context_window_size: 1000,
      current_usage: {
        input_tokens: 120,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 50,
      },
    },
    ...overrides,
  };
}

let tempDir: string;
let originalPluginRoot: string | undefined;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'omc-context-usage-'));
  originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  originalStateDir = process.env.OMC_STATE_DIR;
  process.env.CLAUDE_PLUGIN_ROOT = process.cwd();
  process.env.OMC_STATE_DIR = tempDir;
});

afterEach(() => {
  if (originalPluginRoot === undefined) {
    delete process.env.CLAUDE_PLUGIN_ROOT;
  } else {
    process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
  }
  if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = originalStateDir;
  rmSync(tempDir, { recursive: true, force: true });
});

describe('resolveTranscriptContextPercent', () => {
  it.each(['x'.repeat(6000), '界'.repeat(2000) + 'x'])('reads a complete usage frame larger than the initial tail (%#)', content => {
    const frame = { message: { content, usage: { input_tokens: 850 } }, context_window: 1000 };
    if (content.startsWith('界')) {
      const bytes = Buffer.from(JSON.stringify(frame) + '\n');
      expect(bytes[bytes.length - 4096] & 0xc0).toBe(0x80);
    }
    const transcriptPath = writeTranscript(frame);
    expect(resolveTranscriptContextPercent(transcriptPath)).toBe(85);
  });

  it('reads back past a large incomplete tail without mixing older cache usage', () => {
    const transcriptPath = join(tempDir, 'large-partial-tail.jsonl');
    writeFileSync(transcriptPath, [
      JSON.stringify({ context_window: 1000, usage: { input_tokens: 10, cache_read_input_tokens: 800 } }),
      JSON.stringify({ context_window: 1000, usage: { input_tokens: 20 } }),
      '{"message":{"content":"' + '界'.repeat(2000),
    ].join('\n'));
    expect(resolveTranscriptContextPercent(transcriptPath)).toBe(2);
  });

  it('returns no transcript usage when the complete frame exceeds the readback cap', () => {
    const transcriptPath = writeTranscript({ content: 'x'.repeat(1024 * 1024), context_window: 1000, usage: { input_tokens: 850 } });
    expect(resolveTranscriptContextPercent(transcriptPath)).toBeNull();
  });

  it('uses optional cache tokens from the latest complete usage frame only', () => {
    const transcriptPath = join(tempDir, 'multiple-frames.jsonl');
    writeFileSync(transcriptPath, [
      { context_window: 1000, usage: { input_tokens: 10, cache_read_input_tokens: 800 } },
      { context_window: 1000, usage: { input_tokens: 20 } },
    ].map(frame => JSON.stringify(frame)).join('\n') + '\n');
    expect(resolveTranscriptContextPercent(transcriptPath)).toBe(2);
  });

  it('does not combine a context window and usage from separate frames', () => {
    const transcriptPath = join(tempDir, 'incomplete-frames.jsonl');
    writeFileSync(transcriptPath, '{"context_window":1000}\n{"usage":{"input_tokens":900}}\n');
    expect(resolveTranscriptContextPercent(transcriptPath)).toBeNull();
  });

  it('ignores an incomplete trailing frame', () => {
    const transcriptPath = join(tempDir, 'partial-frame.jsonl');
    writeFileSync(transcriptPath, '{"context_window":1000,"usage":{"input_tokens":20}}\n' +
      '{"context_window":1000,"usage":{"input_tokens":900');
    expect(resolveTranscriptContextPercent(transcriptPath)).toBe(2);
  });

  it('returns null for production-shaped transcripts without context_window', () => {
    const transcriptPath = writeTranscript({
      message: {
        usage: {
          input_tokens: 850,
          cache_creation_input_tokens: 50,
          cache_read_input_tokens: 50,
          output_tokens: 10,
        },
      },
    });

    expect(resolveTranscriptContextPercent(transcriptPath)).toBeNull();
  });

  it('includes cache creation and cache read tokens when context_window is present', () => {
    const transcriptPath = writeTranscript({
      message: {
        usage: {
          context_window: 1000,
          input_tokens: 120,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 250,
          output_tokens: 10,
        },
      },
    });

    // input_tokens alone would be 12%; normalized HUD accounting is 40%.
    expect(resolveTranscriptContextPercent(transcriptPath)).toBe(40);
  });
});

describe('resolveHookContextPercent', () => {
  it('prefers used_percentage when present', () => {
    expect(resolveHookContextPercent({
      context_window: { used_percentage: 53.6 },
    })).toBe(54);
  });

  it('derives usage from current_usage including cache tokens', () => {
    expect(resolveHookContextPercent({
      context_window: {
        context_window_size: 100,
        current_usage: {
          input_tokens: 60,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 7,
        },
      },
    })).toBe(72);
  });

  it('returns null when context_window is missing or malformed', () => {
    expect(resolveHookContextPercent({})).toBeNull();
    expect(resolveHookContextPercent({ context_window: null })).toBeNull();
    expect(resolveHookContextPercent({
      context_window: { context_window_size: 100 },
    })).toBeNull();
  });
});

describe('resolveHudCacheContextPercent', () => {
  it('uses HUD native used_percentage from the session cache', async () => {
    const sessionId = 'hud-native-session';
    const payload = makeHudPayload({
      context_window: {
        used_percentage: 42.6,
        context_window_size: 1000,
        current_usage: {
          input_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    writeHudCache(sessionId, payload);

    expect(await resolveHudCacheContextPercent({ session_id: sessionId }, tempDir)).toBe(
      getContextPercent(payload as StatuslineStdin),
    );
  });

  it('delegates current_usage accounting to the HUD implementation', async () => {
    const sessionId = 'hud-current-usage-session';
    const payload = makeHudPayload();
    writeHudCache(sessionId, payload);

    expect(await resolveHudCacheContextPercent({ session_id: sessionId }, tempDir)).toBe(
      getContextPercent(payload as StatuslineStdin),
    );
  });

  it('falls back to the most recently modified session cache', async () => {
    const oldPath = writeHudCache('hud-old-session', makeHudPayload({
      context_window: { used_percentage: 12 },
    }));
    const freshPath = writeHudCache('hud-fresh-session', makeHudPayload({
      context_window: { used_percentage: 67 },
    }));
    const past = (Date.now() - 60_000) / 1000;
    const future = (Date.now() + 1_000) / 1000;
    utimesSync(oldPath, past, past);
    utimesSync(freshPath, future, future);
    expect(await resolveHudCacheContextPercent({}, tempDir)).toBe(67);
  });

  it('uses the env-identified session cache even when a foreign session cache is newer', async () => {
    const envSessionPath = writeHudCache('hud-env-session', makeHudPayload({
      context_window: { used_percentage: 30 },
    }));
    const foreignPath = writeHudCache('hud-foreign-session', makeHudPayload({
      context_window: { used_percentage: 91 },
    }));
    const past = (Date.now() - 60_000) / 1000;
    const future = (Date.now() + 1_000) / 1000;
    utimesSync(envSessionPath, past, past);
    utimesSync(foreignPath, future, future);

    const originalSessionEnv = process.env.CLAUDE_SESSION_ID;
    process.env.CLAUDE_SESSION_ID = 'hud-env-session';
    try {
      // No session_id on the payload itself: identity must come from the env
      // var, not from scanning for the most recently modified cache — a
      // concurrent unrelated session's newer cache must never be selected
      // once an identity is known.
      expect(await resolveHudCacheContextPercent({}, tempDir)).toBe(30);
    } finally {
      if (originalSessionEnv === undefined) {
        delete process.env.CLAUDE_SESSION_ID;
      } else {
        process.env.CLAUDE_SESSION_ID = originalSessionEnv;
      }
    }
  });

  it('falls back to the legacy flat cache before scanning sessions when no identity is known', async () => {
    const legacyDir = join(getOmcRoot(tempDir), 'state');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPayload = makeHudPayload({ context_window: { used_percentage: 55 } });
    writeFileSync(join(legacyDir, HUD_CACHE_FILENAME), JSON.stringify(legacyPayload), 'utf-8');

    // A session-scoped cache also exists and is newer, but with no payload
    // session_id and no session-id env vars set, the legacy flat cache (the
    // env-less path the HUD itself reads/writes) must win over any
    // mtime-based session scan.
    const sessionPath = writeHudCache('hud-unrelated-session', makeHudPayload({
      context_window: { used_percentage: 88 },
    }));
    utimesSync(sessionPath, (Date.now() + 1_000) / 1000, (Date.now() + 1_000) / 1000);

    const originalClaudeSession = process.env.CLAUDE_SESSION_ID;
    const originalLegacySession = process.env.CLAUDECODE_SESSION_ID;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDECODE_SESSION_ID;
    try {
      expect(await resolveHudCacheContextPercent({}, tempDir)).toBe(55);
    } finally {
      if (originalClaudeSession !== undefined) process.env.CLAUDE_SESSION_ID = originalClaudeSession;
      if (originalLegacySession !== undefined) process.env.CLAUDECODE_SESSION_ID = originalLegacySession;
    }
  });

  it('skips an invalid CLAUDE_SESSION_ID and falls back to a valid CLAUDECODE_SESSION_ID', async () => {
    const validPath = writeHudCache('hud-valid-secondary', makeHudPayload({
      context_window: { used_percentage: 44 },
    }));
    void validPath;

    const originalClaude = process.env.CLAUDE_SESSION_ID;
    const originalLegacy = process.env.CLAUDECODE_SESSION_ID;
    // '../evil' is a session id that fails validation (path-traversal shape)
    // and must not stop the search — the next candidate should still be tried.
    process.env.CLAUDE_SESSION_ID = '../evil';
    process.env.CLAUDECODE_SESSION_ID = 'hud-valid-secondary';
    try {
      expect(await resolveHudCacheContextPercent({}, tempDir)).toBe(44);
    } finally {
      if (originalClaude === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = originalClaude;
      if (originalLegacy === undefined) delete process.env.CLAUDECODE_SESSION_ID; else process.env.CLAUDECODE_SESSION_ID = originalLegacy;
    }
  });

  it('skips an invalid payload session_id and falls back to a valid env identity', async () => {
    writeHudCache('hud-valid-env-fallback', makeHudPayload({
      context_window: { used_percentage: 61 },
    }));

    const originalClaude = process.env.CLAUDE_SESSION_ID;
    process.env.CLAUDE_SESSION_ID = 'hud-valid-env-fallback';
    try {
      expect(await resolveHudCacheContextPercent({ session_id: '../evil' }, tempDir)).toBe(61);
    } finally {
      if (originalClaude === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = originalClaude;
    }
  });

  it('falls back to the legacy flat cache when every identity candidate is invalid', async () => {
    const legacyDir = join(getOmcRoot(tempDir), 'state');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPayload = makeHudPayload({ context_window: { used_percentage: 38 } });
    writeFileSync(join(legacyDir, HUD_CACHE_FILENAME), JSON.stringify(legacyPayload), 'utf-8');

    const originalClaude = process.env.CLAUDE_SESSION_ID;
    const originalLegacy = process.env.CLAUDECODE_SESSION_ID;
    process.env.CLAUDE_SESSION_ID = '../also-evil';
    delete process.env.CLAUDECODE_SESSION_ID;
    try {
      expect(await resolveHudCacheContextPercent({ session_id: '../still-evil' }, tempDir)).toBe(38);
    } finally {
      if (originalClaude === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = originalClaude;
      if (originalLegacy === undefined) delete process.env.CLAUDECODE_SESSION_ID; else process.env.CLAUDECODE_SESSION_ID = originalLegacy;
    }
  });

  it('returns null for a valid but cache-less primary identity instead of falling through to a secondary candidate', async () => {
    // 'hud-valid-primary-no-cache' is a syntactically valid session id with
    // no cache file written for it. A valid identity is authoritative the
    // moment it is found (matching src/hud/stdin.ts's getStdinCachePath,
    // which commits to the first candidate that passes validation) -- it
    // must NOT fall through to a different, unrelated secondary candidate
    // even if that candidate happens to have a cache.
    writeHudCache('hud-unrelated-secondary-with-cache', makeHudPayload({
      context_window: { used_percentage: 77 },
    }));

    const originalLegacy = process.env.CLAUDECODE_SESSION_ID;
    process.env.CLAUDECODE_SESSION_ID = 'hud-unrelated-secondary-with-cache';
    try {
      expect(await resolveHudCacheContextPercent(
        { session_id: 'hud-valid-primary-no-cache' },
        tempDir,
      )).toBeNull();
    } finally {
      if (originalLegacy === undefined) delete process.env.CLAUDECODE_SESSION_ID; else process.env.CLAUDECODE_SESSION_ID = originalLegacy;
    }
  });

  it('returns null for a valid payload identity with no cache even when a newer foreign session cache exists', async () => {
    const foreignPath = writeHudCache('hud-foreign-high-session', makeHudPayload({
      context_window: { used_percentage: 90 },
    }));
    utimesSync(foreignPath, (Date.now() + 1_000) / 1000, (Date.now() + 1_000) / 1000);

    // The current session's own identity ('hud-valid-payload-no-cache') is
    // syntactically valid but has not written a cache yet (e.g. before the
    // first statusline render). It must resolve to null, never to a
    // concurrent unrelated session's high-percentage cache -- otherwise a
    // fresh session could be falsely warned/blocked by another session's
    // context usage.
    expect(await resolveHudCacheContextPercent(
      { session_id: 'hud-valid-payload-no-cache' },
      tempDir,
    )).toBeNull();
  });

  it('returns null for a valid env-bound identity with no cache even when the legacy flat cache is populated', async () => {
    const legacyDir = join(getOmcRoot(tempDir), 'state');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, HUD_CACHE_FILENAME),
      JSON.stringify(makeHudPayload({ context_window: { used_percentage: 95 } })),
      'utf-8',
    );

    const originalClaude = process.env.CLAUDE_SESSION_ID;
    process.env.CLAUDE_SESSION_ID = 'hud-valid-env-no-cache';
    try {
      // A valid env-bound identity with no cache of its own must resolve to
      // null, never to the legacy flat cache -- the legacy path is reserved
      // for the fully identity-less case (src/hud/stdin.ts readStdinCache
      // only falls back to it when no session env var resolved at all).
      expect(await resolveHudCacheContextPercent({}, tempDir)).toBeNull();
    } finally {
      if (originalClaude === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = originalClaude;
    }
  });

  it('returns null when CLAUDE_PLUGIN_ROOT is unavailable', async () => {
    delete process.env.CLAUDE_PLUGIN_ROOT;
    expect(await resolveHudCacheContextPercent({ session_id: 'missing-root' }, tempDir)).toBeNull();
  });

  it('returns null when the cache file is missing', async () => {
    expect(await resolveHudCacheContextPercent({ session_id: 'missing-cache' }, tempDir)).toBeNull();
  });

  it('returns null when the cache has no context_window key', async () => {
    writeHudCache('missing-context-key', {
      cwd: tempDir,
      current_usage: { input_tokens: 1000 },
    });

    expect(await resolveHudCacheContextPercent({ session_id: 'missing-context-key' }, tempDir)).toBeNull();
  });
});

describe('resolveContextPercent orchestration', () => {
  it('prefers transcript, then hook payload, then HUD cache', async () => {
    const transcriptPath = writeTranscript({
      message: {
        usage: {
          context_window: 1000,
          input_tokens: 800,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    writeHudCache('orchestration-session', makeHudPayload({
      context_window: { used_percentage: 45 },
    }));

    expect(await resolveContextPercent({
      session_id: 'orchestration-session',
      context_window: { used_percentage: 60 },
    }, transcriptPath, tempDir)).toBe(80);

    const missingTranscript = join(tempDir, 'missing.jsonl');
    expect(await resolveContextPercent({
      session_id: 'orchestration-session',
      context_window: { used_percentage: 60 },
    }, missingTranscript, tempDir)).toBe(60);

    expect(await resolveContextPercent({ session_id: 'orchestration-session' }, missingTranscript, tempDir)).toBe(45);
    expect(await resolveContextPercent({}, missingTranscript, tempDir)).toBe(45);
  });

  it('returns null when no source has usable context data', async () => {
    expect(await resolveContextPercent({}, join(tempDir, 'missing.jsonl'), tempDir)).toBeNull();
  });
});

describe('resolveAutoCompactAnchor', () => {
  const withWindow = async (run: () => Promise<unknown>) => {
    const previous = process.env.OMC_PRESSURE_WINDOW_TOKENS;
    process.env.OMC_PRESSURE_WINDOW_TOKENS = '200000';
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.OMC_PRESSURE_WINDOW_TOKENS;
      else process.env.OMC_PRESSURE_WINDOW_TOKENS = previous;
    }
  };

  it('takes the anchor from the current usage when total_input_tokens is above the window', async () => {
    const sessionId = 'anchor-current-usage';
    writeHudCache(sessionId, makeHudPayload({
      context_window: {
        context_window_size: 200000,
        total_input_tokens: 900000,
        current_usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000 },
      },
    }));

    expect(await withWindow(() => resolveAutoCompactAnchor({ session_id: sessionId }, tempDir))).toEqual({
      totalInputTokens: 6000,
      windowTokens: 200000,
    });
  });

  it('falls back to total_input_tokens only when the current usage is zero', async () => {
    const sessionId = 'anchor-total-fallback';
    writeHudCache(sessionId, makeHudPayload({
      context_window: {
        context_window_size: 200000,
        total_input_tokens: 4321,
        current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));

    expect(await withWindow(() => resolveAutoCompactAnchor({ session_id: sessionId }, tempDir))).toEqual({
      totalInputTokens: 4321,
      windowTokens: 200000,
    });
  });

  it('takes the window from OMC_PRESSURE_WINDOW_TOKENS, not from context_window_size', async () => {
    const sessionId = 'anchor-window-source';
    writeHudCache(sessionId, makeHudPayload({
      context_window: {
        context_window_size: 1000000,
        total_input_tokens: 0,
        current_usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 },
      },
    }));

    expect(await withWindow(() => resolveAutoCompactAnchor({ session_id: sessionId }, tempDir))).toEqual({
      totalInputTokens: 1500,
      windowTokens: 200000,
    });
  });

  it('returns null without a HUD cache', async () => {
    expect(await withWindow(() => resolveAutoCompactAnchor({ session_id: 'anchor-no-cache' }, tempDir))).toBeNull();
  });

  it('returns null without OMC_PRESSURE_WINDOW_TOKENS', async () => {
    const sessionId = 'anchor-no-window';
    writeHudCache(sessionId, makeHudPayload({
      context_window: {
        context_window_size: 200000,
        total_input_tokens: 90000,
        current_usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 },
      },
    }));

    const previous = process.env.OMC_PRESSURE_WINDOW_TOKENS;
    delete process.env.OMC_PRESSURE_WINDOW_TOKENS;
    try {
      expect(await resolveAutoCompactAnchor({ session_id: sessionId }, tempDir)).toBeNull();
    } finally {
      if (previous !== undefined) process.env.OMC_PRESSURE_WINDOW_TOKENS = previous;
    }
  });

  it('returns null when a usage part is negative instead of summing it', async () => {
    const sessionId = 'anchor-negative-part';
    writeHudCache(sessionId, makeHudPayload({
      context_window: {
        context_window_size: 200000,
        total_input_tokens: 90000,
        current_usage: { input_tokens: -100, cache_creation_input_tokens: 0, cache_read_input_tokens: 500 },
      },
    }));

    expect(await withWindow(() => resolveAutoCompactAnchor({ session_id: sessionId }, tempDir))).toBeNull();
  });
});
