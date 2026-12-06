'use strict';
// One spelling of a file path for every comparison of the provider scripts that judges a path
// against another path or against a glob: the deny and ask rule matching and the anchoring of the
// carried rules, the containment of a path in a root, and the containment probe of the ignore
// check. Native Windows workers are a supported layout (experimental, the docs say so), and there
// realpath, resolve and join return backslash paths with a drive letter (C:\repo\a.md) while the
// carried rules are written with slashes (//C:/repo/**): a comparison that assumes the slash
// misses on one side or the other. Every such comparison goes through this module, so the
// platform handling sits in one place. The platform argument defaults to the platform of this
// process and is passed explicitly by the tests (a Windows spelling judged on Linux).
//
// The canonical form of an absolute path: slashes only, no trailing slash, dot segments and
// separator runs collapsed, the extended prefixes (\\?\C:\x, \\?\UNC\server\share\x) removed, and a
// drive path led by a slash (/C:/repo/a.md), the spelling the anchored rules carry after their
// leading slash; a UNC path keeps its two leading slashes (//server/share/a.md). Elsewhere the
// path is returned as given.
const { realpathSync } = require('node:fs');
const { basename, dirname, join, resolve, win32: win32Path } = require('node:path');

const isWindows = (platform) => platform === 'win32';

function canonicalPath(path, platform = process.platform) {
  const text = String(path);
  if (!isWindows(platform)) return text;
  let p = win32Path.normalize(text).replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, '').replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(p)) p = `/${p}`;
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p;
}

// The forms of a path a rule pattern is matched against: the canonical form, and for a UNC path
// also the form with one leading slash less (a //server/share rule of the host reads as the
// absolute /server/share after the leading slash of the //path spelling is taken off).
function matchForms(path, platform = process.platform) {
  const canonical = canonicalPath(path, platform);
  return isWindows(platform) && canonical.startsWith('//') ? [canonical, canonical.slice(1)] : [canonical];
}

// A rule pattern written for Windows: a backslash is a separator (the path spelling of the
// platform) and becomes a slash, except before [ ] { }, which stay escapes (those characters are
// legal in a Windows file name, so a literal one is a real need). A backslash before * or ? is a
// separator too: neither character can occur in a Windows file name, so private\** is the
// directory private and everything under it, not a literal star. Runs of separators behind the
// leading ones collapse. A leading ! (negation) is kept. Elsewhere the pattern is returned as
// written (a backslash is the escape there).
const ESCAPABLE = '[]{}';
function canonicalPattern(spec, platform = process.platform) {
  const text = String(spec);
  if (!isWindows(platform)) return text;
  const negation = text.startsWith('!') ? '!' : '';
  const body = negation ? text.slice(1) : text;
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { out += c; continue; }
    const next = body[i + 1];
    if (next !== undefined && ESCAPABLE.includes(next)) { out += c + next; i += 1; continue; }
    out += '/';
  }
  const lead = /^\/*/.exec(out)[0];
  return negation + lead + out.slice(lead.length).replace(/\/{2,}/g, '/');
}

// Glob characters of a literal path part escaped, so that the part matches itself.
const escapeGlob = (text) => text.replace(/[\\*?[\]{}]/g, '\\$&');

// The parent of a canonical directory for a `..` of a relative rule pattern; a root (the drive
// /C:, a UNC share //server/share, the file-system root) has no parent: '' for the POSIX root
// (what the anchoring writes as the bare slash), the root itself on Windows.
function parentOf(base, platform = process.platform) {
  if (!base || base === '/') return '';
  if (isWindows(platform) && (/^\/[A-Za-z]:$/.test(base) || /^\/\/[^/]+\/[^/]+$/.test(base))) return base;
  const k = base.lastIndexOf('/');
  return k <= 0 ? '' : base.slice(0, k);
}

// The containment of a path in a root, the way the platform names its paths: on Windows both
// separators and no letter case (realpath and resolve keep the case of the input there, so a task
// root resolved as C:\Repo holds a file asked by c:\repo\notes.md), elsewhere the slash and the
// case. The judgement runs on whole segments, so a root that ends in separators (a drive root C:\)
// contains through its last segment and a name that merely extends the root (C:\repository against
// C:\repo) stays outside.
function pathWithin(path, root, platform = process.platform) {
  if (!isWindows(platform)) return path === root || path.startsWith(`${root}/`);
  const segments = (p) => canonicalPath(p, platform).toLowerCase().split('/').filter((segment) => segment !== '');
  const p = segments(path);
  const r = segments(root);
  return r.length > 0 && r.length <= p.length && r.every((segment, i) => p[i] === segment);
}

// The physical path of a directory: its real path, or when the directory (or the tail of its path)
// does not exist or cannot be read, the real path of the deepest ancestor that resolves with the
// missing tail joined back on, so a working directory given through a link keeps its physical
// ancestors whether or not it exists. One loop over the ancestors, no recursion.
function physicalPath(p) {
  let current = resolve(p);
  const tail = [];
  for (;;) {
    try { return join(realpathSync(current), ...tail); } catch {
      const parent = dirname(current);
      if (parent === current) return join(current, ...tail);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

module.exports = { canonicalPath, canonicalPattern, escapeGlob, matchForms, parentOf, pathWithin, physicalPath };
