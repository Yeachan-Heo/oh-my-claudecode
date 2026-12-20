// Debate mode of the council runner: prompt text and labels for seats that answer each other over several rounds.
// The round structure follows claude-octopus skills/skill-debate (MIT); the wording below is written for this repository.

export const STYLES = {
  quick: 'Be brief and direct. Name the single strongest reason.',
  thorough: 'Cover the trade-offs and the evidence on each side.',
  adversarial: 'Attack the weakest assumptions in the other answers.',
  collaborative: 'Build on the strongest points of the other answers and say where you agree.',
};

export const CRITIQUES = ['cross', 'blinded'];

export const DEBATE_VERDICT_LINE = 'End with one line: VERDICT: APPROVE, VERDICT: REJECT, VERDICT: ABSTAIN or VERDICT: REVISE.';

// Seats are shown by position. A blinded debate hides the provider behind the label; a cross debate shows it.
export function seatLabel(index, provider, critique) {
  return critique === 'blinded' ? `Doradca ${index + 1}` : `Doradca ${index + 1} (${provider})`;
}

export function roundTag(round) {
  return `r${String(round).padStart(3, '0')}`;
}

// The prompt that asks a seat with a low quality score to elaborate on its previous answer.
export function elaboratePrompt(prompt, answer) {
  return [
    prompt,
    '',
    'Your answer to this prompt was too short or unsupported:',
    answer,
    '',
    'Elaborate: write at least 50 words, cite a source in [brackets] or with a link, and refer to another seat by its label.',
  ].join('\n');
}

// The prompt of one seat in one round. Round 1 is an independent argument; later rounds answer the other seats.
export function debatePrompt({ label, round, rounds, task, evidence, style, words, others, ownEarlier }) {
  const lines = [
    `You are ${label} on a debate panel. Work read-only and do not modify files.`,
    `Round ${round} of ${rounds}.`,
    '',
    'Task:',
    task,
  ];
  if (evidence) lines.push('', evidence);
  lines.push('', `Style: ${STYLES[style]}`, `Length: about ${words} words.`);
  if (round === 1) {
    lines.push('', 'Give your independent argument.');
  } else {
    lines.push('', 'Your earlier answer:', ownEarlier ?? '(none)', '', 'Other seats in the previous round:', others, '', 'Reply to them.');
  }
  lines.push('', DEBATE_VERDICT_LINE);
  return lines.join('\n');
}
