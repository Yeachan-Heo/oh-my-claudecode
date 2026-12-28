export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface DownscaledRead {
  /** The Read input with file_path pointing at the copy. */
  toolInput: Record<string, unknown>;
  /** The resolved path of the original file. */
  original: string;
  /** The size of the original image. */
  from: { width: number; height: number };
  /** The size of the copy. */
  to: { width: number; height: number };
}

export function crc32(bytes: Uint8Array): number;
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null;
export function decodePng(bytes: Uint8Array): RgbaImage | null;
export function encodePng(image: RgbaImage): Buffer;
export function resizeRgba(image: RgbaImage, maxSide: number): RgbaImage;
export function imageMaxPx(raw: string | undefined): number;
export function downscaledCopyPath(stateDir: string, bytes: Uint8Array, maxPx: number): string;
export function isDownscaleSource(path: string): boolean;
export function rememberDownscaledSource(stateDir: string, copyPath: string, source: string, sessionId: string, toolUseId?: string): void;
export function downscaledSourceOf(stateDir: string, copyPath: string, sessionId: string, toolUseId?: string): string | null;
export function isDownscaleCandidate(options: {
  toolName: string;
  toolInput: unknown;
  cwd?: string;
  env?: Record<string, string | undefined>;
}): boolean;
export function downscaledReadInput(options: {
  toolName: string;
  toolInput: unknown;
  cwd?: string;
  stateDir: string | undefined;
  env?: Record<string, string | undefined>;
}): DownscaledRead | null;
