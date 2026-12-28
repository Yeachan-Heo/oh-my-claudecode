/**
 * MCP tool `meetings`: adds a spoken line to a meeting transcript, reports its state, stops it, or returns its notes.
 * Registered only when OMC_MEETINGS=1 and the `meetings` group is enabled (OMC_ENABLE_TOOLS). Recording itself runs in
 * `omc meet transcript start <id>`; the tool does not start the loop.
 */
import { z } from 'zod';
export declare const meetingsTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        action: z.ZodEnum<["add", "status", "stop", "notes"]>;
        id: z.ZodString;
        speaker: z.ZodOptional<z.ZodString>;
        text: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    }>;
};
export declare const meetingsTools: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        action: z.ZodEnum<["add", "status", "stop", "notes"]>;
        id: z.ZodString;
        speaker: z.ZodOptional<z.ZodString>;
        text: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    }>;
}[];
