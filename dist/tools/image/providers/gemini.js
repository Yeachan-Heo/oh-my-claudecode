/**
 * Gemini adapter: POST <base>/models/<model>:generateContent with the image response modality. The request and reply
 * shapes follow the Gemini branch of the source tool (gajae-code image-gen.ts, MIT licence).
 */
import { inlineImageOf } from '../bytes.js';
import { parseJsonReply, postRequest } from '../http.js';
export const geminiImageProvider = {
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    async generate(call, signal) {
        const { options } = call;
        const parts = [
            ...call.inputImages.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.data } })),
            { text: call.prompt },
        ];
        // image_size is refused for this provider before the call (tool.ts): the Gemini API takes 1K, 2K or 4K here, not a pixel size.
        const imageConfig = options.aspectRatio ? { aspectRatio: options.aspectRatio } : undefined;
        const body = {
            contents: [{ role: 'user', parts }],
            generationConfig: { responseModalities: ['IMAGE'], ...(imageConfig ? { imageConfig } : {}) },
        };
        const url = `${call.baseUrl}/models/${encodeURIComponent(call.model)}:generateContent`;
        const rawText = await postRequest(url, { 'x-goog-api-key': call.apiKey }, JSON.stringify(body), signal, 'Gemini image request', call.apiKey);
        const reply = parseJsonReply(rawText, 'Gemini');
        const replyParts = (reply.candidates ?? []).flatMap((candidate) => candidate.content?.parts ?? []);
        const images = [];
        for (const part of replyParts) {
            if (part.inlineData?.data)
                images.push(inlineImageOf(part.inlineData.data));
        }
        const prose = replyParts
            .map((part) => part.text)
            .filter((text) => Boolean(text))
            .join('\n')
            .trim();
        const blocked = reply.promptFeedback?.blockReason ? `Blocked: ${reply.promptFeedback.blockReason}` : '';
        const text = [prose, blocked].filter((line) => line.length > 0).join('\n');
        return { images, text: text.length > 0 ? text : undefined };
    },
};
