import type { MiddlewareHandler } from "hono";
import { UpstreamError } from "../providers/types";
import { errorForPath } from "./errors";

const HOP_HEADER = "x-anyrouter-hop";
const MAX_HOPS = 3;

export interface RouterHop {
  count: number;
  origin: string;
}

export const guardRouterHop: MiddlewareHandler<{ Variables: { routerHop: RouterHop } }> = async (c, next) => {
  const raw = c.req.header(HOP_HEADER) ?? "0";
  if (!/^\d+$/.test(raw)) return errorForPath(c.req.path)(400, "invalid_hop_count", "x-anyrouter-hop must be a non-negative integer");
  const count = Number(raw);
  if (count >= MAX_HOPS) return errorForPath(c.req.path)(508, "routing_loop", `Router hop limit reached (${MAX_HOPS})`);
  c.set("routerHop", { count, origin: new URL(c.req.url).origin });
  await next();
};

export function routedProviderHeaders(
  request: { url: string; headers: HeadersInit },
  isRouter: boolean | undefined,
  hop?: RouterHop,
): Headers {
  if (hop && new URL(request.url).origin === hop.origin) throw new UpstreamError(508);
  const headers = new Headers(request.headers);
  if (isRouter) headers.set(HOP_HEADER, String((hop?.count ?? 0) + 1));
  return headers;
}
