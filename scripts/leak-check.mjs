import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDotEnv } from '../src/env.mjs';
import { createLogger, SecretMasker } from '../src/terminal.mjs';

const DEFAULT_SECRET_ENV_NAMES = [
  'NEWS_API_KEY',
  'GEMINI_API_KEY',
  'ONECLAW_AGENT_API_KEY',
  'ONECLAW_API_KEY',
];

/**
 * Scan a text blob for any registered secret values without ever printing the secret.
 * @param {string} sourceLabel
 * @param {string} content
 * @param {Array<{ name: string, value: string }>} secrets
 * @returns {Array<{ source: string, secretName: string, line: number }>}
 */
export function findLeaksInText(sourceLabel, content, secrets) {
  const findings = [];
  if (!content || secrets.length === 0) return findings;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    for (const secret of secrets) {
      if (secret.value.length >= 4 && lineText.includes(secret.value)) {
        findings.push({
          source: sourceLabel,
          secretName: secret.name,
          line: i + 1,
        });
      }
    }
  }
  return findings;
}

/**
 * Fetch the completed GitHub Actions job log for the target job in the current run.
 * @param {{
 *   repo: string,
 *   runId: string,
 *   token: string,
 *   targetJobName: string,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ jobName: string, logText: string } | null>}
 */
export async function fetchGitHubJobLog({
  repo,
  runId,
  token,
  targetJobName = 'digest',
  fetchImpl = fetch,
}) {
  const jobsUrl = `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': '1claw-daily-digest-leak-check',
  };

  const jobsResp = await fetchImpl(jobsUrl, { headers });
  if (!jobsResp.ok) {
    throw new Error(`Failed to list workflow jobs (HTTP ${jobsResp.status})`);
  }

  const jobsJson = await jobsResp.json();
  const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];
  const targetJob = jobs.find((j) => j.name === targetJobName) || jobs[0];
  if (!targetJob) return null;

  const logUrl = `https://api.github.com/repos/${repo}/actions/jobs/${targetJob.id}/logs`;
  const logResp = await fetchImpl(logUrl, { headers });
  if (!logResp.ok) {
    throw new Error(`Failed to download log for job "${targetJob.name}" (HTTP ${logResp.status})`);
  }

  return {
    jobName: targetJob.name,
    logText: await logResp.text(),
  };
}

/**
 * Collect default local files to inspect for secret leaks.
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function collectTargetFiles(cwd = process.cwd()) {
  const files = [];
  const runLog = path.join(cwd, 'digest-run.log');
  if (existsSync(runLog)) {
    files.push(runLog);
  }

  const digestsDir = path.join(cwd, 'digests');
  if (existsSync(digestsDir)) {
    for (const entry of readdirSync(digestsDir)) {
      if (entry.endsWith('.md')) {
        files.push(path.join(digestsDir, entry));
      }
    }
  }

  return files;
}

export async function runLeakCheck() {
  loadDotEnv();
  const masker = new SecretMasker();
  const log = createLogger(masker);

  const secrets = DEFAULT_SECRET_ENV_NAMES.map((name) => ({
    name,
    value: (process.env[name] || '').trim(),
  })).filter((entry) => entry.value.length >= 4);

  for (const s of secrets) {
    masker.register(s.value);
  }

  if (secrets.length === 0) {
    throw new Error(
      'No secret values loaded in environment for leak-check. Expected NEWS_API_KEY, GEMINI_API_KEY, or ONECLAW_AGENT_API_KEY.'
    );
  }

  log.step(
    'LeakCheck',
    `Scanning logs and output files for ${secrets.length} masked secret value(s): ${secrets.map((s) => s.name).join(', ')}`
  );

  const allFindings = [];
  const checkedSources = [];

  const targetFiles = collectTargetFiles(process.cwd());
  for (const filePath of targetFiles) {
    const content = readFileSync(filePath, 'utf8');
    const relPath = path.relative(process.cwd(), filePath);
    checkedSources.push(relPath);
    allFindings.push(...findLeaksInText(relPath, content, secrets));
  }

  const repo = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  const token = process.env.GITHUB_TOKEN?.trim();
  const targetJobName = process.env.TARGET_JOB_NAME?.trim() || 'digest';

  if (repo && runId && token) {
    log.step('LeakCheck', `Fetching GitHub Actions runner log for job "${targetJobName}"...`);
    const jobLog = await fetchGitHubJobLog({ repo, runId, token, targetJobName });
    if (jobLog) {
      const label = `github-actions-log:${jobLog.jobName}`;
      checkedSources.push(label);
      allFindings.push(...findLeaksInText(label, jobLog.logText, secrets));
    } else {
      log.warn(`No matching job "${targetJobName}" found in run ${runId}.`);
    }
  }

  if (checkedSources.length === 0) {
    throw new Error('Leak-check found no log or digest files to scan.');
  }

  log.info(`Checked sources: ${checkedSources.join(', ')}`);

  if (allFindings.length > 0) {
    for (const finding of allFindings) {
      log.error(
        `SECRET LEAK DETECTED: ${finding.secretName} appeared in ${finding.source} at line ${finding.line}`
      );
    }
    throw new Error(`Leak-check failed with ${allFindings.length} secret exposure(s).`);
  }

  log.success(
    `Verified 0 plaintext secret leaks across ${checkedSources.length} source(s). Masking is active.`
  );
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runLeakCheck().catch((err) => {
    console.error(`[ERROR] ${err?.message || String(err)}`);
    process.exitCode = 1;
  });
}
