import { expect, it } from 'vitest';
import { parseProviderModelMeta } from '../src/catalog';
import { classifyOffering, defaultFilterSettings } from '../src/model-caps';
import { toModelOutput } from '../src/storage';
import { acceptsEffort } from '../src/reasoning';
import { customModelSchema } from '../src/admin/schema';
import { chatSchema } from '../src/api/chat-schema';
import { anthropic } from '../src/providers/anthropic';
import { responsesToCompletion, toResponsesBody } from '../src/providers/responses';

const id = 'gpt-6.3-astra';
const base = { id, created: 0, owned_by: 'xingchi', object: 'model' as const };
const settings = defaultFilterSettings({} as Env);
function catalog(row: object) {
  const { meta } = parseProviderModelMeta({data: [{ id, ...row }]});
  return classifyOffering(`xc/${id}`, 'xingchi', meta[id], settings)!;
}

it('keeps explicit effort levels through discovery and blocks unsupported destinations', () => {
  const meta = catalog({capabilities:{reasoning:true}, reasoning:{levels:['high','max','high','default']}});
  expect(toModelOutput(base,meta).reasoning).toEqual({levels:['high','max']});
  expect(acceptsEffort(meta,'medium')).toBe(false);
  expect(acceptsEffort(meta,'max')).toBe(true);
  expect(catalog({capabilities:{reasoning:{supported:true,effort:['low'],toggle:true}}}).reasoningEfforts).toEqual(['low','none']);
  expect(catalog({supports_reasoning:false,reasoning:{levels:['high']}}).reasoningEfforts).toBeUndefined();
  expect(customModelSchema.safeParse({id, supports_reasoning:false,reasoning_efforts:['high']}).success).toBe(false);
});

it('treats fallback levels as hints and distinguishes images and unknowns', () => {
  const meta = catalog({});
  expect(toModelOutput(base, meta).reasoning).toEqual({levels:['low','medium','high'],inferred:true});
  expect(acceptsEffort(meta,'xhigh')).toBe(true);
  expect(classifyOffering('xc/gpt-image-2.5-flare','xingchi',undefined,settings)?.kind).toBe('image');
  expect(classifyOffering('fp/unknown','freepi',undefined,settings)?.reasoningEfforts).toBeUndefined();
});

it('keeps all selectable effort choices for Jarvis models even when metadata reports high', () => {
  const meta = classifyOffering('ja/gpt-6.1-sol', 'jarvis', { reasoningEfforts: ['high'], supportsReasoning: true }, settings);
  expect(meta?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
  expect(meta?.reasoningInferred).toBe(true);
  expect(acceptsEffort(meta ?? undefined, 'low')).toBe(true);
  expect(acceptsEffort(meta ?? undefined, 'high')).toBe(true);
  expect(classifyOffering('ja/gpt-6.3-astra', 'jarvis', undefined, settings)?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
});

it('translates nested chat effort and preserves Responses reasoning token usage', () => {
  const input = chatSchema.parse({model:id,messages:[{role:'user',content:'hello'}],reasoning:{effort:'high'}});
  const call = {input, upstreamModel:'claude-opus-4-7',created:0};
  expect(toResponsesBody(input,id)).toMatchObject({reasoning:{effort:'high'}});
  expect(anthropic.request(call,'test').body).toMatchObject({thinking:{type:'adaptive'},output_config:{effort:'high'}});
  expect(responsesToCompletion({object:'response',id:'r',output:[],usage:{output_tokens_details:{reasoning_tokens:42}}},call))
    .toMatchObject({usage:{completion_tokens_details:{reasoning_tokens:42}}});
});
