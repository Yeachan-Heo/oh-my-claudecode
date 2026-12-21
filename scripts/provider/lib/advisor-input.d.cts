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