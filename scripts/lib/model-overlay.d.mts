export type OverlayRole = "main" | "subagent";

export interface OverlayEntry {
  name: string;
  pattern: string;
  file: string;
  role: OverlayRole;
}

export interface OverlayOptions {
  templateDir?: string;
}

export interface OverlayBlock {
  id: string;
  full: string;
  short: string;
}

export interface PreparedOverlay extends OverlayBlock {
  commit: () => void;
}

export function isModelOverlayEnabled(): boolean;
export function matchOverlay(modelIdOrAlias: string, role: OverlayRole, options?: OverlayOptions): OverlayEntry[];
export function overlayText(name: string, role: OverlayRole, options?: OverlayOptions): { text: string; file: string } | null;
export function buildBlock(name: string, role: OverlayRole, options?: OverlayOptions): OverlayBlock | null;
export function sessionDirFor(omcRoot: string, sessionId: string): string | null;
export function readMarker(sessionDir: string): { name: string } | null;
export function commitOverlay(sessionDir: string, name: string | null): void;
export function prepareOverlay(args: {
  sessionDir: string;
  source?: string;
  model: string;
  role: OverlayRole;
  templateDir?: string;
}): PreparedOverlay | null;
export function resolveSessionOwnerPid(): number;
export function resolveStartModel(data: unknown, stateDir: string, fallbackModel?: string): string;
export function readHostModel(stateDir: string, pid: number): string;
export function writeHostModel(stateDir: string, pid: number, model: string): void;
export function writeSessionModel(sessionDir: string, model: string): void;
export function readSessionModel(sessionDir: string | null): string;
export function recordsSessionModel(): boolean;
export function rememberAgentCallModel(sessionDir: string, agentType: string, model: string, now?: number): void;
export function subagentOverlay(args: {
  sessionDir: string;
  agentType: string;
  now?: number;
  templateDir?: string;
}): OverlayBlock | null;
