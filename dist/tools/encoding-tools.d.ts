/**
 * Encoding-preserving text tools (OMC_ENABLE_TOOLS=encoding). text_read shows a text file in its own encoding, with a
 * header line and numbered lines. text_edit replaces text in such a file and writes the same encoding back. Edit
 * refuses a file that is not UTF-8; text_edit is the fallback for it.
 */
import { z } from 'zod';
export declare const textReadTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        path: z.ZodString;
        offset: z.ZodOptional<z.ZodNumber>;
        limit: z.ZodOptional<z.ZodNumber>;
        encoding: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    } | {
        content: {
            type: "text";
            text: string;
        }[];
    }>;
};
export declare const textEditTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        path: z.ZodString;
        old_string: z.ZodString;
        new_string: z.ZodString;
        replace_all: z.ZodOptional<z.ZodBoolean>;
        encoding: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    } | {
        content: {
            type: "text";
            text: string;
        }[];
    }>;
};
export declare const encodingTools: ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        path: z.ZodString;
        offset: z.ZodOptional<z.ZodNumber>;
        limit: z.ZodOptional<z.ZodNumber>;
        encoding: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    } | {
        content: {
            type: "text";
            text: string;
        }[];
    }>;
} | {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        path: z.ZodString;
        old_string: z.ZodString;
        new_string: z.ZodString;
        replace_all: z.ZodOptional<z.ZodBoolean>;
        encoding: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    } | {
        content: {
            type: "text";
            text: string;
        }[];
    }>;
})[];
