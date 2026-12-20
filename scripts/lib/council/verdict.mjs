// The verdict word of a debate or panel answer, read by the tally script and by the panel ratification.
// It is the last line that starts with VERDICT:; markdown emphasis and quotes around the line and the word are ignored.
// Returns '' when no such line exists. The prompts ask for the verdict at the end, so the last line decides.
const VERDICT_LINE = /^[ \t*_`>]*VERDICT:[ \t*_`]*([A-Za-z]+)/gim;

export function verdictWordOf(text) {
  let word = '';
  for (const match of text.matchAll(VERDICT_LINE)) word = match[1].toUpperCase();
  return word;
}
