// Types of lib/browser-detect.mjs for the TypeScript feature panel and tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** A browser that was found: the name it is listed under, and its executable file. */
export interface FoundBrowser {
  name: string;
  path: string;
}

/** Find an executable on PATH; returns its full path or null. On win32 the PATHEXT extensions are tried too. */
export function findOnPath(name: string, env?: Env, platform?: string): string | null;

/**
 * The Firefox that the native driver starts: `executablePath` when the profile names one (null when it is not an executable
 * file), otherwise the firefox on PATH or in a usual install folder. Null when none is found.
 */
export function findFirefox(options?: { executablePath?: string; env?: Env; platform?: string; home?: string; fsRoot?: string }): string | null;

/** Whether the Firefox at `file` is a Snap package: under /snap/, a link into it, or a shell script that starts it. */
export function isSnapFirefox(file: string): boolean;

/** The message for a Snap Firefox: what it cannot do, and the two ways out. */
export function snapFirefoxAdvice(file: string): string;

/** The folder of Playwright's own Firefox build (`firefox-<number>`), or null when there is none. */
export function findPlaywrightFirefox(options?: { env?: Env; platform?: string; home?: string }): string | null;

/** The browser a managed profile starts: its executablePath when it names one, otherwise the one detectBrowser finds. Throws when none. */
export function profileExecutable(profile: { executablePath?: string }, env?: Env): FoundBrowser;

/** Find a browser executable: CHROME_PATH, then the known browsers. Throws when none is found. */
export function detectBrowser(options?: { fsRoot?: string; env?: Env; platform?: string; home?: string }): FoundBrowser;
