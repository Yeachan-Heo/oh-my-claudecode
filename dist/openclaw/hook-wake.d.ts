import type { OpenClawContext, OpenClawHookEvent } from "./types.js";
/**
 * The one OpenClaw wake path for every hook. The TypeScript bridge (src/hooks/bridge.ts) calls it directly;
 * the scripts/ hooks reach it through dist/ (scripts/lib/openclaw-wake.mjs).
 *
 * Fire-and-forget: the lazy import and the double catch keep OpenClaw from blocking a hook or surfacing errors.
 * Off unless OMC_OPENCLAW=1; an off-record session sends nothing.
 */
export declare function wakeOpenClawForHook(event: OpenClawHookEvent, context: OpenClawContext): void;
