import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { callModel } = require('../../scripts/provider/lib/model-call.cjs') as {
  callModel: (profile: object, ref: string, request: object, options: object) => Promise<any>;
};

const REQUEST = { max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] };

interface Sent {
  url: string;
  body: Record<string, any>;
}

// A fake provider: records each request and answers with the given JSON body.
function fakeFetch(answer: unknown, sent: Sent[]) {
  return async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

function profileWith(models: Record<string, object>, extraBody: Record<string, unknown> = {}) {
  return { baseUrl: 'https://provider.test/v1', models, extraHeaders: {}, extraBody, requestTimeoutMs: 5000 };
}

describe('callModel request body', () => {
  it('sends the provider model id without the context-window suffix on the anthropic wire', async () => {
    const sent: Sent[] = [];
    const profile = profileWith({ sonnet: { id: 'glm-5.3-flash[1m]' } });
    await callModel(profile, 'sonnet', REQUEST, {
      env: {},
      apiKey: null,
      fetchImpl: fakeFetch({ id: 'm', type: 'message', content: [{ type: 'text', text: 'ok' }] }, sent),
    });
    expect(sent[0].body.model).toBe('glm-5.3-flash');
  });

  it('keeps the local/ prefix in the model of the anthropic wire, and drops only the context-window suffix', async () => {
    const sent: Sent[] = [];
    const profile = profileWith({ sonnet: { id: 'local/qwen-coder[1m]' } });
    await callModel(profile, 'sonnet', REQUEST, {
      env: {},
      apiKey: null,
      fetchImpl: fakeFetch({ id: 'm', type: 'message', content: [{ type: 'text', text: 'ok' }] }, sent),
    });
    expect(sent[0].body.model).toBe('local/qwen-coder');
  });

  it.each([
    ['anthropic', { id: 'm', type: 'message', content: [{ type: 'text', text: 'ok' }] }, '/v1/messages'],
    ['chat-completions', { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }, '/chat/completions'],
    ['responses', { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }, '/responses'],
  ])('merges the profile extraBody into the %s request body, last', async (wireApi, answer, path) => {
    const sent: Sent[] = [];
    const profile = profileWith({ sonnet: { id: 'acme-large', wireApi } }, { top_k: 20, temperature: 0.2 });
    const result = await callModel(profile, 'sonnet', { ...REQUEST, temperature: 1 }, {
      env: {},
      apiKey: null,
      fetchImpl: fakeFetch(answer, sent),
    });
    expect(sent[0].url.endsWith(path)).toBe(true);
    expect(sent[0].body.top_k).toBe(20);
    expect(sent[0].body.temperature).toBe(0.2);
    expect(result.content.length).toBeGreaterThan(0);
  });
});
