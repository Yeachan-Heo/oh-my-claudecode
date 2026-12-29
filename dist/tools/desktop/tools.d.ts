/**
 * desktop_observe and desktop_act: the MCP tools over the revision engine and a desktop backend.
 *
 * Observation returns the tree in full, as a diff, or as no_change (see revision.ts). An action takes an opaque token
 * from an earlier observation; a token of a stale element is refused before anything is sent to the system. Actions
 * return a short confirmation, never an observation.
 */
import { z } from 'zod';
import type { ToolDefinition } from '../types.js';
import { DesktopRevisionEngine } from './revision.js';
import { type DesktopBackend } from './types.js';
declare const observeSchema: {
    window: z.ZodString;
    maxDepth: z.ZodOptional<z.ZodNumber>;
};
declare const actSchema: {
    token: z.ZodString;
    action: z.ZodEnum<["invoke", "focus", "set_text", "click", "key"]>;
    text: z.ZodOptional<z.ZodString>;
    keys: z.ZodOptional<z.ZodString>;
    foreground: z.ZodOptional<z.ZodBoolean>;
};
export interface DesktopToolDeps {
    /** Returns the backend for one call. Throws DesktopError(backend_unavailable) when the system has none. */
    backend: () => DesktopBackend;
    engine: DesktopRevisionEngine;
}
/** Builds the two desktop tools over the given backend and revision engine. */
export declare function buildDesktopTools(deps: DesktopToolDeps): [
    ToolDefinition<typeof observeSchema>,
    ToolDefinition<typeof actSchema>
];
export {};
