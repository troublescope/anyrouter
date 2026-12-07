import { anthropic } from "./anthropic";
import { agentrouter, fortytwo, freepi, megaseek, numes, nvidia, openai, opencode, openrouter } from "./openai";
import type { ProviderAdapter, ProviderName } from "./types";

export const adapters = {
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
} satisfies Record<ProviderName, ProviderAdapter>;
