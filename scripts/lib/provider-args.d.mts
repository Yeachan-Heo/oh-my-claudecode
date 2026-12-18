/**
 * Types for scripts/lib/provider-args.mjs.
 */

export const PROVIDER_BINARIES: Readonly<Record<string, string>>;

export interface ProviderArgsOptions {
  pipePromptViaStdin?: boolean;
  promptFile?: string;
  readOnly?: boolean;
}

export function buildProviderArgs(provider: string, prompt: string, options?: ProviderArgsOptions): string[];

/** The environment a provider CLI runs with: the caller's environment without the Claude session markers. */
export function buildProviderEnv(provider: string, env?: NodeJS.ProcessEnv): Record<string, string | undefined>;
