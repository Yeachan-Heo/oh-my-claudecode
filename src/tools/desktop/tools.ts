/**
 * desktop_observe and desktop_act: the MCP tools over the revision engine and a desktop backend.
 *
 * Observation returns the tree in full, as a diff, or as no_change (see revision.ts). An action takes an opaque token
 * from an earlier observation; a token of a stale element is refused before anything is sent to the system. Actions
 * return a short confirmation, never an observation.
 */

import { z } from 'zod';
import { TOOL_CATEGORIES } from '../../constants/index.js';
import type { ToolDefinition } from '../types.js';
import { DesktopRevisionEngine } from './revision.js';
import { DesktopError, type DesktopAction, type DesktopBackend } from './types.js';

const observeSchema = {
  window: z.string().min(1).max(200).describe('Title of the top-level window to observe.'),
};

const actSchema = {
  token: z.string().min(1).max(64).describe('Token of an element, from the last desktop_observe result.'),
  action: z
    .enum(['invoke', 'focus', 'set_text', 'click', 'key'])
    .describe(
      'invoke: default action of the element. focus: give it keyboard focus. set_text: replace the text of an editable field (needs focus). click: pointer click at its centre. key: send keys to the focused window.',
    ),
  text: z.string().max(4000).optional().describe('Text for set_text.'),
  keys: z.string().max(200).optional().describe('Keys for key, in xdotool syntax, for example "ctrl+s".'),
  foreground: z
    .boolean()
    .optional()
    .describe('Raise the window before acting. Default false: the action runs in the background when the system allows it.'),
};

/** A tree whose JSON is larger than this is refused before the engine stores it, so one observation stays within a result a client takes. */
const MAX_SNAPSHOT_BYTES = 512 * 1024;

export interface DesktopToolDeps {
  /** Returns the backend for one call. Throws DesktopError(backend_unavailable) when the system has none. */
  backend: () => DesktopBackend;
  engine: DesktopRevisionEngine;
}

type ActArgs = z.infer<z.ZodObject<typeof actSchema>>;

function text(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Maps a DesktopError to a structured error result; any other error is a bug and is rethrown. */
function errorResult(error: unknown) {
  if (error instanceof DesktopError) return text({ error: error.code, message: error.message }, true);
  throw error;
}

/**
 * Builds the action for the given arguments. Missing arguments that the action needs are refused here, before the
 * token is resolved, with error "invalid_arguments".
 */
function toDesktopAction(args: ActArgs): DesktopAction | string {
  switch (args.action) {
    case 'invoke':
      return { kind: 'invoke' };
    case 'focus':
      return { kind: 'focus' };
    case 'click':
      return { kind: 'click' };
    case 'set_text':
      return args.text === undefined ? 'set_text needs the "text" argument.' : { kind: 'set_text', text: args.text };
    case 'key':
      return args.keys === undefined || args.keys.trim() === '' ? 'key needs the "keys" argument.' : { kind: 'key', keys: args.keys };
  }
}

/** Builds the two desktop tools over the given backend and revision engine. */
export function buildDesktopTools(deps: DesktopToolDeps): [
  ToolDefinition<typeof observeSchema>,
  ToolDefinition<typeof actSchema>,
] {
  const observe: ToolDefinition<typeof observeSchema> = {
    name: 'desktop_observe',
    description:
      'Reads the accessibility tree of a desktop window (Linux X11, AT-SPI). The first call, or a call after a change the tree cannot be diffed for, returns mode "full" with a reason. Later calls return mode "diff" with only the changed elements, or mode "no_change". Elements with an action, or focusable or editable, carry a token; pass it to desktop_act. A text longer than 1000 characters is cut: its element carries textTruncated: true and textDigest of the whole text. A tree of more than 2000 nodes, or a helper that did not finish, gives complete:false: that tree has no tokens and is no base for a diff. A tree over 512 KiB is refused with error too_large.',
    category: TOOL_CATEGORIES.DESKTOP,
    annotations: { readOnlyHint: true, openWorldHint: false },
    schema: observeSchema,
    handler: async (args) => {
      try {
        const snapshot = await deps.backend().snapshot(args.window);
        if (Buffer.byteLength(JSON.stringify(snapshot.nodes)) > MAX_SNAPSHOT_BYTES) {
          return text({ error: 'too_large', message: 'The window has too much accessibility data for one observation.' }, true);
        }
        return text(deps.engine.observe(args.window, snapshot));
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const act: ToolDefinition<typeof actSchema> = {
    name: 'desktop_act',
    description:
      'Acts on one element named by a token from desktop_observe. The token is checked against the last observation of its window: an element that was removed or changed since then is refused with error "element_stale" before anything is sent. An element is identified by its position in the tree, so an element that moves into the position of the observed one, with the same content, is not refused; the helper checks the role and name again when the action runs. key sends keys to the focused window and is not tied to the token element. Returns a short confirmation, not an observation; call desktop_observe to see the result.',
    category: TOOL_CATEGORIES.DESKTOP,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    schema: actSchema,
    handler: async (args) => {
      try {
        const action = toDesktopAction(args);
        if (typeof action === 'string') return text({ error: 'invalid_arguments', message: action }, true);
        const resolved = deps.engine.resolveToken(args.token);
        await deps.backend().act({
          identity: resolved.identity,
          role: resolved.role,
          name: resolved.name,
          action,
          foreground: args.foreground ?? false,
        });
        return text({ ok: true, action: args.action });
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  return [observe, act];
}
