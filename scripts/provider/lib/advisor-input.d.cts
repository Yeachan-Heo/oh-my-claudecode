// Type declarations for advisor-input.cjs (editor and TypeScript support only; scripts/ is not compiled by tsc).
export declare function verifyPath(
  raw: string,
  base: string,
  options?: {
    realpathFn?: (path: string) => string;
    env?: Record<string, string | undefined>;
    pathApi?: {
      isAbsolute(path: string): boolean;
      join(...parts: string[]): string;
      relative(from: string, to: string): string;
    };
  },
): { real: string } | { refusal: string };
