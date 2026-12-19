export const MIN_LABELS: number;
export const MAX_LABELS: number;

/** A request the classifier cannot serve (a bad question, labels out of range). The server answers it with HTTP 422. */
export class JevOnnxInputError extends Error {}

export interface QuestionLabels {
  type: string;
  keys: string[] | null;
  labels: string[];
}

export function questionLabels(question: unknown): QuestionLabels;
export function answerFor(question: unknown, probabilities: number[], truncated?: boolean): Record<string, unknown>;
export function instructionsText(instructions: unknown): string;
export interface ClassifiedInput {
  instructions: string;
  state: string;
  truncated: boolean;
}

export function classifiedInput(instructions: unknown, state: unknown, maxChars: number): ClassifiedInput;
