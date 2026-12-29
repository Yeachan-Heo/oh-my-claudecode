// Minimal glob matcher shared by repo scripts. `*` matches within one path
// segment, `**` matches across segments, `?` matches one character. No glob
// dependency is declared and the engines field allows Node 20, so the matcher
// lives here once rather than as copies in each script.

/**
 * @param {string} pattern
 * @returns {RegExp} anchored expression that matches a whole relative or absolute path
 */
export function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if ((i === 0 || pattern[i - 1] === '/') && pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i++;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}
