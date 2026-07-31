import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://api.nal.usda.gov/fdc/v1';
const DEFAULT_TIMEOUT_MS = 12_000;

function cleanApiKey(value) {
  const key = String(value || '').trim();
  return key || null;
}

function assertFdcId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error('fdc_id must be a positive integer.');
  }
  return id;
}

function safeUpstreamMessage(text) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  return compact.slice(0, 500);
}

export class FdcClient {
  constructor({
    apiKey = process.env.USDA_FDC_API_KEY,
    baseUrl = process.env.USDA_FDC_API_BASE_URL || DEFAULT_BASE_URL,
    cacheDir = process.env.USDA_FDC_CACHE_DIR,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');
    this.apiKey = cleanApiKey(apiKey);
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.cacheDir = cacheDir ? String(cacheDir) : null;
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  requireApiKey() {
    if (!this.apiKey) {
      throw new Error('USDA_FDC_API_KEY is not configured.');
    }
  }

  async request(path, { method = 'GET', body } = {}) {
    this.requireApiKey();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const separator = path.includes('?') ? '&' : '?';
    const url = `${this.baseUrl}${path}${separator}api_key=${encodeURIComponent(this.apiKey)}`;

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }

      if (!response.ok) {
        const detail = payload?.error?.message || payload?.message || safeUpstreamMessage(text);
        const error = new Error(`USDA FDC request failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        error.status = response.status;
        throw error;
      }

      if (payload === null) throw new Error('USDA FDC returned an empty or invalid JSON response.');
      return {
        data: payload,
        rateLimit: {
          limit: response.headers.get('x-ratelimit-limit'),
          remaining: response.headers.get('x-ratelimit-remaining'),
        },
      };
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new Error(`USDA FDC request timed out after ${this.timeoutMs} ms.`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async searchFoods({
    query,
    dataTypes = ['Foundation', 'SR Legacy'],
    pageSize = 10,
    requireAllWords = true,
  } = {}) {
    const normalizedQuery = String(query || '').trim();
    if (!normalizedQuery) throw new Error('query is required.');
    const normalizedTypes = Array.isArray(dataTypes)
      ? dataTypes.map((item) => String(item).trim()).filter(Boolean)
      : [];
    const size = Math.min(50, Math.max(1, Number(pageSize) || 10));

    return this.request('/foods/search', {
      method: 'POST',
      body: {
        query: normalizedQuery,
        dataType: normalizedTypes,
        pageSize: size,
        pageNumber: 1,
        requireAllWords: requireAllWords !== false,
      },
    });
  }

  cacheFoodDir(fdcId) {
    return this.cacheDir ? join(this.cacheDir, String(fdcId)) : null;
  }

  async readCachedFood(fdcId) {
    const dir = this.cacheFoodDir(fdcId);
    if (!dir) return null;
    try {
      const snapshots = (await readdir(dir))
        .filter((name) => name.endsWith('.json'))
        .sort();
      const latest = snapshots.at(-1);
      if (!latest) return null;
      const path = join(dir, latest);
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new Error(`Unable to read cached FDC record ${fdcId}: ${error.message}`);
    }
  }

  async writeCachedFood(fdcId, food) {
    const dir = this.cacheFoodDir(fdcId);
    if (!dir) return;
    await mkdir(dir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${timestamp}-${randomUUID()}.json`;
    const path = join(dir, filename);
    const temporaryPath = `${path}.tmp`;
    const snapshot = {
      fetched_at: new Date().toISOString(),
      source: 'USDA FoodData Central API',
      fdc_id: fdcId,
      food,
    };
    await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryPath, path);
  }

  async getFood(fdcId, { refresh = false } = {}) {
    const id = assertFdcId(fdcId);
    if (!refresh) {
      const cached = await this.readCachedFood(id);
      if (cached?.food) return { data: cached.food, cached: true, fetchedAt: cached.fetched_at };
    }

    const result = await this.request(`/food/${id}`);
    await this.writeCachedFood(id, result.data);
    return { ...result, cached: false };
  }
}

export { assertFdcId };
