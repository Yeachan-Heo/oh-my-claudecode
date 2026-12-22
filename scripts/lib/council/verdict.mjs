// The verdict word of a debate or panel answer, read by the tally script and by the panel ratification.
// It is the last line that starts with VERDICT:, after an optional heading, list, quote or emphasis mark. Emphasis
// around the word and the colon is ignored too, so **VERDICT**: REJECT, ## VERDICT: REJECT and - VERDICT: REJECT all count.
// Returns '' when no such line exists. The prompts ask for the verdict at the end, so the last line decides.
const VERDICT_LINE = /^[ \t*_`>#-]*VERDICT[ \t*_`]*:[ \t*_`]*([A-Za-z]+)/gim;

export function verdictWordOf(text) {
  let word = '';
  for (const match of text.matchAll(VERDICT_LINE)) word = match[1].toUpperCase();
  return word;
}
