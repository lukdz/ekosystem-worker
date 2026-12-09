import {
  buildServiceUnavailable,
  handleLegacyCalendarRequest,
  resolveWasteEvents,
  STALE_NOTICE_AFTER_MS,
  VALID_ID_RE,
} from '../ekosystem/handler';
import { StaleNotice } from '../ekosystem/ics';
import { ParsedWasteEvent } from '../ekosystem/parser';
import {
  computeEtag,
  computeShortHash,
  getWarsawIsoDate,
  matchesIfNoneMatch,
  VALID_ALARM_RE,
} from '../ics/utils';
import { readOutageSnapshot } from '../outages/cron';
import { generateUnifiedCalendarIcs, OutageStaleNotice } from '../outages/ics';
import { getStreetBySymUl, matchOutagesForAddress } from '../outages/matcher';
import { MatchedOutage, OutageKind, OutageSnapshot, OutageSource } from '../outages/types';
import { Env } from '../types';

export const VALID_ULIC_RE = /^(?:\d{4,6}|e\d{1,12})$/;
export const VALID_HOUSE_RE = /^[0-9]{1,4}[a-zA-Z]?(?:[/-][0-9]{1,4}[a-zA-Z]?)?$/;
export const VALID_PREV_HOUR_RE = /^prev([01]?\d|2[0-3])$/;

export function parseOutageSourcesParam(raw: string | null): OutageSource[] {
  if (!raw) return [];
  let decoded = raw;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  const tokens = decoded
    .toLowerCase()
    .split(/[,-]/)
    .map(t => t.trim())
    .filter(Boolean);
  const sources: OutageSource[] = [];
  for (const t of tokens) {
    if ((t === 't' || t === 'tauron') && !sources.includes('tauron')) sources.push('tauron');
    if ((t === 'm' || t === 'mpwik') && !sources.includes('mpwik')) sources.push('mpwik');
  }
  return sources;
}

export function parseOutageKindsParam(raw: string | null): OutageKind[] {
  if (!raw) return ['planned', 'emergency'];
  const tokens = raw
    .toLowerCase()
    .split(/[,-]/)
    .map(t => t.trim())
    .filter(Boolean);
  const kinds: OutageKind[] = [];
  for (const t of tokens) {
    if ((t === 'p' || t === 'planned') && !kinds.includes('planned')) kinds.push('planned');
    if ((t === 'e' || t === 'emergency') && !kinds.includes('emergency')) kinds.push('emergency');
  }
  return kinds.length > 0 ? kinds : ['planned', 'emergency'];
}

export async function handleV1CalendarRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const outageSources = parseOutageSourcesParam(url.searchParams.get('outages'));

  // 100% backwards-compatible fast path for waste-only /v1/calendar.ics links
  if (outageSources.length === 0) {
    return handleLegacyCalendarRequest(request, env, ctx);
  }

  const ulic = url.searchParams.get('ulic')?.trim() || '';
  const nr = url.searchParams.get('nr')?.trim() || '';
  if (!ulic || !nr || !VALID_ULIC_RE.test(ulic) || !VALID_HOUSE_RE.test(nr)) {
    return new Response('Missing or invalid ulic or nr for outages feed', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const street = getStreetBySymUl(ulic);
  if (!street) {
    return new Response('Unknown Wrocław street id (ulic)', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const idNumeru = url.searchParams.get('id_numeru')?.trim() || '';
  const idUlicy = url.searchParams.get('id_ulicy')?.trim() || '';
  const hasWasteParams = Boolean(idNumeru || idUlicy);
  if (hasWasteParams && (!VALID_ID_RE.test(idNumeru) || !VALID_ID_RE.test(idUlicy))) {
    return new Response('Invalid id_numeru or id_ulicy', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  // Determine requested waste types (only when waste params are provided)
  let requestedWasteTypes: string[] = [];
  if (hasWasteParams) {
    let typesParam = url.searchParams.get('types') ?? 'papier-zmieszane-bio-tworzywa-szklo';
    try {
      typesParam = decodeURIComponent(typesParam);
    } catch {
      // keep raw
    }
    requestedWasteTypes = typesParam
      .split(/[,-]/)
      .map(t => t.trim().toLowerCase())
      .filter(Boolean);
  }
  const hasWaste = hasWasteParams && requestedWasteTypes.length > 0;

  // Read requested outage snapshots from KV (pure read-only — single-writer cron updates KV)
  const snapshotResults = await Promise.all(
    outageSources.map(async src => ({ src, res: await readOutageSnapshot(env.EKOSYSTEM_CACHE, src) }))
  );
  if (snapshotResults.some(s => !s.res.ok)) {
    return buildServiceUnavailable(300);
  }

  let wasteEvents: ParsedWasteEvent[] = [];
  let wasteAddressHash = '';
  let wasteFetchedAt: number | null = null;
  let wasteCacheStatus: 'HIT' | 'MISS' | 'STALE' | 'NONE' = 'NONE';
  let wasteStaleNotice: StaleNotice | null = null;

  let nowMs = Date.now();
  let todayLocal = getWarsawIsoDate(nowMs);

  if (hasWaste) {
    const resolved = await resolveWasteEvents(request, env, ctx, idNumeru, idUlicy);
    if (!resolved.ok) {
      return resolved.response;
    }
    nowMs = resolved.nowMs;
    todayLocal = resolved.todayLocal;
    wasteCacheStatus = resolved.cacheStatus;
    wasteFetchedAt = resolved.responseFetchedAt;
    wasteAddressHash = await computeShortHash(resolved.cacheKey);
    wasteEvents = resolved.allEvents.filter(e => requestedWasteTypes.includes(e.categoryKey));

    if (
      wasteCacheStatus === 'STALE' &&
      wasteFetchedAt !== null &&
      nowMs - wasteFetchedAt >= STALE_NOTICE_AFTER_MS &&
      !wasteEvents.some(e => e.date >= todayLocal)
    ) {
      wasteStaleNotice = {
        date: todayLocal,
        lastUpdatedDate: getWarsawIsoDate(wasteFetchedAt),
      };
    }
  }

  // Filter & match outages
  const okinds = parseOutageKindsParam(url.searchParams.get('okinds'));
  const includeStreetWide = url.searchParams.get('sw') !== '0';
  const includeProbable = url.searchParams.get('prob') !== '0';

  const snapshots: OutageSnapshot[] = [];
  const staleOutageSources: OutageSource[] = [];
  let oldestStaleOkAt: number | null = null;
  let maxOutageChangedAt: number | null = null;

  for (const { src, res } of snapshotResults) {
    if (!res.ok || !res.snapshot) continue;
    const snap = res.snapshot;
    snapshots.push(snap);
    if (snap.changedAt > 0) {
      maxOutageChangedAt = maxOutageChangedAt === null ? snap.changedAt : Math.max(maxOutageChangedAt, snap.changedAt);
    }
    const neverLoadedAndFailing = snap.lastOkAt === 0 && snap.consecutiveFailures > 0;
    const staleOver48h = snap.lastOkAt > 0 && nowMs - snap.lastOkAt >= STALE_NOTICE_AFTER_MS;
    if (neverLoadedAndFailing || staleOver48h) {
      staleOutageSources.push(src);
      if (snap.lastOkAt > 0) {
        oldestStaleOkAt = oldestStaleOkAt === null ? snap.lastOkAt : Math.min(oldestStaleOkAt, snap.lastOkAt);
      }
    }
  }

  const allPreParsed = snapshots.flatMap(s => s.events);
  const outageMatches: MatchedOutage[] = matchOutagesForAddress(allPreParsed, street, nr, {
    kinds: okinds,
    includeProbable,
    includeStreetWide,
    nowMs,
  });

  const outageStaleNotice: OutageStaleNotice | null =
    staleOutageSources.length > 0
      ? {
          date: todayLocal,
          sources: staleOutageSources,
          lastOkDate: oldestStaleOkAt !== null ? getWarsawIsoDate(oldestStaleOkAt) : null,
        }
      : null;

  // Reminders
  const rawAlarm = url.searchParams.get('alarm')?.trim() || null;
  const wasteAlarm = rawAlarm && VALID_ALARM_RE.test(rawAlarm) ? rawAlarm : null;
  const combineWaste = url.searchParams.get('combine') === 'true';

  const rawOAlarm = url.searchParams.get('oalarm')?.trim() || null;
  let outageAlarm: string | null = null;
  if (rawOAlarm && (VALID_PREV_HOUR_RE.test(rawOAlarm) || VALID_ALARM_RE.test(rawOAlarm))) {
    outageAlarm = rawOAlarm;
  }

  // Anchor DTSTAMP & Last-Modified to changedAt / wasteFetchedAt (NOT cron lastOkAt!)
  // so unchanged feeds produce byte-identical ICS and genuine 304 Not Modified responses.
  const candidates: number[] = [];
  if (wasteFetchedAt !== null) candidates.push(wasteFetchedAt);
  if (maxOutageChangedAt !== null) candidates.push(maxOutageChangedAt);

  const todayMidnightMs = Date.parse(`${todayLocal}T00:00:00Z`);
  let effectiveTimestampMs: number | null = candidates.length > 0 ? Math.max(...candidates) : null;
  if (wasteStaleNotice || outageStaleNotice) {
    effectiveTimestampMs = Math.max(effectiveTimestampMs ?? todayMidnightMs, todayMidnightMs);
  }

  const dtstampDate = new Date(effectiveTimestampMs ?? todayMidnightMs);
  const lastUpdatedDate = effectiveTimestampMs !== null ? getWarsawIsoDate(effectiveTimestampMs) : null;
  const outageAddressHash = await computeShortHash(`${street.symUl}|${nr.toLowerCase()}`);

  const icsString = generateUnifiedCalendarIcs({
    hasWaste,
    hasOutages: true,
    wasteEvents,
    wasteAddressHash,
    wasteAlarm,
    combineWaste,
    wasteStaleNotice,
    outageMatches,
    outageAddressHash,
    outageStreetLabel: street.displayLabel,
    outageHouseNo: nr,
    outageAlarm,
    outageStaleNotice,
    dtstampDate,
    lastUpdatedDate,
  });

  const etag = await computeEtag(icsString);
  const headers: Record<string, string> = {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': `attachment; filename="${hasWaste ? 'wroclaw-kalendarz.ics' : 'wylaczenia.ics'}"`,
    'Cache-Control': 'no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    'X-Cache-Status': hasWaste ? wasteCacheStatus : 'HIT',
  };

  if (effectiveTimestampMs !== null) {
    headers['Last-Modified'] = new Date(effectiveTimestampMs).toUTCString();
  }

  // For outage feeds, 304 ONLY on If-None-Match (ETag is the true body hash of active non-expired events).
  // Skipping If-Modified-Since prevents returning a stale 304 after an outage ends without changedAt moving.
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(request.method === 'HEAD' ? null : icsString, { headers });
}
