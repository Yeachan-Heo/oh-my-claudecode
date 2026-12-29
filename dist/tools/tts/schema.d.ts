/**
 * Input of tts. The shape is flat (ZodRawShape) so the shared converter (tools/zod-json-schema.ts) can describe it.
 * The text limit is also checked by the handler.
 */
import { z } from 'zod';
export declare const TTS_TEXT_MAX_CHARS = 15000;
export declare const ttsShape: {
    text: z.ZodString;
    output_path: z.ZodString;
    voice_id: z.ZodOptional<z.ZodString>;
    language: z.ZodOptional<z.ZodString>;
    sample_rate: z.ZodOptional<z.ZodNumber>;
    bit_rate: z.ZodOptional<z.ZodNumber>;
    persona: z.ZodOptional<z.ZodString>;
    with_timestamps: z.ZodOptional<z.ZodBoolean>;
};
export declare const ttsInput: z.ZodObject<{
    text: z.ZodString;
    output_path: z.ZodString;
    voice_id: z.ZodOptional<z.ZodString>;
    language: z.ZodOptional<z.ZodString>;
    sample_rate: z.ZodOptional<z.ZodNumber>;
    bit_rate: z.ZodOptional<z.ZodNumber>;
    persona: z.ZodOptional<z.ZodString>;
    with_timestamps: z.ZodOptional<z.ZodBoolean>;
}, "strip", z.ZodTypeAny, {
    text: string;
    output_path: string;
    language?: string | undefined;
    persona?: string | undefined;
    voice_id?: string | undefined;
    bit_rate?: number | undefined;
    sample_rate?: number | undefined;
    with_timestamps?: boolean | undefined;
}, {
    text: string;
    output_path: string;
    language?: string | undefined;
    persona?: string | undefined;
    voice_id?: string | undefined;
    bit_rate?: number | undefined;
    sample_rate?: number | undefined;
    with_timestamps?: boolean | undefined;
}>;
