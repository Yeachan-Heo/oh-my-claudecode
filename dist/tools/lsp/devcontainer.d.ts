export declare const DEVCONTAINER_DOCKER_TIMEOUT_MS = 5000;
export declare const DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY = 4;
export interface DevContainerContext {
    containerId: string;
    hostWorkspaceRoot: string;
    containerWorkspaceRoot: string;
    configFilePath?: string;
}
export declare function resolveDevContainerContext(workspaceRoot: string): Promise<DevContainerContext | null>;
export declare function isOutsideWorkspace(relativePath: string): boolean;
export declare function hostPathToContainerPath(filePath: string, context: DevContainerContext | null | undefined): string;
export declare function containerPathToHostPath(filePath: string, context: DevContainerContext | null | undefined): string;
export declare function hostUriToContainerUri(uri: string, context: DevContainerContext | null | undefined): string;
export declare function containerUriToHostUri(uri: string, context: DevContainerContext | null | undefined): string;
