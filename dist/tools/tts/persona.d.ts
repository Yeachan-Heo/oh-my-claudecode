/**
 * Personas of tts: a named set of voice and model per speech provider, read from `voice.personas` of .omc-config.json
 * (the file of the voice settings). A call names a persona, or takes `voice.persona` from the same file.
 * The persona model follows the TTS personas page of openclaw (docs/tools/tts/personas.md, MIT licence).
 */
import { type TtsProviderName } from './chain.js';
export interface PersonaBinding {
    voice?: string;
    model?: string;
}
export interface Persona {
    /** The provider the persona prefers: it is tried first among the candidates of the request. */
    provider?: TtsProviderName;
    /** The voice and model for each provider the persona names. */
    bindings: Partial<Record<TtsProviderName, PersonaBinding>>;
}
/**
 * The persona a call uses: the named one, else `voice.persona` from the configuration, else none. A persona that is
 * named but not defined, or defined wrongly, is an error that names it.
 */
export declare function resolvePersona(requested: string | undefined): Persona | undefined;
