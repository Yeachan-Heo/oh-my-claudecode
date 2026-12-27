export function detectCriticModeFlag(prompt: string): string | null;
export function stripCriticModeFlag(prompt: string): string;
export function detectNoPrdFlag(prompt: string): boolean;
export function stripNoPrdFlag(prompt: string): string;
export function getSessionStateDir(omcRoot: string, sessionId: string | null | undefined): string | null;
export function createPrdScaffold(directory: string, sessionId: string): boolean;
export function initializeRalphStateForSkill(
  directory: string,
  omcRoot: string,
  sessionId: string | null | undefined,
  prompt?: string,
): Promise<boolean>;
