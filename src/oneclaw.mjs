const DEFAULT_API_BASE = 'https://api.1claw.co';
const MIN_POLL_INTERVAL_MS = 60_000;
const JWT_EXPIRY_BUFFER_MS = 60_000;

/**
 * Lightweight, zero-dependency 1Claw Vault REST client with in-memory JWT
 * and secret caching, 60-second minimum poll guard, and request counting.
 *
 * Uses documented 1Claw endpoints:
 *   - POST /v1/auth/agent-token
 *   - GET  /v1/vaults/{vault_id}/secrets/{path}
 */
export class OneClawClient {
  #apiBase;
  #agentId;
  #apiKey;
  #masker;
  #fetchImpl;
  #cachedJwt = null;
  #jwtExpiresAtMs = 0;
  #lastAuthAttemptMs = 0;
  #secretCache = new Map();
  #requestCount = 0;

  /**
   * @param {{
   *   apiKey: string,
   *   agentId: string,
   *   apiBase?: string,
   *   masker: import('./terminal.mjs').SecretMasker,
   *   fetchImpl?: typeof fetch,
   * }} options
   */
  constructor({ apiKey, agentId, apiBase = DEFAULT_API_BASE, masker, fetchImpl = fetch }) {
    if (!apiKey || !agentId) {
      throw new Error('OneClawClient requires both apiKey and agentId.');
    }
    this.#apiBase = apiBase.replace(/\/+$/, '');
    this.#agentId = agentId.trim();
    this.#apiKey = apiKey.trim();
    this.#masker = masker;
    this.#fetchImpl = fetchImpl;

    this.#masker?.register(this.#apiKey);
  }

  /**
   * Total HTTP requests sent to 1Claw during this process lifetime.
   * @returns {number}
   */
  getRequestCount() {
    return this.#requestCount;
  }

  /**
   * Exchange the agent API key for a short-lived JWT, cached in memory.
   * @returns {Promise<string>}
   */
  async getAccessToken() {
    const now = Date.now();
    if (this.#cachedJwt && now < this.#jwtExpiresAtMs - JWT_EXPIRY_BUFFER_MS) {
      return this.#cachedJwt;
    }

    if (this.#lastAuthAttemptMs > 0 && now - this.#lastAuthAttemptMs < MIN_POLL_INTERVAL_MS) {
      throw new Error(
        'Refusing to poll /v1/auth/agent-token faster than every 60 seconds to protect 1Claw free-tier quota.'
      );
    }

    this.#lastAuthAttemptMs = now;
    this.#requestCount += 1;

    const url = `${this.#apiBase}/v1/auth/agent-token`;
    const response = await this.#fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        agent_id: this.#agentId,
        api_key: this.#apiKey,
      }),
    });

    if (!response.ok) {
      const bodyText = this.#masker?.mask(await response.text()) ?? '';
      throw new Error(
        `1Claw authentication failed (HTTP ${response.status}): ${bodyText || response.statusText}`
      );
    }

    const payload = await response.json();
    const token = payload?.access_token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('1Claw /v1/auth/agent-token response did not contain access_token.');
    }

    this.#masker?.register(token);
    const expiresInSeconds = Number(payload?.expires_in) || 3600;
    this.#cachedJwt = token;
    this.#jwtExpiresAtMs = Date.now() + expiresInSeconds * 1000;

    return token;
  }

  /**
   * Fetch a secret by vault ID and path, caching the decrypted value in memory.
   * @param {string} vaultId
   * @param {string} secretPath
   * @returns {Promise<string>}
   */
  async getSecret(vaultId, secretPath) {
    const cleanVaultId = String(vaultId || '').trim();
    const cleanPath = String(secretPath || '').replace(/^\/+/, '').trim();
    if (!cleanVaultId || !cleanPath) {
      throw new Error('Both vaultId and secretPath are required to fetch a 1Claw secret.');
    }

    const cacheKey = `${cleanVaultId}:${cleanPath}`;
    if (this.#secretCache.has(cacheKey)) {
      return this.#secretCache.get(cacheKey);
    }

    const token = await this.getAccessToken();
    const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
    const url = `${this.#apiBase}/v1/vaults/${encodeURIComponent(cleanVaultId)}/secrets/${encodedPath}`;

    this.#requestCount += 1;
    const response = await this.#fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      const bodyText = this.#masker?.mask(await response.text()) ?? '';
      if (response.status === 403) {
        throw new Error(
          `1Claw policy denied read access to "${cleanPath}" in vault "${cleanVaultId}" (HTTP 403): ${bodyText}`
        );
      }
      throw new Error(
        `1Claw failed to fetch secret "${cleanPath}" (HTTP ${response.status}): ${bodyText || response.statusText}`
      );
    }

    const payload = await response.json();
    const value = payload?.value ?? payload?.data?.value ?? payload?.secret?.value;
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`1Claw secret "${cleanPath}" returned an empty or unrecognized payload.`);
    }

    this.#masker?.register(value);
    this.#secretCache.set(cacheKey, value);
    return value;
  }
}
