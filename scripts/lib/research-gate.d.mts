/** Stop decision of the research gate: a block keeps the session open, a release lets it end with a systemMessage. */
export type ResearchGateDecision =
  | { decision: 'block'; reason: string }
  | { decision: 'release'; systemMessage: string };

/**
 * The research gate decision for a Stop. Returns null when the Stop goes on without a research message (the switch is
 * off, no marker of this session, the run is incomplete or its claims have verdicts, or a read failed).
 */
export function checkResearchGate(
  directory: string,
  sessionId: string | undefined,
  env?: Record<string, string | undefined>,
): Promise<ResearchGateDecision | null>;
