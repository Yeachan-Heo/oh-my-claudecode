export interface AssetsTarget {
    repo: string;
    branch: string;
}
/** `OMC_VERIFY_ASSETS_REPO` and `OMC_VERIFY_ASSETS_BRANCH` win over the user config. Without both there is no target. */
export declare function resolveAssetsTarget(env?: NodeJS.ProcessEnv): AssetsTarget | undefined;
/** Markdown for the round's PNG evidence: linked images with a target, file names without one. */
export declare function renderEvidence(options: {
    roundDir: string;
    pr: number;
    target: AssetsTarget | undefined;
}): string;
