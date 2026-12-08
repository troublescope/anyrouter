import { anthropic } from "./anthropic";
import { antigravity } from "./antigravity";
import { freepi } from "./freepi";
import { agentrouter, fortytwo, megaseek, numes, nvidia, openai, opencode, openrouter } from "./openai";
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
  antigravity,
} satisfies Record<ProviderName, ProviderAdapter>;
