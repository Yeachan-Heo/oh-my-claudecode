/**
 * Reads an X or Twitter URL into the kind of read it asks for: a post, a profile, a search or a user search.
 * Ported from oh-my-pi crates/web/src/sites/twitter.rs (MIT), the `target` function and its APP_ROUTES list.
 */

export type XTarget =
  | { kind: 'post'; id: string }
  | { kind: 'profile'; handle: string; filter: string }
  | { kind: 'search'; query: string; latest: boolean }
  | { kind: 'users'; query: string };

const X_HOSTS = new Set(['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com']);

// Paths of the site itself, never a profile handle (compared in lower case).
const APP_ROUTES = new Set([
  'about',
  'account',
  'bookmarks',
  'communities',
  'compose',
  'download',
  'explore',
  'hashtag',
  'home',
  'i',
  'intent',
  'jobs',
  'login',
  'logout',
  'messages',
  'notifications',
  'privacy',
  'search',
  'settings',
  'share',
  'signup',
  'tos',
]);

/** A path part decoded from its percent-encoding, or undefined when it is not valid encoding. */
function decodePathPart(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

const MAX_HANDLE_LENGTH = 15;
const MAX_POST_ID_LENGTH = 20;

/** The read that `raw` asks for, or undefined when it is not an X or Twitter page this tool reads. */
export function parseXUrl(raw: string): XTarget | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (!X_HOSTS.has(url.hostname)) return undefined;

  const parts = url.pathname.split('/').filter((part) => part !== '');
  const [first, second] = parts;
  if (first === undefined) return undefined;

  if (first === 'search') {
    const query = url.searchParams.get('q');
    if (query === null || query.trim() === '') return undefined;
    const filter = url.searchParams.get('f');
    if (filter === 'user') return { kind: 'users', query };
    if (filter === 'media') return { kind: 'search', query: `${query.trim()} filter:media`, latest: true };
    return { kind: 'search', query, latest: filter === 'live' };
  }

  if (first === 'hashtag' && second !== undefined) {
    const tag = decodePathPart(second);
    if (tag === undefined || /[\s:()"]/.test(tag) || tag.includes('#')) return undefined;
    return { kind: 'search', query: `#${tag}`, latest: url.searchParams.get('f') === 'live' };
  }

  // `<handle>/status/<id>[/photo/1]`, `i/status/<id>` or `i/web/status/<id>`.
  const webStatus = first === 'i' && second === 'web';
  const statusAt = webStatus ? 2 : 1;
  if (parts[statusAt] === 'status') {
    const id = parts[statusAt + 1];
    if (id === undefined) return undefined;
    const isPostId = id.length <= MAX_POST_ID_LENGTH && /^[0-9]+$/.test(id);
    return isPostId ? { kind: 'post', id } : undefined;
  }

  // `<handle>`, `<handle>/with_replies` or `<handle>/media`.
  if (
    first.length > MAX_HANDLE_LENGTH ||
    !/^[A-Za-z0-9_]+$/.test(first) ||
    APP_ROUTES.has(first.toLowerCase()) ||
    parts.length > 2
  ) {
    return undefined;
  }
  if (second === undefined) return { kind: 'profile', handle: first, filter: ' -filter:replies' };
  if (second === 'with_replies') return { kind: 'profile', handle: first, filter: '' };
  if (second === 'media') return { kind: 'profile', handle: first, filter: ' filter:media' };
  return undefined;
}
