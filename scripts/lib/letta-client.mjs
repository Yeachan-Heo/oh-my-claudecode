/* global process */
// Settings of the Letta Cloud routes (speech, music and video). Letta forwards each request with its own key and charges the
// organization's Letta credits, so the settings are the base URL and the key, both read from the environment. The TypeScript
// tools import this file too, so the settings are read the same way everywhere.

import { assertAddressNotFromProject } from './project-env.mjs';

export const LETTA_AUTH_MESSAGE = 'Authenticate with Letta Cloud: set LETTA_BASE_URL and LETTA_API_KEY.';

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * The base URL and the key. Both are required; without them the call stops before any request. The base URL is https, or
 * http to a loopback address, and any trailing slash is dropped. An address that project settings set is refused for a key
 * they do not set.
 */
export function lettaSettings(env = process.env) {
  const baseUrl = (env.LETTA_BASE_URL ?? '').trim();
  const apiKey = (env.LETTA_API_KEY ?? '').trim();
  if (baseUrl === '' || apiKey === '') throw new Error(LETTA_AUTH_MESSAGE);
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('LETTA_BASE_URL is not a URL');
  }
  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new Error('LETTA_BASE_URL must be an https URL or a loopback http URL');
  }
  assertAddressNotFromProject('LETTA_BASE_URL', 'LETTA_API_KEY', env);
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey };
}

/** The absolute URL of a route. `path` starts with a slash, such as /v1/audio/speech. */
export function lettaUrl(settings, path) {
  return `${settings.baseUrl.replace(/\/+$/, '')}${path}`;
}
