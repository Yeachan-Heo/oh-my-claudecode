// The native-first line (OMC_NATIVE_FIRST=1). SessionStart adds it for a top-level session only (see scripts/session-start.mjs).
// Kept in a side-effect-free module, like model-routing-override-message.mjs.

export const NATIVE_FIRST_MESSAGE = `<system-reminder>
[OMC] For a plain request, use /init, /code-review or /security-review when available. Use OMC when the user names OMC, another model or a stricter review.
</system-reminder>`;

/** Whether OMC_NATIVE_FIRST=1 is set. */
export function nativeFirstOn(env = process.env) {
  return String(env.OMC_NATIVE_FIRST ?? '').trim() === '1';
}
