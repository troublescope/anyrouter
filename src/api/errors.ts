export function errorBody(status: number, code: string, message: string, param: string | null = null) {
  const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" :
    status < 500 ? "invalid_request_error" : "api_error";
  return { error: { message, type, param, code } };
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  options: { param?: string | null; headers?: HeadersInit } = {},
): Response {
  return Response.json(errorBody(status, code, message, options.param), { status, headers: options.headers });
}
