import { z } from "zod";
import { COMBO_STRATEGIES } from "./contracts";

const label = z.string().trim().min(1).max(100);
const apiKey = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
// Provider ids are validated against the adapter registry at the route layer;
// the DB column is free-form so new adapters need no migration.
const provider = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/, "Unknown provider");
export const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/);

export const createAccountSchema = z.strictObject({ label, provider, apiKey, enabled: z.boolean().default(true) });
export const updateAccountSchema = z.strictObject({ label, apiKey, enabled: z.boolean() }).partial()
  .refine((value) => Object.keys(value).length > 0);

const routes = z.array(z.strictObject({
  accountId: z.string().min(1).max(100),
  upstreamModel: z.string().trim().min(1).max(200),
  weight: z.int().min(1).max(1000).optional(),
})).min(1).max(8).refine((targets) =>
  new Set(targets.map(({ accountId, upstreamModel }) => JSON.stringify([accountId, upstreamModel]))).size === targets.length,
{ message: "Remove duplicate targets" });

export const updateComboSchema = z.strictObject({ enabled: z.boolean(), strategy: z.enum(COMBO_STRATEGIES).optional(), routes });
export const createComboSchema = updateComboSchema.extend({ id: alias });
export const createKeySchema = z.strictObject({ label, expiresInDays: z.int().min(1).max(3650).optional() });
export const freepiPollSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  pollSecret: z.string().min(1).max(256).optional(),
  accountId: z.string().min(1).max(100).optional(),
  label,
  enabled: z.boolean().default(true),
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
export const firecrawlKeySchema = z.strictObject({
  apiKey,
  label: label.optional(),
});
