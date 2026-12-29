export interface LettaSettings {
  /** The base URL without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

export const LETTA_AUTH_MESSAGE: string;

export function lettaSettings(env?: Record<string, string | undefined>): LettaSettings;

export function lettaUrl(settings: LettaSettings, path: string): string;
