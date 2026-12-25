# Snaplist V1.0 (SaaS Ready) — Engineering Check List

**Architecture Decision:** Next.js 16 App Router + Serverless + Parallel SSE Streaming
**Infrastructure:** Auth.js (OAuth) + Neon DB (Drizzle) + Cloudflare R2 (Storage) + Upstash Redis (Rate Limit) + Google Gemini (Gemini 3.1 Flash-Lite)

---

## 1. Core Functional Flow

We are expanding the original 4-stage MVP into a 5-stage pipeline that includes authentication and data persistence:

### Stage 0 — Auth & Claim
- Users enter the app. Anonymous users are assigned an `anonymousSessionId` stored in a `SameSite=Lax` Cookie.
- Users can log in via Google/GitHub OAuth. Upon the first login callback, a **Claim** process is triggered to transfer the historical data generated during the anonymous session to the current `user_id`.

### Stage 1 — Upload & Extract
- User drags and drops an image. **[Pre-action]** Triggers Upstash Redis rate-limit validation (3 times/day for anonymous, 20 times/day for logged-in users).
- Client-side performs hard compression (limiting max edge and file size) before uploading to `/api/extract`.
- Backend uses **Sharp** to validate the format, generate a thumbnail, and asynchronously upload to Cloudflare R2. Simultaneously, a `listings` record with a `pending` status is created in the database.
- Calls Google Gemini Vision (`gemini-3.1-flash-lite`) via `@ai-sdk/google` with `generateObject` to extract image metadata (brand, condition, suggested price, etc.) and returns it to the frontend.

### Stage 2 — Review & Smart Merge
- The frontend form displays the AI-extracted data alongside the thumbnail.
- **[Anti-Overwrite Mechanism]**: When merging the AI data, strictly skip any fields that the user has manually modified (marked as `isDirty: true`).

### Stage 3 — Parallel Generate
- User clicks "Generate". The frontend **aborts** any ongoing legacy network requests.
- Triggers parallel streaming APIs using `@ai-sdk/google` `streamText` with `gemini-3.1-flash-lite` to generate copy for three platforms (Rednote, Facebook, eBay). Each platform has its own **Server-Sent Events** connection (`text/event-stream`, consumed on the client by `useCompletion`). Only a stream that finishes successfully is written back to the `generatedCopies` field in the database. Wire contract: see §3.B.

### Stage 4 — Render & Dashboard
- The copy is rendered with a typewriter effect inside isolated `<ListingEditor>` components.
- **New Dashboard page**: Users can view their historically generated Listings (displaying thumbnails). A delete function is provided.

---

## 2. Database Schema (Drizzle ORM)

```typescript
import { pgTable, text, timestamp, uuid, jsonb, integer, index } from 'drizzle-orm/pg-core';
import { users } from './auth-schema'; // Relates to Auth.js users table

export const listings = pgTable('listings', {
  id: uuid('id').defaultRandom().primaryKey(),

  // Ownership: Supports anonymous usage, claimed after login
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  anonymousSessionId: text('anonymous_session_id'),

  // R2 Storage Keys: Decoupled from real URLs to prevent hotlinking and ease future CDN migrations
  originalImageKey: text('original_image_key'),
  thumbnailKey: text('thumbnail_key'),
  imageSize: integer('image_size'),

  // Async State Machine (Deadlock prevention)
  imageStatus: text('image_status').default('pending'), // 'pending' | 'uploaded' | 'processed' | 'failed'

  // Strongly Typed JSONB: Core product attributes and AI generated results
  metadata: jsonb('metadata').$type<{
    brand?: string; model?: string; condition?: string;
    category?: string; suggestedPrice?: number; notes?: string;
  }>(),
  generatedCopies: jsonb('generated_copies').$type<{
    Rednote?: { content: string };
    Facebook?: { content: string };
    eBay?: { content: string };
  }>(),

  status: text('status').default('draft'), // 'draft' | 'generated' | 'sold'

  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('listings_user_created_idx').on(table.userId, table.createdAt.desc()),
  userStatusIdx: index('listings_user_status_idx').on(table.userId, table.status),
  anonSessionIdx: index('listings_anon_session_idx').on(table.anonymousSessionId),
}));
```

> **Note (current build):** the live schema additionally carries a temporary `thumbnailBase64` column that inlines a 100×100 webp data URI. It is a pre-R2 placeholder so the dashboard has something to render before Cloudflare R2 lands; it is removed once R2 is wired in Phase 4. The `originalImageKey` / `thumbnailKey` fields above remain the Phase-4 target.

---

## 3. Core API Signatures (API Routes & Server Actions)

### A. `/api/extract` — Upload, Rate Limit & Feature Extraction
- **Pre-processing**: Interceptor executes Upstash Ratelimit. Returns a `429` status if exceeded.
- **Action**: Receives Base64 → Sharp generates Thumbnail → Concurrent streaming upload to Cloudflare R2 → Creates DB Draft record → Calls Gemini 3.1 Flash-Lite via `@ai-sdk/google` `generateObject` for feature extraction with Zod schema validation.
- **Returns**: `{ success, dbId, metadata }` (`thumbnailUrl` is the Phase-4/R2 target; pre-R2 the thumbnail is stored in the DB as a base64 data URI, not returned)

### B. `/api/generate` — Parallel SSE Generation

**Goal**: let the client reliably tell copy, completion, and failure apart, and fix the bug where an interrupted stream is treated as a success.

**Scope**: `/api/generate` and its consumer only. `/api/extract`, prompts, database schema, and page layout do not change. No unrelated refactoring.

- **Receives**: `POST { prompt, platform, dbId }` (unchanged) — the client serializes the reviewed metadata into `prompt` (via `useCompletion`); there is no separate `metadata` field on the wire
- **Action**: Validate input → check listing ownership → run `streamText` with the platform-specific prompt → wait for the first text delta → open the SSE response. After a successful finish, `after()` calls `persistGeneratedCopy`.
- **Returns**: `text/event-stream`, or a JSON error with a real HTTP status if anything fails before the stream opens

**Design decisions**

| Decision | Reason |
|---|---|
| Use the AI SDK UI Message Stream protocol, not custom events | It is standard SSE framing, and `useCompletion` parses it by default once `streamProtocol: 'text'` is removed. No new dependency. |
| Keep `fetch` + POST, not the browser's `EventSource` | `EventSource` only supports GET and would put the prompt in the URL. |
| One connection per platform, not one multiplexed stream | Preserves per-platform isolation, abort, and retry. |
| No automatic reconnect or `Last-Event-ID` resume | A reconnect would start a new, billable generation with different text. Retry stays a user action. |

**Behavior that must be preserved**

- The `200` response starts only after the first text delta; an upstream `429` / `503` before that returns its real HTTP status
- The ownership check runs before the model call
- Only complete, successful copy is saved, and the write runs inside `after()`
- The three platforms stay isolated: one failure never affects the others

**Failure UX**: hide the unfinished text and show the error with a Retry button. The Copy button is disabled in this state so hidden partial text cannot be copied. Retry is manual and generates from the beginning.

**Response headers**: the SDK's `UI_MESSAGE_STREAM_HEADERS` — including `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no` (disables nginx buffering), and `x-vercel-ai-ui-message-stream: v1`.

**Event sequence** — each event is one `data:` line followed by a blank line; the event type is inside the JSON, so there is no `event:` field:

```text
data: {"type":"start"}

data: {"type":"text-start","id":"copy"}

data: {"type":"text-delta","id":"copy","delta":"Samsung Galaxy"}

data: {"type":"text-delta","id":"copy","delta":" S21 - Good"}

data: {"type":"text-end","id":"copy"}

data: {"type":"finish"}

data: [DONE]
```

If generation fails after the stream opens, an `error` event replaces `text-end` and `finish`:

```text
data: {"type":"error","errorText":"STREAM_INTERRUPTED"}

data: [DONE]
```

**Outcomes**

| Outcome | Server | Client | Saved to DB |
|---|---|---|---|
| Invalid input / listing not owned | `400` / `404` JSON | `error` | No |
| Gemini fails before the first delta | `429` / `503` / `500` JSON | `error` | No |
| Model finishes without any text | `500` JSON | `error` | No |
| Gemini fails mid-stream, or finish reason is not `stop` | `error` event: `RATE_LIMIT`, `MODEL_UNAVAILABLE`, or `STREAM_INTERRUPTED` | `error` | No |
| Connection closes without `finish` or `error` | — | `error` | Depends on whether the server had already finished |
| Client aborts (regenerate / unmount) | Cancel the Gemini call | No status change | No |
| Success | `finish`, then `[DONE]` | `success` | Yes, via `after()` |

**Implementation notes**

- **Server**: read `result.fullStream`, not `textStream`. In the installed SDK (`ai@6.0.177`), `textStream` forwards only text deltas and drops `error` parts, so a Gemini failure can look like an empty, successful stream.
- **Server**: pass `request.signal` to `streamText` as `abortSignal`. Handle the `abort` part as a cancellation, never as a success.
- **Client**: `useCompletion` ignores `finish` and calls `onFinish` on any clean end of stream. Give it a `fetch` wrapper that passes bytes through and raises an error if the stream ends without a `finish` or `error` event.
- **Client**: `useCompletion` does not abort on unmount, and the editor's current cleanup only clears its stagger timer. Add an unmount cleanup that calls the latest `stop()`.
- **Server**: remove the `[ERROR: ...]` text sentinel. Errors travel only as events and never become part of the listing copy.

**Files to change**: `api/generate/route.ts`, `lib/ai/generate-listing.ts`, `listing-editor.tsx`, a new client-side stream guard, a new Vitest file for the route, the two Playwright specs that mock `text/plain` (`copy-clip`, `platform-isolation`), the comments in `ownership.spec.ts`, and the README's streaming descriptions. No database migration is needed.

**Required automated tests** — model and database are mocked; only the existing `ownership.spec.ts` needs a development database

| Scenario | Vitest (route handler) | Playwright (mocked SSE in the browser) |
|---|---|---|
| Error mid-stream | Sends `error`, no `finish`; `persistGeneratedCopy` is not called | Partial text is hidden, the error is shown, and Retry succeeds |
| One platform fails mid-stream | — | The other two complete; `markListingAsGenerated` is not called |
| Normal completion | Sends `finish`; the `after()` callback saves the full copy once | Status is `success` with the full text |
| Connection closes without `finish` | — | Status is `error` and Retry is available, for both a clean close and a network error |
| Upstream `429` / `503` before the first delta | Returns that status as JSON; nothing is saved | — |
| Listing not owned | Returns `404`; the model is never called | Existing `ownership.spec.ts` |
| Client aborts | The abort signal reaches the model call; nothing is saved | — |

**Manual verification** — run the normal flow with real Gemini and a development database, using keys the developer puts in `.env.local`. Confirm that text arrives progressively, all three platforms reach `success`, and `generatedCopies` holds the full copy. Never point this at a production database.

**Done when**

- [ ] All required automated tests pass, along with type check, lint, and the existing Vitest suite
- [x] Chinese text and newlines survive, including when a network chunk splits a character or an event
- [ ] The manual verification above has been run
- [x] The README's streaming sections describe SSE, and the "not yet implemented" note above is removed

### C. Server Action: `claimAnonymousListings`
- **Status: NOT YET IMPLEMENTED (Phase 2 — Auth).** `auth-schema.ts` is currently only a `users` stub; no claim action exists yet. Planned design below.
- **Action**: Triggered by the OAuth callback. Finds records in the database where `anonymousSessionId` matches the current Cookie and `userId` is null, then updates the `userId` to the currently logged-in user's ID.

---

## 4. Hard Constraints

These are the absolute bottom lines that must be adhered to during development. They are also excellent Senior-level architectural considerations to highlight during interviews:

### [Backend & DevOps Constraints]

**Fail-Open Rate Limiting**
Calls to Upstash Redis MUST be wrapped in a `try/catch` block. If Redis times out (>1.5s) or throws an error, it must **Fail-Open** (allow the request through). A core business function cannot be brought down simply because an edge caching node fails.

**Two-Phase Deletion Contract**
Never rely solely on the database's `onDelete: 'cascade'`. When deleting a historical record, the code MUST first call the AWS S3 SDK to delete the `originalImageKey` and `thumbnailKey` in Cloudflare R2. Only after R2 confirms successful deletion should the `DELETE FROM listings` query be executed. This prevents accumulating exorbitant "zombie storage" costs.

**Runtime Zod Parsing**
Drizzle's JSONB `$type<>` is only a compile-time illusion. Before rendering the `metadata` fetched from the database on the frontend, it MUST pass through a Zod schema parse to prevent dirty historical data from causing a frontend white-screen crash.

**Sharp Deployment Configuration (Vercel Build Limits)**
You MUST configure `serverComponentsExternalPackages: ['sharp']` in `next.config.js`, and set `memory: 1024` and `maxDuration: 30` in `vercel.json` for the relevant functions to prevent OOM errors and timeouts.

**SSE Terminal Event Contract**
Every `/api/generate` stream that the client has not aborted MUST end with exactly one `finish` or `error` event, followed by `[DONE]`. Only `finish` counts as success: partial, failed, or aborted output MUST NOT be saved to `generatedCopies`. `errorText` MUST be a stable code — raw provider errors are logged on the server and never sent to the browser.

**Gemini Rate Limit Awareness**
`gemini-3.1-flash-lite` free tier has strict limits (RPM: 5, RPD: 20). Production deployment should either upgrade to paid tier OR implement application-level request queuing. Anonymous users should be limited at the Upstash layer BEFORE hitting Gemini to avoid burning quota.

### [Frontend & UI Constraints]

**State Isolation & Localized Streaming**
The SSE connection and its generation state (`content`, `isLoading`) MUST be locked entirely within the bottom-level `<ListingEditor>` component. Hoisting the typewriter effect state to a global Store or parent Page is strictly prohibited to prevent page-level render avalanches (unnecessary re-renders).

**Asynchronous State Machine Healing**
When the frontend fetches historical records, if it detects `imageStatus === 'pending'` and the `updatedAt` is older than 2 minutes, the UI MUST render a "Processing Failed" state and provide a retry button. Do not leave the user stuck in an infinite loading spinner.

**Dirty State Form Protection**
If the AI extraction API takes a long time, and the user has already manually modified a form field (e.g., Price), the JSON returned by the AI MUST undergo a deep comparison. It must drop/ignore any fields that have been marked as `isDirty: true` to prevent overwriting user input.

---

## 5. SSE Design Exploration (Non-Binding)

Alternatives and risks considered for `/api/generate`. **§3.B remains the approved design**; nothing in this section is in scope until it is moved there.

### 5.1 Options

**A. Fast iteration — one SDK stream per platform (selected)**
Three POST requests, each returning the AI SDK's SSE format to its own `useCompletion`. Smallest change; isolation, abort, and retry come naturally. A lost connection means generating again.

**B. Performance first — one multiplexed stream**
One POST starts all three model calls on the server, and every event carries a `platform` field. This means one function invocation and one ownership check instead of three, plus server control over model concurrency. However, one HTTP status cannot represent three upstream results, so a per-platform `429` / `503` would have to become an event. That breaks a required behavior in §3.B. It also needs a custom client parser and a separate path for single-platform retry. Model latency is likely to dominate, so any speed gain must be measured first.

**C. Extensibility first — durable job plus replayable events**
POST creates a job and returns a `runId`. A background worker calls the model and appends numbered events to a store such as Redis Streams; a GET endpoint streams them and resumes from `Last-Event-ID`. Generation survives refreshes and network changes, and several devices can watch one run. The cost is a worker, event storage and expiry, job states, idempotency, and explicit cancellation, since closing the page no longer stops the job.

**D. Simplicity first — no streaming**
Each platform returns one complete JSON response. Partial output cannot exist, so the original bug disappears without a protocol. The cost is losing the typewriter effect and waiting longer before anything appears. Useful as the baseline that streaming must justify itself against.

| | A. Per-platform | B. Multiplexed | C. Durable job | D. No streaming |
|---|---|---|---|---|
| Change size | Small | Medium | Large | Small |
| New infrastructure | None | None | Worker + event store | None |
| Live text | Yes | Yes | Yes | No |
| Real HTTP status per platform | Yes | No | No, reported as job state | Yes |
| Platform isolation | Strong | Must be built | Strong | Strong |
| Resume after disconnect | No | No | Yes | No |
| Meets every §3.B requirement | Yes | No | No | No |

**When to revisit A**
- Move to **C** if users often lose runs to refreshes or mobile network changes, or if generation must continue in the background.
- Move to **B** if measurements show that invocation count or connection limits are a real bottleneck.

### 5.2 Blind Spots

Found by reading the current code; none has been reproduced at runtime.

| Risk | Why it happens | Suggested handling |
|---|---|---|
| **Generation has no quota** | Only `/api/extract` calls `checkRateLimit`. The owner of one listing can call `/api/generate` without limit, and `prompt` has no maximum length. | High priority, separate change: add a generation limit and a prompt length cap |
| **Hidden retries burst the quota** | `streamText` is set to `maxRetries: 1` (the SDK default is 2), so one click can still cause up to 6 model requests against the 5 RPM limit noted in §4. | Reduced from 9, not eliminated. Use a paid tier or request queuing in production, as §4 requires |
| **Row marked `generated` without its copy** | The client calls `markListingAsGenerated` after `finish`, while the copy is saved separately in `after()`. If that save fails, the status is wrong. | Later: derive the status on the server from the saved copies |
| **Failed regeneration keeps old copy** | A failed run saves nothing, so the dashboard still shows the previous version. | Acceptable for now; explain it in the UI if users are confused |
| **Late write overwrites newer copy** | Saves have no run ID, so the last one to arrive wins. Unlikely, but possible when a retry follows a lost connection. | Later: store a `runId` and reject older writes |
| **Function timeout cuts the stream** | §4 requires `maxDuration`, but the repository does not configure it. The stream may end without `finish`. | The client guard in §3.B detects it; set `maxDuration` separately |

### 5.3 Runtime Considerations

- **Memory**: reading `fullStream` splits the SDK's stream in two, and the unread half stays buffered until the run ends. This is negligible for short listings, but it is a reason to cap output length.
- **Backpressure**: the current route pushes from `start()` without checking whether the client is keeping up. Producing events from `pull()` lets a slow client slow the reader.
- **Rendering**: every delta re-renders the whole accumulated text. If long copy stutters, measure first, then try `experimental_throttle` on `useCompletion`.
- **Connections**: over HTTP/1.1, browsers allow about 6 connections per host, so two generating tabs can use them all. HTTP/2 avoids this.
- **Device state**: phones may suspend a background tab or switch networks mid-stream. Option A reports the lost connection as a failure; only option C can resume.

### 5.4 Possible Extensions

| Extension | Fits A? | What it needs |
|---|---|---|
| Stop button | Yes | Expose the existing `stop()` and add a "stopped" state |
| Show progress such as "retrying" or "queued" | Partly | Extra events; anything before the first delta conflicts with the delayed `200` rule |
| Token usage and time-to-first-delta metrics | Yes | Server-side logging from the finish data |
| Rewrite with instructions ("shorter", "more formal") | Yes | A new request field and prompt rules |
| Version history for each platform | Yes | Schema change; pairs well with `runId` |
| Resume, background runs, multi-device viewing | No | Option C |
