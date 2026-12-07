import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  clearOutageSnapshotMemo,
  OUTAGE_PARSER_VERSION,
  OUTAGE_SNAPSHOT_KEYS,
  readOutageSnapshot,
  refreshOutagesCron,
} from '../src/outages/cron';
import { fetchMpwikWroclawOutages, parseMpwikLayer0Response } from '../src/outages/mpwik';
import { parseTauronAreaResponse } from '../src/outages/tauron';
import { Env } from '../src/types';

function createMockKv() {
  const store = new Map<string, string>();
  let putCalls = 0;
  return {
    store,
    get putCalls() {
      return putCalls;
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      putCalls++;
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace & { store: Map<string, string>; readonly putCalls: number };
}

const SAMPLE_TAURON = JSON.stringify({
  OutageItems: [
    {
      OutageId: 'uuid-1',
      StartDate: '2026-12-11T06:00:00Z',
      EndDate: '2026-12-11T10:00:00Z',
      Message: 'Wrocław Krzyki: Sernicka 16-24 parzyste. ',
      TypeId: 1,
      IsActive: true,
    },
    {
      // Second same-day window with identical OutageId -> MUST NOT be collapsed!
      OutageId: 'uuid-1',
      StartDate: '2026-12-11T13:00:00Z',
      EndDate: '2026-12-11T15:00:00Z',
      Message: 'Wrocław Krzyki: Sernicka 16-24 parzyste. ',
      TypeId: 1,
      IsActive: true,
    },
    {
      OutageId: 'uuid-expired',
      StartDate: '2026-12-01T06:00:00Z',
      EndDate: '2026-12-01T15:00:00Z',
      Message: 'Wrocław Krzyki: Legnicka 20.',
      TypeId: 1,
      IsActive: true,
    },
  ],
});

const SAMPLE_MPWIK = JSON.stringify({
  features: [
    {
      attributes: {
        ID: 66220,
        RODZAJ_ARCIMS: 'W',
        PLAN_DATA_WYLACZ: '2026-12-08 08:00:00',
        PLAN_DATA_WLACZ: '2026-12-08 16:00:00',
        TRESC:
          'Z powodu prowadzenia planowanych prac na sieci wodociągowej w dniu 08.12.2026 w godzinach 08:00 do 16:00 nastąpi przerwa w dostawie wody do budynków przy ulicach:\r\n - Wincentego Pola 50-64',
      },
    },
    {
      // Null date on one bad feature -> skipped cleanly without failing the whole feed
      attributes: {
        ID: 66299,
        RODZAJ_ARCIMS: 'W',
        PLAN_DATA_WYLACZ: null,
        PLAN_DATA_WLACZ: null,
        TRESC: 'Pawia 16',
      },
    },
    {
      attributes: {
        ID: 66249,
        RODZAJ_ARCIMS: 'UT',
        PLAN_DATA_WYLACZ: '2026-12-05 07:00:00',
        PLAN_DATA_WLACZ: '2026-12-19 15:00:00',
        TRESC: 'Utrudnienia w ruchu drogowym w ulicy Skrajnej',
      },
    },
  ],
});

describe('Tauron & MPWiK parsers and validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearOutageSnapshotMemo();
  });

  it('filters expired Tauron events and preserves multiple same-day windows sharing one OutageId', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    const res = parseTauronAreaResponse(SAMPLE_TAURON, now);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.events).toHaveLength(2);
    expect(res.events[0].externalId).toBe('uuid-1_2026-12-11T06:00:00Z');
    expect(res.events[1].externalId).toBe('uuid-1_2026-12-11T13:00:00Z');
  });

  it('skips null-date rows and non-water codes (UT), while rejecting ArcGIS errors, transfer limits, and numeric date drift', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    const okRes = parseMpwikLayer0Response(SAMPLE_MPWIK, now);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.events).toHaveLength(1);
      expect(okRes.events[0].startUtc).toBe('2026-12-08T07:00:00Z');
    }

    const errRes = parseMpwikLayer0Response(JSON.stringify({ error: { code: 500, message: 'fail' } }), now);
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) expect(errRes.reason).toBe('mpwik_arcgis_error');

    const limitRes = parseMpwikLayer0Response(
      JSON.stringify({ exceededTransferLimit: true, features: [] }),
      now
    );
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) expect(limitRes.reason).toBe('mpwik_exceeded_transfer_limit');

    const driftRes = parseMpwikLayer0Response(
      JSON.stringify({
        features: [
          {
            attributes: {
              ID: 1,
              RODZAJ_ARCIMS: 'W',
              PLAN_DATA_WYLACZ: 1796716800000,
              PLAN_DATA_WLACZ: 1796745600000,
              TRESC: 'Pawia 16',
            },
          },
        ],
      }),
      now
    );
    expect(driftRes.ok).toBe(false);
    if (!driftRes.ok) expect(driftRes.reason).toBe('mpwik_schema_date_type_drift');
  });

  it('rejects HTTP 200 Imperva HTML challenges on MPWiK', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><body>Imperva challenge</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );
    const res = await fetchMpwikWroclawOutages(Date.parse('2026-12-07T12:00:00Z'));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('mpwik_non_json_possible_waf');
  });

  it('skips KV writes on unchanged <12h ticks, re-parses on parserVersion bump, and backs off 4h on failure', async () => {
    const kv = createMockKv();
    const env: Env = { EKOSYSTEM_CACHE: kv };
    const t1 = Date.parse('2026-12-07T10:00:00Z');
    const t2 = Date.parse('2026-12-07T12:00:00Z');
    const t3 = Date.parse('2026-12-07T14:00:00Z');
    const t4 = Date.parse('2026-12-07T16:00:00Z');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('tauron-dystrybucja.pl')) {
        return new Response(SAMPLE_TAURON, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(SAMPLE_MPWIK, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    await refreshOutagesCron(env, t1);
    expect(kv.putCalls).toBe(2);
    const s1 = await readOutageSnapshot(kv, 'tauron');
    expect(s1.ok && s1.snapshot?.changedAt).toBe(t1);
    expect(s1.ok && s1.snapshot?.parserVersion).toBe(OUTAGE_PARSER_VERSION);

    // Second run (+2h) with identical payloads: ZERO KV writes and changedAt preserved!
    await refreshOutagesCron(env, t2);
    expect(kv.putCalls).toBe(2);
    const s2 = await readOutageSnapshot(kv, 'tauron');
    expect(s2.ok && s2.snapshot?.changedAt).toBe(t1);

    // Simulate older parserVersion in KV -> forces re-parse even when contentHash matches
    if (s2.ok && s2.snapshot) {
      kv.store.set(
        OUTAGE_SNAPSHOT_KEYS.tauron,
        JSON.stringify({ ...s2.snapshot, parserVersion: OUTAGE_PARSER_VERSION - 1 })
      );
    }
    await refreshOutagesCron(env, t3);
    const s3 = await readOutageSnapshot(kv, 'tauron');
    expect(s3.ok && s3.snapshot?.parserVersion).toBe(OUTAGE_PARSER_VERSION);
    expect(s3.ok && s3.snapshot?.changedAt).toBe(t3);

    // Simulate MPWiK failure -> sets 4h backoff, so next 2h tick skips fetching MPWiK!
    const mpwikFetchSpy = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('tauron-dystrybucja.pl')) {
        return new Response(SAMPLE_TAURON, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Service Unavailable', { status: 503 });
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(mpwikFetchSpy);

    await refreshOutagesCron(env, t4);
    const mpFail = await readOutageSnapshot(kv, 'mpwik');
    expect(mpFail.ok && mpFail.snapshot?.events).toHaveLength(1);
    expect(mpFail.ok && mpFail.snapshot?.consecutiveFailures).toBe(1);
    expect(mpFail.ok && (mpFail.snapshot?.skipUntil ?? 0)).toBe(t4 + 4 * 3600_000);

    // +2h later: MPWiK must be skipped due to 4h backoff
    mpwikFetchSpy.mockClear();
    await refreshOutagesCron(env, t4 + 2 * 3600_000);
    const fetchedUrls = mpwikFetchSpy.mock.calls.map(c => String(c[0]));
    expect(fetchedUrls.some(u => u.includes('mpwik'))).toBe(false);
  });
});
