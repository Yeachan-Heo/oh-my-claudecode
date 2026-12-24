export interface RtkRun {
  status: number;
  stdout: string;
}

export type RtkRunner = (args: string[], env: NodeJS.ProcessEnv) => RtkRun | null;

export interface RtkClassification {
  code: number | null;
  rewritten: string | null;
}

export function classifyWithRtk(command: string, options?: { run?: RtkRunner; env?: NodeJS.ProcessEnv }): RtkClassification;
export function rewriteBashCommand(
  command: string,
  options?: { stateDir?: string; env?: NodeJS.ProcessEnv; run?: RtkRunner },
): string | null;
