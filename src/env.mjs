import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Load key=value pairs from a .env file into process.env without overriding
 * variables that are already defined in the environment.
 * @param {string} [envPath]
 */
export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  if (!existsSync(envPath)) return false;

  const raw = readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;

    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  return true;
}

/**
 * Fail fast if any required environment variable is missing or blank.
 * @param {string[]} names
 * @param {Record<string, string | undefined>} [env]
 */
export function requireEnv(names, env = process.env) {
  const missing = names.filter((name) => {
    const val = env[name];
    return typeof val !== 'string' || val.trim().length === 0;
  });

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Set them in your environment or .env file (see .env.example).'
    );
  }
}

/**
 * Parse a boolean environment variable using trimmed lowercase comparison.
 * @param {string | undefined} value
 * @param {boolean} [defaultValue]
 * @returns {boolean}
 */
export function parseBoolEnv(value, defaultValue = false) {
  if (typeof value !== 'string') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return defaultValue;
}
