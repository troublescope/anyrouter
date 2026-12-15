import { CUSTOM_PROVIDER_TYPES } from "../admin/contracts";
import { agentrouter } from "./agentrouter";
import { anthropic } from "./anthropic";
import { antigravity } from "./antigravity";
import { freepi } from "./freepi";
import { fortytwo, megaseek, numes, nvidia, openai, opencode, openrouter, pirouter } from "./openai";
import { jarvis } from "./jarvis";
import type { ProviderAdapter } from "./types";
import { xingchi } from "./xingchi";

/** Registry of provider adapters by id. Add a provider: implement ProviderAdapter
 * and register it here — accounts, combos, catalog discovery, and the admin
 * UI (via /api/config `providers`) all pick it up with no DB migration. */
export const adapters: Record<string, ProviderAdapter> = {
  openai,
  anthropic,
  openrouter,
  agentrouter,
  opencode,
  freepi,
  fortytwo,
  megaseek,
  nvidia,
  numes,
  pirouter,
  xingchi,
  jarvis,
  antigravity,
};

export const providerNames: string[] = [...Object.keys(adapters), ...CUSTOM_PROVIDER_TYPES];
