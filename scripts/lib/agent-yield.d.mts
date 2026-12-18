/** The shape of one agent_yield call: a valid kind, or the reason it is refused. */
export type YieldShape =
  | { ok: true; kind: 'terminal' | 'section' | 'result' | 'item'; failed: boolean; names?: string[]; key?: number }
  | { ok: false; reason: string };

/** Classifies the input of one agent_yield call by its shape alone. */
export function classifyYield(input: unknown): YieldShape;
