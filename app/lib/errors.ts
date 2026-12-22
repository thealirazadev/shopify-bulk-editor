// Shared JSON error shape used by every loader/action error response.
// See docs/api-contracts.md for the contract this implements.
export type ErrorCode =
  | "UNAUTHENTICATED"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "LIMIT_EXCEEDED"
  | "UPSTREAM_ERROR"
  | "INTERNAL";

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
  };
}

export function newRequestId(): string {
  return `req_${Math.random().toString(36).slice(2, 10)}`;
}

export function apiError(code: ErrorCode, message: string, requestId: string): ApiErrorBody {
  return { error: { code, message, requestId } };
}

// The Shopify app package answers some Admin API failures by throwing a
// Response. On a 401 it drops the stored access token and throws the response
// that tells App Bridge to retry with a fresh session token. A catch-all that
// turns every throw into an error banner swallows that, so the merchant gets
// "try again" instead of the retry. Call this first in such a catch.
export function rethrowResponse(error: unknown): void {
  if (error instanceof Response) {
    throw error;
  }
}
