export type SkillStateList = 'disabled' | 'enabled' | 'defaultDisabled';
export type SkillStateAction = 'disable' | 'enable' | 'default-off';
export type SkillStateBy = 'protected' | SkillStateList | null;
export type SkillStateScope = 'user' | 'project';

export interface SkillStateLists {
  disabled: Set<string>;
  enabled: Set<string>;
  defaultDisabled: Set<string>;
}

export interface SkillState {
  state: 'on' | 'off';
  by: SkillStateBy;
}

export interface SkillStateOptions {
  /** Claude config directory; defaults to the active one. */
  configDir?: string;
  /** Working directory of the project file; defaults to the process working directory. */
  cwd?: string;
}

/** A skill config file that cannot be read or holds an invalid list. */
export class SkillStateConfigError extends Error {}

export const SKILL_STATE_PROTECTED: readonly string[];
export const SKILL_STATE_LISTS: readonly SkillStateList[];
export const SKILL_STATE_ACTIONS: readonly SkillStateAction[];

export function skillStatesEnabled(env?: Record<string, string | undefined>): boolean;
export function bundledSkillName(raw: unknown): string | null;
export function skillStateConfigPath(scope: SkillStateScope, options?: SkillStateOptions): string;
export function readSkillStateLists(path: string): Record<SkillStateList, string[]>;
export function resolveSkillStates(options?: SkillStateOptions): SkillStateLists;
export function resolveSkillStatesFailOpen(options?: SkillStateOptions): SkillStateLists;
export function skillStateOf(name: string, lists: SkillStateLists): SkillState;
export function skillStateDenialReason(name: string, by: Exclude<SkillStateBy, 'protected' | null>): string;
export function changeSkillStates(path: string, action: SkillStateAction, names: readonly string[]): void;
