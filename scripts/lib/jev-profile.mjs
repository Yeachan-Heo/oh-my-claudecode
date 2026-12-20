/**
 * Endpoint profile of the Jev point. OMC_JEV_ENDPOINT_PROFILE names a kind "jev" profile of the endpoint registry
 * (scripts/lib/endpoint-profiles.mjs) and gives its address, model and key slot. OMC_JEV_FALLBACK_PROFILE names the profile
 * taken while the shared breaker of the primary endpoint is open. Without these variables the answer is the environment
 * as before. (OMC_JEV_PROFILE is not used here: it already selects a set of judgment points.)
 *
 * resolveJevProfile is pure: the caller reads the registry text and says whether the breaker is open. The hooks module
 * (hooks/jev-compaction.mjs) carries a copy of it, because it may import no other file; a test pins both to the same answers.
 */
import { existsSync, readFileSync } from 'node:fs';
import { endpointProfilesFilePath, keysFor, registryProfile } from './endpoint-profiles.mjs';

export const JEV_DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_DEFAULT_MODEL = 'jev-latest';

const nonEmpty = (value) => {
  const text = String(value ?? '').trim();
  return text || undefined;
};

// One named profile as a selection: {endpoint, model, key, profile} or {reason} when it cannot be used.
function pick(env, registryText, name, role) {
  if (registryText === undefined) return { reason: 'no_registry' };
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

/**
 * The endpoint, model and key the Jev requests use: {endpoint, model, key, profile?, reason?}. `profile` is set when a
 * registry profile was chosen; `reason` when a named profile could not be used (the default then stands).
 * With OMC_JEV_FALLBACK_PROFILE and breakerOpen the fallback is tried first; a fallback that cannot be used leaves the primary.
 */
export function resolveJevProfile(env, registryText, breakerOpen) {
  const base = {
    endpoint: env.OMC_JEV_ENDPOINT || JEV_DEFAULT_ENDPOINT,
    model: String(env.OMC_JEV_MODEL ?? '').trim() || JEV_DEFAULT_MODEL,
    key: env.TYPESAFE_API_KEY || undefined,
  };
  const primary = nonEmpty(env.OMC_JEV_ENDPOINT_PROFILE);
  const fallback = nonEmpty(env.OMC_JEV_FALLBACK_PROFILE);
  if (!primary && !fallback) return base;
  if (breakerOpen && fallback) {
    const chosen = pick(env, registryText, fallback, 'fallback');
    if (chosen.profile) return chosen;
  }
  if (!primary) return base;
  const chosen = pick(env, registryText, primary, 'primary');
  // A named profile that cannot be used sends no key: the default endpoint must not get the Jev key for a text meant for the profile.
  return chosen.profile ? chosen : { ...base, key: undefined, reason: chosen.reason };
}

/** The variables of a chosen profile for the rest of a request: the address, the model and the key. */
export function jevEnvWithProfile(env, chosen) {
  return { ...env, OMC_JEV_ENDPOINT: chosen.endpoint, OMC_JEV_MODEL: chosen.model, TYPESAFE_API_KEY: chosen.key ?? '' };
}

/** Text of the registry file, or undefined when it does not exist. */
export function jevRegistryText(env) {
  const path = endpointProfilesFilePath(env);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** The selection without the breaker (the TypeScript side, which reads no shared breaker). */
export function jevProfileSelection(env) {
  const needsFile = Boolean(nonEmpty(env.OMC_JEV_ENDPOINT_PROFILE) || nonEmpty(env.OMC_JEV_FALLBACK_PROFILE));
  return resolveJevProfile(env, needsFile ? jevRegistryText(env) : undefined, false);
}
