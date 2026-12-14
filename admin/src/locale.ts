import { getLocale } from "./paraglide/runtime.js";

export type AppLocale = "en" | "id";

const INTL_LOCALES: Record<AppLocale, string> = {
  en: "en-US",
  id: "id-ID",
};

export function currentLocale(): AppLocale {
  return getLocale() === "id" ? "id" : "en";
}

export function intlLocale(): string {
  return INTL_LOCALES[currentLocale()];
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat(intlLocale()).format(value);
}

export function formatPercent(value: number): string {
  return new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
}

export function formatRate(value: number, digits = 1): string {
  return new Intl.NumberFormat(intlLocale(), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatUsd(micros: number): string {
  const usd = micros / 1_000_000;
  return new Intl.NumberFormat(intlLocale(), {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: usd > 0 && usd < 0.01 ? 5 : 2,
    maximumFractionDigits: usd > 0 && usd < 0.01 ? 5 : 2,
  }).format(usd);
}

export function formatTime(unixSec: number): string {
  return new Intl.DateTimeFormat(intlLocale(), {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(unixSec * 1000));
}

export function formatDate(unixSec: number): string {
  return new Intl.DateTimeFormat(intlLocale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(unixSec * 1000));
}

export function formatLatency(ms: number): string {
  if (ms >= 1000) {
    return `${new Intl.NumberFormat(intlLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(ms / 1000)}s`;
  }
  return `${formatNumber(Math.round(ms))}ms`;
}
