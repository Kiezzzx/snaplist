// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { APICallError, RetryError } from 'ai';
import { classifyModelError } from '../src/lib/ai/model-error';

// Upstream model error → HTTP status + stable code (ECL §3.B / §4). Results are
// compared with toEqual, so any extra field carrying the raw error would fail.

const RATE_LIMIT = { status: 429, code: 'RATE_LIMIT' };
const MODEL_UNAVAILABLE = { status: 503, code: 'MODEL_UNAVAILABLE' };
const STREAM_INTERRUPTED = { status: 500, code: 'STREAM_INTERRUPTED' };

function apiError(statusCode: number | undefined, message: string): APICallError {
  return new APICallError({
    message,
    statusCode,
    url: 'https://gemini.test',
    requestBodyValues: {},
  });
}

function afterRetries(lastError: unknown): RetryError {
  return new RetryError({
    message: 'Failed after 3 attempts.',
    reason: 'maxRetriesExceeded',
    errors: [new Error('first attempt'), lastError],
  });
}

describe('classifyModelError', () => {
  it('uses statusCode 429 even when the message does not mention it', () => {
    expect(classifyModelError(apiError(429, 'You exceeded your current quota.'))).toEqual(RATE_LIMIT);
  });

  it('uses statusCode 503', () => {
    expect(classifyModelError(apiError(503, 'High demand.'))).toEqual(MODEL_UNAVAILABLE);
  });

  it('unwraps a 429 from the SDK retry error', () => {
    const error = afterRetries(apiError(429, 'You exceeded your current quota.'));
    expect(classifyModelError(error)).toEqual(RATE_LIMIT);
  });

  it('trusts the status code over conflicting text', () => {
    expect(classifyModelError(apiError(500, 'Upstream said 429 UNAVAILABLE'))).toEqual(STREAM_INTERRUPTED);
  });

  it.each([
    ['RESOURCE_EXHAUSTED', RATE_LIMIT],
    ['Got 429 from upstream', RATE_LIMIT],
    ['Got 503 from upstream', MODEL_UNAVAILABLE],
    ['UNAVAILABLE', MODEL_UNAVAILABLE],
    ['The model is overloaded', MODEL_UNAVAILABLE],
  ])('falls back to the text "%s" when there is no status code', (message, expected) => {
    expect(classifyModelError(new Error(message))).toEqual(expected);
    expect(classifyModelError(apiError(undefined, message))).toEqual(expected);
  });

  it('maps an unknown error to 500 without leaking its message', () => {
    const result = classifyModelError(new Error('secret socket detail'));
    expect(result).toEqual(STREAM_INTERRUPTED);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it.each([
    ['undefined', undefined, STREAM_INTERRUPTED],
    ['null', null, STREAM_INTERRUPTED],
    ['a number', 42, STREAM_INTERRUPTED],
    ['a plain object', { reason: 'secret' }, STREAM_INTERRUPTED],
    ['an object without a prototype', Object.create(null), STREAM_INTERRUPTED],
    ['a plain object with statusCode', { statusCode: 429 }, RATE_LIMIT],
    ['a string', 'RESOURCE_EXHAUSTED', RATE_LIMIT],
  ])('handles a non-Error value: %s', (_name, value, expected) => {
    expect(classifyModelError(value)).toEqual(expected);
  });
});
