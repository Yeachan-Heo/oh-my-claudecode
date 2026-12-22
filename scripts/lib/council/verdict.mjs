// The verdict word of a debate or panel answer, read by the tally script and by the panel ratification.
// It is the last line that starts with VERDICT:, after an optional heading, list, quote or emphasis mark. Emphasis
// around the word and the colon is ignored too, so **VERDICT**: REJECT, ## VERDICT: REJECT and - VERDICT: REJECT all count.
// Returns '' when no such line exists. The prompts ask for the verdict at the end, so the last line decides.
// A list item counts only when the verdict word ends its line: "- VERDICT: APPROVE once X is fixed." is a remark.
const VERDICT_LINE = /^([ \t*_`>#-]*)VERDICT[ \t*_`]*:[ \t*_`]*([A-Za-z]+)(.*)$/gim;

// True for a line in any form verdictWordOf reads, a list remark included, so a veto reason never quotes one.
export function isVerdictLine(line) {
  return /^[ \t*_`>#-]*VERDICT[ \t*_`]*:[ \t*_`]*[A-Za-z]+/i.test(line);
}

export function verdictWordOf(text) {
  let word = '';
  for (const [, prefix, found, rest] of text.matchAll(VERDICT_LINE)) {
    if (prefix.includes('-') && rest.replace(/[ \t*_`.]/g, '') !== '') continue;
    word = found.toUpperCase();
  }
  return word;
}
