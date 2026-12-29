/**
 * `omc delegate init`: writes `.omc/delegate.jsonc` and returns the permission rules to paste into the settings. The file is
 * created exclusively, so an existing delegate file is never overwritten. OMC does not edit the user's settings.
 */
import { type PermissionRules } from './compile.js';
export interface DelegateInitOptions {
    cwd: string;
    level: number;
    read?: string[];
    draft?: string[];
    send?: string[];
    admin?: string[];
    hardBlock?: string[];
}
export interface DelegateInitResult {
    path: string;
    permissions: PermissionRules;
}
export declare function initDelegateFile(options: DelegateInitOptions): DelegateInitResult;
