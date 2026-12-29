/**
 * OpenRouter adapter: POST <base>/chat/completions, the prompt and the source images as one user message. The images
 * come back in the message: as data URLs, or as URLs that are downloaded. Ported from the OpenRouter branch of the
 * source tool (gajae-code image-gen.ts, MIT licence).
 */
import { parseJsonReply, postRequest, providerErrorMessage } from '../http.js';
import { imageFromUrl } from '../download.js';
/** The image URLs of a reply message, in the order they appear. */
function imageUrlsOf(message) {
    const urls = [];
    for (const image of message.images ?? []) {
        if (typeof image === 'string')
            urls.push(image);
        else if (image.image_url?.url)
            urls.push(image.image_url.url);
    }
    if (Array.isArray(message.content)) {
        for (const part of message.content) {
            if (part.type === 'image_url' && part.image_url?.url)
                urls.push(part.image_url.url);
        }
    }
    return urls;
}
/** The text of a reply message, or undefined when it has none. */
function proseOf(message) {
    if (typeof message.content === 'string')
        return message.content.trim() || undefined;
    if (!Array.isArray(message.content))
        return undefined;
    const combined = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .filter((text) => Boolean(text))
        .join('\n')
        .trim();
    return combined || undefined;
}
/** A bare model id is a Google model on OpenRouter; an id with a slash already names its provider. */
function openRouterModel(model) {
    return model.includes('/') ? model : `google/${model}`;
}
export const openrouterImageProvider = {
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    async generate(call, signal) {
        const content = [
            { type: 'text', text: call.prompt },
            ...call.inputImages.map((image) => ({
                type: 'image_url',
                image_url: { url: `data:${image.mimeType};base64,${image.data}` },
            })),
        ];
        const body = {
            model: openRouterModel(call.model),
            messages: [{ role: 'user', content }],
            // Without the modality the model answers with text only. Gemini image models take text and image output.
            modalities: ['image', 'text'],
            ...(call.options.aspectRatio ? { image_config: { aspect_ratio: call.options.aspectRatio } } : {}),
        };
        const rawText = await postRequest(`${call.baseUrl}/chat/completions`, { authorization: `Bearer ${call.apiKey}` }, JSON.stringify(body), signal, 'OpenRouter image request', call.apiKey);
        const reply = parseJsonReply(rawText, 'OpenRouter');
        if (reply.error)
            throw new Error(`OpenRouter image request failed: ${providerErrorMessage(rawText, call.apiKey)}`);
        const message = reply.choices?.[0]?.message ?? {};
        const images = [];
        for (const url of imageUrlsOf(message))
            images.push(await imageFromUrl(url, { signal }));
        if (images.length === 0)
            throw new Error('OpenRouter returned no image.');
        const text = proseOf(message);
        return { images, ...(text ? { text } : {}) };
    },
};
