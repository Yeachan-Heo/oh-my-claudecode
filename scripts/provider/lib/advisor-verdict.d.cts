export interface AdvisorCitation {
  file: string | null;
  line: number | null;
  raw: string;
  unparsed?: boolean;
}

export interface ParsedAnswer {
  state: 'ok' | 'none';
  reason: string | null;
  verdict: string | null;
  controlLine: boolean;
  concerns: string[];
  citations: AdvisorCitation[];
  summary: string | null;
  criteria: string | null;
  text: string;
}

export interface CitationValidation {
  total: number;
  valid: AdvisorCitation[];
  invalid: Array<AdvisorCitation & { reason: string }>;
  message: string;
}

export declare function controlToken(): string;
export declare function parse(text: string, options: { protocol: string; token: string }): ParsedAnswer;
export declare function validateCitations(
  citations: AdvisorCitation[],
  shown: Record<string, number[][]> | null | undefined,
): CitationValidation;
