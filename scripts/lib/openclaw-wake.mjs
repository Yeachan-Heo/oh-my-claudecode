// OpenClaw wake for the script hooks. It calls the same function as the TypeScript bridge, wakeOpenClawForHook in
// src/openclaw/hook-wake.ts, through dist/. The call sites load this file only when OMC_OPENCLAW=1, and nothing is awaited:
// the hook answer never depends on the wake.
import { isOffRecordEgress } from './off-record-gate.mjs';

export function wakeOpenClawForHook(event, context) {
  const { prompt, ...openClawContext } = context;
  if (isOffRecordEgress({ sessionId: openClawContext.sessionId, prompt })) return;
  import(new URL('../../dist/hooks/openclaw/hook-wake.js', import.meta.url).href).then(
    (m) => m.wakeOpenClawForHook(event, openClawContext),
    () => {},
  );
}
