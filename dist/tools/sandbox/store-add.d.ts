/**
 * store_add: indexes a file, the text files of a directory (at most 200) or a URL into the output index as `doc:<label>`
 * sources, so that output_search and the sandbox replies find them. A path must lie inside the project. A URL goes through
 * resolvePinnedAddress: each hop resolves its host name, checks every address it resolves to, and connects to the checked
 * address, so a redirect to an internal address is refused before it is requested.
 */
import { z } from 'zod';
export declare const LABEL_PATTERN: RegExp;
type Reply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare const createStoreAddTool: (workingDirectory?: string) => {
    name: string;
    description: string;
    schema: {
        path: z.ZodOptional<z.ZodString>;
        url: z.ZodOptional<z.ZodString>;
        label: z.ZodString;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
};
export {};
