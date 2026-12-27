// Private tags: the text between <private> and its closing </private> is removed before OMC stores or sends
// text that it captured automatically. The callers check OMC_PRIVATE_TAGS=1; the functions here do not read the environment.
// Tags are matched case-insensitively and may span lines; nested blocks are counted. An opening tag without a closing one
// removes the rest of the text (the safe side). A closing tag without an opening one stays as it is.

const TAG = /<(\/?)private>/gi;
const OPEN = /<private>/i;

// The text without its private blocks. Input that is not a string is returned unchanged.
export function stripPrivate(text) {
  if (typeof text !== 'string') return text;
  let out = '';
  let depth = 0;
  let copiedUpTo = 0;
  for (const match of text.matchAll(TAG)) {
    const closing = match[1] === '/';
    if (!closing) {
      if (depth === 0) out += text.slice(copiedUpTo, match.index);
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) copiedUpTo = match.index + match[0].length;
    }
  }
  if (depth > 0) return out;
  return out + text.slice(copiedUpTo);
}

// Whether a string, or the JSON form of a value, holds an opening private tag. A value that cannot be serialized counts as
// private, so that nothing is stored when it cannot be checked.
export function hasPrivate(value) {
  if (typeof value === 'string') return OPEN.test(value);
  if (value === undefined) return false;
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return true;
  }
  return typeof json === 'string' && OPEN.test(json);
}
