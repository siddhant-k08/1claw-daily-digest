export const GEMINI_MODEL = 'gemini-3.1-flash-lite';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const RETRYABLE_STATUSES = new Set([500, 503]);

/**
 * Sleep helper used strictly for 500/503 retries.
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Summarize headlines using Gemini (gemini-3.1-flash-lite) with strict JSON output.
 * Retries ONLY on HTTP 500 or 503. Never retries on 429 or any other status code.
 *
 * @param {{
 *   apiKey: string,
 *   topic: string,
 *   articles: Array<{ index: number, title: string, description: string, url: string, source: string, publishedAt: string }>,
 *   masker?: import('./terminal.mjs').SecretMasker,
 *   fetchImpl?: typeof fetch,
 *   maxRetries?: number,
 *   baseDelayMs?: number,
 *   onRetry?: (attempt: number, status: number, delayMs: number) => void,
 * }} options
 * @returns {Promise<Array<{ headline: string, three_bullets: [string, string, string], why_it_matters: string }>>}
 */
export async function summarizeHeadlinesWithGemini({
  apiKey,
  topic,
  articles,
  masker,
  fetchImpl = fetch,
  maxRetries = 2,
  baseDelayMs = 2000,
  onRetry,
}) {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('GEMINI_API_KEY is empty. Ensure api-keys/gemini is configured in 1Claw.');
  }
  if (!Array.isArray(articles) || articles.length === 0) {
    throw new Error('At least one headline is required for Gemini summarization.');
  }

  const prompt = [
    `You are an AI security and technology briefing editor.`,
    `Summarize each of the following ${articles.length} news headlines on the topic "${topic}".`,
    `Return ONLY valid JSON matching the schema: an object with an "items" array containing exactly ${articles.length} summaries in the same order.`,
    `For each item:`,
    `- "headline": concise, clear headline (do not use em-dashes).`,
    `- "three_bullets": exactly 3 short factual bullet points summarizing the story (no em-dashes).`,
    `- "why_it_matters": 1 to 2 sentences explaining the practical impact for engineers or security teams (no em-dashes).`,
    ``,
    `Headlines:`,
    JSON.stringify(
      articles.map((a) => ({
        index: a.index,
        title: a.title,
        source: a.source,
        publishedAt: a.publishedAt,
        description: a.description,
      })),
      null,
      2
    ),
  ].join('\n');

  const requestBody = {
    contents: [
      {
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                headline: { type: 'STRING' },
                three_bullets: {
                  type: 'ARRAY',
                  items: { type: 'STRING' },
                },
                why_it_matters: { type: 'STRING' },
              },
              required: ['headline', 'three_bullets', 'why_it_matters'],
            },
          },
        },
        required: ['items'],
      },
      temperature: 0.2,
    },
  };

  let attempt = 0;
  while (true) {
    const response = await fetchImpl(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim(),
      },
      body: JSON.stringify(requestBody),
    });

    if (response.ok) {
      const payload = await response.json();
      const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof rawText !== 'string' || rawText.trim().length === 0) {
        throw new Error('Gemini returned an empty response payload.');
      }

      const parsed = JSON.parse(rawText);
      const items = Array.isArray(parsed) ? parsed : parsed?.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Gemini JSON response did not contain a valid items array.');
      }

      return items.map((entry, idx) => validateSummaryItem(entry, articles[idx]));
    }

    const status = response.status;
    const rawError = await response.text();
    const safeError = masker ? masker.mask(rawError) : rawError;

    // Retry ONLY on 500 or 503; never retry on 429 or any other status.
    if (RETRYABLE_STATUSES.has(status) && attempt < maxRetries) {
      attempt += 1;
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      if (onRetry) {
        onRetry(attempt, status, delayMs);
      }
      await sleep(delayMs);
      continue;
    }

    if (status === 429) {
      throw new Error(
        `Gemini API rate-limited (HTTP 429). Failing immediately without retry: ${safeError || response.statusText}`
      );
    }

    throw new Error(
      `Gemini API failed (HTTP ${status}): ${safeError || response.statusText}`
    );
  }
}

/**
 * Validate and normalize a single Gemini summary entry.
 * @param {any} entry
 * @param {{ title?: string }} [fallbackArticle]
 */
function validateSummaryItem(entry, fallbackArticle) {
  const headline = String(entry?.headline || fallbackArticle?.title || '').trim();
  const rawBullets = Array.isArray(entry?.three_bullets) ? entry.three_bullets : [];
  const threeBullets = rawBullets
    .map((b) => String(b || '').trim())
    .filter(Boolean)
    .slice(0, 3);

  while (threeBullets.length < 3) {
    threeBullets.push('Additional details unavailable in source summary.');
  }

  const whyItMatters = String(entry?.why_it_matters || '').trim();
  if (!headline || !whyItMatters) {
    throw new Error('Gemini JSON item is missing required headline or why_it_matters fields.');
  }

  return {
    headline,
    three_bullets: /** @type {[string, string, string]} */ (threeBullets),
    why_it_matters: whyItMatters,
  };
}
