/**
 * Types for scripts/lib/provider-args.mjs.
 */

export const PROVIDER_BINARIES: Readonly<Record<string, string>>;

export interface ProviderArgsOptions {
  pipePromptViaStdin?: boolean;
  promptFile?: string;
  readOnly?: boolean;
  restrictArgs?: readonly string[];
}

export function buildProviderArgs(provider: string, prompt: string, options?: ProviderArgsOptions): string[];
