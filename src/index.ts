import html from './index.html';

export interface Env {
  EKOSYSTEM_CACHE: KVNamespace;
  COLD_MISS_IP_LIMITER?: RateLimit;
  COLD_MISS_GLOBAL_LIMITER?: RateLimit;
}

const HTML_SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';"
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' }
        });
      }
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: HTML_SECURITY_HEADERS
      });
    }

    if (url.pathname === '/calendar.ics' || url.pathname === '/v1/calendar.ics') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' }
        });
      }
      return handleCalendarRequest(request, env, ctx);
    }

    return new Response('Not found', {
      status: 404,
      headers: { 'X-Content-Type-Options': 'nosniff' }
    });
  },
};

interface WasteEvent {
  type: string;
  emoji: string;
  date: string;
}

interface ParsedWasteEvent extends WasteEvent {
  categoryKey: string;
}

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

type ParseResult =
  | { ok: true; events: ParsedWasteEvent[] }
  | { ok: false; reason: string };

type UpstreamFetchResult =
  | { ok: true; rawJson: string; events: ParsedWasteEvent[]; fetchedAt: number }
  | { ok: false; reason: string; status?: number; retryAfterSeconds?: number };

type KvReadResult<T> = { ok: true; value: T } | { ok: false };

const UPSTREAM_USER_AGENT = 'WroclawWasteCalendar/1.0 (+https://github.com/lukdz/ekosystem-worker)';
const ICS_PRODID = '-//lukdz//Wroclaw Waste Calendar//PL';
const ICS_CALNAME = 'Wywóz Śmieci (Wrocław)';
const ICS_UID_DOMAIN = 'ekosystem-worker.lukdz.github.io';

const CACHE_FRESH_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Stale entries are retained for 30 days from the last successful fetch (not extended on stale reads)
const CACHE_STALE_TTL_SECONDS = 30 * 24 * 60 * 60;
const STALE_NOTICE_AFTER_MS = 48 * 60 * 60 * 1000; // Show in-calendar notice after 48h stale with no upcoming events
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

const VALID_ID_RE = /^\d{1,12}$/;
const VALID_ALARM_RE = /^[+-]?P(?:\d+W|\d+D(?:T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))?|T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))$/i;

// Transient in-isolate promise coalescing map (always cleaned up in finally)
const inFlightFetches = new Map<string, Promise<UpstreamFetchResult>>();
let warnedMissingRateLimiters = false;

const WARSAW_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function getWarsawIsoDate(ms: number): string {
  return WARSAW_DATE_FORMATTER.format(new Date(ms));
}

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
  // 5xx, 429/403 (throttling/WAF block), timeouts, network/body errors, and broken WordPress HTML/non-JSON
  // responses indicate a systemic upstream condition (never generic 4xx like 400/404).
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
  // Empty result / no events only counts as systemic for addresses that ALREADY had valid schedules
  // (prevents 3 bogus/non-existent IDs from tripping the global breaker for everyone).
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
          'User-Agent': UPSTREAM_USER_AGENT
        },
        body: formData.toString(),
        signal: controller.signal
      });
    } catch (err) {
      return {
        ok: false,
        reason: isAbortOrTimeoutError(err) ? 'upstream_timeout' : 'upstream_network_error'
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
        status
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
      error: err instanceof Error ? err.message : String(err)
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
      // Legacy non-JSON marker
      return { ok: true, value: null };
    }
  } catch (err) {
    console.error(JSON.stringify({
      event: 'kv_read_error',
      key,
      error: err instanceof Error ? err.message : String(err)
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
      error: err instanceof Error ? err.message : String(err)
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
      error: err instanceof Error ? err.message : String(err)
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
      breaker
    };
  }

  // Breaker window elapsed: allow only one canary fetch at a time
  if (breaker.openUntil > 0 && breaker.canaryUntil && breaker.canaryUntil > nowMs) {
    return {
      blocked: true,
      retryAfterSeconds: Math.max(60, Math.ceil((breaker.canaryUntil - nowMs) / 1000)),
      breaker
    };
  }

  return { blocked: false, retryAfterSeconds: 0, breaker };
}

async function recordGlobalBreakerFailure(
  kv: KVNamespace,
  cacheKey: string,
  wasCanaryAttempt: boolean,
  nowMs: number,
  options?: { immediateTrip?: boolean; minDelaySeconds?: number }
): Promise<void> {
  // Re-read latest breaker state right before writing so slow requests cannot clobber
  // a breaker that another request already opened during the 5-15s upstream flight.
  const latestRes = await safeKvGetJson<BreakerState>(kv, BREAKER_KEY);
  const latest = latestRes.ok ? latestRes.value : null;

  const isOpenOrHalfOpen = wasCanaryAttempt || (latest !== null && latest.openUntil > 0);
  let windowStart = latest?.windowStart ?? nowMs;
  let recentKeys = latest?.recentKeys ? [...latest.recentKeys] : [];
  let failures = latest?.failures ?? 0;
  let openUntil = latest?.openUntil ?? 0;
  let appliedDelaySec = 0;

  if (isOpenOrHalfOpen) {
    // Canary probe failed (or another request already tripped it): escalate without ever lowering openUntil
    failures = Math.max(1, failures + 1);
    const ladderDelaySec = getBackoffSecondsFromLadder(BREAKER_BACKOFF_SECONDS, failures);
    appliedDelaySec = Math.max(ladderDelaySec, options?.minDelaySeconds ?? 0);
    openUntil = Math.max(openUntil, nowMs + appliedDelaySec * 1000);
    console.warn(JSON.stringify({
      event: 'global_breaker_extended',
      cacheKey,
      failures,
      delaySec: appliedDelaySec,
      immediateTrip: Boolean(options?.immediateTrip)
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
        immediateTrip: Boolean(options?.immediateTrip)
      }));
    }
  }

  const nextState: BreakerState = {
    windowStart,
    recentKeys: recentKeys.slice(-20),
    failures,
    openUntil
  };

  const remainingOpenSec = openUntil > nowMs ? Math.ceil((openUntil - nowMs) / 1000) : 0;
  const ttlSeconds = Math.max(BREAKER_KV_TTL_SECONDS, remainingOpenSec + 3600);

  await safeKvPut(kv, BREAKER_KEY, JSON.stringify(nextState), {
    expirationTtl: ttlSeconds
  });
}

async function writePreFetchLease(
  kv: KVNamespace,
  retryKey: string,
  prevBackoff: BackoffState | null,
  nowMs: number
): Promise<void> {
  // Preserve existing failure metadata (e.g., partial_drop + firstFailedAt) across the in-flight lease.
  // When there is no prior failure record, use a 60s TTL so it expires automatically without needing a delete write.
  if (prevBackoff && prevBackoff.failures > 0) {
    const leaseState: BackoffState = {
      ...prevBackoff,
      inFlightUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000
    };
    await safeKvPut(kv, retryKey, JSON.stringify(leaseState), {
      expirationTtl: NEG_KV_TTL_SECONDS
    });
  } else {
    const leaseState: BackoffState = {
      failures: 0,
      reason: 'in_flight',
      firstFailedAt: nowMs,
      nextRetryAt: 0,
      inFlightUntil: nowMs + IN_FLIGHT_LEASE_SECONDS * 1000
    };
    await safeKvPut(kv, retryKey, JSON.stringify(leaseState), {
      expirationTtl: IN_FLIGHT_LEASE_SECONDS
    });
  }
}

function getBackoffSecondsFromLadder(ladder: number[], failures: number): number {
  const idx = Math.min(Math.max(0, failures - 1), ladder.length - 1);
  return applyJitter(ladder[idx]);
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

  // Fail closed on KV read errors during background refresh so KV incidents never flood Ekosystem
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

  // Acquire short pre-fetch lease (preserving prior failure metadata; 60s TTL when clean so no delete needed)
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
    // Ekosystem returned a valid HTTP/JSON schedule -> if this was a canary probe, close the open breaker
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
        nextRetryAt: doneMs + delaySec * 1000
      };
      await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
        expirationTtl: NEG_KV_TTL_SECONDS
      });
      console.warn(JSON.stringify({
        event: 'background_refresh_partial_rejected',
        cacheKey,
        droppedCategories: dropped,
        upstreamTotalEvents: upstream.events.length,
        failures,
        nextRetrySec: delaySec
      }));
      return;
    }

    await safeKvPut(env.EKOSYSTEM_CACHE, cacheKey, upstream.rawJson, {
      expirationTtl: CACHE_STALE_TTL_SECONDS,
      metadata: { fetchedAt: upstream.fetchedAt }
    });
    // Only spend a delete write when clearing an actual prior failure record (clean 60s leases expire on their own)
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
      nextRetryAt: doneMs + delaySec * 1000
    };
    await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
      expirationTtl: NEG_KV_TTL_SECONDS
    });
    if (isSystemicUpstreamFailure(upstream.reason, upstream.status, true)) {
      await recordGlobalBreakerFailure(env.EKOSYSTEM_CACHE, cacheKey, wasCanaryAttempt, doneMs, {
        immediateTrip: isRateLimitOrBlockStatus(upstream.status),
        minDelaySeconds: upstream.retryAfterSeconds
      });
    } else if (wasCanaryAttempt) {
      // Non-systemic response (e.g. 400/404) proves upstream is reachable -> close half-open breaker
      await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
    }
    console.warn(JSON.stringify({
      event: 'background_refresh_failed',
      cacheKey,
      reason: upstream.reason,
      upstreamStatus: upstream.status,
      retryAfterSeconds: upstream.retryAfterSeconds,
      failures,
      nextRetrySec: delaySec
    }));
  }
}

async function computeShortHash(content: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(content));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function computeEtag(content: string): Promise<string> {
  return `"${await computeShortHash(content)}"`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .map(part => part.trim().replace(/^W\//i, ''))
    .includes(etag);
}

function matchesIfModifiedSince(header: string | null, lastModifiedMs: number, nowMs: number): boolean {
  if (!header) return false;
  const imsMs = Date.parse(header);
  if (Number.isNaN(imsMs)) return false;
  // Ignore invalid future dates (allowing 60s for minor client clock skew)
  if (imsMs > nowMs + 60_000) return false;
  const truncatedLastMod = Math.floor(lastModifiedMs / 1000) * 1000;
  return imsMs >= truncatedLastMod;
}

function buildServiceUnavailable(retryAfterSeconds: number): Response {
  return new Response('Upstream schedule temporarily unavailable', {
    status: 503,
    headers: {
      'Retry-After': String(Math.max(60, Math.round(retryAfterSeconds))),
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff'
    }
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
      hasLocationLimiter: Boolean(env.COLD_MISS_GLOBAL_LIMITER)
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
      error: err instanceof Error ? err.message : String(err)
    }));
    // Fail closed so a limiter error never turns into unbounded upstream traffic
    return { allowed: false, scope: 'error' };
  }
}

async function handleCalendarRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const idNumeru = url.searchParams.get('id_numeru')?.trim();
  const idUlicy = url.searchParams.get('id_ulicy')?.trim();

  if (!idNumeru || !idUlicy) {
    return new Response('Missing id_numeru or id_ulicy', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' }
    });
  }

  if (!VALID_ID_RE.test(idNumeru) || !VALID_ID_RE.test(idUlicy)) {
    return new Response('Invalid id_numeru or id_ulicy', {
      status: 400,
      headers: { 'X-Content-Type-Options': 'nosniff' }
    });
  }

  let typesParam = url.searchParams.get('types') || 'papier-zmieszane-bio-tworzywa-szklo';
  try { typesParam = decodeURIComponent(typesParam); } catch (e) {}
  // Accept '-' (v1 default, avoids Google Calendar comma double-encoding) and ',' (legacy)
  const requestedTypes = typesParam.split(/[,-]/).map(t => t.trim().toLowerCase()).filter(Boolean);
  const rawAlarm = url.searchParams.get('alarm')?.trim() || null;
  const alarm = rawAlarm && VALID_ALARM_RE.test(rawAlarm) ? rawAlarm : null;
  const combine = url.searchParams.get('combine') === 'true';

  const cacheKey = `${idNumeru}_${idUlicy}`;
  const retryKey = `neg:${cacheKey}`;
  const cachedRes = await safeKvGetWithMetadata(env.EKOSYSTEM_CACHE, cacheKey);
  // Fail closed on KV outage so every cached subscriber doesn't turn into a cold miss flooding Ekosystem
  if (!cachedRes.ok) {
    return buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS);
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
        reason: parsedCached.reason
      }));
    }
  }

  const nowMs = Date.now();
  const todayLocal = getWarsawIsoDate(nowMs);
  const fetchedAt = cached.metadata?.fetchedAt;
  const isFresh = cachedEvents !== null && (fetchedAt == null || (nowMs - fetchedAt) < CACHE_FRESH_TTL_MS);

  let allEvents: ParsedWasteEvent[];
  let cacheStatus: 'HIT' | 'MISS' | 'STALE';
  let responseFetchedAt: number | null = fetchedAt ?? null;

  if (isFresh && cachedEvents !== null) {
    allEvents = cachedEvents;
    cacheStatus = 'HIT';
  } else if (cachedEvents !== null) {
    // Always serve stale cache immediately (including past-only) and refresh in background.
    // Keeps clients fast and avoids 503 macOS warning badges / Outlook subscription stalls.
    const hasUpcoming = cachedEvents.some(e => e.date >= todayLocal);
    allEvents = cachedEvents;
    cacheStatus = 'STALE';
    ctx.waitUntil(
      refreshInBackground(env, cacheKey, retryKey, idNumeru, idUlicy, cachedEvents, hasUpcoming, todayLocal)
    );
  } else {
    // True cold miss: if this isolate already has an upstream fetch in flight for this address,
    // coalesce onto it directly instead of tripping our own 60s in-flight KV lease.
    const existingInFlight = inFlightFetches.get(cacheKey);
    if (existingInFlight) {
      const upstream = await existingInFlight;
      if (upstream.ok) {
        allEvents = upstream.events;
        cacheStatus = 'MISS';
        responseFetchedAt = upstream.fetchedAt;
      } else {
        return buildServiceUnavailable(IN_FLIGHT_LEASE_SECONDS);
      }
    } else {
      // Respect global circuit breaker & per-key negative backoff first (fail closed if KV reads error)
      // so blocked or backed-off requests never consume per-location cold-miss rate limit budget.
      const breakerCheck = await checkGlobalBreaker(env.EKOSYSTEM_CACHE, nowMs);
      if (breakerCheck.kvFailed) {
        return buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS);
      }
      if (breakerCheck.blocked) {
        console.warn(JSON.stringify({
          event: 'global_breaker_blocked_miss',
          cacheKey,
          retryAfterSeconds: breakerCheck.retryAfterSeconds
        }));
        return buildServiceUnavailable(breakerCheck.retryAfterSeconds);
      }

      const negRes = await safeKvGetJson<BackoffState>(env.EKOSYSTEM_CACHE, retryKey);
      if (!negRes.ok) {
        return buildServiceUnavailable(KV_OUTAGE_RETRY_AFTER_SECONDS);
      }
      const prevBackoff = negRes.value;
      const effectiveRetryAt = getEffectiveRetryAt(prevBackoff);
      if (effectiveRetryAt > nowMs) {
        const retryAfter = Math.max(60, Math.ceil((effectiveRetryAt - nowMs) / 1000));
        console.warn(JSON.stringify({
          event: 'negative_cache_hit',
          cacheKey,
          reason: prevBackoff?.reason ?? 'in_flight',
          retryAfterSeconds: retryAfter
        }));
        return buildServiceUnavailable(retryAfter);
      }

      // Zero-KV-write per-location cold-miss rate cap (per-IP first, then per-location) checked
      // immediately before KV lease writes and upstream fetches; the KV circuit breaker is global.
      const rateLimit = await checkColdMissRateLimit(request, env);
      if (!rateLimit.allowed) {
        console.warn(JSON.stringify({
          event: 'cold_miss_rate_limited',
          cacheKey,
          scope: rateLimit.scope
        }));
        return buildServiceUnavailable(COLD_MISS_RATE_LIMIT_RETRY_AFTER_SECONDS);
      }

      const wasCanaryAttempt = breakerCheck.breaker !== null && breakerCheck.breaker.openUntil > 0;

      // Write pre-fetch lease so concurrent cold misses across PoPs don't stampede Ekosystem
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
        allEvents = upstream.events;
        cacheStatus = 'MISS';
        responseFetchedAt = upstream.fetchedAt;
        ctx.waitUntil(
          (async () => {
            await safeKvPut(env.EKOSYSTEM_CACHE, cacheKey, upstream.rawJson, {
              expirationTtl: CACHE_STALE_TTL_SECONDS,
              metadata: { fetchedAt: upstream.fetchedAt }
            });
            if (prevBackoff && prevBackoff.failures > 0) {
              await safeKvDelete(env.EKOSYSTEM_CACHE, retryKey);
            }
            if (wasCanaryAttempt) {
              await safeKvDelete(env.EKOSYSTEM_CACHE, BREAKER_KEY);
            }
          })()
        );
      } else {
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
          nextRetryAt: doneMs + delaySec * 1000
        };
        ctx.waitUntil(
          (async () => {
            await safeKvPut(env.EKOSYSTEM_CACHE, retryKey, JSON.stringify(nextBackoff), {
              expirationTtl: NEG_KV_TTL_SECONDS
            });
            // Cold-miss empty results (e.g., invalid/non-existent IDs) must NEVER trip or extend the global breaker
            if (isSystemicUpstreamFailure(upstream.reason, upstream.status, false)) {
              await recordGlobalBreakerFailure(env.EKOSYSTEM_CACHE, cacheKey, wasCanaryAttempt, doneMs, {
                immediateTrip: isRateLimitOrBlockStatus(upstream.status),
                minDelaySeconds: upstream.retryAfterSeconds
              });
            } else if (wasCanaryAttempt) {
              // Valid JSON empty response or non-blocking 4xx (e.g. 400/404) proves upstream is reachable -> close half-open breaker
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
          nextRetrySec: delaySec
        }));
        return buildServiceUnavailable(delaySec);
      }
    }
  }

  const events = allEvents.filter(e => requestedTypes.includes(e.categoryKey));
  if (events.length === 0) {
    console.warn(JSON.stringify({
      event: 'filtered_empty',
      cacheKey,
      requestedTypes,
      totalEvents: allEvents.length,
      cacheStatus
    }));
  }

  // If the feed has been stale >=48h AND no upcoming events remain, append an in-calendar notice
  // so the user knows Ekosystem stopped returning new dates (auto-disappears once fresh data arrives).
  let staleNotice: StaleNotice | null = null;
  if (
    cacheStatus === 'STALE' &&
    responseFetchedAt !== null &&
    nowMs - responseFetchedAt >= STALE_NOTICE_AFTER_MS &&
    !events.some(e => e.date >= todayLocal)
  ) {
    staleNotice = {
      date: todayLocal,
      lastUpdatedDate: getWarsawIsoDate(responseFetchedAt)
    };
  }

  // Anchor DTSTAMP & Last-Modified to fetchedAt (or today's date when a daily stale notice is shown)
  // so unchanged feeds produce byte-identical ICS and valid 304 Not Modified responses.
  const todayMidnightMs = Date.parse(`${todayLocal}T00:00:00Z`);
  const effectiveTimestampMs = staleNotice
    ? Math.max(responseFetchedAt ?? todayMidnightMs, todayMidnightMs)
    : responseFetchedAt;
  const dtstampDate = new Date(effectiveTimestampMs ?? nowMs);

  const addressHash = await computeShortHash(cacheKey);
  const lastUpdatedDate = responseFetchedAt !== null ? getWarsawIsoDate(responseFetchedAt) : null;
  const icsString = generateIcs(
    events,
    { addressHash, alarm, combine, dtstampDate, lastUpdatedDate, staleNotice }
  );
  const etag = await computeEtag(icsString);

  const headers: Record<string, string> = {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'attachment; filename="harmonogram.ics"',
    'Cache-Control': 'no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'ETag': etag,
    'X-Cache-Status': cacheStatus
  };

  if (effectiveTimestampMs !== null) {
    headers['Last-Modified'] = new Date(effectiveTimestampMs).toUTCString();
  }
  if (responseFetchedAt !== null) {
    headers['X-Cache-Age'] = String(Math.max(0, Math.floor((nowMs - responseFetchedAt) / 1000)));
  }

  // Conditional GET handling (If-None-Match takes precedence per RFC 9110)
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

interface StaleNotice {
  date: string;
  lastUpdatedDate: string;
}

function normalizeCategoryKey(categoryNameRaw: string): string {
  const lower = categoryNameRaw.toLowerCase();
  if (lower.includes('papier')) return 'papier';
  if (lower.includes('zmieszane')) return 'zmieszane';
  if (lower.includes('bio')) return 'bio';
  if (lower.includes('tworz')) return 'tworzywa';
  if (lower.includes('szk')) return 'szklo';
  return lower;
}

function getFormattedWasteType(categoryKey: string, categoryNameRaw: string): { type: string, emoji: string } {
  if (categoryKey === 'papier') return { type: 'Papier', emoji: '🔵' };
  if (categoryKey === 'zmieszane') return { type: 'Zmieszane', emoji: '⚫' };
  if (categoryKey === 'bio') return { type: 'Bio', emoji: '🟤' };
  if (categoryKey === 'tworzywa') return { type: 'Tworzywa', emoji: '🟡' };
  if (categoryKey === 'szklo') return { type: 'Szkło', emoji: '🟢' };
  const capitalized = categoryNameRaw.charAt(0).toUpperCase() + categoryNameRaw.slice(1).toLowerCase();
  return { type: capitalized, emoji: '⚪' };
}

function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseEkosystemHtml(rawJson: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (e) {
    return { ok: false, reason: 'invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'unexpected_json_shape' };
  }

  const payload = parsed as { null?: unknown; link?: unknown };
  if (payload.null === 1 || payload.null === '1' || payload.null === true) {
    return { ok: false, reason: 'upstream_empty_result' };
  }

  if (typeof payload.link !== 'string' || !payload.link.trim()) {
    return { ok: false, reason: 'missing_schedule_table' };
  }

  const events: ParsedWasteEvent[] = [];
  const seenEvents = new Set<string>();
  // Split by header rows (supports extra classes/attributes on <tr class="head ...">)
  const blocks = payload.link.split(/<tr\b[^>]*\bclass=["'][^"']*\bhead\b[^"']*["'][^>]*>/i);
  for (const block of blocks) {
    if (!block.trim()) continue;

    const thMatch = block.match(/<th[^>]*>(.*?)<\/th>/i);
    if (!thMatch) continue;

    const categoryNameRaw = thMatch[1].trim();
    const categoryKey = normalizeCategoryKey(categoryNameRaw);
    const formatted = getFormattedWasteType(categoryKey, categoryNameRaw);

    const tdMatches = [...block.matchAll(/<td[^>]*>(.*?)<\/td>/gi)];
    for (const tdMatch of tdMatches) {
      const dateStr = tdMatch[1].trim(); // expected format: YYYY-MM-DD
      if (isValidIsoDate(dateStr)) {
        const dedupeKey = `${dateStr}|${categoryKey}`;
        if (!seenEvents.has(dedupeKey)) {
          seenEvents.add(dedupeKey);
          events.push({ categoryKey, type: formatted.type, emoji: formatted.emoji, date: dateStr });
        }
      }
    }
  }

  if (events.length === 0) {
    return { ok: false, reason: 'no_events_parsed' };
  }

  return { ok: true, events };
}

function toAsciiSlug(value: string): string {
  const ascii = value
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || 'odpady';
}

function groupEventsByDate(events: ParsedWasteEvent[]): ParsedWasteEvent[] {
  const grouped = new Map<string, ParsedWasteEvent[]>();
  for (const event of events) {
    if (!grouped.has(event.date)) {
      grouped.set(event.date, []);
    }
    grouped.get(event.date)!.push(event);
  }

  const combinedEvents: ParsedWasteEvent[] = [];
  for (const [date, dateEvents] of grouped.entries()) {
    const sortedKeySlug = [...new Set(dateEvents.map(e => toAsciiSlug(e.categoryKey)))].sort().join('+');
    if (dateEvents.length === 1) {
      combinedEvents.push({
        ...dateEvents[0],
        categoryKey: `combined-${sortedKeySlug}`
      });
    } else {
      const emojis = dateEvents.map(e => e.emoji).join('');
      const types = dateEvents.map(e => e.type);

      const lowercased = types.map(t => t.toLowerCase());
      lowercased[0] = lowercased[0].charAt(0).toUpperCase() + lowercased[0].slice(1);

      const last = lowercased.pop();
      const combinedTypeStr = lowercased.join(', ') + ' i ' + last;

      combinedEvents.push({
        categoryKey: `combined-${sortedKeySlug}`,
        type: combinedTypeStr,
        emoji: emojis,
        date: date
      });
    }
  }
  return combinedEvents;
}

const UTF8_ENCODER = new TextEncoder();

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function splitGraphemes(text: string): string[] {
  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (locales?: string | string[], options?: { granularity?: 'grapheme' }) => {
      segment(input: string): Iterable<{ segment: string }>;
    };
  };
  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const segmenter = new IntlWithSegmenter.Segmenter('pl', { granularity: 'grapheme' });
    const result: string[] = [];
    for (const seg of segmenter.segment(text)) {
      result.push(seg.segment);
    }
    return result;
  }
  return [...text];
}

function foldIcsLine(line: string, maxOctets: number = 75): string {
  if (UTF8_ENCODER.encode(line).length <= maxOctets) {
    return line;
  }

  // Group grapheme clusters while keeping RFC 5545 two-char escape pairs (\, \; \\ \n) atomic
  const graphemes = splitGraphemes(line);
  const tokens: string[] = [];
  for (let i = 0; i < graphemes.length; i++) {
    if (graphemes[i] === '\\' && i + 1 < graphemes.length) {
      tokens.push(graphemes[i] + graphemes[i + 1]);
      i++;
    } else {
      tokens.push(graphemes[i]);
    }
  }

  const parts: string[] = [];
  let currentTokens: string[] = [];
  let currentBytes = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const tokenBytes = UTF8_ENCODER.encode(token).length;
    const limit = parts.length === 0 ? maxOctets : maxOctets - 1; // account for leading fold space

    if (currentBytes + tokenBytes > limit && currentTokens.length > 0) {
      // Avoid starting a continuation line with a content space (lenient unfolders may strip extra spaces)
      if (token === ' ' && currentTokens.length > 1) {
        const lastTok = currentTokens[currentTokens.length - 1];
        const lastTokBytes = UTF8_ENCODER.encode(lastTok).length;
        if (lastTok !== ' ' && lastTokBytes + tokenBytes <= maxOctets - 1) {
          currentTokens.pop();
          parts.push(currentTokens.join(''));
          currentTokens = [lastTok, token];
          currentBytes = lastTokBytes + tokenBytes;
          continue;
        }
      }
      parts.push(currentTokens.join(''));
      currentTokens = [token];
      currentBytes = tokenBytes;
    } else {
      currentTokens.push(token);
      currentBytes += tokenBytes;
    }
  }
  if (currentTokens.length > 0) {
    parts.push(currentTokens.join(''));
  }

  return parts.join('\r\n ');
}

function nextUtcDateCompact(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, '');
}

interface GenerateIcsOptions {
  addressHash: string;
  alarm: string | null;
  combine?: boolean;
  dtstampDate?: Date;
  lastUpdatedDate?: string | null;
  staleNotice?: StaleNotice | null;
}

function generateIcs(events: ParsedWasteEvent[], options: GenerateIcsOptions): string {
  const {
    addressHash,
    alarm,
    combine = false,
    dtstampDate = new Date(),
    lastUpdatedDate = null,
    staleNotice = null
  } = options;
  const dtstamp = dtstampDate.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

  let processedEvents = events;
  if (combine) {
    processedEvents = groupEventsByDate(events);
  }

  const updatedSuffix = lastUpdatedDate ? ` Ostatnia aktualizacja danych: ${lastUpdatedDate}.` : '';
  const calDesc = escapeIcsText(
    `Nieoficjalny kalendarz wywozu odpadów dla Wrocławia na podstawie publicznych danych z ekosystem.wroc.pl (przetworzonych do formatu ICS).${updatedSuffix} Narzędzie niezależne, niepowiązane z Ekosystem Sp. z o.o.`
  );

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${ICS_PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${ICS_CALNAME}`,
    `X-WR-CALDESC:${calDesc}`,
    'X-PUBLISHED-TTL:PT12H',
    'REFRESH-INTERVAL;VALUE=DURATION:PT12H',
  ];

  for (const event of processedEvents) {
    const dtstart = event.date.replace(/-/g, '');
    const dtend = nextUtcDateCompact(event.date);

    // Combine-mode keys may contain '+', which is safe and unambiguous in RFC 5545 UID TEXT
    const keySlug = event.categoryKey.startsWith('combined-')
      ? event.categoryKey
      : toAsciiSlug(event.categoryKey);
    const uid = `${addressHash}-${dtstart}-${keySlug}@${ICS_UID_DOMAIN}`;
    const summaryText = escapeIcsText(`${event.emoji} ${event.type} odbiór`);
    const descriptionText = escapeIcsText(`Zaplanowany odbiór odpadów typu: ${event.type} odbiór`);

    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART;VALUE=DATE:${dtstart}`,
      `DTEND;VALUE=DATE:${dtend}`,
      `SUMMARY:${summaryText}`,
      `DESCRIPTION:${descriptionText}`,
    );

    if (alarm) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${summaryText}`,
        `TRIGGER:${alarm}`,
        'END:VALARM',
      );
    }

    lines.push('END:VEVENT');
  }

  if (staleNotice) {
    const dtstart = staleNotice.date.replace(/-/g, '');
    const dtend = nextUtcDateCompact(staleNotice.date);
    const summaryText = escapeIcsText('⚠️ Brak aktualnego harmonogramu wywozu');
    const descriptionText = escapeIcsText(
      `Nie udało się pobrać nowych terminów z ekosystem.wroc.pl (ostatnia aktualizacja: ${staleNotice.lastUpdatedDate}). ` +
      'Kalendarz odświeży się automatycznie po powrocie danych. Jeśli problem utrzymuje się dłużej, sprawdź swój adres na stronie Ekosystemu.'
    );

    lines.push(
      'BEGIN:VEVENT',
      `UID:stale-notice-${addressHash}@${ICS_UID_DOMAIN}`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART;VALUE=DATE:${dtstart}`,
      `DTEND;VALUE=DATE:${dtend}`,
      `SUMMARY:${summaryText}`,
      `DESCRIPTION:${descriptionText}`,
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  return lines.map(line => foldIcsLine(line)).join('\r\n') + '\r\n';
}
