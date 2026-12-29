export declare function cmuxExecAsync(args: string[], timeoutMs?: number): Promise<{
    stdout: string;
    stderr: string;
}>;
export declare function cmuxExecPrimaryWithLegacyFallback(primaryArgs: string[], legacyArgs: string[], timeoutMs?: number): Promise<{
    stdout: string;
    stderr: string;
}>;
export declare function cmuxSendSurface(surfaceId: string, text: string, workspaceId?: string): Promise<void>;
export declare function normalizeCmuxKey(key: string): string;
export declare function cmuxSendSurfaceKey(surfaceId: string, key: string, workspaceId?: string): Promise<void>;
export declare function cmuxCaptureSurface(surfaceId: string, workspaceId?: string): Promise<string>;
