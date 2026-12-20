// Quality gate for debate answers. Four checks give 25 points each: a length of 50 to 1000 words, a citation or link,
// a code block, and a reference to another seat. Below 50 the seat gets one elaboration request; 50 to 74 is accepted
// and flagged in the synthesis. The checks follow claude-octopus skills/skill-debate Step 5.4 (MIT); the patterns below
// are this repository's own.

export const PASS_SCORE = 50;
export const FLAG_SCORE = 75;

const CITATION = /\[[^\]\n]+\]|https?:\/\/\S+/;
const CODE_BLOCK = /```/;

// peers: the labels or provider names of the other seats. A reference to any of them scores the peer check.
export function qualityScore(text, { peers = [] } = {}) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const lower = text.toLowerCase();
  let score = 0;
  if (words >= 50 && words <= 1000) score += 25;
  if (CITATION.test(text)) score += 25;
  if (CODE_BLOCK.test(text)) score += 25;
  if (peers.some((peer) => lower.includes(peer.toLowerCase()))) score += 25;
  return score;
}
