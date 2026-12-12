export function errorBody(status: number, code: string, message: string, param: string | null = null) {
  const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" :
    status < 500 ? "invalid_request_error" : "api_error";
  return { error: { message, type, param, code } };
}

type ErrorOptions = { param?: string | null; headers?: HeadersInit };

export function errorResponse(status: number, code: string, message: string, options: ErrorOptions = {}): Response {
  return Response.json(errorBody(status, code, message, options.param), { status, headers: options.headers });
}

export function anthropicErrorBody(status: number, message: string) {
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" :
    status === 404 ? "not_found_error" : status === 413 ? "request_too_large" : status === 429 ? "rate_limit_error" :
    status === 529 ? "overloaded_error" : status < 500 ? "invalid_request_error" : "api_error";
  return { type: "error", error: { type, message } };
}

export function anthropicErrorResponse(status: number, _code: string, message: string, options: ErrorOptions = {}): Response {
  return Response.json(anthropicErrorBody(status, message), { status, headers: options.headers });
}

const GEMINI_STATUS: Record<number, string> = {
  400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND",
  413: "INVALID_ARGUMENT", 429: "RESOURCE_EXHAUSTED", 499: "CANCELLED", 500: "INTERNAL",
  502: "UNAVAILABLE", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED",
};

export function geminiErrorBody(status: number, message: string) {
  return { error: { code: status, message, status: GEMINI_STATUS[status] ?? (status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT") } };
}

export function geminiErrorResponse(status: number, _code: string, message: string, options: ErrorOptions = {}): Response {
  return Response.json(geminiErrorBody(status, message), { status, headers: options.headers });
}

export function errorForPath(path: string) {
  const endpoint = path.endsWith("/") ? path.slice(0, -1) : path;
  if (endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens") return anthropicErrorResponse;
  if (endpoint.startsWith("/v1beta/") || endpoint.startsWith("/v1/models/")) return geminiErrorResponse;
  return errorResponse;
}
