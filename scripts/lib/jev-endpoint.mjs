/**
 * Whether a Jev endpoint is a literal loopback address: 127.0.0.1 or [::1],
 * over http or https. Such an endpoint needs no key, and the key is never sent
 * to it. `localhost` is not a literal address here: it is treated as a remote
 * endpoint. URL parsing normalizes the other spellings of an IPv4 address (127.1,
 * 0x7f.1) first, so the check sees the address the request goes to. Anything
 * that does not parse as a URL is not loopback. Mirror of
 * isLoopbackJevEndpoint in hooks/jev-compaction.mjs, which pins its imports to
 * two files and so cannot import this one.
 */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "[::1]"]);

export function isLoopbackJevEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTNAMES.has(url.hostname);
}
