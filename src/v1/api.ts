import { STALE_NOTICE_AFTER_MS, UPSTREAM_USER_AGENT } from '../ekosystem/handler';
import { readOutageSnapshot } from '../outages/cron';
import {
  cleanEkosystemHouseNumber,
  getStreetBySymUl,
  isValidEkosystemStreetId,
  matchOutagesForAddress,
} from '../outages/matcher';
import { readResponseTextCapped } from '../outages/time';
import { OutageSnapshot } from '../outages/types';
import { Env } from '../types';
import {
  parseOutageKindsParam,
  parseOutageSourcesParam,
  VALID_HOUSE_RE,
  VALID_ULIC_RE,
} from './calendar';

const STREET_NUMBERS_KV_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days in KV (works on *.workers.dev too!)
const STREET_NUMBERS_BROWSER_TTL_SECONDS = 24 * 60 * 60; // 24h browser cache
const STREET_NUMBERS_MEMO_TTL_MS = 5 * 60 * 1000; // 5m in-isolate cache
const STREET_NUMBERS_MAX_BYTES = 512 * 1024;
const STREET_NUMBERS_TIMEOUT_MS = 15_000;
const EKOSYSTEM_BREAKER_KEY = 'upstream:breaker';

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

export interface StreetNumberItem {
  idNumeru: string;
  label: string;
  buildingNr: string;
}

const streetNumbersMemo = new Map<string, { payload: string; expiresAt: number }>();

export function clearStreetNumbersMemo(): void {
  streetNumbersMemo.clear();
}

export function parseEkosystemStreetNumbersHtml(html: string): StreetNumberItem[] {
  const items: StreetNumberItem[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<option[^>]*value=["'](\d+)["'][^>]*>([\s\S]*?)<\/option>/gi)) {
    const idNumeru = m[1].trim();
    const label = m[2]
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&#039;/g, "'")
      .replace(/&quot;/g, '"')
      .trim();
    if (!idNumeru || !label || seen.has(idNumeru)) continue;
    seen.add(idNumeru);
    items.push({
      idNumeru,
      label,
      buildingNr: cleanEkosystemHouseNumber(label),
    });
  }
  return items;
}

async function isEkosystemBreakerOpen(kv: KVNamespace, nowMs: number): Promise<boolean> {
  try {
    const raw = await kv.get(EKOSYSTEM_BREAKER_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { openUntil?: number };
    return typeof parsed.openUntil === 'number' && parsed.openUntil > nowMs;
  } catch {
    return true; // fail closed on KV read error
  }
}

export async function handleStreetNumbersRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const idUlicy = url.searchParams.get('id_ulicy')?.trim() || '';

  // Strictly validate against the known 2,273 Ekosystem street IDs so bots cannot flood cache keys
  if (!idUlicy || !isValidEkosystemStreetId(idUlicy)) {
    return new Response(JSON.stringify({ error: 'Invalid or unknown id_ulicy' }), {
      status: 400,
      headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store' },
    });
  }

  const nowMs = Date.now();
  const memo = streetNumbersMemo.get(idUlicy);
  if (memo && memo.expiresAt > nowMs) {
    return new Response(memo.payload, {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': `public, max-age=${STREET_NUMBERS_BROWSER_TTL_SECONDS}`,
        'X-Cache-Status': 'HIT',
      },
    });
  }

  // KV cache works reliably on both *.workers.dev and custom domains (unlike caches.default which is a no-op on workers.dev)
  const kvKey = `stnum:v1:${idUlicy}`;
  try {
    const cachedKv = await env.EKOSYSTEM_CACHE.get(kvKey);
    if (cachedKv) {
      streetNumbersMemo.set(idUlicy, { payload: cachedKv, expiresAt: nowMs + STREET_NUMBERS_MEMO_TTL_MS });
      return new Response(cachedKv, {
        status: 200,
        headers: {
          ...JSON_HEADERS,
          'Cache-Control': `public, max-age=${STREET_NUMBERS_BROWSER_TTL_SECONDS}`,
          'X-Cache-Status': 'HIT',
        },
      });
    }
  } catch {
    return new Response(JSON.stringify({ error: 'Cache temporarily unavailable' }), {
      status: 503,
      headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  }

  // Respect Ekosystem global circuit breaker before sending any live POST
  if (await isEkosystemBreakerOpen(env.EKOSYSTEM_CACHE, nowMs)) {
    return new Response(JSON.stringify({ error: 'Upstream ekosystem.wroc.pl temporarily paused' }), {
      status: 503,
      headers: { ...JSON_HEADERS, 'Retry-After': '300', 'Cache-Control': 'no-store' },
    });
  }

  // Per-IP and global cold-miss rate limiters protect ekosystem.wroc.pl
  if (env.STREET_NUMBERS_IP_LIMITER) {
    try {
      const clientIp = request.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
      const outcome = await env.STREET_NUMBERS_IP_LIMITER.limit({ key: `stnum:${clientIp}` });
      if (!outcome.success) {
        return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
          status: 429,
          headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
        });
      }
    } catch {
      return new Response(JSON.stringify({ error: 'Rate limiter unavailable' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
  }

  if (env.COLD_MISS_GLOBAL_LIMITER) {
    try {
      const globalOutcome = await env.COLD_MISS_GLOBAL_LIMITER.limit({ key: 'stnum_global' });
      if (!globalOutcome.success) {
        return new Response(JSON.stringify({ error: 'Global rate limit exceeded' }), {
          status: 429,
          headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
        });
      }
    } catch {
      return new Response(JSON.stringify({ error: 'Rate limiter unavailable' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
  }

  const formData = new URLSearchParams();
  formData.append('action', 'waste_disposal_form_get_street_numbers');
  formData.append('id_ulicy', idUlicy);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), STREET_NUMBERS_TIMEOUT_MS);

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
    } catch {
      return new Response(JSON.stringify({ error: 'Upstream ekosystem.wroc.pl unavailable' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }

    if (!apiRes.ok) {
      await apiRes.body?.cancel().catch(() => {});
      return new Response(JSON.stringify({ error: 'Upstream error' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }

    const body = await readResponseTextCapped(apiRes, STREET_NUMBERS_MAX_BYTES);
    if (!body.ok) {
      return new Response(JSON.stringify({ error: 'Upstream body error' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }

    const numbers = parseEkosystemStreetNumbersHtml(body.text);
    const payload = JSON.stringify({ idUlicy, numbers });

    // Never cache an empty list (could be an upstream block/challenge HTML page)
    if (numbers.length === 0) {
      return new Response(payload, {
        status: 200,
        headers: {
          ...JSON_HEADERS,
          'Cache-Control': 'no-store',
          'X-Cache-Status': 'MISS',
        },
      });
    }

    streetNumbersMemo.set(idUlicy, { payload, expiresAt: nowMs + STREET_NUMBERS_MEMO_TTL_MS });
    ctx.waitUntil(
      env.EKOSYSTEM_CACHE.put(kvKey, payload, { expirationTtl: STREET_NUMBERS_KV_TTL_SECONDS }).catch(() => {})
    );

    return new Response(payload, {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': `public, max-age=${STREET_NUMBERS_BROWSER_TTL_SECONDS}`,
        'X-Cache-Status': 'MISS',
      },
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function handlePreviewRequest(request: Request, env: Env): Promise<Response> {
  // Rate-limit preview per IP (fail closed) to prevent KV-read amplification
  if (env.STREET_NUMBERS_IP_LIMITER) {
    try {
      const clientIp = request.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
      const outcome = await env.STREET_NUMBERS_IP_LIMITER.limit({ key: `preview:${clientIp}` });
      if (!outcome.success) {
        return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
          status: 429,
          headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
        });
      }
    } catch {
      return new Response(JSON.stringify({ error: 'Rate limiter unavailable' }), {
        status: 503,
        headers: { ...JSON_HEADERS, 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
  }

  const url = new URL(request.url);
  const ulic = url.searchParams.get('ulic')?.trim() || '';
  const nr = url.searchParams.get('nr')?.trim() || '';

  if (!ulic || !nr || !VALID_ULIC_RE.test(ulic) || !VALID_HOUSE_RE.test(nr)) {
    return new Response(JSON.stringify({ error: 'Missing or invalid ulic or nr' }), {
      status: 400,
      headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store' },
    });
  }

  const street = getStreetBySymUl(ulic);
  if (!street) {
    return new Response(JSON.stringify({ error: 'Unknown street id (ulic)' }), {
      status: 400,
      headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store' },
    });
  }

  const outageSources = parseOutageSourcesParam(url.searchParams.get('outages') || 't-m');
  const okinds = parseOutageKindsParam(url.searchParams.get('okinds'));
  const includeStreetWide = url.searchParams.get('sw') !== '0';
  const includeProbable = url.searchParams.get('prob') !== '0';

  const nowMs = Date.now();
  const results = await Promise.all(
    outageSources.map(async src => ({ src, res: await readOutageSnapshot(env.EKOSYSTEM_CACHE, src, { nowMs }) }))
  );

  const snapshots: OutageSnapshot[] = [];
  const sourceStatus: Record<
    string,
    { ready: boolean; stale: boolean; lastOkAt: number | null; totalCityEvents: number; error: string | null }
  > = {};

  for (const { src, res } of results) {
    if (res.ok && res.snapshot) {
      const snap = res.snapshot;
      const ready = snap.lastOkAt > 0;
      const stale = ready && nowMs - snap.lastOkAt >= STALE_NOTICE_AFTER_MS;
      if (ready) snapshots.push(snap);
      sourceStatus[src] = {
        ready,
        stale,
        lastOkAt: snap.lastOkAt || null,
        totalCityEvents: snap.events.length,
        error: (!ready || stale) && snap.consecutiveFailures > 0 ? (snap.lastError ?? 'unavailable') : null,
      };
    } else {
      sourceStatus[src] = {
        ready: false,
        stale: false,
        lastOkAt: null,
        totalCityEvents: 0,
        error: res.ok ? null : 'kv_error',
      };
    }
  }

  const matches = matchOutagesForAddress(
    snapshots.flatMap(s => s.events),
    street,
    nr,
    { kinds: okinds, includeProbable, includeStreetWide, nowMs }
  );

  return new Response(
    JSON.stringify({
      address: `${street.displayLabel} ${nr}`,
      sources: sourceStatus,
      matches: matches.map(m => ({
        source: m.outage.source,
        kind: m.outage.kind,
        confidence: m.confidence,
        startUtc: m.outage.startUtc,
        endUtc: m.outage.endUtc,
        endEstimated: Boolean(m.outage.endEstimated),
        matchedClause: m.matchedClause,
        extraNote: m.outage.extraNote ?? null,
        sourceUrl: m.outage.sourceUrl,
      })),
    }),
    {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': 'no-cache, must-revalidate',
      },
    }
  );
}
