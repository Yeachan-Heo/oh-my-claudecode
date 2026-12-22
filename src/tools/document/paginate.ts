/**
 * Pages of the units of a document. A page holds the units from `offset` on, as many as `limit` allows and as fit in
 * PAGE_TEXT_BYTES, and it says where the next page starts. Every unit fits a page on its own (see units.ts), so a page
 * always holds at least one unit and no unit is cut: every part of the document has an offset.
 */
import { PAGE_TEXT_BYTES, renderUnits, type Document } from './units.js';

export interface Page {
  /** The Markdown of the units from `from` up to `to`. */
  text: string;
  from: number;
  to: number;
  /** The number of units in the document. */
  count: number;
}

export function pageOf(doc: Document, offset: number, limit: number | undefined): Page {
  const count = doc.units.length;
  if (offset >= count && !(count === 0 && offset === 0)) {
    throw new Error(`offset ${offset} is past the end: the document has ${count} units`);
  }
  const maxEnd = limit === undefined ? count : Math.min(count, offset + limit);
  if (maxEnd === offset) return { text: '', from: offset, to: offset, count };
  const to = largestFit(doc, offset, maxEnd);
  return { text: renderUnits(doc, offset, to), from: offset, to, count };
}

function fits(doc: Document, from: number, to: number): boolean {
  return Buffer.byteLength(renderUnits(doc, from, to)) <= PAGE_TEXT_BYTES;
}

/**
 * The largest end, up to `maxEnd`, of a page from `from` that fits. The page holds at least one unit, which fits a page on
 * its own. A page that fits is grown by doubling steps, so a probe is never much larger than the page; then the end is
 * found by bisection between the last fitting probe and the first one that does not fit.
 */
function largestFit(doc: Document, from: number, maxEnd: number): number {
  let fitting = from + 1;
  let failing = -1;
  let step = 1;
  for (;;) {
    const probe = Math.min(maxEnd, fitting + step);
    if (probe === fitting) break;
    if (fits(doc, from, probe)) {
      fitting = probe;
      step *= 2;
    } else {
      failing = probe;
      break;
    }
  }
  if (failing === -1) return fitting;
  while (failing - fitting > 1) {
    const middle = Math.floor((fitting + failing) / 2);
    if (fits(doc, from, middle)) fitting = middle;
    else failing = middle;
  }
  return fitting;
}
