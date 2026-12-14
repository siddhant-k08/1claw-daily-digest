import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDigestMarkdown, sanitizeText } from '../digest.mjs';
import { findLeaksInText } from '../scripts/leak-check.mjs';
import { parseBoolEnv, requireEnv } from '../src/env.mjs';
import { summarizeHeadlinesWithGemini } from '../src/gemini.mjs';
import { fetchTopHeadlines } from '../src/news.mjs';
import { OneClawClient } from '../src/oneclaw.mjs';
import { SecretMasker } from '../src/terminal.mjs';

test('SecretMasker masks registered secrets longest-first', () => {
  const masker = new SecretMasker();
  masker.register('ocv_short');
  masker.register('ocv_short_extended_token');

  const masked = masker.mask('Keys: ocv_short_extended_token and ocv_short');
  assert.equal(masked, 'Keys: [MASKED] and [MASKED]');
});

test('requireEnv fails fast with missing variable names', () => {
  assert.throws(
    () => requireEnv(['ONECLAW_API_KEY', 'VAULT_ID'], { ONECLAW_API_KEY: 'ocv_123' }),
    /Missing required environment variable\(s\): VAULT_ID/
  );
});

test('parseBoolEnv lowercases and trims input', () => {
  assert.equal(parseBoolEnv('  TRUE '), true);
  assert.equal(parseBoolEnv('false', true), false);
  assert.equal(parseBoolEnv(undefined, false), false);
});

test('OneClawClient caches JWT and secrets in memory and counts requests', async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/v1/auth/agent-token')) {
      return new Response(
        JSON.stringify({ access_token: 'jwt_secret_token_123', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/secrets/api-keys/news')) {
      return new Response(JSON.stringify({ value: 'news_secret_value_abc' }), { status: 200 });
    }
    if (url.includes('/secrets/api-keys/gemini')) {
      return new Response(JSON.stringify({ value: 'gemini_secret_value_xyz' }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const masker = new SecretMasker();
  const client = new OneClawClient({
    apiKey: 'ocv_agent_key_123',
    agentId: 'agent-uuid-1',
    masker,
    fetchImpl: mockFetch,
  });

  const news1 = await client.getSecret('vault-1', 'api-keys/news');
  const gemini1 = await client.getSecret('vault-1', 'api-keys/gemini');
  const news2 = await client.getSecret('vault-1', 'api-keys/news');

  assert.equal(news1, 'news_secret_value_abc');
  assert.equal(gemini1, 'gemini_secret_value_xyz');
  assert.equal(news2, 'news_secret_value_abc');
  // 1 auth call + 2 unique secret calls = 3 total requests
  assert.equal(client.getRequestCount(), 3);
  assert.equal(calls.length, 3);
  assert.equal(masker.mask('Leaked: jwt_secret_token_123 news_secret_value_abc'), 'Leaked: [MASKED] [MASKED]');
});

test('OneClawClient surfaces 403 policy denial clearly without leaking secret', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/v1/auth/agent-token')) {
      return new Response(JSON.stringify({ access_token: 'jwt_tok_999', expires_in: 3600 }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ error: 'policy denied for api-keys/prod-db' }), {
      status: 403,
    });
  };

  const masker = new SecretMasker();
  const client = new OneClawClient({
    apiKey: 'ocv_agent_key_999',
    agentId: 'agent-uuid-1',
    masker,
    fetchImpl: mockFetch,
  });

  await assert.rejects(
    () => client.getSecret('vault-1', 'api-keys/prod-db'),
    /1Claw policy denied read access to "api-keys\/prod-db".*\(HTTP 403\)/
  );
});

test('summarizeHeadlinesWithGemini retries on 500/503 and returns JSON summaries', async () => {
  let attempts = 0;
  const mockFetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response('Internal error', { status: 500 });
    }
    if (attempts === 2) {
      return new Response('Service unavailable', { status: 503 });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    items: [
                      {
                        headline: 'AI Model Sandboxing Standard Released',
                        three_bullets: ['Bullet one.', 'Bullet two.', 'Bullet three.'],
                        why_it_matters: 'Improves isolation for autonomous agent workloads.',
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );
  };

  const result = await summarizeHeadlinesWithGemini({
    apiKey: 'gem_test_key',
    topic: 'AI security',
    articles: [
      {
        index: 1,
        title: 'AI Model Sandboxing Standard Released',
        description: 'New isolation spec.',
        url: 'https://example.com/1',
        source: 'Example News',
        publishedAt: '2026-12-14T00:00:00Z',
      },
    ],
    fetchImpl: mockFetch,
    maxRetries: 2,
    baseDelayMs: 1,
  });

  assert.equal(attempts, 3);
  assert.equal(result.length, 1);
  assert.equal(result[0].three_bullets.length, 3);
  assert.equal(result[0].why_it_matters, 'Improves isolation for autonomous agent workloads.');
});

test('summarizeHeadlinesWithGemini never retries on 429', async () => {
  let attempts = 0;
  const mockFetch = async () => {
    attempts += 1;
    return new Response('Quota exceeded', { status: 429 });
  };

  await assert.rejects(
    () =>
      summarizeHeadlinesWithGemini({
        apiKey: 'gem_test_key',
        topic: 'AI security',
        articles: [
          {
            index: 1,
            title: 'Headline',
            description: 'Desc',
            url: 'https://example.com',
            source: 'Src',
            publishedAt: '2026-12-14',
          },
        ],
        fetchImpl: mockFetch,
        maxRetries: 2,
        baseDelayMs: 1,
      }),
    /HTTP 429.*without retry/
  );
  assert.equal(attempts, 1);
});

test('fetchTopHeadlines caps results at 10 and normalizes fields', async () => {
  const articles = Array.from({ length: 12 }, (_, i) => ({
    title: `Story ${i + 1}`,
    description: `Desc ${i + 1}`,
    url: `https://example.com/${i + 1}`,
    publishedAt: '2026-12-14T00:00:00Z',
    source: { name: 'SecWire' },
  }));

  const mockFetch = async () =>
    new Response(JSON.stringify({ articles }), { status: 200 });

  const result = await fetchTopHeadlines({
    apiKey: 'news_key_test',
    topic: 'AI security',
    fetchImpl: mockFetch,
  });

  assert.equal(result.length, 10);
  assert.equal(result[0].source, 'SecWire');
  assert.equal(result[9].index, 10);
});

test('formatDigestMarkdown masks secrets and strips em-dashes', () => {
  const masker = new SecretMasker();
  masker.register('super_secret_token_value');

  const md = formatDigestMarkdown({
    dateStr: '2026-12-14',
    topic: 'AI security',
    provider: 'gnews',
    articles: [
      {
        index: 1,
        title: 'Test',
        url: 'https://example.com',
        source: 'Example',
        publishedAt: '2026-12-14',
      },
    ],
    summaries: [
      {
        headline: 'Headline \u2014 Alert',
        three_bullets: ['Point 1', 'Point 2 with super_secret_token_value', 'Point 3'],
        why_it_matters: 'Important \u2014 verify masking.',
      },
    ],
    masker,
  });

  assert.equal(md.includes('\u2014'), false);
  assert.equal(md.includes('super_secret_token_value'), false);
  assert.equal(md.includes('[MASKED]'), true);
  assert.equal(sanitizeText('a\u2014b'), 'a - b');
});

test('findLeaksInText detects secret leaks without exposing secret value', () => {
  const secrets = [{ name: 'GEMINI_API_KEY', value: 'AIzaTestSecret12345' }];
  const clean = findLeaksInText('digest.md', 'Line 1\nLine 2 [MASKED]', secrets);
  assert.equal(clean.length, 0);

  const leaked = findLeaksInText('digest-run.log', 'ok\nkey=AIzaTestSecret12345\ndone', secrets);
  assert.deepEqual(leaked, [
    { source: 'digest-run.log', secretName: 'GEMINI_API_KEY', line: 2 },
  ]);
});
