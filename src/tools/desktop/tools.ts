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

const observeObjectSchema = z.object({
  window: z.string().min(1).max(200).describe('Title of the top-level window to observe.'),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Levels to read, the window counting as level 1: 2 gives the window and its children. Default: the whole tree.'),
});

const actObjectSchema = z.object({
  token: z.string().min(1).max(64).describe('Token of an element, from the last desktop_observe result.'),
  action: z
    .enum(['invoke', 'focus', 'set_text', 'click', 'key'])
    .describe(
      'invoke: default action of the element. focus: give it keyboard focus. set_text: replace the text of an editable field (needs focus). click: pointer click at its centre, on the screen; refused when another element is on top at that point. key: send keys to the focused window.',
    ),
  text: z.string().max(4000).optional().describe('Text for set_text.'),
  keys: z.string().max(200).optional().describe('Keys for key, in xdotool syntax, for example "ctrl+s".'),
  foreground: z
    .boolean()
    .optional()
    .describe(
      'Raise the window before acting. Default: true for click and key, which act on the screen; false for invoke, focus and set_text, which run in the background when the system allows it.',
    ),
});

const observeSchema = observeObjectSchema.shape;
const actSchema = actObjectSchema.shape;

/**
 * An observation whose JSON is larger than this is refused, and its tree is not kept as a base. This is the tool's own cap:
 * a client may refuse a smaller result, and the error does not say how to narrow the observation.
 */
const MAX_RESULT_BYTES = 512 * 1024;

/** The note on click and key: they act on the screen, so the target is not checked against the element. */
const SCREEN_ACTION_NOTE =
  'click and key act on the screen, not on the element: the input goes to whatever is at that point or to the focused window. The window was asked to take focus only when foreground is true.';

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

function invalidArguments(issues: z.ZodIssue[]) {
  const message = issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'arguments'}: ${issue.message}`)
    .join('; ');
  return text({ error: 'invalid_arguments', message }, true);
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
      'Reads the accessibility tree of a desktop window (Linux X11, AT-SPI). The first call, or a call after a change the tree cannot be diffed for, returns mode "full" with a reason. Later calls return mode "diff" with only the changed elements, or mode "no_change". Elements with an action, or focusable or editable, carry a token; pass it to desktop_act. A text longer than 1000 characters, or a name longer than 200, is cut: its element carries textTruncated or nameTruncated, and a digest of the whole value. A tree of more than 2000 nodes, or one whose child could not be read, gives complete:false: that tree has no tokens and is no base for a diff. A helper that does not finish in 10 s is an error backend_unavailable with the message "did not finish", not a tree. An observation over 512 KiB is refused with error too_large: observe again with maxDepth. maxDepth (optional, 1 to 100) reads only that many levels, the window counting as level 1, so 2 gives the window and its children; without it the whole tree is read.',
    category: TOOL_CATEGORIES.DESKTOP,
    annotations: { readOnlyHint: true, openWorldHint: false },
    schema: observeSchema,
    handler: async (rawArgs) => {
      const parsed = observeObjectSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return invalidArguments(parsed.error.issues);
      const { window, maxDepth } = parsed.data;
      try {
        const result = deps.engine.observe(window, await deps.backend().snapshot(window, maxDepth));
        const body = JSON.stringify(result);
        if (Buffer.byteLength(body) > MAX_RESULT_BYTES) {
          deps.engine.forget(window);
          return text(
            {
              error: 'too_large',
              message: 'The window has too much accessibility data for one observation. Observe again with maxDepth, a smaller number of levels below the window.',
            },
            true,
          );
        }
        return text(body);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const act: ToolDefinition<typeof actSchema> = {
    name: 'desktop_act',
    description:
      'Acts on one element named by a token from desktop_observe. The token is checked against the last observation of its window: an element that was removed or changed since then is refused with error "element_stale" before anything is sent. An element is identified by its position in the tree, so an element that moves into the position of the observed one, with the same content, is not refused; the helper checks the role and name again when the action runs. key sends keys to the focused window and is not tied to the token element. An action that does not finish in 10 s is an error action_unknown: it may have been applied, so observe before repeating it. Returns a short confirmation with the role and name of the element it acted on, not an observation; call desktop_observe to see the result.',
    category: TOOL_CATEGORIES.DESKTOP,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    schema: actSchema,
    handler: async (rawArgs) => {
      const parsed = actObjectSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return invalidArguments(parsed.error.issues);
      const args = parsed.data;
      try {
        const action = toDesktopAction(args);
        if (typeof action === 'string') return text({ error: 'invalid_arguments', message: action }, true);
        const resolved = deps.engine.resolveToken(args.token);
        const screen = args.action === 'click' || args.action === 'key';
        await deps.backend().act({
          identity: resolved.identity,
          role: resolved.role,
          name: resolved.name,
          ...(resolved.nameDigest !== undefined ? { nameDigest: resolved.nameDigest } : {}),
          action,
          foreground: args.foreground ?? screen,
        });
        const target = { role: resolved.role, name: resolved.name };
        return text({ ok: true, action: args.action, target, ...(screen ? { note: SCREEN_ACTION_NOTE } : {}) });
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  return [observe, act];
}
