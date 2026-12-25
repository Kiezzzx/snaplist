import { RetryError } from 'ai';

export type ModelErrorCode = 'RATE_LIMIT' | 'MODEL_UNAVAILABLE' | 'STREAM_INTERRUPTED';

/** Safe to send to the browser: never carries the raw provider error. */
export interface ModelError {
  status: 429 | 503 | 500;
  code: ModelErrorCode;
}

function readStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  return typeof error.statusCode === 'number' ? error.statusCode : undefined;
}

function readMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

/** Maps an upstream model error to an HTTP status and a stable error code. */
export function classifyModelError(error: unknown): ModelError {
  // Once its retries run out, the SDK wraps the last provider error.
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  const statusCode = readStatusCode(cause);
  // Text is only a fallback: Gemini's 429 message may not mention the number,
  // and other messages may contain it by coincidence.
  const text = statusCode === undefined ? readMessage(cause) : '';

  if (statusCode === 429 || /\b429\b|RESOURCE_EXHAUSTED/.test(text)) {
    return { status: 429, code: 'RATE_LIMIT' };
  }
  if (statusCode === 503 || /\b503\b|UNAVAILABLE|overloaded/.test(text)) {
    return { status: 503, code: 'MODEL_UNAVAILABLE' };
  }
  return { status: 500, code: 'STREAM_INTERRUPTED' };
}
