// Type declarations for advisor-input.cjs (editor and TypeScript support only; scripts/ is not compiled by tsc).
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
