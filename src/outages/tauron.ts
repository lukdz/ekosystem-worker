import { UPSTREAM_USER_AGENT } from '../ekosystem/handler';
import { readResponseTextCapped } from './time';
import { NormalizedOutageRaw } from './types';

const TAURON_AREA_URL = 'https://www.tauron-dystrybucja.pl/waapi/outages/area';
const TAURON_PUBLIC_URL = 'https://www.tauron-dystrybucja.pl/wylaczenia';
const TAURON_MAX_BYTES = 512 * 1024; // 512 KB cap (live Wrocław payload ~110-275 KB; keeps JSON.parse within Free 10ms CPU budget)
const TAURON_TIMEOUT_MS = 15_000;
const FALLBACK_EMERGENCY_DURATION_MS = 4 * 60 * 60 * 1000;

interface TauronRawItem {
  OutageId?: unknown;
  StartDate?: unknown;
  EndDate?: unknown;
  Message?: unknown;
  TypeId?: unknown;
  IsActive?: unknown;
}

export type OutageFetchResult =
  | { ok: true; events: NormalizedOutageRaw[]; fetchedAt: number }
  | { ok: false; reason: string; status?: number };

function normalizeIsoUtc(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function parseTauronAreaResponse(rawText: string, nowMs: number): OutageFetchResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'tauron_invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'tauron_unexpected_shape' };
  }

  const obj = parsed as { OutageItems?: unknown };
  if (!Array.isArray(obj.OutageItems)) {
    return { ok: false, reason: 'tauron_missing_outage_items' };
  }

  const events: NormalizedOutageRaw[] = [];
  const seen = new Set<string>();

  for (const raw of obj.OutageItems as TauronRawItem[]) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.IsActive === false) continue;

    const externalId = typeof raw.OutageId === 'string' ? raw.OutageId.trim() : '';
    const message = typeof raw.Message === 'string' ? raw.Message.trim() : '';
    const startUtc = normalizeIsoUtc(raw.StartDate);
    if (!externalId || !message || !startUtc) continue;

    const kind = raw.TypeId === 2 ? 'emergency' : raw.TypeId === 1 ? 'planned' : null;
    if (!kind) continue;

    let endUtc = normalizeIsoUtc(raw.EndDate);
    let endEstimated = false;
    const startMs = Date.parse(startUtc);

    if (!endUtc || Date.parse(endUtc) <= startMs) {
      if (kind === 'emergency') {
        endUtc = new Date(startMs + FALLBACK_EMERGENCY_DURATION_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
        endEstimated = true;
      } else {
        continue;
      }
    }

    if (Date.parse(endUtc) <= nowMs) continue;

    // Deduplicate identical OutageId + full StartDate timestamp (preserves multiple same-day windows with one OutageId)
    const compositeId = `${externalId}_${startUtc}`;
    if (seen.has(compositeId)) continue;
    seen.add(compositeId);

    events.push({
      source: 'tauron',
      externalId: compositeId,
      kind,
      startUtc,
      endUtc,
      endEstimated: endEstimated || undefined,
      rawMessage: message,
      sourceUrl: TAURON_PUBLIC_URL,
    });
  }

  events.sort((a, b) => a.externalId.localeCompare(b.externalId));
  return { ok: true, events, fetchedAt: nowMs };
}

export async function fetchTauronWroclawOutages(nowMs: number = Date.now()): Promise<OutageFetchResult> {
  // 7-day lookback prevents active multi-day emergencies from falling out if Tauron filters on StartDate
  const fromDate = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
  const toDate = new Date(nowMs + 14 * 24 * 60 * 60 * 1000).toISOString();

  const params = new URLSearchParams({
    provinceGAID: '2',
    districtGAID: '1047',
    communeGAID: '3250',
    fromDate,
    toDate,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TAURON_TIMEOUT_MS);

  try {
    let res: Response;
    try {
      res = await fetch(`${TAURON_AREA_URL}?${params.toString()}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      return { ok: false, reason: isAbort ? 'tauron_timeout' : 'tauron_network_error' };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'tauron_http_error', status: res.status };
    }

    const contentType = res.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().includes('json')) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'tauron_non_json_content_type', status: res.status };
    }

    const body = await readResponseTextCapped(res, TAURON_MAX_BYTES);
    if (!body.ok) {
      return { ok: false, reason: `tauron_${body.reason}`, status: res.status };
    }

    return parseTauronAreaResponse(body.text, nowMs);
  } finally {
    clearTimeout(timeoutId);
  }
}
