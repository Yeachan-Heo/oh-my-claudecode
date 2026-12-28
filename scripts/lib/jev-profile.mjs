/**
 * Endpoint profile of the Jev point. OMC_JEV_ENDPOINT_PROFILE names a kind "jev" profile of the endpoint registry
 * (scripts/lib/endpoint-profiles.mjs) and gives its address, model and key slot. OMC_JEV_FALLBACK_PROFILE names the profile
 * taken while the shared breaker of the primary endpoint is open. Without these variables the answer is the environment
 * as before. (OMC_JEV_PROFILE is not used here: it already selects a set of judgment points.)
 *
 * resolveJevProfile is pure: the caller reads the registry text, says whether the breaker is open and whether external LLM use
 * is disabled (security.disableExternalLLM, read by the caller). Under that switch a remote address is refused: no key, and the
 * reason is external_llm_disabled. A literal loopback address is never refused.
 */
import { existsSync, readFileSync } from 'node:fs';
import { endpointProfilesFilePath, keysFor, registryProfile } from './endpoint-profiles.mjs';
import { isLoopbackJevEndpoint } from './jev-endpoint.mjs';
import { breakerSettings, readBreaker } from './jev-breaker.mjs';

export const JEV_DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_DEFAULT_MODEL = 'jev-latest';

const nonEmpty = (value) => {
  const text = String(value ?? '').trim();
  return text || undefined;
};

const EXTERNAL_LLM_DISABLED = 'external_llm_disabled';

// One named profile as a selection: {endpoint, model, key, profile} or {reason} when it cannot be used.
function pick(env, registryText, name, role) {
  if (registryText === undefined) return { reason: 'no_registry' };
  if (registryText === null) return { reason: 'registry_invalid' };
  let profile;
  try {
    profile = registryProfile(registryText, name);
  } catch {
    return { reason: 'registry_invalid' };
  }
  if (!profile) return { reason: 'profile_missing' };
  if (profile.kind !== 'jev') return { reason: 'profile_kind' };
  let keys;
  try {
    keys = keysFor(profile, env, role);
  } catch (error) {
    return { reason: error.code ?? 'key_pool_ambiguous' };
  }
  return { endpoint: profile.baseUrl, model: profile.model, key: keys[0]?.value, profile: name };
}

// The choice without the external LLM switch (see resolveJevProfile).
function chooseJevProfile(env, registryText, breakerOpen) {
  const base = {
    endpoint: env.OMC_JEV_ENDPOINT || JEV_DEFAULT_ENDPOINT,
    model: String(env.OMC_JEV_MODEL ?? '').trim() || JEV_DEFAULT_MODEL,
    key: env.TYPESAFE_API_KEY || undefined,
  };
  const primary = nonEmpty(env.OMC_JEV_ENDPOINT_PROFILE);
  const fallback = nonEmpty(env.OMC_JEV_FALLBACK_PROFILE);
  if (!primary && !fallback) return base;
  let fallbackReason;
  if (breakerOpen && fallback) {
    const chosen = pick(env, registryText, fallback, 'fallback');
    if (chosen.profile) return chosen;
    fallbackReason = chosen.reason;
  }
  // With no primary, a fallback that cannot be used is the only named profile: its failure is reported, the default address gets nothing.
  if (!primary) return fallbackReason ? { ...base, key: undefined, reason: fallbackReason } : base;
  const chosen = pick(env, registryText, primary, 'primary');
  // A named profile that cannot be used sends no key: the default endpoint must not get the Jev key for a text meant for the profile.
  return chosen.profile ? chosen : { ...base, key: undefined, reason: chosen.reason };
}

/**
 * The endpoint, model and key the Jev requests use: {endpoint, model, key, profile?, reason?}. `profile` is set when a
 * registry profile was chosen; `reason` when a named profile could not be used (the default then stands).
 * With OMC_JEV_FALLBACK_PROFILE and breakerOpen the fallback is tried first; a fallback that cannot be used leaves the primary.
 * With externalDisabled a remote address gets no key and reason external_llm_disabled, whichever profile or the default it is.
 */
export function resolveJevProfile(env, registryText, breakerOpen, externalDisabled) {
  const chosen = chooseJevProfile(env, registryText, breakerOpen);
  if (!externalDisabled || chosen.reason || isLoopbackJevEndpoint(chosen.endpoint)) return chosen;
  return { ...chosen, key: undefined, reason: EXTERNAL_LLM_DISABLED };
}

/** The variables of a chosen profile for the rest of a request: the address, the model and the key. */
// A profile that cannot be used turns Jev off (OMC_JEV=off, no key): a text meant for the profile never goes to the default address.
export function jevEnvWithProfile(env, chosen) {
  if (chosen.reason) return { ...env, OMC_JEV: 'off', TYPESAFE_API_KEY: '' };
  // The profile names are cleared: the request reads the chosen address and key as its own, and the gate does not read the registry again.
  return { ...env, OMC_JEV_ENDPOINT_PROFILE: '', OMC_JEV_FALLBACK_PROFILE: '', OMC_JEV_ENDPOINT: chosen.endpoint, OMC_JEV_MODEL: chosen.model, TYPESAFE_API_KEY: chosen.key ?? '' };
}

/**
 * Text of the registry file: undefined when it does not exist, null when it exists but cannot be read (a directory, no read
 * permission). A null registry is registry_invalid, so an unreadable file never throws out of the gate, with Jev on or off.
 */
export function jevRegistryText(env) {
  const path = endpointProfilesFilePath(env);
  if (!existsSync(path)) return undefined;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The selection the requests use for the shared breaker's actual state: the primary, or the fallback while the breaker of the
 * primary endpoint and key is open. Every gate and the resolver take their selection from here, so they agree.
 */
export function selectJevProfile(env, registryText, externalDisabled) {
  const primary = resolveJevProfile(env, registryText, false, externalDisabled);
  if (!nonEmpty(env.OMC_JEV_FALLBACK_PROFILE) || !primaryBreakerOpen(env, primary)) return primary;
  const fallback = resolveJevProfile(env, registryText, true, externalDisabled);
  // A fallback with no key is not taken: the primary stays, and its open breaker holds the requests back with the pause notice.
  return fallback.reason || jevSelectionUsable(fallback) ? fallback : primary;
}

// The shared breaker of the primary endpoint and key (lib/jev-breaker.mjs): open while a recorded state is not yet over.
function primaryBreakerOpen(env, primary) {
  try {
    return Boolean(readBreaker(breakerSettings(env, primary.endpoint, primary.key)));
  } catch {
    return false;
  }
}

/** A selection a request can be sent with: no reason, and a key, or a literal loopback address, which needs none. */
export function jevSelectionUsable(chosen) {
  return !chosen.reason && Boolean(chosen.key || isLoopbackJevEndpoint(chosen.endpoint));
}

/**
 * Whether a request may be sent with these variables, under the selection of the shared breaker's actual state (selectJevProfile).
 * Without profile variables this is the environment's own key or loopback endpoint. With externalDisabled a remote address is never usable.
 */
export function jevSelectionMayAsk(env, externalDisabled) {
  const needsFile = Boolean(nonEmpty(env.OMC_JEV_ENDPOINT_PROFILE) || nonEmpty(env.OMC_JEV_FALLBACK_PROFILE));
  return jevSelectionUsable(selectJevProfile(env, needsFile ? jevRegistryText(env) : undefined, externalDisabled));
}

/** The selection without the breaker (the TypeScript side, which reads no shared breaker). */
export function jevProfileSelection(env, externalDisabled) {
  const needsFile = Boolean(nonEmpty(env.OMC_JEV_ENDPOINT_PROFILE) || nonEmpty(env.OMC_JEV_FALLBACK_PROFILE));
  return resolveJevProfile(env, needsFile ? jevRegistryText(env) : undefined, false, externalDisabled);
}
