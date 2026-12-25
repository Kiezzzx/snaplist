import { test, expect } from '@playwright/test';

// TC-26 — a listing ID the session doesn't own (here, a non-existent one) is
// indistinguishable from "not found": the detail page calls notFound() rather
// than leaking existence. The App Router streams the page shell first (so the
// document status is 200) and then resolves notFound(), swapping in Next's
// default not-found UI — assert on that UI, not the HTTP status.
test('foreign / non-existent listing ID returns 404', async ({ page }) => {
  await page.goto('/dashboard/00000000-0000-0000-0000-000000000000');

  await expect(
    page.getByText(/this page could not be found/i),
  ).toBeVisible({ timeout: 15_000 });
});

// IDOR write path — dbId in POST /api/generate is fully client-controlled.
// A dbId the current session doesn't own must be rejected at the entry guard,
// BEFORE Gemini runs and BEFORE any generatedCopies/status write. We use a
// random UUID (owned by no one) and assert:
//   1. HTTP 404 — same opacity as the read path; never an existence oracle.
//   2. The response is the JSON error, NOT an event stream — proof the
//      generate/persist path was never entered, i.e. no DB write occurred.
test('POST /api/generate with an un-owned dbId returns 404 and never writes', async ({ page }) => {
  // Navigate once so middleware issues this context a stable anon session
  // cookie; the request below then rides that session — for which the random
  // dbId is a foreign, non-existent row.
  await page.goto('/');

  const foreignDbId = '11111111-1111-4111-8111-111111111111';
  const res = await page.request.post('/api/generate', {
    data: { prompt: 'overwrite someone else’s listing', platform: 'eBay', dbId: foreignDbId },
  });

  expect(res.status()).toBe(404);
  // A successful generation streams text/event-stream; the guard instead returns the
  // JSON 404. Content-type proves we short-circuited before streaming/persisting.
  expect(res.headers()['content-type'] ?? '').toContain('application/json');
});
