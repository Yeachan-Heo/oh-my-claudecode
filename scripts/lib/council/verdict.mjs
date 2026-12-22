// The verdict word of a debate or panel answer, read by the tally script and by the panel ratification.
// It is the last line that starts with VERDICT:, after an optional heading, list, quote or emphasis mark. Emphasis
// around the word and the colon is ignored too, so **VERDICT**: REJECT, ## VERDICT: REJECT and - VERDICT: REJECT all count.
// Returns '' when no such line exists. The prompts ask for the verdict at the end, so the last line decides.
const VERDICT_LINE = /^([ \t*_`>#-]*)VERDICT[ \t*_`]*:[ \t*_`]*([A-Za-z]+)(.*)$/gim;

// True for a line in any form verdictWordOf reads, a list remark included, so a veto reason never quotes one.
export function isVerdictLine(line) {
  return /^[ \t*_`>#-]*VERDICT[ \t*_`]*:[ \t*_`]*[A-Za-z]+/i.test(line);
}

export function verdictWordOf(text) {
  let word = '';
  for (const [, prefix, found, rest] of text.matchAll(VERDICT_LINE)) {
    // A list item with words after its verdict word is a remark. It is skipped once an earlier line gave a verdict, so
    // "VERDICT: REJECT" followed by "- VERDICT: APPROVE once X is fixed." stays REJECT. A REJECT list item is never a
    // remark: "VERDICT: APPROVE" followed by "- VERDICT: REJECT because X" gives the veto. With no earlier verdict, the list
    // item is the verdict like any other line, so "- VERDICT: REJECT because ..." alone still gives the veto.
    const remark = prefix.includes('-') && rest.replace(/[ \t*_`.]/g, '') !== '';
    if (remark && word !== '' && found.toUpperCase() !== 'REJECT') continue;
    word = found.toUpperCase();
  }
  return word;
}
