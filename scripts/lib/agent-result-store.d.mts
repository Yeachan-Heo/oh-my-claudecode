export const AGENT_ID_PATTERN: RegExp;
/** The longest text kept; a longer report is cut to this and marked truncated. */
export const RESULT_TEXT_MAX: number;
/** Characters masked per pass; a pass cuts after the last newline of its window when there is one. */
export const MASK_CHUNK_CHARS: number;
/** Time for all the masking passes of one result (ms); the passes not started by then are not kept. */
export const MASK_BUDGET_MS: number;

export interface AgentReport {
  text: string;
  source: 'handback' | 'last_assistant_message';
}

export interface StoreAgentResultOptions {
  resolveReport: (
    omcRoot: string,
    sessionId: string | undefined,
    agentId: string | undefined,
    input: Record<string, unknown>,
  ) => AgentReport;
  mask?: (text: string) => string;
  maskBudgetMs?: number;
  now?: number;
  env?: Record<string, string | undefined>;
  /** The value the agent yielded through agent_yield (OMC_AGENT_YIELD=1), saved as `structured`; absent when it yielded none. */
  structured?: unknown;
}

export function agentResultPath(
  omcRoot: string,
  sessionId: string | undefined,
  agentId: string | undefined,
): string | undefined;

export function hookSessionId(
  data: { session_id?: unknown } | null | undefined,
  env?: Record<string, string | undefined>,
): string | undefined;

export function agentResultFile(
  omcRoot: string,
  data: { session_id?: unknown; agent_id?: unknown } | null | undefined,
  env?: Record<string, string | undefined>,
): string | undefined;

export function storeAgentResult(
  omcRoot: string,
  data: Record<string, unknown>,
  result: { decision?: unknown } | null | undefined,
  options: StoreAgentResultOptions,
): string | undefined;
