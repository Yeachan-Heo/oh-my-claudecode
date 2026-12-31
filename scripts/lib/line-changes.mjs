// Line-level helpers for the Claude memory history: masking the `modified:` field of a YAML header,
// computing the line hunks between two texts, and undoing hunks on a later text. Pure functions, no disk access.

const LCS_LIMIT = 1_000_000;
const MODIFIED_KEY = /^\s*modified:/;
const MODIFIED_VALUE = /^(\s*modified:)[^\r\n]*/;

function isFence(line) {
  return line.replace(/\r$/, '') === '---';
}

// Index of the closing `---` of a header that opens on the first line, or -1 when there is none.
function headerEnd(lines) {
  if (lines.length < 2 || !isFence(lines[0])) return -1;
  for (let i = 1; i < lines.length; i++) if (isFence(lines[i])) return i;
  return -1;
}

// Replaces the value of the first `modified:` line of the header with `*`, keeping the rest of that line.
export function maskModified(text) {
  const lines = text.split('\n');
  const end = headerEnd(lines);
  for (let i = 1; i < end; i++) {
    if (MODIFIED_KEY.test(lines[i])) {
      const line = lines[i];
      lines[i] = line.replace(MODIFIED_VALUE, '$1 *');
      return { text: lines.join('\n'), line };
    }
  }
  return { text, line: null };
}

// Puts back the line that maskModified returned. A null line leaves the text as it is.
export function unmaskModified(text, line) {
  if (line === null) return text;
  const lines = text.split('\n');
  const end = headerEnd(lines);
  for (let i = 1; i < end; i++) {
    if (MODIFIED_KEY.test(lines[i])) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  return text;
}

// Index pairs [i, j] of one longest common subsequence of a and b, in ascending order.
// The table holds LCS lengths of the suffixes, so the forward walk can follow it without backtracking.
function matchedPairs(a, b) {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

// Changed blocks from `before` to `after`, in order. Each block is { prev, removed, added, next }, where prev and
// next are the neighbouring lines of `after`: null at the start or the end of the text. Above LCS_LIMIT cells the
// whole middle, after the common head and tail, is one block.
export function lineHunks(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  // The tail is matched first: otherwise the head would take a final empty element shared by both texts, and the blank
  // line in front of a removed section would be left out of that section's block.
  let tail = 0;
  while (tail < a.length && tail < b.length && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  let head = 0;
  while (head < a.length - tail && head < b.length - tail && a[head] === b[head]) head++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const pairs = midA.length * midB.length > LCS_LIMIT ? [] : matchedPairs(midA, midB);
  const hunks = [];
  let i = 0;
  let j = 0;
  // Adds the block between the current position and (endA, endB) in the middle arrays.
  const gap = (endA, endB) => {
    if (endA === i && endB === j) return;
    const start = head + j;
    hunks.push({
      prev: start > 0 ? b[start - 1] : null,
      removed: midA.slice(i, endA),
      added: midB.slice(j, endB),
      next: head + endB < b.length ? b[head + endB] : null,
    });
  };
  for (const [pa, pb] of pairs) {
    gap(pa, pb);
    i = pa + 1;
    j = pb + 1;
  }
  gap(midA.length, midB.length);
  return hunks;
}

// Lines removed and lines added between the texts, in block order, repeats included and empty lines left out.
export function changedLines(before, after) {
  const hunks = lineHunks(before, after);
  return {
    removed: hunks.flatMap((hunk) => hunk.removed).filter((line) => line !== ''),
    added: hunks.flatMap((hunk) => hunk.added).filter((line) => line !== ''),
  };
}

// Undoes the hunks on `current`, last hunk first. Returns { ok: true, text } or { ok: false } when a block has no
// single place to go back to. With appendAtEnd, a removed block with no anchor in the text is added at its end.
export function undoHunks(current, hunks, { appendAtEnd = false } = {}) {
  let lines = current.split('\n');
  for (let k = hunks.length - 1; k >= 0; k--) {
    lines = undoHunk(lines, hunks[k], appendAtEnd);
    if (lines === null) return { ok: false };
  }
  return { ok: true, text: lines.join('\n') };
}

// Every index at which `block` starts in `lines`.
function occurrences(lines, block) {
  const found = [];
  for (let i = 0; i + block.length <= lines.length; i++) {
    if (block.every((line, k) => lines[i + k] === line)) found.push(i);
  }
  return found;
}

function insertAt(lines, index, block) {
  return [...lines.slice(0, index), ...block, ...lines.slice(index)];
}

// Index of the end of the text: the empty element after a final newline does not count.
function endIndex(lines) {
  return lines.length - (lines[lines.length - 1] === '' ? 1 : 0);
}

// True when a block starting at `at` comes right after `prev`: at the start of the text for null, else after a line
// equal to prev.
function followsPrev(lines, at, prev) {
  return prev === null ? at === 0 : at > 0 && lines[at - 1] === prev;
}

// True when a block ending before `end` is followed by `next`: at the end of the text for null, else before a line
// equal to next.
function precedesNext(lines, end, next) {
  return next === null ? end === endIndex(lines) : end < lines.length && lines[end] === next;
}

// An anchor marks one place: null is the edge of the text, and a line does so only when it occurs once.
function marksOnePlace(lines, anchor) {
  return anchor === null || occurrences(lines, [anchor]).length === 1;
}

// Index where the added lines of a hunk sit: the one occurrence that agrees with prev or with next, or -1 when there is
// no such occurrence or more than one.
function addedAt(lines, { prev, added, next }) {
  const found = occurrences(lines, added).filter(
    (at) => followsPrev(lines, at, prev) || precedesNext(lines, at + added.length, next),
  );
  return found.length === 1 ? found[0] : -1;
}

// The lines with one hunk undone, or null on a conflict.
function undoHunk(lines, hunk, appendAtEnd) {
  const { removed, added } = hunk;
  if (added.length > 0) {
    const at = addedAt(lines, hunk);
    if (at === -1) return null;
    return [...lines.slice(0, at), ...removed, ...lines.slice(at + added.length)];
  }
  return restoreRemoved(lines, hunk, appendAtEnd);
}

// The lines with a removed block put back, or null on a conflict. The block is already in place only where the anchors
// show one place: both agree there, or one of them marks that place alone. Otherwise the block goes to the one place
// the anchors show. With no such place, appendAtEnd puts it at the end when no anchor is in the text.
function restoreRemoved(lines, { prev, removed, next }, appendAtEnd) {
  const prevOne = marksOnePlace(lines, prev);
  const nextOne = marksOnePlace(lines, next);
  const inPlace = occurrences(lines, removed).filter((at) => {
    const byPrev = followsPrev(lines, at, prev);
    const byNext = precedesNext(lines, at + removed.length, next);
    return (byPrev && byNext) || (byPrev && prevOne) || (byNext && nextOne);
  });
  if (inPlace.length > 0) return inPlace.length === 1 ? lines : null;
  const afterPrev = prev === null ? [0] : occurrences(lines, [prev]).map((at) => at + 1);
  const beforeNext = next === null ? [endIndex(lines)] : occurrences(lines, [next]);
  const places = [...new Set([...(prevOne ? afterPrev : []), ...(nextOne ? beforeNext : [])])];
  if (places.length === 1) return insertAt(lines, places[0], removed);
  if (places.length > 1) return null;
  const absent = (line) => line === '' || occurrences(lines, [line]).length === 0;
  if (appendAtEnd && absent(prev) && absent(next)) {
    return insertAt(lines, endIndex(lines), removed.filter((line) => !lines.includes(line)));
  }
  return null;
}
