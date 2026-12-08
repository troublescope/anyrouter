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

export function errorForPath(path: string) {
  const endpoint = path.endsWith("/") ? path.slice(0, -1) : path;
  return endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens" ? anthropicErrorResponse : errorResponse;
}
