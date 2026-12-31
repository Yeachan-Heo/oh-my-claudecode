// Types of lib/glob.mjs, the minimal glob matcher shared by repo scripts.

/**
 * Anchored expression that matches a whole relative or absolute path. `*` matches within one path segment, `**` across segments,
 * `?` one character.
 */
export function globToRegExp(pattern: string): RegExp;
