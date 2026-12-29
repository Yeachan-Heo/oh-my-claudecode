import type { PhotonSdk } from './imessage.js';
import { type FetchLike } from './imessage-cloud.js';
/**
 * `omc observe setup imessage`: checks that the Photon SDK can be loaded and that a complete credential pair is set,
 * then saves the connection. Secrets come from the environment only, never from the command line, so they do not
 * reach the process list. A project pair is checked with Photon before anything is saved.
 */
export interface ImessageConfig {
    projectId?: string;
    projectSecret?: string;
    address?: string;
    token?: string;
}
/** The connection file: `~/.omc/observer/imessage/config.json`. */
export declare function imessageConfigPath(): string;
export declare function readImessageConfig(file: string): ImessageConfig | null;
export interface SetupInput {
    env: NodeJS.ProcessEnv;
    flags: {
        projectId?: string;
        address?: string;
    };
    configPath: string;
    loadSdk: () => Promise<PhotonSdk>;
    fetch?: FetchLike;
    log: (message: string) => void;
    error: (message: string) => void;
}
export interface SetupResult {
    code: number;
    missing: string[];
}
export declare function runImessageSetup(input: SetupInput): Promise<SetupResult>;
