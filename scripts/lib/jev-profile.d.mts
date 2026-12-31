export interface JevSelection {
  endpoint: string;
  model: string;
  key?: string;
  profile?: string;
  reason?: string;
}

export type JevEnvironment = Record<string, string | undefined>;

export declare const JEV_DEFAULT_ENDPOINT: string;
export declare const JEV_DEFAULT_MODEL: string;
export declare function resolveJevProfile(env: JevEnvironment, registryText: string | null | undefined, breakerOpen: boolean, externalDisabled: boolean): JevSelection;
export declare function jevEnvWithProfile(env: JevEnvironment, chosen: JevSelection): JevEnvironment;
export declare function jevRegistryText(env: JevEnvironment): string | null | undefined;
export declare function selectJevProfile(env: JevEnvironment, registryText: string | null | undefined, externalDisabled: boolean): JevSelection;
export declare function jevProfileSelection(env: JevEnvironment, externalDisabled: boolean): JevSelection;
