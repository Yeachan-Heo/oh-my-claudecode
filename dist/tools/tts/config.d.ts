/**
 * Settings of the OpenAI-compatible speech endpoint, read from the environment when a call runs. A missing or wrong
 * setting throws an error that names the variable; the chain reads it as "this candidate is not configured".
 */
export declare const OPENAI_SPEECH_BASE_URL = "https://api.openai.com/v1";
export interface OpenAiSpeechConfig {
    apiKey: string;
    model: string;
    /** The base URL without a trailing slash. */
    baseUrl: string;
}
/** The endpoint settings. `modelOverride` is the model of a persona; without it OMC_TTS_MODEL is used. */
export declare function openAiSpeechConfig(modelOverride?: string): OpenAiSpeechConfig;
