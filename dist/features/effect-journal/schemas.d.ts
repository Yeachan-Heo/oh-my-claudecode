import { z } from 'zod';
/** Canonical scope spelling: lower case, no dots, so every platform resolves it to the same directory. */
export declare const EffectScopeSchema: z.ZodEffects<z.ZodString, string, string>;
export declare const EffectKeySchema: z.ZodEffects<z.ZodString, string, string>;
