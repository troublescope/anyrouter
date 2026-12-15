import { expect, it } from 'vitest';
import { executeProvider, startTimeoutMs, stripOptional } from '../src/providers/execute';
import { providerErrorCode } from '../src/providers/types';
import { openai } from '../src/providers/openai';

it('bounds the target start deadline at 25–90 seconds', () => {
  expect([null, 10, 13000, 50000].map(startTimeoutMs)).toEqual([25000,25000,39000,90000]);
});

it.each([400,404,503])('distinguishes relay unavailability from a missing model on HTTP %i', status => {
  for (const message of ['model not available', 'No available channel for model', 'no model available']) {
    expect(providerErrorCode(status,{error:{message}})).toBe('model_unavailable');
  }
  expect(providerErrorCode(404, 'model x not found')).toBe('model_not_found');
});

it('keeps output limits, tools and storage constraints when simplifying a request', () => {
  const required = { tools:[{}], tool_choice:'required', store:false, max_tokens:10, stop:'STOP' };
  const body = {...required, temperature:0, reasoning_effort:'low'};
  expect(stripOptional(body).body).toEqual(required);
  expect(body.temperature).toBe(0);
});

it('simplifies at most once and never mutates the original call', async () => {
  const bodies: object[] = [];
  const input = {model:'test',messages:[],temperature:0.2};
  await expect(executeProvider(openai,{input,upstreamModel:'upstream',created:1},'test-key',new AbortController().signal,{
    async transport(_url,init) {
      bodies.push(JSON.parse(String(init.body)));
      return new Response('unsupported temperature',{status:400});
    },
  })).rejects.toMatchObject({status:400});
  expect(bodies).toEqual([{model:'upstream',messages:[],temperature:0.2},{model:'upstream',messages:[]}]);
  expect(input.temperature).toBe(0.2);
});
