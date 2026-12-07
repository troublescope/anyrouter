import type { ProviderName } from "../providers/types";

export interface ProviderAccount {
  id: string;
  label: string;
  provider: ProviderName;
  enabled: boolean;
  credentialSource: "encrypted" | "worker-secret" | "missing";
}

export interface ComboTarget {
  accountId: string;
  upstreamModel: string;
}

export interface Combo {
  id: string;
  enabled: boolean;
  routes: ComboTarget[];
}

export interface RouterKey {
  id: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface AdminConfig {
  accounts: ProviderAccount[];
  combos: Combo[];
  keys: RouterKey[];
  firecrawlConfigured: boolean;
}

export interface CreatedRouterKey {
  key: RouterKey;
  secret: string;
}
