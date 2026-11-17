import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetch as apiFetch, ProxyAgent } from 'undici';
import { DATA_DIR } from './constants.js';
import { readLlmConfiguration } from './llm.js';
import { readImage } from './media/image.js';
import { tokenUsage } from './usage.js';
import { runCodex, type CodexRunOptions, type CodexRunResult } from './codex/bridge.js';

// Subscription-backed installations retain their configured runner. API-backed
// reviews use one tool-free HTTP request; retry policy belongs to the caller.
export async function runReviewModel(options: CodexRunOptions): Promise<CodexRunResult> {
  return options.llmProvider && options.llmProvider !== 'codex' ? runReviewApi(options) : runCodex(options);
}

export async function runReviewApi(options: CodexRunOptions, directory = DATA_DIR,
  request: typeof apiFetch = apiFetch): Promise<CodexRunResult> {
  const started = Date.now();
  const result: CodexRunResult = {replyText: '', commands: [], fileChanges: [],
    llmProvider: options.llmProvider, generationProvider: 'api', providerModel: options.model};
  let proxy: ProxyAgent | undefined;
  let failure = '审稿 API 配置不可用';
  const deadline = AbortSignal.timeout(options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 25000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    signal.throwIfAborted();
    const id = options.llmProvider;
    if (!id || !/^[a-z][a-z0-9_]{0,31}$/u.test(id) || !options.model) throw Error();
    const provider = readLlmConfiguration(directory).providers[id];
    if (!provider) throw Error();
    const credentials = JSON.parse(readFileSync(join(directory, 'providers', id + '.json'), 'utf8'));
    if (typeof credentials.apiKey !== 'string' || !credentials.apiKey.trim()) throw Error();
    if (request === apiFetch && credentials.proxyUrl) proxy = new ProxyAgent(credentials.proxyUrl);
    failure = '审稿图片读取失败';
    const content: Array<Record<string, unknown>> = [{type: 'input_text', text: options.prompt}];
    for (const path of options.images ?? []) {
      signal.throwIfAborted();
      const data = await readImage(path);
      const mime = data[0] === 0xff ? 'image/jpeg' : data[0] === 0x89 ? 'image/png'
        : data.subarray(0, 3).toString() === 'GIF' ? 'image/gif' : 'image/webp';
      content.push({type: 'input_image', image_url: `data:${mime};base64,${data.toString('base64')}`, detail: 'auto'});
    }
    signal.throwIfAborted();
    failure = '审稿 API network 连接失败';
    const response = await request(provider.baseUrl.replace(/\/+$/u, '') + '/responses', {
      method: 'POST', redirect: 'error', dispatcher: proxy, signal,
      headers: {Authorization: 'Bearer ' + credentials.apiKey, 'Content-Type': 'application/json'},
      body: JSON.stringify({model: options.model, reasoning: {effort: options.reasoningEffort ?? 'medium'},
        service_tier: options.serviceTier === 'fast' ? 'priority' : 'default', store: false, stream: false,
        instructions: [options.baseInstructions, options.developerInstructions].filter(Boolean).join('\n\n'),
        input: [{role: 'user', content}], text: {format: {type: 'json_object'}},
      }),
    });
    if (!response.ok) {
      failure = '审稿 API HTTP ' + response.status;
      await response.body?.cancel(); throw Error();
    }
    failure = '审稿 API 返回未完成或无效结果';
    const body: any = await response.json();
    if (body.usage) Object.assign(result, tokenUsage(body.usage), {
      usageDetails: {source: 'responses', scope: 'character_review', raw: [body.usage], observedCalls: 1},
    });
    signal.throwIfAborted();
    if (body.status !== 'completed' || body.error || !Array.isArray(body.output)
      || body.output.some((item: any) => !['message', 'reasoning'].includes(item.type))) throw Error();
    const parts = body.output.filter((item: any) => item.type === 'message').flatMap((item: any) => item.content ?? []);
    if (parts.some((part: any) => part.type !== 'output_text' || typeof part.text !== 'string')) throw Error();
    const text = parts.map((part: any) => part.text).join('');
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    result.replyText = text;
  } catch {
    // Never copy upstream response bodies, credentials or private prompts into errors.
    result.error = options.signal?.aborted ? '审稿已取消' : deadline.aborted ? '审稿 API timeout' : failure;
  } finally {
    await proxy?.destroy();
    result.timing = {elapsedMs: Date.now() - started, transport: 'api'};
  }
  return result;
}
