/**
 * Types for scripts/lib/provider-args.mjs.
 */

export const PROVIDER_BINARIES: Readonly<Record<string, string>>;

export interface ProviderArgsOptions {
  pipePromptViaStdin?: boolean;
  promptFile?: string;
  readOnly?: boolean;
  model?: string;
  overrideWithEnvs?: boolean;
  restrictArgs?: readonly string[];
}

export function buildProviderArgs(provider: string, prompt: string, options?: ProviderArgsOptions): string[];

export function shouldPipePromptViaStdin(provider: string, prompt: unknown): boolean;

/** The environment a provider CLI runs with: the caller's environment without the Claude session markers. */
export function buildProviderEnv(provider: string, env?: Record<string, string | undefined>): Record<string, string | undefined>;
export function resolveCopilotModel(env?: Readonly<Record<string, string | undefined>>): string | undefined;

export function openhandsSettingsPath(env: Readonly<Record<string, string | undefined>>, home: string): string;

export function extractOpenhandsAnswer(stdout: string | undefined): string | undefined;
