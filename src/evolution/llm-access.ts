import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../constants.js';
import { readLlmConfiguration } from '../llm.js';

// Minimal OpenAI-compatible chat completion access for the evolution jobs.
// Credentials come from the configured provider file, never from source.

export interface LlmAccess {
    complete(prompt: string): Promise<string>;
    model: string;
}

export function providerCredentialsFactory(directory = DATA_DIR): LlmAccess {
    const config = readLlmConfiguration(directory);
    if (config.active === 'codex') throw Error('Evolution jobs need an API provider, not codex');
    const provider = config.providers[config.active];
    if (!provider?.baseUrl || !provider.model) throw Error('Active provider missing baseUrl/model');
    const credential = JSON.parse(readFileSync(join(directory, 'providers', `${config.active}.json`), 'utf8')) as { apiKey?: string };
    if (!credential.apiKey) throw Error('Active provider missing apiKey');
    const url = provider.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    return {
        model: provider.model,
        async complete(prompt: string): Promise<string> {
            const response = await fetch(url, {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + credential.apiKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: prompt }], temperature: 0.3 }),
            });
            if (!response.ok) throw Error(`llm ${response.status}`);
            const value = await response.json() as { choices?: { message?: { content?: string } }[] };
            return value.choices?.[0]?.message?.content ?? '';
        },
    };
}
