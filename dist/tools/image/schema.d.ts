/**
 * Input of generate_image. The shape is flat (ZodRawShape) so the shared converter (tools/zod-json-schema.ts) can
 * describe it. Number ranges are stated in the descriptions and checked by the handler (options.ts).
 */
import { z } from 'zod';
export declare const ASPECT_RATIOS: readonly ["1:1", "3:4", "4:3", "9:16", "16:9"];
export declare const IMAGE_SIZES: readonly ["1024x1024", "1536x1024", "1024x1536"];
export declare const OUTPUT_FORMATS: readonly ["png", "jpeg", "webp", "gif"];
export declare const QUALITIES: readonly ["low", "medium", "high", "auto"];
export declare const BACKGROUNDS: readonly ["transparent", "opaque", "auto"];
export declare const COMPLEXITIES: readonly ["low", "medium", "high"];
export declare const imageShape: {
    subject: z.ZodString;
    action: z.ZodOptional<z.ZodString>;
    scene: z.ZodOptional<z.ZodString>;
    composition: z.ZodOptional<z.ZodString>;
    lighting: z.ZodOptional<z.ZodString>;
    style: z.ZodOptional<z.ZodString>;
    text: z.ZodOptional<z.ZodString>;
    input_images: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    changes: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    aspect_ratio: z.ZodOptional<z.ZodEnum<["1:1", "3:4", "4:3", "9:16", "16:9"]>>;
    image_size: z.ZodOptional<z.ZodEnum<["1024x1024", "1536x1024", "1024x1536"]>>;
    output_format: z.ZodOptional<z.ZodEnum<["png", "jpeg", "webp", "gif"]>>;
    quality: z.ZodOptional<z.ZodEnum<["low", "medium", "high", "auto"]>>;
    background: z.ZodOptional<z.ZodEnum<["transparent", "opaque", "auto"]>>;
    complexity: z.ZodOptional<z.ZodEnum<["low", "medium", "high"]>>;
    count: z.ZodOptional<z.ZodNumber>;
    output_compression: z.ZodOptional<z.ZodNumber>;
    frame_count: z.ZodOptional<z.ZodNumber>;
    frame_duration_ms: z.ZodOptional<z.ZodNumber>;
    gif: z.ZodOptional<z.ZodObject<{
        frame_count: z.ZodDefault<z.ZodNumber>;
        frame_duration_ms: z.ZodDefault<z.ZodNumber>;
    }, "strip", z.ZodTypeAny, {
        frame_count: number;
        frame_duration_ms: number;
    }, {
        frame_count?: number | undefined;
        frame_duration_ms?: number | undefined;
    }>>;
};
export declare const imageInput: z.ZodObject<{
    subject: z.ZodString;
    action: z.ZodOptional<z.ZodString>;
    scene: z.ZodOptional<z.ZodString>;
    composition: z.ZodOptional<z.ZodString>;
    lighting: z.ZodOptional<z.ZodString>;
    style: z.ZodOptional<z.ZodString>;
    text: z.ZodOptional<z.ZodString>;
    input_images: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    changes: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    aspect_ratio: z.ZodOptional<z.ZodEnum<["1:1", "3:4", "4:3", "9:16", "16:9"]>>;
    image_size: z.ZodOptional<z.ZodEnum<["1024x1024", "1536x1024", "1024x1536"]>>;
    output_format: z.ZodOptional<z.ZodEnum<["png", "jpeg", "webp", "gif"]>>;
    quality: z.ZodOptional<z.ZodEnum<["low", "medium", "high", "auto"]>>;
    background: z.ZodOptional<z.ZodEnum<["transparent", "opaque", "auto"]>>;
    complexity: z.ZodOptional<z.ZodEnum<["low", "medium", "high"]>>;
    count: z.ZodOptional<z.ZodNumber>;
    output_compression: z.ZodOptional<z.ZodNumber>;
    frame_count: z.ZodOptional<z.ZodNumber>;
    frame_duration_ms: z.ZodOptional<z.ZodNumber>;
    gif: z.ZodOptional<z.ZodObject<{
        frame_count: z.ZodDefault<z.ZodNumber>;
        frame_duration_ms: z.ZodDefault<z.ZodNumber>;
    }, "strip", z.ZodTypeAny, {
        frame_count: number;
        frame_duration_ms: number;
    }, {
        frame_count?: number | undefined;
        frame_duration_ms?: number | undefined;
    }>>;
}, "strip", z.ZodTypeAny, {
    subject: string;
    text?: string | undefined;
    count?: number | undefined;
    changes?: string[] | undefined;
    action?: string | undefined;
    quality?: "auto" | "low" | "medium" | "high" | undefined;
    style?: string | undefined;
    gif?: {
        frame_count: number;
        frame_duration_ms: number;
    } | undefined;
    frame_count?: number | undefined;
    frame_duration_ms?: number | undefined;
    scene?: string | undefined;
    composition?: string | undefined;
    lighting?: string | undefined;
    input_images?: string[] | undefined;
    aspect_ratio?: "1:1" | "3:4" | "4:3" | "9:16" | "16:9" | undefined;
    image_size?: "1024x1024" | "1536x1024" | "1024x1536" | undefined;
    output_format?: "png" | "jpeg" | "gif" | "webp" | undefined;
    background?: "auto" | "transparent" | "opaque" | undefined;
    complexity?: "low" | "medium" | "high" | undefined;
    output_compression?: number | undefined;
}, {
    subject: string;
    text?: string | undefined;
    count?: number | undefined;
    changes?: string[] | undefined;
    action?: string | undefined;
    quality?: "auto" | "low" | "medium" | "high" | undefined;
    style?: string | undefined;
    gif?: {
        frame_count?: number | undefined;
        frame_duration_ms?: number | undefined;
    } | undefined;
    frame_count?: number | undefined;
    frame_duration_ms?: number | undefined;
    scene?: string | undefined;
    composition?: string | undefined;
    lighting?: string | undefined;
    input_images?: string[] | undefined;
    aspect_ratio?: "1:1" | "3:4" | "4:3" | "9:16" | "16:9" | undefined;
    image_size?: "1024x1024" | "1536x1024" | "1024x1536" | undefined;
    output_format?: "png" | "jpeg" | "gif" | "webp" | undefined;
    background?: "auto" | "transparent" | "opaque" | undefined;
    complexity?: "low" | "medium" | "high" | undefined;
    output_compression?: number | undefined;
}>;
export type ImageArgs = z.infer<typeof imageInput>;
