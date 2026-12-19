export interface ProbeExample {
  text: string;
  labels: string[];
  expected: string;
}

export interface ProbeRow {
  expected: string;
  predicted: string;
  topProbability: number;
  hit: boolean;
}

export interface ProbeResult {
  total: number;
  hits: number;
  accuracy: number;
  meanTop: number;
  minTop: number;
  maxTop: number;
  rows: ProbeRow[];
}

export function parseExamples(text: string): ProbeExample[];

export function runProbe(options: {
  classify: (
    input: { instructions: string; state: string },
    labels: string[],
    modelId: string,
  ) => Promise<{ probabilities: number[]; truncated: boolean }>;
  examples: ProbeExample[];
  modelId: string;
}): Promise<ProbeResult>;

export function formatProbe(result: ProbeResult): string;
