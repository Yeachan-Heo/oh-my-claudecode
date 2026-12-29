/**
 * A plugin installed from git has no contained-fs addon on macOS: native/*.node is git-ignored and the marketplace copy
 * carries none. Setup runs the package's postinstall script with --repair, which builds the addon even in a checkout that
 * has .git. The addon is checked again after the run. A failure is reported and never thrown, so setup goes on.
 */
export declare function ensureContainedFsAddon(packageRoot: string, log: (message: string) => void, platform?: NodeJS.Platform, arch?: string): void;
