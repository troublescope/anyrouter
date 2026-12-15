import { isCustomProviderType, selectableApiProviders, type CustomProviderSettings } from '../admin/contracts';
import { adapters } from './index';
import { customProviderAdapter, decryptCustomHeaders, readCustomProvider } from './custom';
import { openai, OPENAI_COMPATIBLE_BASES } from './openai';
import { toResponsesBody, responsesStream, responsesToCompletion } from './responses';
import { alternateEndpointHint, type ProviderAdapter } from './types';
import { XINGCHI_BASE } from './xingchi';

export async function accountAdapter(env: Env, id: string, account: {
  provider: string; custom_config: string | null; upstream_api_type?: CustomProviderSettings['upstreamApiType'] | null;
}, origin?: string): Promise<ProviderAdapter> {
  const { provider, upstream_api_type: saved } = account;
  if (isCustomProviderType(provider)) {
    const config = readCustomProvider(account.custom_config);
    return customProviderAdapter(provider, config, await decryptCustomHeaders(env, id, config), origin, env);
  }
  const adapter = adapters[provider]!;
  if (!selectableApiProviders.includes(provider)) return adapter;
  const base = provider === 'xingchi' ? XINGCHI_BASE : OPENAI_COMPATIBLE_BASES[provider];
  let responses = saved ? saved === 'responses' : provider === 'xingchi';
  let switched = false;
  return {
    ...adapter,
    request(call, key) {
      if (responses === (provider === 'xingchi')) return adapter.request(call, key);
      if (!responses) return { ...openai.request(call, key), url: `${base}/chat/completions` };
      return { url: `${base}/responses`, headers: { Authorization: `Bearer ${key}` }, body: toResponsesBody(call.input, call.upstreamModel) };
    },
    completion: (body, call) => responses ? responsesToCompletion(body, call) : openai.completion(body, call),
    stream: call => responses ? responsesStream(call) : openai.stream(call),
    async recover(_call, _key, status, body) {
      if (switched || ![400, 404].includes(status)) return false;
      if (!alternateEndpointHint(responses, body)) return false;
      responses = !responses;
      switched = true;
      return true;
    },
    async persistEndpoint() {
      if (!switched) return;
      await env.DB.prepare(`UPDATE provider_accounts SET upstream_api_type = ? WHERE id = ? AND provider = ? AND upstream_api_type IS ?`)
        .bind(responses ? 'responses' : 'chat_completions', id, provider, saved ?? null).run();
      switched = false;
    },
  };
}

