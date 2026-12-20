/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 */
import { cloudflareProvider } from './cloudflare.js';
import { s3Provider } from './s3.js';
import { vercelProvider } from './vercel.js';
export function artifactProviders(env) {
    const providers = {};
    for (const provider of [s3Provider(env), vercelProvider(env), cloudflareProvider(env)]) {
        if (provider !== undefined)
            providers[provider.id] = provider;
    }
    return providers;
}
