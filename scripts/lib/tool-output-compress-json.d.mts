export interface JsonFloor {
  bytes: number;
  ratio: number;
}

export function parseJsonDocument(text: string): { value: unknown } | null;

export function minifyJson(text: string): string;

export function unpackJsonTable(value: unknown): unknown;

export function compressJson(input: {
  text: string;
  value: unknown;
  floor: JsonFloor;
  storeText?: ((text: string) => string) | null;
}): { text: string; savedBytes: number } | null;
