// Type declarations for advisor-input.cjs (editor and TypeScript support only; scripts/ is not compiled by tsc).
export interface AdvisorCaps {
  input: number;
  fileBytes: number;
  filesTotalBytes: number;
  fileCount: number;
  diffFile: number;
  materialHead: number;
  materialTail: number;
}

export interface AdvisorInputMeta {
  input_hash: string;
  size: number;
  files: string[];
  shown: Record<string, number[][]>;
  head: string | null;
  decision_chars: number;
  token: string | null;
  omitted: string[];
  hardTrimmed: boolean;
}

export type BuildInputResult =
  | { prompt: string; meta: AdvisorInputMeta; refused?: undefined }
  | { refused: true; status: string; message: string; prompt?: undefined; meta?: undefined };

export declare function caps(env: Record<string, string | undefined>): AdvisorCaps;
export declare function buildInput(args: {
  env: Record<string, string | undefined>;
  question: string;
  planSection?: string;
  context?: string;
  token?: string | null;
}): BuildInputResult;
export declare function secretsInText(text: string): string[];
export declare function collectTaskDiff(base: string, diffBase?: string): { ok: boolean; text: string };
export declare function compareDiffHash(args: {
  base: string;
  diffBase?: string;
  startHash: string;
  startHead?: string | null;
  nowHead?: string | null;
}): boolean | null;
export declare function verifyPath(
  raw: string,
  base: string,
  options?: {
    realpathFn?: (path: string) => string;
    env?: Record<string, string | undefined>;
    // The platform whose path syntax and file-name rules apply (node:process.platform by default); injectable so a
    // win32 path can be tested on any host.
    platform?: 'aix' | 'android' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'cygwin' | 'netbsd';
  },
): { real: string } | { refusal: string };
// The refusal of a path an answer may write (the path may not exist yet), or null when it may be written.
export declare function writeRefusal(raw: string, rel: string, env?: Record<string, string | undefined>): string | null;

// Verification of a write target (generate): the target need not exist; its directory must resolve under the real base.
export declare function verifyTarget(
  raw: string,
  base: string,
  options?: {
    realpathFn?: (path: string) => string;
    env?: Record<string, string | undefined>;
    platform?: 'aix' | 'android' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'cygwin' | 'netbsd';
  },
): { real: string } | { refusal: string };
