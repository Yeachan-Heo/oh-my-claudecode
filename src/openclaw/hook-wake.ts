import { isOffRecordEgress } from "../../scripts/lib/off-record-gate.mjs";
import { createSwallowedErrorLogger } from "../lib/swallowed-error.js";
import type { OpenClawContext, OpenClawHookEvent } from "./types.js";

/**
 * The one OpenClaw wake path for every hook. The TypeScript bridge (src/hooks/bridge.ts) calls it directly;
 * the scripts/ hooks reach it through dist/ (scripts/lib/openclaw-wake.mjs).
 *
 * Fire-and-forget: the lazy import and the double catch keep OpenClaw from blocking a hook or surfacing errors.
 * Off unless OMC_OPENCLAW=1; an off-record session sends nothing.
 */
export function wakeOpenClawForHook(event: OpenClawHookEvent, context: OpenClawContext): void {
  if (process.env.OMC_OPENCLAW !== "1") return;
  if (isOffRecordEgress({ sessionId: context.sessionId })) return;
  const logOpenClawWakeFailure = createSwallowedErrorLogger(
    `hooks.bridge openclaw wake failed for ${event}`,
  );
  import("./index.js")
    .then(({ wakeOpenClaw }) => wakeOpenClaw(event, context).catch(logOpenClawWakeFailure))
    .catch(logOpenClawWakeFailure);
}
