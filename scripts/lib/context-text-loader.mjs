// Shared loader of the text cleaning module (scripts/lib/context-text-sanitize.mjs) for the hook scripts.
//
// The module is imported only when OMC_CONTEXT_TEXT_SANITIZE is 1 or true, so with the variable unset no hook loads it.
// A failed import yields null (fail-open): the hook then writes its text unchanged, as it did before the switch existed.
export async function loadContextText() {
  if (!['1', 'true'].includes(String(process.env.OMC_CONTEXT_TEXT_SANITIZE ?? '').trim().toLowerCase())) return null;
  try {
    return await import('./context-text-sanitize.mjs');
  } catch {
    return null;
  }
}

// The untrusted-data envelope switch, on by default: OMC_UNTRUSTED_ENVELOPE, or EVAL_OMC_UNTRUSTED_ENVELOPE (the eval harness
// passes only EVAL_* variables) when OMC_UNTRUSTED_ENVELOPE is unset. Only 0 or false turns it off; an unset or empty variable
// and any other value leave it on. A failed import yields null (fail-open): the hook writes its text without the frame.
export async function loadEnvelope() {
  const value = process.env.OMC_UNTRUSTED_ENVELOPE ?? process.env.EVAL_OMC_UNTRUSTED_ENVELOPE;
  if (['0', 'false'].includes(String(value ?? '').trim().toLowerCase())) return null;
  try {
    return await import('./context-text-sanitize.mjs');
  } catch {
    return null;
  }
}
