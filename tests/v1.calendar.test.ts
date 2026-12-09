import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker, { Env } from '../src/index';
import {
  clearOutageSnapshotMemo,
  OUTAGE_PARSER_VERSION,
  OUTAGE_SNAPSHOT_KEYS,
} from '../src/outages/cron';
import { clearStreetNumbersMemo } from '../src/v1/api';
import { getStreetByEkosystemId, parseOutageClauses } from '../src/outages/matcher';
import { OutageSnapshot } from '../src/outages/types';

interface StoredEntry {
  value: string;
  metadata: unknown;
}

function createMockKv(initial: Record<string, StoredEntry> = {}) {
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
  } as unknown as KVNamespace & { store: Map<string, StoredEntry> };
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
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

const FIXED_NOW = Date.parse('2026-12-07T12:00:00Z');
const FIXED_CHANGED_AT = Date.parse('2026-12-07T08:00:00Z');
const FIXED_WASTE_FETCHED = Date.parse('2026-12-07T10:00:00Z');

const SAMPLE_WASTE_JSON = JSON.stringify({
  null: 0,
  link: `<table><tbody>
    <tr class="head"><th>papier</th></tr><tr class="data"><td>2026-12-10</td></tr>
    <tr class="head"><th>zmieszane</th></tr><tr class="data"><td>2026-12-11</td></tr>
  </tbody></table>`,
});

function buildOutageSnapshots(): Record<string, StoredEntry> {
  const tauronMsg = 'Wrocław Krzyki: Sernicka 16-24 parzyste.\u0007 ';
  const mpwikMsg =
    'Z powodu prowadzenia planowanych prac na sieci wodociągowej w dniu 08.12.2026 w godzinach 08:00 do 16:00 nastąpi przerwa w dostawie wody do budynków przy ulicach:\r\n - Wincentego Pola 50-64, 68\r\nUstawiono beczkowóz przy ul. Pola 52';

  const tauronSnap: OutageSnapshot = {
    version: 1,
    parserVersion: OUTAGE_PARSER_VERSION,
    source: 'tauron',
    contentHash: 'abc12345',
    changedAt: FIXED_CHANGED_AT,
    lastOkAt: FIXED_NOW - 10 * 60 * 1000,
    lastAttemptAt: FIXED_NOW - 10 * 60 * 1000,
    consecutiveFailures: 0,
    skipUntil: 0,
    events: [
      {
        source: 'tauron',
        externalId: 'tau-1_2026-12-11T06:00:00Z',
        kind: 'planned',
        startUtc: '2026-12-11T06:00:00Z',
        endUtc: '2026-12-11T15:00:00Z',
        rawMessage: tauronMsg,
        sourceUrl: 'https://www.tauron-dystrybucja.pl/wylaczenia',
        clauses: parseOutageClauses('tauron', tauronMsg),
      },
    ],
  };

  const mpwikSnap: OutageSnapshot = {
    version: 1,
    parserVersion: OUTAGE_PARSER_VERSION,
    source: 'mpwik',
    contentHash: 'def67890',
    changedAt: FIXED_CHANGED_AT,
    lastOkAt: FIXED_NOW - 10 * 60 * 1000,
    lastAttemptAt: FIXED_NOW - 10 * 60 * 1000,
    consecutiveFailures: 0,
    skipUntil: 0,
    events: [
      {
        source: 'mpwik',
        externalId: '66220',
        kind: 'planned',
        startUtc: '2026-12-08T07:00:00Z',
        endUtc: '2026-12-08T15:00:00Z',
        rawMessage: mpwikMsg,
        extraNote: 'Ustawiono beczkowóz przy ul. Pola 52',
        sourceUrl: 'https://geoportal.mpwik.wroc.pl/portal/apps/webappviewer/index.html?id=2d0dcc6b15c5448ab0d6c360a1eceb70',
        clauses: parseOutageClauses('mpwik', mpwikMsg),
      },
    ],
  };

  return {
    [OUTAGE_SNAPSHOT_KEYS.tauron]: { value: JSON.stringify(tauronSnap), metadata: null },
    [OUTAGE_SNAPSHOT_KEYS.mpwik]: { value: JSON.stringify(mpwikSnap), metadata: null },
  };
}

describe('v1 unified /v1/calendar.ics + /v1/api/* endpoints', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    clearOutageSnapshotMemo();
    clearStreetNumbersMemo();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('serves outages-only /v1/calendar.ics with UTC timed VEVENT, prev18 alarm (-PT13H), control-char sanitization, and 304 ETag', async () => {
    const kv = createMockKv(buildOutageSnapshots());
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    // Find Sernicka symUl
    const pola = getStreetByEkosystemId('1544')!;
    const url = `https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=t-m&oalarm=prev18`;

    const res = await worker.fetch(new Request(url), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/calendar; charset=utf-8');
    expect(res.headers.get('Last-Modified')).toBe(new Date(FIXED_CHANGED_AT).toUTCString());

    const ics = await res.text();
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics).toContain('X-WR-CALNAME:Wyłączenia Prądu i Wody (Wrocław)\r\n');
    expect(ics).toContain('DTSTART:20261208T070000Z\r\n');
    expect(ics).toContain('DTEND:20261208T150000Z\r\n');
    expect(ics).toContain('SUMMARY:💧 Planowane wyłączenie wody\r\n');
    // 08:00 CET (07:00Z) -> prev evening 18:00 CET (17:00Z) = 14h before start!
    expect(ics).toContain('TRIGGER:-PT14H\r\n');
    expect(ics).not.toContain('\u0007');

    // Every line <= 75 UTF-8 octets
    const encoder = new TextEncoder();
    for (const line of ics.split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }

    // ETag conditional GET returns 304 Not Modified
    const etag = res.headers.get('ETag')!;
    const res304 = await worker.fetch(new Request(url, { headers: { 'If-None-Match': etag } }), env, ctx);
    expect(res304.status).toBe(304);

    // Generalized prev{H} outage alarm: 08:00 CET (07:00Z) -> prev evening 20:00 CET (19:00Z) = -PT12H
    const prev20Res = await worker.fetch(
      new Request(`https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=t-m&oalarm=prev20`),
      env,
      ctx
    );
    expect(prev20Res.status).toBe(200);
    expect(await prev20Res.text()).toContain('TRIGGER:-PT12H\r\n');
  });

  it('serves combined waste + outages /v1/calendar.ics with separate alarms (waste -PT6H, outage prev18)', async () => {
    const pola = getStreetByEkosystemId('1544')!;
    const kv = createMockKv({
      ...buildOutageSnapshots(),
      '19429_1544': { value: SAMPLE_WASTE_JSON, metadata: { fetchedAt: FIXED_WASTE_FETCHED } },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    const url = `https://example.test/v1/calendar.ics?id_numeru=19429&id_ulicy=1544&types=papier&alarm=-PT6H&ulic=${pola.symUl}&nr=54&outages=t-m&oalarm=prev18`;
    const res = await worker.fetch(new Request(url), env, ctx);
    expect(res.status).toBe(200);
    const ics = await res.text();
    expect(ics).toContain('X-WR-CALNAME:Wrocław – Odpady i Wyłączenia\r\n');
    expect(ics).toContain('SUMMARY:🔵 Papier odbiór\r\n');
    expect(ics).toContain('TRIGGER:-PT6H\r\n');
    expect(ics).toContain('SUMMARY:💧 Planowane wyłączenie wody\r\n');
    expect(ics).toContain('TRIGGER:-PT14H\r\n');
    expect(ics).not.toContain('Zmieszane');
  });

  it('validates /v1/api/street-numbers against known Ekosystem street IDs and parses building numbers', async () => {
    const env: Env = { EKOSYSTEM_CACHE: createMockKv() };
    const { ctx } = createMockCtx();

    const bad = await worker.fetch(new Request('https://example.test/v1/api/street-numbers?id_ulicy=99999999'), env, ctx);
    expect(bad.status).toBe(400);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '<option>Wybierz numer ...</option><option value="19429">56</option><option value="667705">2a/f1</option>',
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      )
    );

    const ok = await worker.fetch(new Request('https://example.test/v1/api/street-numbers?id_ulicy=985'), env, ctx);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { idUlicy: string; numbers: Array<{ idNumeru: string; label: string; buildingNr: string }> };
    expect(body.idUlicy).toBe('985');
    expect(body.numbers).toEqual([
      { idNumeru: '19429', label: '56', buildingNr: '56' },
      { idNumeru: '667705', label: '2a/f1', buildingNr: '2a' },
    ]);
  });

  it('returns matched outages from /v1/api/preview and empty matches for quiet addresses', async () => {
    const kv = createMockKv(buildOutageSnapshots());
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();

    const pola = getStreetByEkosystemId('1544')!;
    const hitRes = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=t-m`),
      env,
      ctx
    );
    expect(hitRes.status).toBe(200);
    const hitData = (await hitRes.json()) as { matches: Array<{ source: string; extraNote: string | null }> };
    expect(hitData.matches).toHaveLength(1);
    expect(hitData.matches[0].source).toBe('mpwik');
    expect(hitData.matches[0].extraNote).toContain('beczkowóz');

    const maslicka = getStreetByEkosystemId('985')!;
    const quietRes = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${maslicka.symUl}&nr=56&outages=t-m`),
      env,
      ctx
    );
    expect(quietRes.status).toBe(200);
    const quietData = (await quietRes.json()) as { matches: unknown[] };
    expect(quietData.matches).toHaveLength(0);
  });

  it('does NOT return stale 304 on If-Modified-Since after an outage ends, and supports HEAD on combined feed', async () => {
    const kv = createMockKv(buildOutageSnapshots());
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();
    const pola = getStreetByEkosystemId('1544')!;
    const url = `https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=t-m`;

    // Advance clock past Dec 8 outage end (15:00Z) while changedAt is still FIXED_CHANGED_AT
    vi.setSystemTime(Date.parse('2026-12-08T16:00:00Z'));
    const res = await worker.fetch(
      new Request(url, { headers: { 'If-Modified-Since': new Date(FIXED_CHANGED_AT).toUTCString() } }),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    const ics = await res.text();
    expect(ics).not.toContain('Planowane wyłączenie wody');

    const headRes = await worker.fetch(new Request(url, { method: 'HEAD' }), env, ctx);
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
  });

  it('surfaces never-loaded failing source as ready:false in preview and stale notice in ICS', async () => {
    const failedMpwik: OutageSnapshot = {
      version: 1,
      parserVersion: OUTAGE_PARSER_VERSION,
      source: 'mpwik',
      contentHash: '',
      changedAt: 0,
      lastOkAt: 0,
      lastAttemptAt: FIXED_NOW,
      consecutiveFailures: 2,
      skipUntil: FIXED_NOW + 3600_000,
      lastError: 'mpwik_non_json_possible_waf',
      events: [],
    };
    const kv = createMockKv({
      [OUTAGE_SNAPSHOT_KEYS.mpwik]: { value: JSON.stringify(failedMpwik), metadata: null },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();
    const pola = getStreetByEkosystemId('1544')!;

    const prevRes = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=m`),
      env,
      ctx
    );
    const prevBody = (await prevRes.json()) as { sources: { mpwik: { ready: boolean; stale: boolean; error: string | null } } };
    expect(prevBody.sources.mpwik.ready).toBe(false);
    expect(prevBody.sources.mpwik.stale).toBe(false);
    expect(prevBody.sources.mpwik.error).toBe('mpwik_non_json_possible_waf');

    const icsRes = await worker.fetch(
      new Request(`https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=m`),
      env,
      ctx
    );
    const icsText = await icsRes.text();
    expect(icsText).toContain('Brak aktualnych danych o wyłączeniach');

    // Previously loaded snapshot older than 48h -> ready:true, stale:true, error surfaced
    clearOutageSnapshotMemo();
    const staleMpwik: OutageSnapshot = {
      ...failedMpwik,
      lastOkAt: FIXED_NOW - 49 * 60 * 60 * 1000,
    };
    await kv.put(OUTAGE_SNAPSHOT_KEYS.mpwik, JSON.stringify(staleMpwik));
    const stalePrevRes = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=m`),
      env,
      ctx
    );
    const stalePrevBody = (await stalePrevRes.json()) as {
      sources: { mpwik: { ready: boolean; stale: boolean; error: string | null } };
    };
    expect(stalePrevBody.sources.mpwik.ready).toBe(true);
    expect(stalePrevBody.sources.mpwik.stale).toBe(true);
    expect(stalePrevBody.sources.mpwik.error).toBe('mpwik_non_json_possible_waf');
  });

  it('rate-limits /v1/api/preview, returns no-store on empty street-numbers, and 503 on outage KV failure', async () => {
    const pola = getStreetByEkosystemId('1544')!;
    const limitedEnv: Env = {
      EKOSYSTEM_CACHE: createMockKv(),
      STREET_NUMBERS_IP_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) },
    };
    const { ctx } = createMockCtx();

    const rateRes = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=t-m`),
      limitedEnv,
      ctx
    );
    expect(rateRes.status).toBe(429);

    // Empty street-numbers must return Cache-Control: no-store
    const env: Env = { EKOSYSTEM_CACHE: createMockKv() };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>blocked</html>', { status: 200 }));
    const emptyStRes = await worker.fetch(
      new Request('https://example.test/v1/api/street-numbers?id_ulicy=985'),
      env,
      ctx
    );
    expect(emptyStRes.status).toBe(200);
    expect(emptyStRes.headers.get('Cache-Control')).toBe('no-store');

    // Outage KV read error -> 503
    const brokenKv = {
      async get() {
        throw new Error('KV down');
      },
    } as unknown as KVNamespace;
    const brokenRes = await worker.fetch(
      new Request(`https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=t`),
      { EKOSYSTEM_CACHE: brokenKv },
      ctx
    );
    expect(brokenRes.status).toBe(503);
  });

  it('includes emergency outages by default in /v1/calendar.ics and /v1/api/preview, and excludes them with okinds=p', async () => {
    const emergencyMsg = 'Awaria na sieci wodociągowej przy ul. Wincentego Pola 54';
    const mpwikSnap: OutageSnapshot = {
      version: 1,
      parserVersion: OUTAGE_PARSER_VERSION,
      source: 'mpwik',
      contentHash: 'emerg123',
      changedAt: FIXED_CHANGED_AT,
      lastOkAt: FIXED_NOW - 5 * 60 * 1000,
      lastAttemptAt: FIXED_NOW - 5 * 60 * 1000,
      consecutiveFailures: 0,
      skipUntil: 0,
      events: [
        {
          source: 'mpwik',
          externalId: 'emerg-1',
          kind: 'emergency',
          startUtc: '2026-12-07T11:00:00Z',
          endUtc: '2026-12-07T18:00:00Z',
          rawMessage: emergencyMsg,
          sourceUrl: 'https://geoportal.mpwik.wroc.pl/',
          clauses: parseOutageClauses('mpwik', emergencyMsg),
        },
      ],
    };

    const kv = createMockKv({
      [OUTAGE_SNAPSHOT_KEYS.mpwik]: { value: JSON.stringify(mpwikSnap), metadata: null },
    });
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const { ctx } = createMockCtx();
    const pola = getStreetByEkosystemId('1544')!;

    // Default (no okinds param) -> includes emergency
    const icsDefault = await worker.fetch(
      new Request(`https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=m`),
      env,
      ctx
    );
    expect(icsDefault.status).toBe(200);
    expect(await icsDefault.text()).toContain('SUMMARY:💧 Awaria wody\r\n');

    const previewDefault = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=m`),
      env,
      ctx
    );
    const previewDefaultJson = (await previewDefault.json()) as { matches: Array<{ kind: string }> };
    expect(previewDefaultJson.matches).toHaveLength(1);
    expect(previewDefaultJson.matches[0].kind).toBe('emergency');

    // Explicit okinds=p -> excludes emergency
    const icsPlannedOnly = await worker.fetch(
      new Request(`https://example.test/v1/calendar.ics?ulic=${pola.symUl}&nr=54&outages=m&okinds=p`),
      env,
      ctx
    );
    expect(icsPlannedOnly.status).toBe(200);
    expect(await icsPlannedOnly.text()).not.toContain('Awaria wody');

    const previewPlannedOnly = await worker.fetch(
      new Request(`https://example.test/v1/api/preview?ulic=${pola.symUl}&nr=54&outages=m&okinds=p`),
      env,
      ctx
    );
    const previewPlannedOnlyJson = (await previewPlannedOnly.json()) as { matches: unknown[] };
    expect(previewPlannedOnlyJson.matches).toHaveLength(0);
  });
});
