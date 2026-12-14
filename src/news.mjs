const MAX_HEADLINES = 10;

/**
 * Fetch the top 10 headlines for a topic from a supported free news API.
 * Defaults to GNews (https://gnews.io), with optional support for NewsAPI and NewsData.
 *
 * @param {{
 *   apiKey: string,
 *   topic?: string,
 *   provider?: string,
 *   masker?: import('./terminal.mjs').SecretMasker,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<Array<{
 *   index: number,
 *   title: string,
 *   description: string,
 *   url: string,
 *   source: string,
 *   publishedAt: string,
 * }>>}
 */
export async function fetchTopHeadlines({
  apiKey,
  topic = 'AI security',
  provider = 'gnews',
  masker,
  fetchImpl = fetch,
}) {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('NEWS_API_KEY is empty. Ensure api-keys/news is configured in 1Claw.');
  }

  const normalizedProvider = provider.trim().toLowerCase();
  const cleanTopic = topic.trim() || 'AI security';

  let url;
  const headers = { Accept: 'application/json' };

  if (normalizedProvider === 'gnews') {
    url = `https://gnews.io/api/v4/search?q=${encodeURIComponent(cleanTopic)}&lang=en&max=${MAX_HEADLINES}&apikey=${encodeURIComponent(apiKey)}`;
  } else if (normalizedProvider === 'newsapi') {
    url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(cleanTopic)}&pageSize=${MAX_HEADLINES}&sortBy=publishedAt&language=en`;
    headers['X-Api-Key'] = apiKey;
  } else if (normalizedProvider === 'newsdata') {
    url = `https://newsdata.io/api/1/latest?apikey=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(cleanTopic)}&language=en&size=${MAX_HEADLINES}`;
  } else {
    throw new Error(
      `Unsupported NEWS_API_PROVIDER "${provider}". Supported providers: gnews, newsapi, newsdata.`
    );
  }

  const response = await fetchImpl(url, { method: 'GET', headers });
  if (!response.ok) {
    const rawBody = await response.text();
    const safeBody = masker ? masker.mask(rawBody) : '[redacted]';
    throw new Error(
      `News API (${normalizedProvider}) returned HTTP ${response.status}: ${safeBody || response.statusText}`
    );
  }

  const payload = await response.json();
  const rawArticles = normalizedProvider === 'newsdata' ? payload?.results : payload?.articles;

  if (!Array.isArray(rawArticles) || rawArticles.length === 0) {
    throw new Error(`News API (${normalizedProvider}) returned 0 headlines for topic "${cleanTopic}".`);
  }

  return rawArticles.slice(0, MAX_HEADLINES).map((item, idx) => ({
    index: idx + 1,
    title: String(item.title || 'Untitled').trim(),
    description: String(item.description || item.content || '').trim(),
    url: String(item.url || item.link || '').trim(),
    source: String(item.source?.name || item.source_name || item.source_id || 'Unknown').trim(),
    publishedAt: String(item.publishedAt || item.pubDate || '').trim(),
  }));
}
