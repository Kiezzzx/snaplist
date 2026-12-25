import { after } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { createUIMessageStreamResponse, type UIMessageChunk } from 'ai';
import { db } from '@/lib/db';
import { listings } from '@/lib/db/schema';
import { getAnonSessionId } from '@/lib/session';
import { isPlatform } from '@/lib/platforms';
import { persistGeneratedCopy } from '@/lib/actions/listings';
import { streamListing } from '@/lib/ai/generate-listing';
import { classifyModelError } from '@/lib/ai/model-error';

interface GenerateRequestBody {
  prompt: string;
  platform: string;
  dbId?: string;
}

const TEXT_ID = 'copy';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = (await request.json()) as GenerateRequestBody;

    const prompt = body.prompt;
    const platform = body.platform;
    const dbId = body.dbId;

    if (!prompt || !platform || !dbId) {
      return Response.json(
        { error: 'Missing prompt, platform, or dbId' },
        { status: 400 }
      );
    }

    if (!isPlatform(platform)) {
      return Response.json(
        { error: 'Invalid platform' },
        { status: 400 }
      );
    }

    // Ownership guard BEFORE the Gemini call. dbId is fully client-controlled,
    // so a request naming someone else's listing must be rejected here — both
    // to close the IDOR write path and so a foreign/forged id never burns our
    // AI quota (mirrors /api/extract's cheap-guard-before-expensive-call order).
    // Resolve the session in the route handler where the cookie is guaranteed
    // readable, then thread it into persistGeneratedCopy — the after() callback
    // runs post-response, where request-scoped cookie APIs are unreliable.
    // 404 (not 403): stay consistent with the detail page and never act as an
    // existence oracle — "not yours" is indistinguishable from "doesn't exist".
    const sessionId = await getAnonSessionId();
    if (!sessionId) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    const [owned] = await db
      .select({ id: listings.id })
      .from(listings)
      .where(and(eq(listings.id, dbId), eq(listings.anonymousSessionId, sessionId)))
      .limit(1);
    if (!owned) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }

    // Cancels the model call when the client goes away, whether that surfaces as
    // the request aborting or as the response body being cancelled.
    const cancellation = new AbortController();
    const abortSignal = AbortSignal.any([request.signal, cancellation.signal]);

    // fullStream, not textStream: textStream drops `error` parts, which would
    // make a Gemini failure look like an empty, successful stream.
    const parts = streamListing(platform, prompt, abortSignal).fullStream.getReader();

    // Wait for the first text delta before committing to HTTP 200, so an
    // upstream failure up to that point still returns its real status.
    let firstDelta = '';
    while (!firstDelta) {
      const { done, value: part } = await parts.read();
      if (abortSignal.aborted) {
        // Nobody is listening any more; 499 = client closed request.
        return new Response(null, { status: 499 });
      }
      if (done || part.type === 'finish') throw new Error('Model finished without any text');
      if (part.type === 'error') throw part.error;
      if (part.type === 'text-delta') firstDelta = part.text;
    }

    let bodyCancelled = false;
    const stream = new ReadableStream<UIMessageChunk>({
      async start(controller) {
        let content = firstDelta;
        try {
          controller.enqueue({ type: 'start' });
          controller.enqueue({ type: 'text-start', id: TEXT_ID });
          controller.enqueue({ type: 'text-delta', id: TEXT_ID, delta: firstDelta });

          for (;;) {
            const { done, value: part } = await parts.read();
            if (abortSignal.aborted) break;
            if (done) throw new Error('Model stream ended without a finish part');
            if (part.type === 'error') throw part.error;
            if (part.type === 'text-delta') {
              content += part.text;
              controller.enqueue({ type: 'text-delta', id: TEXT_ID, delta: part.text });
            } else if (part.type === 'finish') {
              // 'length', 'content-filter', etc. mean the copy is incomplete.
              if (part.finishReason !== 'stop') {
                throw new Error(`Model stopped early: ${part.finishReason}`);
              }
              // Only complete copy reaches this point. `after` extends the
              // serverless function's lifetime past response completion.
              after(async () => {
                try {
                  await persistGeneratedCopy(dbId, platform, content, sessionId);
                } catch (dbErr) {
                  console.error(`Failed to persist ${platform} copy for ${dbId}:`, dbErr);
                }
              });
              controller.enqueue({ type: 'text-end', id: TEXT_ID });
              controller.enqueue({ type: 'finish' });
              break;
            }
          }
        } catch (err) {
          // A cancelled client can't receive an event, and it isn't a failure.
          if (!abortSignal.aborted) {
            console.error('Generate stream mid-stream error:', err);
            // Only the stable code goes out; the raw error stays in the log.
            controller.enqueue({ type: 'error', errorText: classifyModelError(err).code });
            // Stop a model call that may still be running behind the failure.
            cancellation.abort();
          }
        }
        // Already closed if the body was cancelled; closing it again would throw.
        if (!bodyCancelled) controller.close();
      },
      cancel() {
        bodyCancelled = true;
        cancellation.abort();
      },
    });

    // Adds the SSE framing, the trailing [DONE] and UI_MESSAGE_STREAM_HEADERS.
    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    console.error('Generate API error:', error);
    const { status, code } = classifyModelError(error);
    if (code === 'RATE_LIMIT') {
      return Response.json(
        { error: 'Rate limit exceeded. Please wait and try again.' },
        { status }
      );
    }
    if (code === 'MODEL_UNAVAILABLE') {
      return Response.json(
        { error: 'Model temporarily unavailable. Please retry.' },
        { status }
      );
    }
    return Response.json(
      { error: 'Generation failed' },
      { status }
    );
  }
}
