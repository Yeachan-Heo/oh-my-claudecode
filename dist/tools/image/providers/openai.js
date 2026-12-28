/**
 * OpenAI Images API adapter: POST <base>/images/generations for a new image and POST <base>/images/edits, a multipart
 * form, when there are source images. The request and reply shapes follow the Images API branch of the source tool
 * (gajae-code image-gen.ts, MIT licence). The Responses API route is not used.
 */
import { extensionForMime, inlineImageOf } from '../bytes.js';
import { parseJsonReply, postRequest } from '../http.js';
/** The request fields, shared by the JSON body of a generation and the form of an edit. */
function requestFields(call, format) {
    const { options } = call;
    return {
        model: call.model,
        prompt: call.prompt,
        n: options.count,
        quality: options.quality,
        output_format: format,
        ...(options.size ? { size: options.size } : {}),
        ...(options.background ? { background: options.background } : {}),
        ...(options.complexity ? { complexity: options.complexity } : {}),
        ...(options.outputCompression !== undefined ? { output_compression: options.outputCompression } : {}),
        ...(options.frameCount !== undefined ? { frame_count: options.frameCount } : {}),
        ...(options.frameDurationMs !== undefined ? { frame_duration_ms: options.frameDurationMs } : {}),
    };
}
/** The edit form: the source images under `image` (one) or `image[]` (several), then the request fields. */
function editForm(call, format) {
    const form = new FormData();
    const field = call.inputImages.length > 1 ? 'image[]' : 'image';
    for (const image of call.inputImages) {
        const blob = new Blob([Buffer.from(image.data, 'base64')], { type: image.mimeType });
        form.append(field, blob, `source.${extensionForMime(image.mimeType)}`);
    }
    for (const [name, value] of Object.entries(requestFields(call, format)))
        form.set(name, String(value));
    return form;
}
export const openaiImageProvider = {
    defaultBaseUrl: 'https://api.openai.com/v1',
    async generate(call, signal) {
        const format = call.options.outputFormat;
        const editing = call.inputImages.length > 0;
        const route = editing ? 'images/edits' : 'images/generations';
        const headers = { accept: 'application/json', authorization: `Bearer ${call.apiKey}` };
        const body = editing ? editForm(call, format) : JSON.stringify(requestFields(call, format));
        const rawText = await postRequest(`${call.baseUrl}/${route}`, headers, body, signal, 'OpenAI image request', call.apiKey);
        const reply = parseJsonReply(rawText, 'OpenAI');
        if (!Array.isArray(reply.data))
            throw new Error('OpenAI image reply has no data list.');
        const images = [];
        for (const item of reply.data) {
            if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
                images.push(inlineImageOf(item.b64_json, format));
            }
        }
        return { images };
    },
};
