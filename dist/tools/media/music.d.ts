/**
 * generate_music: a song from a prompt or a composition plan, streamed by Letta Cloud into a MP3 file in the project. It is
 * registered only with the `music` group (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). The call is synchronous: the reply
 * comes when the file is written, and the audio never goes into the model context. The request follows the music-generation
 * skill of letta-code (src/skills/builtin/shared/music-generation/SKILL.md, MIT; the notice is in docs/CREDITS.md).
 */
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
/** The model of a request; Letta's default. */
export declare const MUSIC_MODEL = "music_v2_5";
export declare const musicShape: {
    prompt: z.ZodOptional<z.ZodString>;
    music_length_ms: z.ZodOptional<z.ZodNumber>;
    composition_plan: z.ZodOptional<z.ZodObject<{
        chunks: z.ZodArray<z.ZodObject<{
            text: z.ZodString;
            duration_ms: z.ZodNumber;
            positive_styles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
            negative_styles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
            context_adherence: z.ZodOptional<z.ZodEnum<["low", "medium", "high"]>>;
        }, "strip", z.ZodTypeAny, {
            text: string;
            duration_ms: number;
            positive_styles?: string[] | undefined;
            negative_styles?: string[] | undefined;
            context_adherence?: "low" | "high" | "medium" | undefined;
        }, {
            text: string;
            duration_ms: number;
            positive_styles?: string[] | undefined;
            negative_styles?: string[] | undefined;
            context_adherence?: "low" | "high" | "medium" | undefined;
        }>, "many">;
    }, "strip", z.ZodTypeAny, {
        chunks: {
            text: string;
            duration_ms: number;
            positive_styles?: string[] | undefined;
            negative_styles?: string[] | undefined;
            context_adherence?: "low" | "high" | "medium" | undefined;
        }[];
    }, {
        chunks: {
            text: string;
            duration_ms: number;
            positive_styles?: string[] | undefined;
            negative_styles?: string[] | undefined;
            context_adherence?: "low" | "high" | "medium" | undefined;
        }[];
    }>>;
    output_path: z.ZodString;
};
export declare const generateMusicTool: ToolDef;
/** The music tools of the `music` group, in registration order. */
export declare const musicTools: ToolDef[];
