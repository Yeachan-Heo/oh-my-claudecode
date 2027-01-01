// Line-level helpers for the Claude memory history: masking the `modified:` field of a YAML header, computing the line
// hunks between two texts, and undoing a change on a text that later changes have followed. Pure functions, no disk access.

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

// Changed blocks from `before` to `after`, in order. Each block is { at, prev, removed, added, next }: `at` is the index in
// the lines of `after` where `added` starts, or where `removed` stood when `added` is empty; prev and next are the
// neighbouring lines of `after`, null at the start or the end of the text. When both texts end with a newline, the empty
// line after it is left out, so a block at the end has no next line. Above LCS_LIMIT cells the whole middle, after the
// common head and tail, is one block.
export function lineHunks(before, after) {
  let a = before.split('\n');
  let b = after.split('\n');
  if (before.endsWith('\n') && after.endsWith('\n')) {
    a = a.slice(0, -1);
    b = b.slice(0, -1);
  }
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const pairs = midA.length * midB.length > LCS_LIMIT ? [] : matchedPairs(midA, midB);
  const hunks = [];
  let i = 0;
  let j = 0;
  // Adds the block between the current position and (endA, endB) in the middle arrays.
  const gap = (endA, endB) => {
    if (endA === i && endB === j) return;
    const at = head + j;
    hunks.push({
      at,
      prev: at > 0 ? b[at - 1] : null,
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

// True when `block` is in `lines` at `at`, line by line.
function sameLines(lines, at, block) {
  return block.every((line, k) => lines[at + k] === line);
}

// Index of the end of the text: the empty element after a final newline does not count.
function endIndex(lines) {
  return lines.length - (lines[lines.length - 1] === '' ? 1 : 0);
}

// True when a block has the shape lineHunks gives: an index from 0 and the removed and added lines as strings. A row saved
// before `at` existed has no index and is not a block.
function isBlock(hunk) {
  return (
    typeof hunk === 'object' &&
    hunk !== null &&
    Number.isInteger(hunk.at) &&
    hunk.at >= 0 &&
    Array.isArray(hunk.removed) &&
    Array.isArray(hunk.added) &&
    hunk.removed.every((line) => typeof line === 'string') &&
    hunk.added.every((line) => typeof line === 'string')
  );
}

// True when the added lines of a block are in `lines` at its index and the block stays inside the lines. An insertion may
// not go after the final line break of the text; a removal may, when the block was written after a blank line at the end.
function fits(lines, { at, added, prev, next }) {
  if (at + added.length > lines.length) return false;
  const endsText = prev === '' && next === null;
  if (added.length === 0 && at === lines.length && lines[lines.length - 1] === '' && !endsText) return false;
  return sameLines(lines, at, added);
}

// True when the lines around a block are the ones it was written between: the line before it and the line after its added
// lines. A null neighbour is the start or the end of the text; at the end, the empty element after a final line break counts.
function neighboursFit(lines, { at, added, prev, next }) {
  const end = at + added.length;
  if ((at > 0 ? lines[at - 1] : null) !== prev) return false;
  if (next === null) return end >= endIndex(lines);
  return lines[end] === next;
}

// The lines with the blocks taken back exactly, last block first: each block with added lines must be where it was
// written, between the lines it was written next to, and its removed lines go back in its place. Null when a block does
// not fit.
function undoBlocks(lines, hunks) {
  let result = lines;
  for (let k = hunks.length - 1; k >= 0; k--) {
    const hunk = hunks[k];
    if (!isBlock(hunk) || !fits(result, hunk) || !neighboursFit(result, hunk)) return null;
    const { at, removed, added } = hunk;
    result = [...result.slice(0, at), ...removed, ...result.slice(at + added.length)];
  }
  return result;
}

// The range [s, e) of a text after one later change, given the blocks of that change in the text before it. A block that
// comes after the range leaves it where it is; a block before it moves it by the lines the block added less the lines it
// removed. An insertion inside the range whose lines repeat the first lines of the block gives the same text as an insertion
// before the block, so the range moves past it. Any other block that cuts through the range gives null. `block` holds the
// lines of the range.
function moveRange({ s, e }, hunks, block) {
  let shift = 0;
  let delta = 0;
  for (const { at, removed, added } of hunks) {
    const hs = at - delta;
    const he = hs + removed.length;
    const change = added.length - removed.length;
    delta += change;
    if (e <= hs) continue;
    const repeatsStart = removed.length === 0 && hs - s === added.length && sameLines(block, 0, added);
    if (he <= s || repeatsStart) {
      shift += change;
      continue;
    }
    return null;
  }
  return { s: s + shift, e: e + shift };
}

// Takes one change back on `current`, a text that later changes have followed. `hunks` are the blocks of the change and
// `later` holds the blocks of each later change of the text, oldest first. The later changes are taken back first, newest
// first: the result must be the text right after the change, with the change's blocks where they were written. Otherwise
// the history does not match the text ('chain'). Each block of the change is then moved forward through the later changes,
// and the moved blocks are taken back in `current`. A block that a later change cuts through is a conflict ('later'),
// except a removed block with no added lines under appendAtEnd: all its lines go to the end of the text, in order, even
// when the same lines are there already. A block that does not fit its text is a 'chain' conflict. When the text already
// lacks the change, it stays as it is. When the later changes leave the text as it was right after the change, the change
// is taken back by its blocks alone.
// Returns { ok: true, text } or { ok: false, reason }.
export function undoChange(current, hunks, later = [], { appendAtEnd = false } = {}) {
  let after = current.split('\n');
  for (let k = later.length - 1; k >= 0; k--) {
    after = undoBlocks(after, later[k]);
    if (after === null) return { ok: false, reason: 'chain' };
  }
  const before = undoBlocks(after, hunks);
  if (before === null) return { ok: false, reason: 'chain' };
  if (after.join('\n') === current) return { ok: true, text: before.join('\n') };
  if (before.join('\n') === current) return { ok: true, text: current };
  const moved = [];
  const appended = [];
  for (const hunk of hunks) {
    let range = { s: hunk.at, e: hunk.at + hunk.added.length };
    for (const step of later) {
      range = moveRange(range, step, hunk.added);
      if (range === null) break;
    }
    if (range !== null) moved.push({ ...range, removed: hunk.removed, added: hunk.added, prev: hunk.prev, next: hunk.next });
    else if (hunk.added.length === 0 && appendAtEnd) appended.push(...hunk.removed);
    else return { ok: false, reason: 'later' };
  }
  let result = current.split('\n');
  // Last block first: the blocks keep their order, so the place of each block before it stays where it is.
  for (let k = moved.length - 1; k >= 0; k--) {
    const { s, e, removed, added, prev, next } = moved[k];
    if (!fits(result, { at: s, added, prev, next })) return { ok: false, reason: 'chain' };
    result = [...result.slice(0, s), ...removed, ...result.slice(e)];
  }
  if (appended.length > 0) {
    const end = endIndex(result);
    result = [...result.slice(0, end), ...appended, ...result.slice(end)];
  }
  return { ok: true, text: result.join('\n') };
}
