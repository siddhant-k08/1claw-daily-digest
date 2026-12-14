import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDotEnv, parseBoolEnv, requireEnv } from './src/env.mjs';
import { GEMINI_MODEL, summarizeHeadlinesWithGemini } from './src/gemini.mjs';
import { fetchTopHeadlines } from './src/news.mjs';
import { OneClawClient } from './src/oneclaw.mjs';
import { createLogger, printBanner, SecretMasker } from './src/terminal.mjs';

const SECRET_PATH_NEWS = 'api-keys/news';
const SECRET_PATH_GEMINI = 'api-keys/gemini';

/**
 * Replace em-dashes if an external API includes them in generated text.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeText(text) {
  return String(text ?? '').replaceAll('\u2014', ' - ');
}

/**
 * Render the Markdown daily digest for both $GITHUB_STEP_SUMMARY and digests/YYYY-MM-DD.md.
 *
 * @param {{
 *   dateStr: string,
 *   topic: string,
 *   provider: string,
 *   articles: Array<{ index: number, title: string, url: string, source: string, publishedAt: string }>,
 *   summaries: Array<{ headline: string, three_bullets: [string, string, string], why_it_matters: string }>,
 *   masker: SecretMasker,
 * }} options
 * @returns {string}
 */
export function formatDigestMarkdown({
  dateStr,
  topic,
  provider,
  articles,
  summaries,
  masker,
}) {
  const lines = [
    `# Daily AI Digest: ${sanitizeText(topic)} (${dateStr})`,
    '',
    `> Generated with **Gemini (${GEMINI_MODEL})**, news provider \`${provider}\`, and runtime secrets gated by **1Claw**.`,
    '',
    `Top ${articles.length} headlines summarized below:`,
    '',
  ];

  articles.forEach((article, idx) => {
    const summary = summaries[idx];
    const headline = sanitizeText(summary?.headline || article.title);
    const bullets = summary?.three_bullets || [];
    const whyItMatters = sanitizeText(summary?.why_it_matters || '');
    const sourceMeta = [article.source, article.publishedAt].filter(Boolean).join(' | ');

    lines.push(`## ${idx + 1}. ${headline}`);
    if (article.url) {
      lines.push(`Source: [${sanitizeText(sourceMeta || 'Link')}](${article.url})`);
    } else if (sourceMeta) {
      lines.push(`Source: ${sanitizeText(sourceMeta)}`);
    }
    lines.push('');

    for (const bullet of bullets) {
      lines.push(`- ${sanitizeText(bullet)}`);
    }
    lines.push('');
    lines.push(`**Why it matters:** ${whyItMatters}`);
    lines.push('');
  });

  return masker.mask(lines.join('\n'));
}

export async function runDigest() {
  printBanner();
  loadDotEnv();

  const masker = new SecretMasker();
  const log = createLogger(masker);

  // Register any pre-injected secret env vars immediately so nothing can log them.
  masker.register(process.env.ONECLAW_API_KEY);
  masker.register(process.env.ONECLAW_AGENT_API_KEY);
  masker.register(process.env.NEWS_API_KEY);
  masker.register(process.env.GEMINI_API_KEY);

  let oneclawClient = null;
  let injectedByAction = false;

  try {
    let newsApiKey = process.env.NEWS_API_KEY?.trim() || '';
    let geminiApiKey = process.env.GEMINI_API_KEY?.trim() || '';

    if (newsApiKey && geminiApiKey) {
      injectedByAction = true;
      log.step('1Claw', 'Using masked NEWS_API_KEY and GEMINI_API_KEY injected by 1claw-action.');
    } else {
      requireEnv(['ONECLAW_API_KEY', 'ONECLAW_AGENT_ID', 'VAULT_ID']);

      const apiBase = process.env.ONECLAW_API_BASE?.trim() || 'https://api.1claw.co';
      const vaultId = process.env.VAULT_ID.trim();

      oneclawClient = new OneClawClient({
        apiKey: process.env.ONECLAW_API_KEY,
        agentId: process.env.ONECLAW_AGENT_ID,
        apiBase,
        masker,
      });

      log.step('1Claw', `Authenticating agent and fetching ${SECRET_PATH_NEWS} and ${SECRET_PATH_GEMINI}...`);
      newsApiKey = await oneclawClient.getSecret(vaultId, SECRET_PATH_NEWS);
      geminiApiKey = await oneclawClient.getSecret(vaultId, SECRET_PATH_GEMINI);
      log.success('Fetched runtime API keys from 1Claw (JWT + secrets cached in memory).');
    }

    requireEnv(['DIGEST_TOPIC'], {
      DIGEST_TOPIC: process.env.DIGEST_TOPIC?.trim() || 'AI security',
    });

    if (!newsApiKey || !geminiApiKey) {
      throw new Error('Missing NEWS_API_KEY or GEMINI_API_KEY after 1Claw secret resolution.');
    }

    const topic = process.env.DIGEST_TOPIC?.trim() || 'AI security';
    const provider = process.env.NEWS_API_PROVIDER?.trim() || 'gnews';
    const dryRun = parseBoolEnv(process.env.DRY_RUN, false);
    const dateStr = new Date().toISOString().slice(0, 10);

    log.step('News', `Fetching top 10 headlines for "${topic}" via ${provider}...`);
    const articles = await fetchTopHeadlines({
      apiKey: newsApiKey,
      topic,
      provider,
      masker,
    });
    log.success(`Retrieved ${articles.length} headline(s).`);

    log.step('Gemini', `Summarizing ${articles.length} headlines with ${GEMINI_MODEL} (JSON mode)...`);
    const summaries = await summarizeHeadlinesWithGemini({
      apiKey: geminiApiKey,
      topic,
      articles,
      masker,
      onRetry(attempt, status, delayMs) {
        log.warn(
          `Gemini returned HTTP ${status}; retrying attempt ${attempt} in ${Math.round(delayMs / 1000)}s...`
        );
      },
    });
    log.success(`Generated ${summaries.length} structured JSON summaries.`);

    const markdown = formatDigestMarkdown({
      dateStr,
      topic,
      provider,
      articles,
      summaries,
      masker,
    });

    const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
    if (stepSummaryPath) {
      appendFileSync(stepSummaryPath, `${markdown}\n`, 'utf8');
      log.success(`Wrote summary to $GITHUB_STEP_SUMMARY.`);
    }

    if (dryRun) {
      log.warn('DRY_RUN=true: skipping write to digests/YYYY-MM-DD.md.');
      console.log('\n--- DRY RUN PREVIEW ---\n');
      console.log(markdown);
    } else {
      const outDir = path.resolve(process.cwd(), 'digests');
      mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, `${dateStr}.md`);
      writeFileSync(outFile, `${markdown}\n`, 'utf8');
      log.success(`Wrote digest file: digests/${dateStr}.md`);
    }
  } finally {
    const requestCount = oneclawClient ? oneclawClient.getRequestCount() : 0;
    const note = injectedByAction
      ? 'secrets provided by 1clawAI/1claw-action@v1'
      : 'local OneClawClient';
    log.counter(requestCount, note);
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runDigest().catch((err) => {
    const fallbackMasker = new SecretMasker();
    fallbackMasker.register(process.env.ONECLAW_API_KEY);
    fallbackMasker.register(process.env.ONECLAW_AGENT_API_KEY);
    fallbackMasker.register(process.env.NEWS_API_KEY);
    fallbackMasker.register(process.env.GEMINI_API_KEY);
    const log = createLogger(fallbackMasker);
    log.error(err?.message || String(err));
    process.exitCode = 1;
  });
}
