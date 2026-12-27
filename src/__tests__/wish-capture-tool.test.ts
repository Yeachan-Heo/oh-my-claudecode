/**
 * The wish_capture MCP tool: its replies, its opt-in registration (OMC_WISHLIST=1), OMC_DISABLE_TOOLS=wish, and its
 * place in the in-process server.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { WISH_TEXT_MAX, advanceWishTurn, openWishes } from '../../scripts/lib/wishlist.mjs';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { buildAllTools, getEnabledTools } from '../mcp/tool-registry.js';
import { wishCaptureTool } from '../tools/wish-tools.js';

const KEYS = ['OMC_WISHLIST', 'OMC_STATE_DIR', 'OMC_DISABLE_TOOLS'] as const;
const SAVED: Record<string, string | undefined> = {};

let stateDir: string;

beforeEach(() => {
  for (const key of KEYS) SAVED[key] = process.env[key];
  stateDir = mkdtempSync(join(tmpdir(), 'wish-tool-state-'));
  process.env.OMC_STATE_DIR = stateDir;
  process.env.OMC_WISHLIST = '1';
  delete process.env.OMC_DISABLE_TOOLS;
});

afterEach(() => {
  for (const key of KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  rmSync(stateDir, { recursive: true, force: true });
  vi.resetModules();
});

/** The state directory the tool writes to for the working directory the tool uses by default. */
function toolOmcRoot(): string {
  return getOmcRoot(validateWorkingDirectory());
}

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const call = (args: Record<string, unknown>) =>
  wishCaptureTool.handler(args as Parameters<typeof wishCaptureTool.handler>[0]) as Promise<Reply>;

const statusOf = (reply: Reply): string => (JSON.parse(reply.content[0].text) as { status: string }).status;

const captureA = { wish_key: 'ux:a', kind: 'question', text: 'Keep the menu?', evidence: 'src/menu.ts:3' };
const captureB = { wish_key: 'ux:b', kind: 'idea', text: 'Rename the panel', evidence: 'PR #1' };

describe('wish_capture input schema', () => {
  // The MCP layer validates with the tool schema, not the handler: count the text as the store does, in code points.
  const parse = (text: string) =>
    z.object(wishCaptureTool.schema).safeParse({ wish_key: 'ux:emoji', kind: 'idea', text, evidence: 'PR #1' });

  it('accepts 300 code points of non-BMP text, which is 600 UTF-16 units', () => {
    expect(parse('\u{1F600}'.repeat(WISH_TEXT_MAX)).success).toBe(true);
    expect(parse('\u{1F600}'.repeat(WISH_TEXT_MAX + 1)).success).toBe(false);
  });

  it('trims before counting the text', () => {
    expect(parse(`${'a'.repeat(WISH_TEXT_MAX)}   `).success).toBe(true);
  });
});

describe('wish_capture registration', () => {
  it('is registered only with OMC_WISHLIST=1, in the wish category', () => {
    const on = buildAllTools({ OMC_WISHLIST: '1' });
    expect(on.find((tool) => tool.name === 'wish_capture')?.category).toBe('wish');
    expect(buildAllTools({}).some((tool) => tool.name === 'wish_capture')).toBe(false);
    expect(buildAllTools({ OMC_WISHLIST: 'true' }).some((tool) => tool.name === 'wish_capture')).toBe(false);
  });

  it('is hidden by OMC_DISABLE_TOOLS=wish', () => {
    const tools = buildAllTools({ OMC_WISHLIST: '1' });
    expect(getEnabledTools('wish', tools).some((tool) => tool.name === 'wish_capture')).toBe(false);
    expect(getEnabledTools('lsp', tools).some((tool) => tool.name === 'wish_capture')).toBe(true);
  });

  it('is in the in-process server with OMC_WISHLIST=1 and leaves with includeWish: false', async () => {
    vi.resetModules();
    const server = await import('../mcp/omc-tools-server.js');

    expect(server.omcToolNames).toContain('mcp__t__wish_capture');
    expect(server.getOmcToolNames()).toContain('mcp__t__wish_capture');
    expect(server.getOmcToolNames({ includeWish: false })).not.toContain('mcp__t__wish_capture');
  }, 30_000);

  it('is not in the in-process server without OMC_WISHLIST=1', async () => {
    delete process.env.OMC_WISHLIST;
    vi.resetModules();
    const server = await import('../mcp/omc-tools-server.js');

    expect(server.omcToolNames).not.toContain('mcp__t__wish_capture');
  }, 30_000);
});

describe('wish_capture replies', () => {
  it('accepts A, answers A again with duplicate, and refuses B in the same turn with isError', async () => {
    advanceWishTurn(toolOmcRoot());
    const accepted = await call(captureA);
    expect(statusOf(accepted)).toBe('accepted');
    expect(accepted.isError).toBeUndefined();

    expect(statusOf(await call(captureA))).toBe('duplicate');

    const refused = await call(captureB);
    expect(statusOf(refused)).toBe('wish_limit_turn');
    expect(refused.isError).toBe(true);
    expect(openWishes(toolOmcRoot()).map((entry) => entry.wish_key)).toEqual(['ux:a']);
  });

  it('accepts the next wish after a new user turn', async () => {
    await call(captureA);
    advanceWishTurn(toolOmcRoot());

    expect(statusOf(await call(captureB))).toBe('accepted');
  });

  it('refuses a wish without evidence with isError and writes nothing', async () => {
    const reply = await call({ wish_key: 'ux:c', kind: 'idea', text: 'No evidence here' });

    expect(reply.isError).toBe(true);
    expect(openWishes(toolOmcRoot())).toEqual([]);
  });
});
