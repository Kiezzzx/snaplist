import { test, expect, type Page } from '@playwright/test';
import { uploadFixture } from './helpers';

// Client side of the /api/generate SSE contract (ECL §3.B): only `finish` counts
// as success; every other ending hides the partial text and offers Retry.
//
// window.fetch is patched in the page because these cases depend on HOW a body
// ends (clean close vs. network error) and on exact byte boundaries, neither of
// which route.fulfill can express. Each test installs its own mock.

type Ending = 'finish' | 'error-event' | 'clean-close' | 'network-error' | 'hang' | 'http-429';

// Newlines, multi-byte characters and an emoji: all must survive the wire.
const FULL_TEXT = '出一个 Samsung Galaxy S21\n\n九成新，屏幕无划痕 📱\n自提或邮寄';
const PARTIAL_TEXT = '出一个 Samsung';

interface MockOptions {
  /** How Facebook's successive requests end; the last entry repeats. */
  facebook: Ending[];
  /** Same for the other two; they always finish by default. */
  ebay?: Ending[];
  rednote?: Ending[];
  /** Bytes per network chunk. */
  chunkSize?: number;
}

/** Platforms of the /api/generate requests seen by the mock, in order. */
interface GenerationLog {
  startedGenerations: string[];
  abortedGenerations: string[];
}

async function installFetchMock(
  page: Page,
  { facebook, ebay = ['finish'], rednote = ['finish'], chunkSize = 4096 }: MockOptions,
) {
  await page.addInitScript(
    ({ facebook, ebay, rednote, chunkSize, fullText, partialText }) => {
      const realFetch = window.fetch.bind(window);
      const endings: Record<string, Ending[]> = { Facebook: facebook, eBay: ebay, Rednote: rednote };
      const w = window as unknown as GenerationLog;
      w.startedGenerations = [];
      w.abortedGenerations = [];

      window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        if (url.includes('/api/extract')) {
          return Response.json({
            success: true,
            dbId: 'test-db-id',
            metadata: {
              category: 'Electronics', brand: 'Samsung', model: 'Galaxy S21',
              condition: 'Good', price: '250',
            },
          });
        }
        if (!url.includes('/api/generate')) return realFetch(input, init);

        const { platform } = JSON.parse(init?.body as string);
        init?.signal?.addEventListener('abort', () => w.abortedGenerations.push(platform));
        const calls = w.startedGenerations.filter((p) => p === platform).length;
        w.startedGenerations.push(platform);
        const ending = endings[platform][Math.min(calls, endings[platform].length - 1)];

        if (ending === 'http-429') {
          return Response.json(
            { error: 'Rate limit exceeded. Please wait and try again.' },
            { status: 429 },
          );
        }

        const events: object[] = [
          { type: 'start' },
          { type: 'text-start', id: 'copy' },
          { type: 'text-delta', id: 'copy', delta: partialText },
        ];
        if (ending === 'finish') {
          events.push(
            { type: 'text-delta', id: 'copy', delta: fullText.slice(partialText.length) },
            { type: 'text-end', id: 'copy' },
            { type: 'finish' },
          );
        } else if (ending === 'error-event') {
          events.push({ type: 'error', errorText: 'STREAM_INTERRUPTED' });
        }
        let body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
        if (ending === 'finish' || ending === 'error-event') body += 'data: [DONE]\n\n';
        const bytes = new TextEncoder().encode(body);

        return new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < bytes.length; i += chunkSize) {
                controller.enqueue(bytes.slice(i, i + chunkSize));
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              if (ending === 'hang') {
                // Like the real fetch: aborting the request errors its body.
                const signal = init?.signal;
                signal?.addEventListener('abort', () => controller.error(signal.reason));
                return;
              }
              // Leave the partial text on screen for a moment before failing.
              await new Promise((resolve) => setTimeout(resolve, 100));
              if (ending === 'network-error') controller.error(new TypeError('network error'));
              else controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }) as typeof window.fetch;
    },
    { facebook, ebay, rednote, chunkSize, fullText: FULL_TEXT, partialText: PARTIAL_TEXT },
  );
}

const generationLog = (page: Page): Promise<GenerationLog> =>
  page.evaluate(() => {
    const { startedGenerations, abortedGenerations } = window as unknown as GenerationLog;
    return { startedGenerations, abortedGenerations };
  });

async function generate(page: Page) {
  await page.goto('/');
  await uploadFixture(page);
  await expect(page.locator('#condition')).toHaveValue('Good', { timeout: 15_000 });
  await page.getByRole('button', { name: 'GENERATE LISTINGS' }).click();
}

const status = (page: Page, name: string) => page.getByRole('status', { name });
// The visible platform's editor; the other two sit in display:none containers.
const editor = (page: Page) => page.locator('div.block').filter({ hasText: 'Platform' });

async function expectFailedState(page: Page) {
  await expect(status(page, 'Facebook: generation failed')).toBeVisible({ timeout: 15_000 });
  await expect(editor(page).getByText('Generation failed. Please try again.')).toBeVisible();
  await expect(editor(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(editor(page).getByText(PARTIAL_TEXT)).toHaveCount(0);
  await expect(editor(page).locator('textarea')).toHaveCount(0);
  await expect(editor(page).getByRole('button', { name: 'Copy' })).toBeDisabled();
}

test('normal completion reaches success with the full text', async ({ page }) => {
  await installFetchMock(page, { facebook: ['finish'] });
  await generate(page);

  for (const platform of ['Facebook', 'eBay', 'Rednote']) {
    await expect(status(page, `${platform}: generated`)).toBeVisible({ timeout: 15_000 });
  }
  await expect(editor(page).locator('textarea')).toHaveValue(FULL_TEXT);
  await expect(editor(page).getByRole('button', { name: 'Copy' })).toBeEnabled();
});

test('Chinese text and newlines survive chunks that split characters and events', async ({ page }) => {
  await installFetchMock(page, { facebook: ['finish'], chunkSize: 5 });
  await generate(page);

  await expect(status(page, 'Facebook: generated')).toBeVisible({ timeout: 15_000 });
  await expect(editor(page).locator('textarea')).toHaveValue(FULL_TEXT);
});

test('error event hides the partial text and Retry generates from the beginning', async ({ page }) => {
  await installFetchMock(page, { facebook: ['error-event', 'finish'] });
  await generate(page);
  await expectFailedState(page);

  await editor(page).getByRole('button', { name: 'Retry' }).click();

  await expect(status(page, 'Facebook: generated')).toBeVisible({ timeout: 15_000 });
  await expect(editor(page).locator('textarea')).toHaveValue(FULL_TEXT);
  await expect(editor(page).getByRole('button', { name: 'Copy' })).toBeEnabled();
});

test('a clean close without finish is an error, not a success', async ({ page }) => {
  await installFetchMock(page, { facebook: ['clean-close'] });
  await generate(page);
  await expectFailedState(page);
});

test('a network error mid-stream is an error', async ({ page }) => {
  await installFetchMock(page, { facebook: ['network-error'] });
  await generate(page);
  await expectFailedState(page);
});

test('leaving the page aborts all three generations still in flight', async ({ page }) => {
  await installFetchMock(page, { facebook: ['hang'], ebay: ['hang'], rednote: ['hang'] });
  await generate(page);
  // Every editor, hidden ones included, is showing text from an open stream.
  await expect(page.getByText(PARTIAL_TEXT)).toHaveCount(3, { timeout: 15_000 });
  expect((await generationLog(page)).abortedGenerations).toEqual([]);

  // Client-side navigation: the window, and with it the mock's record, survives.
  await page.getByRole('link', { name: 'View History' }).click();
  await page.waitForURL('**/dashboard');

  await expect
    .poll(async () => (await generationLog(page)).abortedGenerations.sort())
    .toEqual(['Facebook', 'Rednote', 'eBay']);
});

test('all platforms succeeding marks the listing as generated once', async ({ page }) => {
  // markListingAsGenerated is a server action: a POST with a `next-action` header
  // that carries only the id. updateListingMetadata also sends the metadata.
  let markCalls = 0;
  page.on('request', (req) => {
    if (req.method() !== 'POST' || !('next-action' in req.headers())) return;
    const body = req.postData() ?? '';
    if (body.includes('test-db-id') && !body.includes('Samsung')) markCalls++;
  });
  await installFetchMock(page, { facebook: ['finish'] });
  await generate(page);

  await expect.poll(() => markCalls, { timeout: 15_000 }).toBe(1);
  // Give an erroneous duplicate the chance to show up.
  await page.waitForTimeout(500);
  expect(markCalls).toBe(1);
});

test('a 429 shows the rate-limit message and leaves the other platforms alone', async ({ page }) => {
  await installFetchMock(page, { facebook: ['http-429'] });
  await generate(page);

  await expect(status(page, 'Facebook: generation failed')).toBeVisible({ timeout: 15_000 });
  await expect(
    editor(page).getByText('Rate limit reached. Please wait and try again.'),
  ).toBeVisible();
  await expect(status(page, 'eBay: generated')).toBeVisible({ timeout: 15_000 });
  await expect(status(page, 'Rednote: generated')).toBeVisible({ timeout: 15_000 });
});

test('regenerating during a retry cancels it and shows only the new text', async ({ page }) => {
  await installFetchMock(page, { facebook: ['error-event', 'hang', 'finish'] });
  await generate(page);
  await expectFailedState(page);
  // REGENERATE stays disabled until every platform of the first run has settled.
  await expect(status(page, 'eBay: generated')).toBeVisible({ timeout: 15_000 });
  await expect(status(page, 'Rednote: generated')).toBeVisible({ timeout: 15_000 });
  await editor(page).getByRole('button', { name: 'Retry' }).click();
  await expect(editor(page).getByText(PARTIAL_TEXT)).toBeVisible();

  await page.getByRole('button', { name: 'REGENERATE' }).click();

  await expect(status(page, 'Facebook: generated')).toBeVisible({ timeout: 15_000 });
  await expect(editor(page).locator('textarea')).toHaveValue(FULL_TEXT);
  expect((await generationLog(page)).abortedGenerations).toEqual(['Facebook']);
});

test('Retry is unavailable while a regeneration is waiting for its staggered start', async ({ page }) => {
  await installFetchMock(page, { facebook: ['finish'], ebay: ['error-event', 'finish'] });
  await generate(page);
  await expect(status(page, 'eBay: generation failed')).toBeVisible({ timeout: 15_000 });
  await expect(status(page, 'Rednote: generated')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button').filter({ hasText: '02' }).filter({ hasText: 'eBay' }).click();
  await expect(editor(page).getByRole('button', { name: 'Retry' })).toBeVisible();

  // Runs inside the page: eBay starts only 250ms after the click, too short a
  // window to hit reliably from the test process.
  await page.evaluate(async () => {
    const button = (label: string) =>
      [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    button('REGENERATE')!.click();
    await nextFrame();
    await nextFrame();
    button('Retry')?.click();
  });

  await expect(status(page, 'eBay: generated')).toBeVisible({ timeout: 15_000 });
  await expect(status(page, 'Rednote: generated')).toBeVisible({ timeout: 15_000 });
  await expect(editor(page).locator('textarea')).toHaveValue(FULL_TEXT);
  // One request per run; a second one in the same run is the duplicate.
  const { startedGenerations } = await generationLog(page);
  expect(startedGenerations.filter((p) => p === 'eBay')).toHaveLength(2);
});
