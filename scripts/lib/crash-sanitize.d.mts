export declare const CRASH_RULES: readonly ['email', 'ipv4', 'host', 'home', 'absolute-path'];

export type CrashRule = (typeof CRASH_RULES)[number];

export type SanitizeResult = { refused: false; text: string } | { refused: true; reason: string };

export interface SanitizeOptions {
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  rules?: readonly CrashRule[];
}

export declare function sanitizeCrashText(input: string, options?: SanitizeOptions): SanitizeResult;
