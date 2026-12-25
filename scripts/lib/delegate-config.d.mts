export type DelegateToolClass = 'read' | 'draft' | 'send' | 'admin';

export type DelegateClassification = 'hardBlock' | DelegateToolClass;

export interface DelegateFileConfig {
  level: 1 | 2 | 3;
  tools: Record<DelegateToolClass, string[]>;
  hardBlocks: string[];
  audit?: boolean;
}

export interface DelegateConfigRead {
  exists: boolean;
  config: DelegateFileConfig | null;
  findings: string[];
}

export const DELEGATE_CONFIG_RELATIVE_PATH: string;
export const DELEGATE_TOOL_CLASSES: readonly DelegateToolClass[];

export function parseDelegateConfig(text: string): { config: DelegateFileConfig | null; findings: string[] };
export function patternMatches(pattern: string, name: string): boolean;
export function classifyDelegateTool(config: DelegateFileConfig, toolName: string): DelegateClassification | null;
export function findDelegateConfigPath(cwd: string): string | null;
export function readDelegateConfig(cwd: string): DelegateConfigRead;
