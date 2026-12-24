// Grounding of council answers. A code quote in an answer must appear in the evidence the seats were given.
// A quote that appears nowhere makes the answer invalid. A quote found only in documentation does not ground an
// approval. The rules follow claude-octopus docs/COUNCIL.md (MIT); the matching below is this repository's own.

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DOCUMENT_PATTERN = /\.(md|mdx|markdown|txt|rst)$/i;
const APPROVE_PATTERN = /VERDICT:\s*APPROVE\b/i;
// A quote counts as code when it has call, block, assignment or statement shape.
const CODE_SHAPE = /[(){}=;]/;

export function sourceFromFile(name, text) {
  return { name, text, doc: DOCUMENT_PATTERN.test(name) };
}

function normalize(text) {
  return text.replace(/\s+/g, ' ');
}

// Every inline span is paired from left to right, so a span of any length cannot shift the pairs of the spans after it.
// Only spans of 4 to 200 characters are checked; the prose between spans is never a quote.
function codeQuotes(text) {
  const quotes = [];
  for (const match of text.matchAll(/`([^`\n]*)`/g)) {
    if (match[1].length < 4 || match[1].length > 200) continue;
    const quote = normalize(match[1]).trim();
    if (CODE_SHAPE.test(quote)) quotes.push(quote);
  }
  return quotes;
}

// Statuses: valid-grounded (a code quote is verified), valid-unverified (no checkable quote), invalid-ungrounded
// (a fabricated quote, or an answer over 1 MiB), blind (an APPROVE without verified source when required).
export function verifyGrounding(text, evidence, options = {}) {
  const { quoteVerify = true, requireGroundedApprove = false } = options;
  const answer = String(text);
  const quotes = { verified: 0, failed: 0 };
  if (Buffer.byteLength(answer, 'utf8') > MAX_RESPONSE_BYTES) {
    return { status: 'invalid-ungrounded', reason: 'response_oversized', quotes };
  }
  if (!quoteVerify) return { status: 'valid-unverified', quotes };

  const sources = evidence.sources ?? [];
  for (const quote of codeQuotes(answer)) {
    if (sources.some((source) => !source.doc && normalize(source.text).includes(quote))) {
      quotes.verified += 1;
      continue;
    }
    if (!sources.some((source) => source.doc && normalize(source.text).includes(quote))) {
      quotes.failed += 1;
    }
  }
  if (quotes.failed > 0) return { status: 'invalid-ungrounded', reason: 'fabricated_quote', quotes };
  if (requireGroundedApprove && APPROVE_PATTERN.test(answer) && quotes.verified === 0) {
    return { status: 'blind', reason: 'ungrounded_approve', quotes };
  }
  return { status: quotes.verified > 0 ? 'valid-grounded' : 'valid-unverified', quotes };
}
