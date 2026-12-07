import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker, { Env } from '../src/index';

interface StoredEntry {
  value: string;
  metadata: unknown;
}

function createMockKv(initial: Record<string, StoredEntry> = {}): KVNamespace & { store: Map<string, StoredEntry> } {
  const store = new Map<string, StoredEntry>(Object.entries(initial));
  return {
    store,
    async get(key: string) {
      return store.get(key)?.value ?? null;
    },
    async getWithMetadata(key: string) {
      const entry = store.get(key);
      return {
        value: entry?.value ?? null,
        metadata: entry?.metadata ?? null,
        cacheStatus: null,
      };
    },
    async put(key: string, value: string, opts?: KVNamespacePutOptions) {
      store.set(key, { value, metadata: opts?.metadata ?? null });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace & { store: Map<string, StoredEntry> };
}

function createMockCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.all(pending);
    },
  };
}

const SAMPLE_EKOSYSTEM_JSON = JSON.stringify({
  null: 0,
  link: `<table border='0'><tbody>
    <tr class="head"><th scope="col">papier</th></tr>
    <tr class="data"><td>2026-12-10</td></tr>
    <tr class="data"><td>2026-12-17</td></tr>
    <tr class="head"><th scope="col">tworzywa</th></tr>
    <tr class="data"><td>2026-12-10</td></tr>
    <tr class="head"><th scope="col">zmieszane</th></tr>
    <tr class="data"><td>2026-12-11</td></tr>
    <tr class="head"><th scope="col">BIO</th></tr>
    <tr class="data"><td>2026-12-14</td></tr>
    <tr class="head"><th scope="col">szkło</th></tr>
    <tr class="data"><td>2026-12-21</td></tr>
  </tbody></table>`,
});

const FIXED_FETCHED_AT = Date.parse('2026-12-07T10:00:00Z');
const FIXED_NOW = Date.parse('2026-12-07T12:00:00Z');

describe('Legacy /calendar.ics golden regression suite', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('serves HTML homepage with security headers on GET / and 405 on POST /', async () => {
    const env: Env = { EKOSYSTEM_CACHE: createMockKv() };
    const { ctx } = createMockCtx();

    const res = await worker.fetch(new Request('https://example.test/'), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    const body = await res.text();
    expect(body).toContain('<!DOCTYPE html>');

    const postRes = await worker.fetch(new Request('https://example.test/', { method: 'POST' }), env, ctx);
    expect(postRes.status).toBe(405);
  });

  it('rejects missing or invalid id_numeru / id_ulicy with 400', async () => {
    const env: Env = { EKOSYSTEM_CACHE: createMockKv() };
    const { ctx } = createMockCtx();

    const missing = await worker.fetch(new Request('https://example.test/calendar.ics'), env, ctx);
    expect(missing.status).toBe(400);

    const invalid = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=abc&id_ulicy=953'),
      env,
      ctx
    );
    expect(invalid.status).toBe(400);
  });

  it('produces byte-identical RFC 5545 ICS on fresh KV hit (default types)', async () => {
    const kv = createMockKv({
      '669750_953': { value: SAMPLE_EKOSYSTEM_JSON, metadata: { fetchedAt: FIXED_FETCHED_AT } },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    const res = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953'),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/calendar; charset=utf-8');
    expect(res.headers.get('X-Cache-Status')).toBe('HIT');
    expect(res.headers.get('Last-Modified')).toBe(new Date(FIXED_FETCHED_AT).toUTCString());

    const ics = await res.text();
    expect(ics.endsWith('\r\n')).toBe(true);
    // Every line must be <= 75 UTF-8 octets
    const encoder = new TextEncoder();
    for (const line of ics.split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }

    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('PRODID:-//lukdz//Wroclaw Waste Calendar//PL\r\n');
    expect(ics).toContain('X-WR-CALNAME:Wywóz Śmieci (Wrocław)\r\n');
    expect(ics).toContain('DTSTAMP:20261207T100000Z\r\n');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261210\r\n');
    expect(ics).toContain('DTEND;VALUE=DATE:20261211\r\n');
    expect(ics).toContain('SUMMARY:🔵 Papier odbiór\r\n');
    expect(ics).toContain('SUMMARY:🟡 Tworzywa odbiór\r\n');
    expect(ics).toContain('SUMMARY:⚫ Zmieszane odbiór\r\n');
    expect(ics).toContain('SUMMARY:🟤 Bio odbiór\r\n');
    expect(ics).toContain('SUMMARY:🟢 Szkło odbiór\r\n');
    expect(ics).toContain('END:VCALENDAR\r\n');

    expect(ics).toMatchSnapshot('default-ics');

    // Conditional GET with matching ETag returns 304 Not Modified
    const etag = res.headers.get('ETag')!;
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(etag).toMatchSnapshot('default-etag');

    const res304 = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953', {
        headers: { 'If-None-Match': etag },
      }),
      env,
      ctx
    );
    expect(res304.status).toBe(304);
    expect(await res304.text()).toBe('');

    // HEAD request returns 200 with empty body and same ETag
    const headRes = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953', { method: 'HEAD' }),
      env,
      ctx
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('ETag')).toBe(etag);
    expect(await headRes.text()).toBe('');
  });

  it('supports combine=true, double-encoded Google types (%252C), and VALARM', async () => {
    const kv = createMockKv({
      '669750_953': { value: SAMPLE_EKOSYSTEM_JSON, metadata: { fetchedAt: FIXED_FETCHED_AT } },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    const res = await worker.fetch(
      new Request(
        'https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier%252Ctworzywa&combine=true&alarm=-PT6H'
      ),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    const ics = await res.text();
    expect(ics).toContain('SUMMARY:🔵🟡 Papier i tworzywa odbiór\r\n');
    expect(ics).toContain('BEGIN:VALARM\r\nACTION:DISPLAY\r\n');
    expect(ics).toContain('TRIGGER:-PT6H\r\n');
    expect(ics).not.toContain('Zmieszane');
    expect(ics).toMatchSnapshot('combined-alarm-ics');
  });

  it('appends stale notice VEVENT when cache is >=48h old with no upcoming events', async () => {
    const pastOnlyJson = JSON.stringify({
      null: 0,
      link: `<table><tbody><tr class="head"><th>papier</th></tr><tr class="data"><td>2026-12-01</td></tr></tbody></table>`,
    });
    const staleFetchedAt = FIXED_NOW - 50 * 60 * 60 * 1000;
    const kv = createMockKv({
      '669750_953': { value: pastOnlyJson, metadata: { fetchedAt: staleFetchedAt } },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    // Prevent background refresh from hitting network
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));

    const res = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953'),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache-Status')).toBe('STALE');
    const ics = await res.text();
    expect(ics).toContain('SUMMARY:⚠️ Brak aktualnego harmonogramu wywozu\r\n');
  });

  it('fetches upstream on cold miss and populates KV', async () => {
    const kv = createMockKv();
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx, flush } = createMockCtx();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(SAMPLE_EKOSYSTEM_JSON, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const res = await worker.fetch(
      new Request('https://example.test/calendar.ics?id_numeru=669750&id_ulicy=953'),
      env,
      ctx
    );
    await flush();

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache-Status')).toBe('MISS');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kv.store.get('669750_953')?.value).toBe(SAMPLE_EKOSYSTEM_JSON);
  });

  it('routes /v1/calendar.ics with hyphen-separated types identically to legacy /calendar.ics', async () => {
    const kv = createMockKv({
      '669750_953': { value: SAMPLE_EKOSYSTEM_JSON, metadata: { fetchedAt: FIXED_FETCHED_AT } },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    const res = await worker.fetch(
      new Request(
        'https://example.test/v1/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier-tworzywa&combine=true&alarm=-PT6H'
      ),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    const ics = await res.text();
    expect(ics).toMatchSnapshot('combined-alarm-ics');
  });

  it('returns 503 with Retry-After when global circuit breaker is open on cold miss', async () => {
    const kv = createMockKv({
      'upstream:breaker': {
        value: JSON.stringify({
          windowStart: FIXED_NOW - 60_000,
          recentKeys: ['1_1', '2_2', '3_3'],
          failures: 1,
          openUntil: FIXED_NOW + 600_000,
        }),
        metadata: null,
      },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await worker.fetch(
      new Request('https://example.test/v1/calendar.ics?id_numeru=669750&id_ulicy=953'),
      env,
      ctx
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(600);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 503 with Retry-After when per-key negative backoff is active on cold miss', async () => {
    const kv = createMockKv({
      'neg:669750_953': {
        value: JSON.stringify({
          failures: 2,
          reason: 'upstream_timeout',
          firstFailedAt: FIXED_NOW - 300_000,
          nextRetryAt: FIXED_NOW + 900_000,
        }),
        metadata: null,
      },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await worker.fetch(
      new Request('https://example.test/v1/calendar.ics?id_numeru=669750&id_ulicy=953'),
      env,
      ctx
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(900);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 503 when cold-miss IP rate limiter rejects', async () => {
    const kv = createMockKv();
    const env: Env = {
      EKOSYSTEM_CACHE: kv,
      COLD_MISS_IP_LIMITER: {
        limit: vi.fn().mockResolvedValue({ success: false }),
      },
    };
    const { ctx } = createMockCtx();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await worker.fetch(
      new Request('https://example.test/v1/calendar.ics?id_numeru=669750&id_ulicy=953', {
        headers: { 'CF-Connecting-IP': '192.0.2.1' },
      }),
      env,
      ctx
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
