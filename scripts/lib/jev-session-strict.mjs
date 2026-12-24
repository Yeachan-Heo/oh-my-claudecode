/* global process */
// The strict reading of the session switch (OMC_JEV_SESSION_STRICT=1). Kept apart from scripts/jev-resolve.mjs, whose main block
// must not reach the session coordinator bundle: the bundle imports this module, not the resolver.
export function jevSessionStrict(env = process.env) {
  return String(env.OMC_JEV_SESSION_STRICT ?? "").trim() === "1";
}
