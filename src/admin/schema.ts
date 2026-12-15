import { z } from "zod";
import { COMBO_STRATEGIES, CUSTOM_PROVIDER_TYPES, MAX_CUSTOM_MODELS, TOKEN_SAVER_LIMITS } from "./contracts";
import { validCustomHeaders } from "../providers/custom";

const label = z.string().trim().min(1).max(100);
const apiKey = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
// Provider ids are validated against the adapter registry at the route layer;
// the DB column is free-form so new adapters need no migration.
const provider = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/, "Unknown provider");
export const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/);

/** Proxy URL for provider egress; "" clears a stored per-account proxy on update. */
const proxyUrl = z.string().trim().max(2048);

const prefix = z.string().trim().toLowerCase().regex(/^(?:[a-z][a-z0-9_-]{0,31})?$/).optional();
const upstreamApiType = z.enum(['chat_completions', 'responses']).optional();
const stripUnsupportedParameters = z.boolean().optional();
export const createAccountSchema = z.strictObject({ label, provider, prefix, apiKey, upstreamApiType, stripUnsupportedParameters, enabled: z.boolean().default(true), proxyUrl: proxyUrl.optional() });
export const updateAccountSchema = z.strictObject({ label, prefix, apiKey, upstreamApiType, stripUnsupportedParameters, enabled: z.boolean(), proxyUrl }).partial()
  .refine((value) => Object.keys(value).length > 0);

export const customModelSchema = z.strictObject({
  id: z.string().trim().min(1).max(200).regex(/^[^\s\x00-\x1f\x7f]+$/),
  alias: alias.optional(),
  context_length: z.int().positive().optional(),
  supports_tools: z.boolean().optional(),
  supports_vision: z.boolean().optional(),
  supports_reasoning: z.boolean().optional(),
  reasoning_efforts: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).refine(value => value !== 'default')).max(16).optional(),
}).refine(model => !model.reasoning_efforts?.length || model.supports_reasoning !== false);
const customModels = z.array(customModelSchema).max(MAX_CUSTOM_MODELS).refine((models) => {
  const names = models.flatMap(({ id, alias }) => alias && alias !== id ? [id, alias] : [id]);
  return new Set(names).size === names.length;
});
const customConnectionSchema = z.strictObject({
  prefix,
  type: z.enum(CUSTOM_PROVIDER_TYPES),
  base_url: z.string().trim().min(1).max(2048),
  apiKey,
  auth_style: z.enum(["bearer", "x-api-key"]).optional(),
  upstreamApiType,
  anthropic_version: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  extra_headers: z.record(z.string(), z.string()).refine(validCustomHeaders).optional(),
  request_timeout_ms: z.int().min(1).max(300_000).optional(),
});
export const createCustomProviderSchema = customConnectionSchema.extend({
  stripUnsupportedParameters,
  name: label,
  enabled: z.boolean().optional(),
  models: customModels.optional(),
  models_source: z.enum(["manual", "fetch"]).optional(),
  proxyUrl: proxyUrl.optional(),
});
export const updateCustomProviderSchema = createCustomProviderSchema.omit({ type: true }).partial()
  .refine((value) => Object.keys(value).length > 0);
export const fetchCustomModelsSchema = customConnectionSchema.partial({ apiKey: true }).extend({
  accountId: z.string().min(1).max(100).optional(),
});

const routes = z.array(z.strictObject({
  accountId: z.string().min(1).max(100),
  upstreamModel: z.string().trim().min(1).max(200),
  weight: z.int().min(1).max(1000).optional(),
})).min(1).max(8).refine((targets) =>
  new Set(targets.map(({ accountId, upstreamModel }) => JSON.stringify([accountId, upstreamModel]))).size === targets.length,
{ message: "Remove duplicate targets" });

export const updateComboSchema = z.strictObject({ enabled: z.boolean(), strategy: z.enum(COMBO_STRATEGIES).optional(), routes });
export const createComboSchema = updateComboSchema.extend({ id: alias });
export const createKeySchema = z.strictObject({
  label, expiresInDays: z.int().min(1).max(3650).optional(),
  allowedModels: z.array(z.string().trim().min(1).max(200)).max(256).optional(),
});
export const updateKeySchema = z.strictObject({
  allowedModels: z.array(z.string().trim().min(1).max(200)).max(256).nullable(),
}).refine((value) => Object.keys(value).length > 0);
export const freepiPollSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  pollSecret: z.string().min(1).max(256).optional(),
  accountId: z.string().min(1).max(100).optional(),
  label,
  enabled: z.boolean().default(true),
  flow: z.enum(["connect", "device"]).optional(),
});
export const antigravityPollSchema = z.strictObject({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(256).optional(),
  accountId: z.string().min(1).max(100).optional(),
  label,
  enabled: z.boolean().default(true),
});
const modelId = z.string().trim().min(1).max(500);
export const providerModelsSchema = z.union([
  z.strictObject({
    enable: z.array(modelId).max(2000).default([]),
    disable: z.array(modelId).max(2000).default([]),
  }).refine(
    ({ enable, disable }) => {
      const disableSet = new Set(disable);
      return !enable.some((id) => disableSet.has(id));
    },
    { message: "A model cannot be both enabled and disabled" },
  ),
  z.strictObject({
    models: z.array(z.strictObject({
      id: modelId,
      enabled: z.boolean(),
    })).max(2000),
  }),
]);
export const tokenSaverSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  minSize: z.int().min(TOKEN_SAVER_LIMITS.minSize.min).max(TOKEN_SAVER_LIMITS.minSize.max),
  recentCap: z.int().min(TOKEN_SAVER_LIMITS.recentCap.min).max(TOKEN_SAVER_LIMITS.recentCap.max),
  oldCap: z.int().min(TOKEN_SAVER_LIMITS.oldCap.min).max(TOKEN_SAVER_LIMITS.oldCap.max),
}).refine(({ oldCap, recentCap }) => oldCap <= recentCap, { path: ["oldCap"] });

export const firecrawlKeySchema = z.strictObject({
  apiKey,
  label: label.optional(),
});
