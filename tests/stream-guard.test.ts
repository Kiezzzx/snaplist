// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchCompleteStream } from '../src/lib/ai/stream-guard';

// The guard must pass bytes through untouched and fail any body that ends
// before a `finish` or `error` event, however the network slices the chunks.

afterEach(() => vi.unstubAllGlobals());

const sse = (...events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

/** Runs the guard over `body`, delivered `chunkSize` bytes at a time. */
async function guarded(body: string, chunkSize: number): Promise<string> {
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    },
  });
  vi.stubGlobal('fetch', async () => new Response(stream));
  return (await fetchCompleteStream('/api/generate')).text();
}

describe('fetchCompleteStream', () => {
  // 1-byte chunks split every Chinese character and every event.
  it.each([1, 7, 4096])('passes a finished stream through in %i-byte chunks', async (size) => {
    const body = sse({ type: 'text-delta', delta: '九成新\n自提 📱' }, { type: 'finish' }) + 'data: [DONE]\n\n';
    expect(await guarded(body, size)).toBe(body);
  });

  it('accepts an error event as a proper ending', async () => {
    const body = sse({ type: 'error', errorText: 'RATE_LIMIT' });
    expect(await guarded(body, 5)).toBe(body);
  });

  it.each([
    ['without a terminal event', sse({ type: 'text-delta', delta: 'partial' })],
    ['with only [DONE]', 'data: [DONE]\n\n'],
    ['in the middle of the finish event', 'data: {"type":"finish"}'],
    ['when the copy itself mentions finish', sse({ type: 'text-delta', delta: '{"type":"finish"}' })],
    ['with no bytes at all', ''],
  ])('fails a stream that closes %s', async (_name, body) => {
    const error = await guarded(body, 5).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('STREAM_INTERRUPTED');
    // The editor matches these words to detect a cancel or a rate limit.
    expect((error as Error).message).not.toMatch(/abort|rate/i);
  });

  it('counts finish without [DONE] as success', async () => {
    const body = sse({ type: 'text-delta', delta: '九成新' }, { type: 'finish' });
    expect(await guarded(body, 5)).toBe(body);
  });

  it('keeps a user cancel mid-stream an AbortError', async () => {
    const client = new AbortController();
    // Like the real fetch: aborting the signal errors the body.
    vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse({ type: 'text-delta', delta: 'partial' })));
            init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason));
          },
        }),
      ),
    );
    const response = await fetchCompleteStream('/api/generate', { signal: client.signal });
    const reader = response.body!.getReader();
    await reader.read();

    client.abort();

    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps a user cancel before the response an AbortError', async () => {
    const cancelled = new DOMException('This operation was aborted', 'AbortError');
    vi.stubGlobal('fetch', async () => { throw cancelled; });
    await expect(fetchCompleteStream('/api/generate')).rejects.toBe(cancelled);
  });

  it('leaves non-2xx responses alone', async () => {
    const response = Response.json({ error: 'Rate limit exceeded.' }, { status: 429 });
    vi.stubGlobal('fetch', async () => response);
    expect(await fetchCompleteStream('/api/generate')).toBe(response);
  });
});
