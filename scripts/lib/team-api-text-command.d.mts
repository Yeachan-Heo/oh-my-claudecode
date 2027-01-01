export interface RenderTeamApiTextOptions {
  prefix: string;
  operation: string;
  input: Record<string, unknown>;
  field: string;
  text: string;
  /** Adds `--json`, which asks for JSON output. */
  jsonOutput?: boolean;
}

export interface RenderTeamApiJsonStdinOptions {
  prefix: string;
  operation: string;
  json: Record<string, unknown>;
}

export function renderTeamApiText(options: RenderTeamApiTextOptions): string;
export function renderTeamApiJsonStdin(options: RenderTeamApiJsonStdinOptions): string;
export function teamApiCommandHead(command: string): string;
