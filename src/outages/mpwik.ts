import { UPSTREAM_USER_AGENT } from '../ekosystem/handler';
import { OutageFetchResult } from './tauron';
import { parseWarsawLocalToUtcIso, readResponseTextCapped } from './time';
import { NormalizedOutageRaw } from './types';

const MPWIK_LAYER0_URL =
  'https://geoportal.mpwik.wroc.pl/server/rest/services/WAB/WAB_awarie_zew_/MapServer/0/query';
const MPWIK_PUBLIC_URL =
  'https://geoportal.mpwik.wroc.pl/portal/apps/webappviewer/index.html?id=2d0dcc6b15c5448ab0d6c360a1eceb70';
const MPWIK_MAX_BYTES = 512 * 1024; // 512 KB cap
const MPWIK_TIMEOUT_MS = 15_000;
const FALLBACK_EMERGENCY_DURATION_MS = 4 * 60 * 60 * 1000;

const ALLOWED_MPWIK_CODES = new Set(['A', 'AZ', 'W', 'WZ']);

interface MpwikFeature {
  attributes?: {
    ID?: unknown;
    TRESC?: unknown;
    RODZAJ_ARCIMS?: unknown;
    PLAN_DATA_WYLACZ?: unknown;
    PLAN_DATA_WLACZ?: unknown;
  };
}

function extractWaterTruckNote(tresc: string): string | undefined {
  const lines = tresc.replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  const notes = lines.filter(l => /beczkow[oó]z|zast[eę]pcz\w+\s+punkt/i.test(l));
  return notes.length > 0 ? notes.join(' ') : undefined;
}

export function parseMpwikLayer0Response(rawText: string, nowMs: number): OutageFetchResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'mpwik_invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'mpwik_unexpected_shape' };
  }

  const obj = parsed as { error?: unknown; exceededTransferLimit?: unknown; features?: unknown };

  // ArcGIS returns errors as HTTP 200 with {"error": {...}}
  if (obj.error) {
    return { ok: false, reason: 'mpwik_arcgis_error' };
  }

  if (obj.exceededTransferLimit === true) {
    return { ok: false, reason: 'mpwik_exceeded_transfer_limit' };
  }

  if (!Array.isArray(obj.features)) {
    return { ok: false, reason: 'mpwik_missing_features' };
  }

  const events: NormalizedOutageRaw[] = [];
  const seen = new Set<string>();

  for (const feat of obj.features as MpwikFeature[]) {
    const attrs = feat?.attributes;
    if (!attrs || typeof attrs !== 'object') continue;

    const code = typeof attrs.RODZAJ_ARCIMS === 'string' ? attrs.RODZAJ_ARCIMS.trim().toUpperCase() : '';
    if (!ALLOWED_MPWIK_CODES.has(code)) {
      if (code && code !== 'UT' && code !== 'CZ') {
        console.warn(JSON.stringify({ event: 'mpwik_unknown_code', code }));
      }
      continue;
    }

    const idVal = attrs.ID;
    const externalId =
      typeof idVal === 'number' || typeof idVal === 'string' ? String(idVal).trim() : '';
    const tresc = typeof attrs.TRESC === 'string' ? attrs.TRESC.trim() : '';
    if (!externalId || !tresc) continue;

    // Fail loudly only on true schema drift (numeric epoch-ms timestamps); skip rows with null/empty strings
    if (typeof attrs.PLAN_DATA_WYLACZ === 'number' || typeof attrs.PLAN_DATA_WLACZ === 'number') {
      return { ok: false, reason: 'mpwik_schema_date_type_drift' };
    }
    if (typeof attrs.PLAN_DATA_WYLACZ !== 'string' || !attrs.PLAN_DATA_WYLACZ.trim()) {
      continue;
    }
    const startUtc = parseWarsawLocalToUtcIso(attrs.PLAN_DATA_WYLACZ);
    if (!startUtc) continue;

    const isEmergency = code === 'A' || code === 'AZ' || /usuwaniu\s+awarii/i.test(tresc);
    const kind = isEmergency ? 'emergency' : 'planned';

    let endUtc: string | null = null;
    let endEstimated = false;
    if (typeof attrs.PLAN_DATA_WLACZ === 'string' && attrs.PLAN_DATA_WLACZ.trim()) {
      endUtc = parseWarsawLocalToUtcIso(attrs.PLAN_DATA_WLACZ);
    }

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
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    events.push({
      source: 'mpwik',
      externalId,
      kind,
      startUtc,
      endUtc,
      endEstimated: endEstimated || undefined,
      rawMessage: tresc,
      extraNote: extractWaterTruckNote(tresc),
      sourceUrl: MPWIK_PUBLIC_URL,
    });
  }

  events.sort((a, b) => a.externalId.localeCompare(b.externalId));
  return { ok: true, events, fetchedAt: nowMs };
}

export async function fetchMpwikWroclawOutages(nowMs: number = Date.now()): Promise<OutageFetchResult> {
  const params = new URLSearchParams({
    where: "RODZAJ_ARCIMS IN ('A','AZ','W','WZ')",
    outFields: 'ID,TRESC,RODZAJ_ARCIMS,PLAN_DATA_WYLACZ,PLAN_DATA_WLACZ',
    returnGeometry: 'false',
    f: 'json',
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), MPWIK_TIMEOUT_MS);

  try {
    let res: Response;
    try {
      res = await fetch(`${MPWIK_LAYER0_URL}?${params.toString()}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      return { ok: false, reason: isAbort ? 'mpwik_timeout' : 'mpwik_network_error' };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'mpwik_http_error', status: res.status };
    }

    // Imperva challenges return HTTP 200 with text/html -> reject strictly
    const contentType = res.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().includes('json')) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'mpwik_non_json_possible_waf', status: res.status };
    }

    const body = await readResponseTextCapped(res, MPWIK_MAX_BYTES);
    if (!body.ok) {
      return { ok: false, reason: `mpwik_${body.reason}`, status: res.status };
    }

    return parseMpwikLayer0Response(body.text, nowMs);
  } finally {
    clearTimeout(timeoutId);
  }
}
