#!/usr/bin/env node
/**
 * Team MCP Server - tmux CLI worker runtime tools
 */
type TeamToolResponse = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare function handleStatus(args: unknown): Promise<{
    content: Array<{
        type: 'text';
        text: string;
    }>;
}>;
export declare function handleWait(args: unknown): Promise<{
    content: Array<{
        type: 'text';
        text: string;
    }>;
}>;
export declare function handleCleanup(args: unknown): Promise<TeamToolResponse>;
export {};
