// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { APICallError } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';

// /api/generate route handler (ECL §3.B). Only the edges are mocked — session,
// database, after() and the Gemini provider — so the real streamText runs and
// its actual handling of errors and aborts is what gets tested.
//
// Every test calls setup() for its own fresh modules and mocks; nothing is
// shared, so any test can run alone or in any order.

type DoStream = Exclude<
  NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>['doStream'],
  undefined | unknown[]
>;
type StreamFn = Extract<DoStream, (...args: never[]) => unknown>;
type ModelStream = Awaited<ReturnType<StreamFn>>['stream'];
type ModelPart = ModelStream extends ReadableStream<infer P> ? P : never;

const delta = (text: string): ModelPart => ({ type: 'text-delta', id: '1', delta: text });
const TEXT_START: ModelPart = { type: 'text-start', id: '1' };
const TEXT_END: ModelPart = { type: 'text-end', id: '1' };

function finish(unified: 'stop' | 'length' | 'content-filter' = 'stop'): ModelPart {
  return {
    type: 'finish',
    finishReason: { unified, raw: undefined },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  };
}

function geminiError(statusCode: number, message: string): APICallError {
  return new APICallError({
    message,
    url: 'https://gemini.test',
    requestBodyValues: {},
    statusCode,
    // Keeps the SDK's real retry path but without its multi-second backoff.
    responseHeaders: { 'retry-after-ms': '1' },
  });
}

/** A model that emits these parts and then ends. */
const emits = (...parts: ModelPart[]): StreamFn => async () => ({
  stream: simulateReadableStream({ chunks: parts, initialDelayInMs: null, chunkDelayInMs: null }),
});

/** A model that emits one delta, then stays open until its abort signal fires. */
const hangsAfterFirstDelta: StreamFn = async ({ abortSignal }) => ({
  stream: new ReadableStream<ModelPart>({
    start(controller) {
      controller.enqueue(TEXT_START);
      controller.enqueue(delta('partial'));
      abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason));
    },
  }),
});

interface SetupOptions {
  doStream: StreamFn;
  owned?: boolean;
  sessionId?: string | null;
}

async function setup({ doStream, owned = true, sessionId = 'session-1' }: SetupOptions) {
  vi.resetModules();
  const model = new MockLanguageModelV3({ doStream });
  const persist = vi.fn(async () => {});
  const afterCallbacks: (() => Promise<void>)[] = [];
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  logged.mockClear();

  vi.doMock('server-only', () => ({}));
  vi.doMock('next/server', () => ({
    after: (callback: () => Promise<void>) => afterCallbacks.push(callback),
  }));
  vi.doMock('@/lib/session', () => ({ getAnonSessionId: async () => sessionId }));
  vi.doMock('@/lib/actions/listings', () => ({ persistGeneratedCopy: persist }));
  vi.doMock('@/lib/db', () => ({
    db: {
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => (owned ? [{ id: 'listing-1' }] : []) }) }),
      }),
    },
  }));
  vi.doMock('@ai-sdk/google', () => ({ google: () => model }));

  const { POST } = await import('@/app/api/generate/route');
  const post = (body: object = {}, signal?: AbortSignal) =>
    POST(
      new Request('http://localhost/api/generate', {
        method: 'POST',
        body: JSON.stringify({ prompt: '{}', platform: 'eBay', dbId: 'listing-1', ...body }),
        signal,
      }),
    );
  /** What Next.js does once the response is over. */
  const runAfter = async () => {
    for (const callback of afterCallbacks) await callback();
  };
  const expectNothingSaved = async () => {
    await runAfter();
    expect(persist).not.toHaveBeenCalled();
  };
  return { post, model, persist, runAfter, expectNothingSaved, logged };
}

/** Splits an SSE body into its payloads, asserting the exact wire framing. */
function parseEvents(body: string): unknown[] {
  expect(body.endsWith('\n\n')).toBe(true);
  return body
    .slice(0, -2)
    .split('\n\n')
    .map((event) => {
      expect(event).toMatch(/^data: [^\n]+$/);
      const data = event.slice('data: '.length);
      return data === '[DONE]' ? data : JSON.parse(data);
    });
}

describe('POST /api/generate — success', () => {
  it('streams the contracted events and saves the full copy once via after()', async () => {
    const t = await setup({
      doStream: emits(TEXT_START, delta('三星 Galaxy\n'), delta('九成新 📱'), TEXT_END, finish()),
    });

    const res = await t.post();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    expect(parseEvents(await res.text())).toEqual([
      { type: 'start' },
      { type: 'text-start', id: 'copy' },
      { type: 'text-delta', id: 'copy', delta: '三星 Galaxy\n' },
      { type: 'text-delta', id: 'copy', delta: '九成新 📱' },
      { type: 'text-end', id: 'copy' },
      { type: 'finish' },
      '[DONE]',
    ]);

    // The write belongs to after(): nothing is saved until Next.js runs it.
    expect(t.persist).not.toHaveBeenCalled();
    await t.runAfter();
    expect(t.persist).toHaveBeenCalledTimes(1);
    expect(t.persist).toHaveBeenCalledWith(
      'listing-1', 'eBay', '三星 Galaxy\n九成新 📱', 'session-1',
    );
  });

  it('preserves Chinese, newlines, quotes and emoji exactly', async () => {
    const pieces = ['标题："九成新" 📱\n\n', `It's 6" wide \\ "boxed"\r\n`, 'data: 不是事件\n\n', '👨‍👩‍👧 自提'];
    const t = await setup({
      doStream: emits(TEXT_START, ...pieces.map(delta), TEXT_END, finish()),
    });

    const events = parseEvents(await (await t.post()).text()) as { type?: string; delta?: string }[];
    await t.runAfter();

    const deltas = events.filter((e) => e.type === 'text-delta').map((e) => e.delta);
    expect(deltas).toEqual(pieces);
    expect(t.persist).toHaveBeenCalledWith('listing-1', 'eBay', pieces.join(''), 'session-1');
  });

  it('logs a failed database write without affecting the finished response', async () => {
    const t = await setup({ doStream: emits(TEXT_START, delta('full copy'), TEXT_END, finish()) });
    const dbError = new Error('connection lost');
    t.persist.mockRejectedValueOnce(dbError);

    const res = await t.post();
    const events = parseEvents(await res.text());

    await expect(t.runAfter()).resolves.toBeUndefined();
    expect(t.persist).toHaveBeenCalledTimes(1);
    expect(t.logged).toHaveBeenCalledTimes(1);
    expect(t.logged).toHaveBeenCalledWith(expect.stringContaining('Failed to persist'), dbError);
    expect(res.status).toBe(200);
    expect(events.slice(-2)).toEqual([{ type: 'finish' }, '[DONE]']);
  });

  it('skips empty deltas when waiting for the first text', async () => {
    const t = await setup({ doStream: emits(TEXT_START, delta(''), TEXT_END, finish()) });

    expect((await t.post()).status).toBe(500);
    await t.expectNothingSaved();
  });

  it('does not respond until the first text delta arrives', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const t = await setup({
      doStream: async () => ({
        stream: new ReadableStream<ModelPart>({
          async start(controller) {
            controller.enqueue(TEXT_START);
            await gate;
            for (const part of [delta('hi'), TEXT_END, finish()]) controller.enqueue(part);
            controller.close();
          },
        }),
      }),
    });

    let responded = false;
    const pending = t.post().then((res) => { responded = true; return res; });
    await vi.waitFor(() => expect(t.model.doStreamCalls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(responded).toBe(false);

    release();
    expect((await pending).status).toBe(200);
  });
});

describe('POST /api/generate — rejected before the stream opens', () => {
  it.each([
    ['missing prompt', { prompt: undefined }],
    ['missing platform', { platform: undefined }],
    ['missing dbId', { dbId: undefined }],
    ['unknown platform', { platform: 'Craigslist' }],
  ])('returns 400 for %s without calling the model', async (_name, body) => {
    const t = await setup({ doStream: emits(TEXT_START, delta('x'), TEXT_END, finish()) });

    expect((await t.post(body)).status).toBe(400);
    expect(t.model.doStreamCalls).toHaveLength(0);
    await t.expectNothingSaved();
  });

  it.each([
    ['a listing the session does not own', { owned: false }],
    // owned: true proves the missing session alone is enough to reject.
    ['a request without a session', { sessionId: null, owned: true }],
  ])('returns 404 for %s, without calling the model', async (_name, options) => {
    const t = await setup({
      ...options,
      doStream: emits(TEXT_START, delta('x'), TEXT_END, finish()),
    });

    const res = await t.post();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(t.model.doStreamCalls).toHaveLength(0);
    await t.expectNothingSaved();
  });

  it.each([
    [429, 'You exceeded your current quota.'],
    [503, 'The model is experiencing high demand.'],
    [500, 'Internal error.'],
    // The status code wins over misleading text.
    [500, 'Internal error after 429 UNAVAILABLE.'],
  ])('returns the real status when Gemini fails with %i', async (status, message) => {
    const t = await setup({
      doStream: async () => { throw geminiError(status, message); },
    });

    const res = await t.post();

    expect(res.status).toBe(status);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.text()).not.toContain(message);
    // The raw error is for the server log only.
    expect(JSON.stringify(t.logged.mock.calls.map(([, e]) => (e as { lastError?: Error }).lastError?.message ?? (e as Error).message))).toContain(message);
    await t.expectNothingSaved();
  });

  it('returns 500 for an unknown error without exposing it', async () => {
    const error = new Error('secret socket detail');
    const t = await setup({ doStream: async () => { throw error; } });

    const res = await t.post();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Generation failed' });
    expect(t.logged).toHaveBeenCalledWith(expect.any(String), error);
    await t.expectNothingSaved();
  });

  it('retries the model at most once', async () => {
    const t = await setup({
      doStream: async () => { throw geminiError(429, 'quota'); },
    });

    expect((await t.post()).status).toBe(429);
    expect(t.model.doStreamCalls).toHaveLength(2);
  });

  it('returns 429 when the error arrives inside the model stream before any text', async () => {
    const t = await setup({
      doStream: emits(TEXT_START, { type: 'error', error: geminiError(429, 'quota') }),
    });

    expect((await t.post()).status).toBe(429);
    await t.expectNothingSaved();
  });

  it('returns 500 when the model finishes without any text', async () => {
    const t = await setup({ doStream: emits(finish()) });

    expect((await t.post()).status).toBe(500);
    await t.expectNothingSaved();
  });
});

describe('POST /api/generate — failure after the stream opens', () => {
  it.each([
    ['RATE_LIMIT', geminiError(429, 'secret quota detail')],
    ['MODEL_UNAVAILABLE', geminiError(503, 'secret capacity detail')],
    ['STREAM_INTERRUPTED', new Error('secret socket detail')],
  ])('ends with a single %s error event and saves nothing', async (code, error) => {
    const t = await setup({ doStream: emits(TEXT_START, delta('partial'), { type: 'error', error }) });

    const res = await t.post();
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(parseEvents(body)).toEqual([
      { type: 'start' },
      { type: 'text-start', id: 'copy' },
      { type: 'text-delta', id: 'copy', delta: 'partial' },
      { type: 'error', errorText: code },
      '[DONE]',
    ]);
    expect(body).not.toContain('secret');
    expect(t.logged).toHaveBeenCalledWith(expect.any(String), error);
    await t.expectNothingSaved();
  });

  it.each(['length', 'content-filter'] as const)(
    'treats finish reason "%s" as interrupted',
    async (reason) => {
      const t = await setup({ doStream: emits(TEXT_START, delta('partial'), TEXT_END, finish(reason)) });

      const events = parseEvents(await (await t.post()).text());

      expect(events.slice(-2)).toEqual([
        { type: 'error', errorText: 'STREAM_INTERRUPTED' },
        '[DONE]',
      ]);
      expect(events).not.toContainEqual({ type: 'finish' });
      await t.expectNothingSaved();
    },
  );
});

describe('POST /api/generate — client abort', () => {
  it('request abort mid-stream reaches the model call and saves nothing', async () => {
    const t = await setup({ doStream: hangsAfterFirstDelta });
    const client = new AbortController();

    const res = await t.post({}, client.signal);
    client.abort();
    const body = await res.text();

    expect(t.model.doStreamCalls[0].abortSignal?.aborted).toBe(true);
    expect(body).not.toContain('"finish"');
    expect(body).not.toContain('"error"');
    await t.expectNothingSaved();
    expect(t.logged).not.toHaveBeenCalled();
  });

  it('cancelling the response body reaches the model call and saves nothing', async () => {
    const t = await setup({ doStream: hangsAfterFirstDelta });

    const res = await t.post();
    await res.body!.cancel();

    await vi.waitFor(() => expect(t.model.doStreamCalls[0].abortSignal?.aborted).toBe(true));
    // Let the route's read loop observe the abort before checking it stayed quiet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await t.expectNothingSaved();
    expect(t.logged).not.toHaveBeenCalled();
  });

  it('abort before the first delta reaches the model call and saves nothing', async () => {
    const t = await setup({
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream<ModelPart>({
          start(controller) {
            abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason));
          },
        }),
      }),
    });
    const client = new AbortController();

    const pending = t.post({}, client.signal);
    await vi.waitFor(() => expect(t.model.doStreamCalls).toHaveLength(1));
    client.abort();

    expect((await pending).status).toBe(499);
    expect(t.model.doStreamCalls[0].abortSignal?.aborted).toBe(true);
    await t.expectNothingSaved();
  });
});
