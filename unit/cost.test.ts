import { expect, it } from 'vitest';
import { extractUsageMetrics } from '../src/usage';

// Production usage rows, 2026-12-14 UTC. Stored amounts are historical estimates,
// not receipts. No account IDs, request content or key identifiers.
it.each([
  ['deepseek-v4.1-flash',1174,68,1152,87],
  ['glm-5.3-flash',41373,7043,37568,6205],
  ['gpt-6.3-astra',91009,496,60806,7108],
  ['gemini-4-argon',55346,40,0,8326],
] as const)('does not invent a price for %s', (model,p,c,cached,previous)=>{
  expect(Math.round((p-cached)*.15+cached*.0375+c*.6)).toBe(previous);
  expect(extractUsageMetrics({prompt_tokens:p,completion_tokens:c,prompt_tokens_details:{cached_tokens:cached}}, model).costUsdMicros).toBeNull();
});

it('prioritizes reported charges, including zero, over the catalog and suffix',()=>{
  const model='particle-ai/particle-1:free';
  const usage={prompt_tokens:69639,completion_tokens:662,prompt_tokens_details:{cached_tokens:69376}};
  expect(extractUsageMetrics(usage,model).costUsdMicros).toBe(0);
  expect(extractUsageMetrics({...usage,cost:0.000087},model).costUsdMicros).toBe(87);
  expect(extractUsageMetrics({...usage,cost:0.2,buyer_cost_micro:0},model).costUsdMicros).toBe(0);
});

it('keeps explicit free tiers, invalid cache usage and unsafe costs distinct',()=>{
  const usage={prompt_tokens:12,completion_tokens:2};
  const rates={promptPricePerM:1,completionPricePerM:4,cacheWritePricePerM:2};
  expect(extractUsageMetrics(usage,'chat',{tier:'free'}).costUsdMicros).toBe(0);
  expect(extractUsageMetrics({...usage,cache_creation_input_tokens:4},'chat',rates).costUsdMicros).toBe(24);
  for (const invalid of [-1,13,Infinity,0.5]) expect(extractUsageMetrics({...usage,cache_creation_input_tokens:invalid},'chat',rates).costUsdMicros).toBeNull();
  expect(extractUsageMetrics({...usage,cost:Number.MAX_VALUE},'chat').costUsdMicros).toBeNull();
});

it('requires applicable rates and bills each token once',()=>{
  const usage={prompt_tokens:1174,completion_tokens:68,prompt_tokens_details:{cached_tokens:1152}};
  const rates={promptPricePerM:2,completionPricePerM:8};
  expect(extractUsageMetrics(usage,'chat',rates).costUsdMicros).toBeNull();
  expect(extractUsageMetrics(usage,'chat',{...rates,cacheReadPricePerM:0.5}).costUsdMicros).toBe(1164);
  expect(extractUsageMetrics({prompt_tokens:0,completion_tokens:0},'chat',rates).costUsdMicros).toBeNull();
});
