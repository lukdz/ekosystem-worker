import {
  computeEtag,
  computeShortHash,
  getWarsawIsoDate,
  matchesIfModifiedSince,
  matchesIfNoneMatch,
  VALID_ALARM_RE,
} from '../ics/utils';
import { Env } from '../types';
import { generateWasteIcs, StaleNotice } from './ics';
import { ParsedWasteEvent, parseEkosystemHtml } from './parser';

interface CacheMetadata {
  fetchedAt?: number;
}

interface BackoffState {
  failures: number;
  reason: string;
  firstFailedAt: number;
  nextRetryAt: number;
  inFlightUntil?: number;
}

interface BreakerState {
  windowStart: number;
  recentKeys: string[];
  failures: number;
  openUntil: number;
  canaryUntil?: number;
}

type UpstreamFetchResult =
  | { ok: true; rawJson: string; events: ParsedWasteEvent[]; fetchedAt: number }
  | { ok: false; reason: string; status?: number; retryAfterSeconds?: number };

type KvReadResult<T> = { ok: true; value: T } | { ok: false };

export type ResolvedWasteResult =
  | {
      ok: true;
      allEvents: ParsedWasteEvent[];
      cacheStatus: 'HIT' | 'MISS' | 'STALE';
      responseFetchedAt: number | null;
      cacheKey: string;
      nowMs: number;
      todayLocal: string;
    }
  | { ok: false; response: Response };

export const UPSTREAM_USER_AGENT = 'WroclawWasteCalendar/1.0 (+https://github.com/lukdz/ekosystem-worker)';
export const VALID_ID_RE = /^\d{1,12}$/;

const CACHE_FRESH_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Stale entries are retained for 30 days from the last successful fetch (not extended on stale reads)
const CACHE_STALE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const STALE_NOTICE_AFTER_MS = 48 * 60 * 60 * 1000; // Show in-calendar notice after 48h stale with no upcoming events
const PARTIAL_ACCEPT_AFTER_MS = 72 * 60 * 60 * 1000; // Accept consistent partial changes after 72h

// Keep backoff records for 7 days (> max 27.6h jittered wait and > 72h partial-accept window)
const NEG_KV_TTL_SECONDS = 7 * 24 * 60 * 60;
const IN_FLIGHT_LEASE_SECONDS = 60; // KV minimum TTL for pre-fetch lease
const KV_OUTAGE_RETRY_AFTER_SECONDS = 300;
const COLD_MISS_RATE_LIMIT_RETRY_AFTER_SECONDS = 60;
const RETRY_AFTER_MIN_SECONDS = 60;
const RETRY_AFTER_MAX_SECONDS = 24 * 60 * 60;
const UPSTREAM_TIMEOUT_MS = 15_000;

// Exponential backoff ladders (seconds)
const BACKOFF_SWR_SECONDS = [2 * 3600, 4 * 3600, 6 * 3600]; // 2h -> 4h -> 6h
const BACKOFF_EMPTY_SECONDS = [1 * 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600]; // 1h -> 3h -> 6h -> 12h -> 24h
const BACKOFF_TRANSIENT_SECONDS = [30 * 60, 1 * 3600, 2 * 3600, 6 * 3600]; // 30m -> 1h -> 2h -> 6h
const BACKOFF_PARTIAL_SECONDS = [6 * 3600, 12 * 3600, 24 * 3600]; // 6h -> 12h -> 24h

// Global circuit breaker settings (protects ekosystem.wroc.pl during city-wide rollovers/outages)
const BREAKER_KEY = 'upstream:breaker';
const BREAKER_WINDOW_MS = 15 * 60 * 1000; // 15-minute failure window
const BREAKER_THRESHOLD_KEYS = 3; // Distinct failing addresses to trip breaker
const BREAKER_BACKOFF_SECONDS = [30 * 60, 1 * 3600, 2 * 3600, 6 * 3600]; // 30m -> 1h -> 2h -> 6h
const BREAKER_KV_TTL_SECONDS = 12 * 60 * 60;

// Transient in-isolate promise coalescing map (always cleaned up in finally)
const inFlightFetches = new Map<string, Promise<UpstreamFetchResult>>();
let warnedMissingRateLimiters = false;

function isAbortOrTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

function applyJitter(seconds: number, factor: number = 0.15): number {
  const delta = (Math.random() * 2 - 1) * factor;
  return Math.max(60, Math.round(seconds * (1 + delta)));
}

function getBackoffSeconds(
  kind: 'swr' | 'empty' | 'transient' | 'partial',
  failureCount: number
): number {
  const ladder =
    kind === 'swr'
      ? BACKOFF_SWR_SECONDS
      : kind === 'empty'
        ? BACKOFF_EMPTY_SECONDS
        : kind === 'partial'
          ? BACKOFF_PARTIAL_SECONDS
          : BACKOFF_TRANSIENT_SECONDS;
  const idx = Math.min(Math.max(0, failureCount - 1), ladder.length - 1);
  return applyJitter(ladder[idx]);
}

function isRateLimitOrBlockStatus(status: number | undefined): boolean {
  return status === 429 || status === 403;
}

function parseRetryAfterSeconds(header: string | null, nowMs: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(RETRY_AFTER_MIN_SECONDS, seconds));
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    const deltaSeconds = Math.ceil((parsedMs - nowMs) / 1000);
    return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(RETRY_AFTER_MIN_SECONDS, deltaSeconds));
  }

  return undefined;
}

function isSystemicUpstreamFailure(
  reason: string,
  status: number | undefined,
  isKnownGoodAddress: boolean
): boolean {
  if (reason === 'upstream_http_error') {
    return status === undefined || status >= 500 || isRateLimitOrBlockStatus(status);
  }
  if (
    reason === 'upstream_timeout' ||
    reason === 'upstream_network_error' ||
    reason === 'upstream_body_error' ||
    reason === 'invalid_json' ||
    reason === 'unexpected_json_shape' ||
    reason === 'missing_schedule_table'
  ) {
    return true;
  }
  if (isKnownGoodAddress && (reason === 'upstream_empty_result' || reason === 'no_events_parsed')) {
    return true;
  }
  return false;
}

function getEffectiveRetryAt(backoff: BackoffState | null): number {
  if (!backoff) return 0;
  return Math.max(backoff.nextRetryAt, backoff.inFlightUntil ?? 0);
}

async function fetchUpstreamScheduleOnce(idNumeru: string, idUlicy: string): Promise<UpstreamFetchResult> {
  const formData = new URLSearchParams();
  formData.append('action', 'waste_disposal_form_get_schedule_direct');
  formData.append('id_numeru', idNumeru);
  formData.append('id_ulicy', idUlicy);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let rawJson: string;
  let status: number;
  try {
    let apiRes: Response;
    try {
      apiRes = await fetch('https://ekosystem.wroc.pl/wp-admin/admin-ajax.php', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
        body: formData.toString(),
        signal: controller.signal,
      });
    } catch (err) {
      return {
        ok: false,
        reason: isAbortOrTimeoutError(err) ? 'upstream_timeout' : 'upstream_network_error',
      };
    }

    status = apiRes.status;
    if (!apiRes.ok) {
      const retryAfterSeconds = parseRetryAfterSeconds(apiRes.headers.get('Retry-After'));
      return { ok: false, reason: 'upstream_http_error', status, retryAfterSeconds };
    }

    try {
      rawJson = await apiRes.text();
    } catch (err) {
      return {
        ok: false,
        reason: isAbortOrTimeoutError(err) ? 'upstream_timeout' : 'upstream_body_error',
        status,
      };
    }
  } finally {
    clearTimeout(timeoutId);
  }

  const parsed = parseEkosystemHtml(rawJson);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, status };
  }

  return { ok: true, rawJson, events: parsed.events, fetchedAt: Date.now() };
}

function fetchUpstreamSchedule(cacheKey: string, idNumeru: string, idUlicy: string): Promise<UpstreamFetchResult> {
  const existing = inFlightFetches.get(cacheKey);
  if (existing) {
    return existing;
  }
  const promise = fetchUpstreamScheduleOnce(idNumeru, idUlicy).finally(() => {
    inFlightFetches.delete(cacheKey);
  });
  inFlightFetches.set(cacheKey, promise);
  return promise;
}

async function safeKvGetWithMetadata(
  kv: KVNamespace,
  key: string
): Promise<KvReadResult<KVNamespaceGetWithMetadataResult<string, CacheMetadata>>> {
  try {
    const value = await kv.getWithMetadata<CacheMetadata>(key);
    return { ok: true, value };
  } catch (err) {
    console.error(JSON.stringify({
      event: 'kv_read_error',
      key,
      error: err instanceof Error ? err.message : String(err),
    }));
    return { ok: false };
  }
}

async function safeKvGetJson<T>(kv: KVNamespace, key: string): Promise<KvReadResult<T | null>> {
  try {
    const raw = await kv.get(key);
    if (raw === null) return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(raw) as T };
    } catch {
      return { ok: true, value: null };
    }
  } catch (err) {
    console.error(JSON.stringify({
      event: 'kv_read_error',
      key,
      error: err instanceof Error ? err.message : String(err),
    }));
    return { ok: false };
  }
}

async function safeKvPut(
  kv: KVNamespace,
  key: string,
  value: string,
  options: KVNamespacePutOptions
): Promise<void> {
  try {
    await kv.put(key, value, options);
  } catch (err) {
    console.error(JSON.stringify({
      event: 'kv_write_error',
      key,
      error: err instanceof Error ? err.message : String(err),
    }));
  }
}

async function safeKvDelete(kv: KVNamespace, key: string): Promise<void> {
  try {
    await kv.delete(key);
  } catch (err) {
    console.error(JSON.stringify({
      event: 'kv_delete_error',
      key,
      error: err instanceof Error ? err.message : String(err),
    }));
  }
}

async function checkGlobalBreaker(
  kv: KVNamespace,
  nowMs: number
): Promise<{ blocked: boolean; retryAfterSeconds: number; breaker: BreakerState | null; kvFailed?: boolean }> {
  const res = await safeKvGetJson<BreakerState>(kv, BREAKER_KEY);
  if (!res.ok) {
    return { blocked: false, retryAfterSeconds: 0, breaker: null, kvFailed: true };
  }
  const breaker = res.value;
  if (!breaker) {
    return { blocked: false, retryAfterSeconds: 0, breaker: null };
  }

  if (breaker.openUntil > nowMs) {
    return {
      blocked: true,
      retryAfterSeconds: Math.max(60, Math.ceil((breaker.openUntil - nowMs) / 1000)),
      breaker,
    };
  }

  if (breaker.openUntil > 0 && breaker.canaryUntil && breaker.canaryUntil > nowMs) {
    return {
      blocked: true,
      retryAfterSeconds: Math.max(60, Math.ceil((breaker.canaryUntil - nowMs) / 1000)),
      breaker,
    };
  }

  return { blocked: false, retryAfterSeconds: 0, breaker };
}

function getBackoffSecondsFromLadder(ladder: number[], failures: number): number {
  const idx = Math.min(Math.max(0, failures - 1), ladder.length - 1);
  return applyJitter(ladder[idx]);
}

async function recordGlobalBreakerFailure(
  kv: KVNamespace,
  cacheKey: string,
  wasCanaryAttempt: boolean,
  nowMs: number,
  options?: { immediateTrip?: boolean; minDelaySeconds?: number }
): Promise<void> {
  const latestRes = await safeKvGetJson<BreakerState>(kv, BREAKER_KEY);
  const latest = latestRes.ok ? latestRes.value : null;

  const isOpenOrHalfOpen = wasCanaryAttempt || (latest !== null && latest.openUntil > 0);
  let windowStart = latest?.windowStart ?? nowMs;
  let recentKeys = latest?.recentKeys ? [...latest.recentKeys] : [];
  let failures = latest?.failures ?? 0;
  let openUntil = latest?.openUntil ?? 0;
  let appliedDelaySec = 0;

  if (isOpenOrHalfOpen) {
    failures = Math.max(1, failures + 1);
    const ladderDelaySec = getBackoffSecondsFromLadder(BREAKER_BACKOFF_SECONDS, failures);
    appliedDelaySec = Math.max(ladderDelaySec, options?.minDelaySeconds ?? 0);
    openUntil = Math.max(openUntil, nowMs + appliedDelaySec * 1000);
    console.warn(JSON.stringify({
      event: 'global_breaker_extended',
      cacheKey,
      failures,
      delaySec: appliedDelaySec,
      immediateTrip: Boolean(options?.immediateTrip),
    }));
  } else {
    if (nowMs - windowStart > BREAKER_WINDOW_MS) {
      windowStart = nowMs;
      recentKeys = [];
    }
    if (!recentKeys.includes(cacheKey)) {
      recentKeys.push(cacheKey);
    }
    if (options?.immediateTrip || recentKeys.length >= BREAKER_THRESHOLD_KEYS) {
      failures = 1;
      const ladderDelaySec = getBackoffSecondsFromLadder(BREAKER_BACKOFF_SECONDS, failures);
      appliedDelaySec = Math.max(ladderDelaySec, options?.minDelaySeconds ?? 0);
      openUntil = Math.max(openUntil, nowMs + appliedDelaySec * 1000);
      console.warn(JSON.stringify({
        event: 'global_breaker_opened',
        recentKeysCount: recentKeys.length,
        delaySec: appliedDelaySec,
        immediateTrip: Boolean(options?.immediateTrip),
      }));
    }
  }

  const nextState: BreakerState = {
    windowStart,
    recentKeys: recentKeys.slice(-20),
    failures,
    openUntil,
  };

  const remainingOpenSec = openUntil > nowMs ? Math.ceil((openUntil - nowMs) / 1000) : 0;
  const ttlSeconds = Math.max(BREAKER_KV_TTL_SECONDS, remainingOpenSec + 3600);

  await safeKvPut(kv, BREAKER_KEY, JSON.stringify(nextState), {
    expirationTtl: ttlSeconds,
  });
}

async function writePreFetchLease(
  kv: KVNamespace,
  retryKey: string,
  prevBackoff: BackoffState | null,
  nowMs: number
): Promise<void> {
  if (prevBackoff && prevBackoff.failures > 0) {
    const leaseState: BackoffState = {
      ...prevBackoff,
      inFlightUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000,
    };
    await safeKvPut(kv, retryKey, JSON.stringify(leaseState), {
      expirationTtl: NEG_KV_TTL_SECONDS,
    });
  } else {
    const leaseState: BackoffState = {
      failures: 0,
      reason: 'in_flight',
      firstFailedAt: nowMs,
      nextRetryAt: 0,
      inFlightUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000,
    };
    await safeKvPut(kv, retryKey, JSON.stringify(leaseState), {
      expirationTtl: IN_FLIGHT_LEASE_SECONDS,
    });
  }
}

function droppedFutureCategories(
  previous: ParsedWasteEvent[],
  next: ParsedWasteEvent[],
  todayUtc: string
): string[] {
  const nextCategories = new Set(next.map(e => e.categoryKey));
  const dropped = new Set<string>();
  for (const e of previous) {
    if (e.date > todayUtc && !nextCategories.has(e.categoryKey)) {
      dropped.add(e.categoryKey);
    }
  }
  return [...dropped];
}

async function refreshInBackground(
  env: Env,
  cacheKey: string,
  retryKey: string,
  idNumeru: string,
  idUlicy: string,
  previousEvents: ParsedWasteEvent[],
  hasUpcoming: boolean,
  todayLocal: string
): Promise<void> {
  const nowMs = Date.now();

  const breakerCheck = await checkGlobalBreaker(env.EKOSYSTEM_CACHE, nowMs);
  if (breakerCheck.kvFailed || breakerCheck.blocked) {
    return;
  }

  const negRes = await safeKvGetJson<BackoffState>(env.EKOSYSTEM_CACHE, retryKey);
  if (!negRes.ok) {
    return;
  }
  const prevBackoff = negRes.value;
  if (getEffectiveRetryAt(prevBackoff) > nowMs) {
    return;
  }

  const wasCanaryAttempt = breakerCheck.breaker !== null && breakerCheck.breaker.openUntil > 0;

  await writePreFetchLease(env.EKOSYSTEM_CACHE, retryKey, prevBackoff, nowMs);

  if (wasCanaryAttempt && breakerCheck.breaker) {
    await safeKvPut(
      env.EKOSYSTEM_CACHE,
      BREAKER_KEY,
      JSON.stringify({ ...breakerCheck.breaker, canaryUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000 }),
      { expirationTtl: BREAKER_KV_TTL_SECONDS }
    );
  }

  const upstream = await fetchUpstreamSchedule(cacheKey, idNumeru, idUlicy);
  const doneMs = Date.now();

  if (upstream.ok) {
    if (wasCanaryAttempt) {
      await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
    }

    const dropped = droppedFutureCategories(previousEvents, upstream.events, todayLocal);
    const partialConsistentLongEnough =
      prevBackoff?.reason === 'partial_drop' &&
      doneMs - prevBackoff.firstFailedAt >= PARTIAL_ACCEPT_AFTER_MS;

    if (dropped.length > 0 && !partialConsistentLongEnough) {
      const failures = prevBackoff?.reason === 'partial_drop' ? prevBackoff.failures + 1 : 1;
      const firstFailedAt = prevBackoff?.reason === 'partial_drop' ? prevBackoff.firstFailedAt : doneMs;
      const delaySec = getBackoffSeconds('partial', failures);
      const nextBackoff: BackoffState = {
        failures,
        reason: 'partial_drop',
        firstFailedAt,
        nextRetryAt: doneMs + delaySec * 1000,
      };
      await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
        expirationTtl: NEG_KV_TTL_SECONDS,
      });
      console.warn(JSON.stringify({
        event: 'background_refresh_partial_rejected',
        cacheKey,
        droppedCategories: dropped,
        upstreamTotalEvents: upstream.events.length,
        failures,
        nextRetrySec: delaySec,
      }));
      return;
    }

    await safeKvPut(env.EKOSYSTEM_CACHE, cacheKey, upstream.rawJson, {
      expirationTtl: CACHE_STALE_TTL_SECONDS,
      metadata: { fetchedAt: upstream.fetchedAt },
    });
    if (prevBackoff && prevBackoff.failures > 0) {
      await safeKvDelete(env.EKOSYSTEM_CACHE, retryKey);
    }
  } else {
    const failures = (prevBackoff?.failures ?? 0) + 1;
    const firstFailedAt = prevBackoff && prevBackoff.failures > 0 ? prevBackoff.firstFailedAt : doneMs;
    const backoffKind = hasUpcoming
      ? 'swr'
      : upstream.reason === 'upstream_empty_result' || upstream.reason === 'no_events_parsed'
        ? 'empty'
        : 'transient';
    const delaySec = Math.max(
      getBackoffSeconds(backoffKind, failures),
      upstream.retryAfterSeconds ?? 0
    );
    const nextBackoff: BackoffState = {
      failures,
      reason: upstream.reason,
      firstFailedAt,
      nextRetryAt: doneMs + delaySec * 1000,
    };
    await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
      expirationTtl: NEG_KV_TTL_SECONDS,
    });
    if (isSystemicUpstreamFailure(upstream.reason, upstream.status, true)) {
      await recordGlobalBreakerFailure(env.EKOSYSTEM_CACHE, cacheKey, wasCanaryAttempt, doneMs, {
        immediateTrip: isRateLimitOrBlockStatus(upstream.status),
        minDelaySeconds: upstream.retryAfterSeconds,
      });
    } else if (wasCanaryAttempt) {
      await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
    }
    console.warn(JSON.stringify({
      event: 'background_refresh_failed',
      cacheKey,
      reason: upstream.reason,
      upstreamStatus: upstream.status,
      retryAfterSeconds: upstream.retryAfterSeconds,
      failures,
      nextRetrySec: delaySec,
    }));
  }
}

export function buildServiceUnavailable(retryAfterSeconds: number): Response {
  return new Response('Upstream schedule temporarily unavailable', {
    status: 503,
    headers: {
      'Retry-After': String(Math.max(60, Math.round(retryAfterSeconds))),
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function checkColdMissRateLimit(
  request: Request,
  env: Env
): Promise<{ allowed: boolean; scope?: 'ip' | 'location' | 'error' }> {
  if ((!env.COLD_MISS_IP_LIMITER || !env.COLD_MISS_GLOBAL_LIMITER) && !warnedMissingRateLimiters) {
    warnedMissingRateLimiters = true;
    console.warn(JSON.stringify({
      event: 'cold_miss_rate_limiters_missing',
      hasIpLimiter: Boolean(env.COLD_MISS_IP_LIMITER),
      hasLocationLimiter: Boolean(env.COLD_MISS_GLOBAL_LIMITER),
    }));
  }

  try {
    if (env.COLD_MISS_IP_LIMITER) {
      const clientIp = request.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
      const ipOutcome = await env.COLD_MISS_IP_LIMITER.limit({ key: `ip:${clientIp}` });
      if (!ipOutcome.success) {
        return { allowed: false, scope: 'ip' };
      }
    }
    if (env.COLD_MISS_GLOBAL_LIMITER) {
      const locationOutcome = await env.COLD_MISS_GLOBAL_LIMITER.limit({ key: 'location' });
      if (!locationOutcome.success) {
        return { allowed: false, scope: 'location' };
      }
    }
    return { allowed: true };
  } catch (err) {
    console.error(JSON.stringify({
      event: 'cold_miss_rate_limit_error',
      error: err instanceof Error ? err.message : String(err),
    }));
    return { allowed: false, scope: 'error' };
  }
}

export async function resolveWasteEvents(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  idNumeru: string,
  idUlicy: string
): Promise<ResolvedWasteResult> {
  const cacheKey = `${idNumeru}_${idUlicy}`;
  const retryKey = `neg:${cacheKey}`;
  const cachedRes = await safeKvGetWithMetadata(env.EKOSYSTEM_CACHE, cacheKey);
  if (!cachedRes.ok) {
    return { ok: false, response: buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS) };
  }
  const cached = cachedRes.value;

  let cachedEvents: ParsedWasteEvent[] | null = null;
  if (cached.value) {
    const parsedCached = parseEkosystemHtml(cached.value);
    if (parsedCached.ok) {
      cachedEvents = parsedCached.events;
    } else {
      console.warn(JSON.stringify({
        event: 'cache_invalid_ignored',
        cacheKey,
        reason: parsedCached.reason,
      }));
    }
  }

  const nowMs = Date.now();
  const todayLocal = getWarsawIsoDate(nowMs);
  const fetchedAt = cached.metadata?.fetchedAt;
  const isFresh = cachedEvents !== null && (fetchedAt == null || nowMs - fetchedAt < CACHE_FRESH_TTL_MS);

  if (isFresh && cachedEvents !== null) {
    return {
      ok: true,
      allEvents: cachedEvents,
      cacheStatus: 'HIT',
      responseFetchedAt: fetchedAt ?? null,
      cacheKey,
      nowMs,
      todayLocal,
    };
  }

  if (cachedEvents !== null) {
    const hasUpcoming = cachedEvents.some(e => e.date >= todayLocal);
    ctx.waitUntil(
      refreshInBackground(env, cacheKey, retryKey, idNumeru, idUlicy, cachedEvents, hasUpcoming, todayLocal)
    );
    return {
      ok: true,
      allEvents: cachedEvents,
      cacheStatus: 'STALE',
      responseFetchedAt: fetchedAt ?? null,
      cacheKey,
      nowMs,
      todayLocal,
    };
  }

  const existingInFlight = inFlightFetches.get(cacheKey);
  if (existingInFlight) {
    const upstream = await existingInFlight;
    if (upstream.ok) {
      return {
        ok: true,
        allEvents: upstream.events,
        cacheStatus: 'MISS',
        responseFetchedAt: upstream.fetchedAt,
        cacheKey,
        nowMs,
        todayLocal,
      };
    }
    return { ok: false, response: buildServiceUnavailable(IN_FLIGHT_LEASE_SECONDS) };
  }

  const breakerCheck = await checkGlobalBreaker(env.EKOSYSTEM_CACHE, nowMs);
  if (breakerCheck.kvFailed) {
    return { ok: false, response: buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS) };
  }
  if (breakerCheck.blocked) {
    console.warn(JSON.stringify({
      event: 'global_breaker_blocked_miss',
      cacheKey,
      retryAfterSeconds: breakerCheck.retryAfterSeconds,
    }));
    return { ok: false, response: buildServiceUnavailable(breakerCheck.retryAfterSeconds) };
  }

  const negRes = await safeKvGetJson<BackoffState>(env.EKOSYSTEM_CACHE, retryKey);
  if (!negRes.ok) {
    return { ok: false, response: buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS) };
  }
  const prevBackoff = negRes.value;
  const effectiveRetryAt = getEffectiveRetryAt(prevBackoff);
  if (effectiveRetryAt > nowMs) {
    const retryAfter = Math.max(60, Math.ceil((effectiveRetryAt - nowMs) / 1000));
    console.warn(JSON.stringify({
      event: 'negative_cache_hit',
      cacheKey,
      reason: prevBackoff?.reason ?? 'in_flight',
      retryAfterSeconds: retryAfter,
    }));
    return { ok: false, response: buildServiceUnavailable(retryAfter) };
  }

  const rateLimit = await checkColdMissRateLimit(request, env);
  if (!rateLimit.allowed) {
    console.warn(JSON.stringify({
      event: 'cold_miss_rate_limited',
      cacheKey,
      scope: rateLimit.scope,
    }));
    return { ok: false, response: buildServiceUnavailable(COLD_MISS_RATE_LIMIT_RETRY_AFTER_SECONDS) };
  }

  const wasCanaryAttempt = breakerCheck.breaker !== null && breakerCheck.breaker.openUntil > 0;

  await writePreFetchLease(env.EKOSYSTEM_CACHE, retryKey, prevBackoff, nowMs);

  if (wasCanaryAttempt && breakerCheck.breaker) {
    await safeKvPut(
      env.EKOSYSTEM_CACHE,
      BREAKER_KEY,
      JSON.stringify({ ...breakerCheck.breaker, canaryUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000 }),
      { expirationTtl: BREAKER_KV_TTL_SECONDS }
    );
  }

  const upstream = await fetchUpstreamSchedule(cacheKey, idNumeru, idUlicy);
  const doneMs = Date.now();

  if (upstream.ok) {
    ctx.waitUntil(
      (async () => {
        await safeKvPut(env.EKOSYSTEM_CACHE, cacheKey, upstream.rawJson, {
          expirationTtl: CACHE_STALE_TTL_SECONDS,
          metadata: { fetchedAt: upstream.fetchedAt },
        });
        if (prevBackoff && prevBackoff.failures > 0) {
          await safeKvDelete(env.EKOSYSTEM_CACHE, retryKey);
        }
        if (wasCanaryAttempt) {
          await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
        }
      })()
    );
    return {
      ok: true,
      allEvents: upstream.events,
      cacheStatus: 'MISS',
      responseFetchedAt: upstream.fetchedAt,
      cacheKey,
      nowMs,
      todayLocal,
    };
  }

  const failures = (prevBackoff?.failures ?? 0) + 1;
  const firstFailedAt = prevBackoff && prevBackoff.failures > 0 ? prevBackoff.firstFailedAt : doneMs;
  const backoffKind =
    upstream.reason === 'upstream_empty_result' || upstream.reason === 'no_events_parsed'
      ? 'empty'
      : 'transient';
  const delaySec = Math.max(
    getBackoffSeconds(backoffKind, failures),
    upstream.retryAfterSeconds ?? 0
  );
  const nextBackoff: BackoffState = {
    failures,
    reason: upstream.reason,
    firstFailedAt,
    nextRetryAt: doneMs + delaySec * 1000,
  };
  ctx.waitUntil(
    (async () => {
      await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
        expirationTtl: NEG_KV_TTL_SECONDS,
      });
      if (isSystemicUpstreamFailure(upstream.reason, upstream.status, false)) {
        await recordGlobalBreakerFailure(env.EKOSYSTEM_CACHE, cacheKey, wasCanaryAttempt, doneMs, {
          immediateTrip: isRateLimitOrBlockStatus(upstream.status),
          minDelaySeconds: upstream.retryAfterSeconds,
        });
      } else if (wasCanaryAttempt) {
        await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
      }
    })()
  );
  console.error(JSON.stringify({
    event: 'upstream_failed_no_fallback',
    cacheKey,
    reason: upstream.reason,
    upstreamStatus: upstream.status,
    retryAfterSeconds: upstream.retryAfterSeconds,
    failures,
    nextRetrySec: delaySec,
  }));
  return { ok: false, response: buildServiceUnavailable(delaySec) };
}

export async function handleLegacyCalendarRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const idNumeru = url.searchParams.get('id_numeru')?.trim();
  const idUlicy = url.searchParams.get('id_ulicy')?.trim();

  if (!idNumeru || !idUlicy) {
    return new Response('Missing id_numeru or id_ulicy', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  if (!VALID_ID_RE.test(idNumeru) || !VALID_ID_RE.test(idUlicy)) {
    return new Response('Invalid id_numeru or id_ulicy', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  let typesParam = url.searchParams.get('types') || 'papier-zmieszane-bio-tworzywa-szklo';
  try {
    typesParam = decodeURIComponent(typesParam);
  } catch {
    // keep original
  }
  // Accept '-' (v1 default, avoids Google Calendar comma double-encoding) and ',' (legacy)
  const requestedTypes = typesParam
    .split(/[,-]/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  const rawAlarm = url.searchParams.get('alarm')?.trim() || null;
  const alarm = rawAlarm && VALID_ALARM_RE.test(rawAlarm) ? rawAlarm : null;
  const combine = url.searchParams.get('combine') === 'true';

  const resolved = await resolveWasteEvents(request, env, ctx, idNumeru, idUlicy);
  if (!resolved.ok) {
    return resolved.response;
  }

  const { allEvents, cacheStatus, responseFetchedAt, cacheKey, nowMs, todayLocal } = resolved;
  const events = allEvents.filter(e => requestedTypes.includes(e.categoryKey));
  if (events.length === 0) {
    console.warn(JSON.stringify({
      event: 'filtered_empty',
      cacheKey,
      requestedTypes,
      totalEvents: allEvents.length,
      cacheStatus,
    }));
  }

  let staleNotice: StaleNotice | null = null;
  if (
    cacheStatus === 'STALE' &&
    responseFetchedAt !== null &&
    nowMs - responseFetchedAt >= STALE_NOTICE_AFTER_MS &&
    !events.some(e => e.date >= todayLocal)
  ) {
    staleNotice = {
      date: todayLocal,
      lastUpdatedDate: getWarsawIsoDate(responseFetchedAt),
    };
  }

  const todayMidnightMs = Date.parse(`${todayLocal}T00:00:00Z`);
  const effectiveTimestampMs = staleNotice
    ? Math.max(responseFetchedAt ?? todayMidnightMs, todayMidnightMs)
    : responseFetchedAt;
  const dtstampDate = new Date(effectiveTimestampMs ?? nowMs);

  const addressHash = await computeShortHash(cacheKey);
  const lastUpdatedDate = responseFetchedAt !== null ? getWarsawIsoDate(responseFetchedAt) : null;
  const icsString = generateWasteIcs(events, {
    addressHash,
    alarm,
    combine,
    dtstampDate,
    lastUpdatedDate,
    staleNotice,
  });
  const etag = await computeEtag(icsString);

  const headers: Record<string, string> = {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'attachment; filename="harmonogram.ics"',
    'Cache-Control': 'no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    'X-Cache-Status': cacheStatus,
  };

  if (effectiveTimestampMs !== null) {
    headers['Last-Modified'] = new Date(effectiveTimestampMs).toUTCString();
  }
  if (responseFetchedAt !== null) {
    headers['X-Cache-Age'] = String(Math.max(0, Math.floor((nowMs - responseFetchedAt) / 1000)));
  }

  const ifNoneMatch = request.headers.get('If-None-Match');
  const ifModifiedSince = request.headers.get('If-Modified-Since');
  const isNotModified = ifNoneMatch
    ? matchesIfNoneMatch(ifNoneMatch, etag)
    : effectiveTimestampMs !== null && matchesIfModifiedSince(ifModifiedSince, effectiveTimestampMs, nowMs);

  if (isNotModified) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(request.method === 'HEAD' ? null : icsString, { headers });
}
