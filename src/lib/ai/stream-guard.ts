// Client-side guard for /api/generate's SSE stream.
//
// useCompletion ignores `finish` and reports success on ANY clean end of the
// body, so a connection that is cut short (function timeout, proxy close) would
// look like complete copy. This fetch wrapper passes the bytes through untouched
// and fails the body if it ends before a `finish` or `error` event arrived.

function isTerminalEvent(event: string): boolean {
  if (!event.startsWith('data:')) return false;
  try {
    const type = (JSON.parse(event.slice('data:'.length)) as { type?: unknown } | null)?.type;
    return type === 'finish' || type === 'error';
  } catch {
    return false; // e.g. the literal [DONE]
  }
}

function requireTerminalEvent(): TransformStream<Uint8Array, Uint8Array> {
  // Streaming decode: a network chunk may split a multi-byte character.
  const decoder = new TextDecoder();
  let buffer = '';
  let terminated = false;

  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (terminated) return;
      buffer += decoder.decode(chunk, { stream: true });
      // The last piece is an event still in flight; keep it for the next chunk.
      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';
      terminated = events.some(isTerminalEvent);
    },
    flush() {
      if (!terminated) throw new Error('STREAM_INTERRUPTED');
    },
  });
}

export const fetchCompleteStream: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  // Errors before the stream opens are plain JSON; useCompletion handles them.
  if (!response.ok || !response.body) return response;
  return new Response(response.body.pipeThrough(requireTerminalEvent()), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};
