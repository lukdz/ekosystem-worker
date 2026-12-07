import { computeShortHash } from '../ics/utils';
import { Env } from '../types';
import { parseOutageClauses } from './matcher';
import { fetchMpwikWroclawOutages } from './mpwik';
import { fetchTauronWroclawOutages, OutageFetchResult } from './tauron';
import { NormalizedOutageRaw, OutageSnapshot, OutageSource, PreParsedOutage } from './types';

export const OUTAGE_SNAPSHOT_KEYS: Record<OutageSource, string> = {
  tauron: 'outages:v1:tauron:wro',
  mpwik: 'outages:v1:mpwik:wro',
};

// Bump whenever matcher parsing rules change so stored snapshots re-parse on next cron tick
export const OUTAGE_PARSER_VERSION = 2;

const SNAPSHOT_KV_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days retention
// Refresh unchanged snapshot lastOkAt in KV at most every 12h (saves KV writes & JSON.stringify CPU on 2h ticks)
const HEARTBEAT_WRITE_INTERVAL_MS = 12 * 60 * 60 * 1000;
// Backoff ladder for 2-hour cron: 4h (skip 1 tick) -> 6h (skip 2) -> 12h (skip 5)
const SOURCE_BACKOFF_SECONDS = [4 * 3600, 6 * 3600, 12 * 3600];

// Short 60s in-isolate cache for read-only snapshot lookups (slashes KV reads & JSON.parse CPU on burst polls)
const SNAPSHOT_MEMO_TTL_MS = 60_000;
const snapshotMemo = new Map<OutageSource, { snapshot: OutageSnapshot | null; expiresAt: number }>();

export function clearOutageSnapshotMemo(): void {
  snapshotMemo.clear();
}

export async function readOutageSnapshot(
  kv: KVNamespace,
  source: OutageSource,
  options?: { bypassMemo?: boolean; nowMs?: number }
): Promise<{ ok: true; snapshot: OutageSnapshot | null } | { ok: false }> {
  const nowMs = options?.nowMs ?? Date.now();
  if (!options?.bypassMemo) {
    const memo = snapshotMemo.get(source);
    if (memo && memo.expiresAt > nowMs) {
      return { ok: true, snapshot: memo.snapshot };
    }
  }

  try {
    const raw = await kv.get(OUTAGE_SNAPSHOT_KEYS[source]);
    if (!raw) {
      snapshotMemo.set(source, { snapshot: null, expiresAt: nowMs + SNAPSHOT_MEMO_TTL_MS });
      return { ok: true, snapshot: null };
    }
    const parsed = JSON.parse(raw) as OutageSnapshot;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.events)) {
      snapshotMemo.set(source, { snapshot: null, expiresAt: nowMs + SNAPSHOT_MEMO_TTL_MS });
      return { ok: true, snapshot: null };
    }
    snapshotMemo.set(source, { snapshot: parsed, expiresAt: nowMs + SNAPSHOT_MEMO_TTL_MS });
    return { ok: true, snapshot: parsed };
  } catch (err) {
    console.error(JSON.stringify({
      event: 'outage_kv_read_error',
      source,
      error: err instanceof Error ? err.message : String(err),
    }));
    return { ok: false };
  }
}

async function computeEventsContentHash(events: readonly NormalizedOutageRaw[]): Promise<string> {
  const canonical = events.map(e => ({
    id: e.externalId,
    k: e.kind,
    s: e.startUtc,
    e: e.endUtc,
    m: e.rawMessage,
    n: e.extraNote ?? '',
  }));
  return computeShortHash(JSON.stringify(canonical));
}

async function refreshSingleSource(
  kv: KVNamespace,
  source: OutageSource,
  fetcher: (nowMs: number) => Promise<OutageFetchResult>,
  nowMs: number
): Promise<{ source: OutageSource; status: 'updated' | 'unchanged' | 'skipped_backoff' | 'failed'; count: number }> {
  const existingRes = await readOutageSnapshot(kv, source, { bypassMemo: true, nowMs });
  if (!existingRes.ok) {
    return { source, status: 'failed', count: 0 };
  }
  const existing = existingRes.snapshot;

  // Compare with 60s tolerance so cron trigger jitter doesn't accidentally defeat backoff
  if (existing && existing.skipUntil > nowMs + 60_000) {
    return { source, status: 'skipped_backoff', count: existing.events.length };
  }

  const fetched = await fetcher(nowMs);
  if (!fetched.ok) {
    const failures = (existing?.consecutiveFailures ?? 0) + 1;
    const backoffIdx = Math.min(failures - 1, SOURCE_BACKOFF_SECONDS.length - 1);
    const skipUntil = nowMs + SOURCE_BACKOFF_SECONDS[backoffIdx] * 1000;

    const failedSnapshot: OutageSnapshot = {
      version: 1,
      parserVersion: existing?.parserVersion ?? OUTAGE_PARSER_VERSION,
      source,
      contentHash: existing?.contentHash ?? '',
      changedAt: existing?.changedAt ?? 0,
      lastOkAt: existing?.lastOkAt ?? 0,
      lastAttemptAt: nowMs,
      consecutiveFailures: failures,
      skipUntil,
      lastError: fetched.reason,
      events: existing?.events ?? [],
    };

    try {
      await kv.put(OUTAGE_SNAPSHOT_KEYS[source], JSON.stringify(failedSnapshot), {
        expirationTtl: SNAPSHOT_KV_TTL_SECONDS,
      });
      snapshotMemo.set(source, { snapshot: failedSnapshot, expiresAt: nowMs + SNAPSHOT_MEMO_TTL_MS });
    } catch (err) {
      console.error(JSON.stringify({
        event: 'outage_kv_write_error',
        source,
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    console.warn(JSON.stringify({
      event: 'outage_cron_fetch_failed',
      source,
      reason: fetched.reason,
      httpStatus: fetched.status,
      consecutiveFailures: failures,
      nextSkipSec: SOURCE_BACKOFF_SECONDS[backoffIdx],
    }));
    return { source, status: 'failed', count: failedSnapshot.events.length };
  }

  const contentHash = await computeEventsContentHash(fetched.events);
  const contentChanged = !existing || existing.contentHash !== contentHash;
  const parserUpgraded = !existing || existing.parserVersion !== OUTAGE_PARSER_VERSION;

  // Reuse already-parsed clauses for unchanged individual events (saves CPU when 1 of 60 outages changes)
  const priorByKey = new Map<string, PreParsedOutage>();
  if (existing && !parserUpgraded) {
    for (const prev of existing.events) {
      priorByKey.set(`${prev.externalId}|${prev.rawMessage}`, prev);
    }
  }

  const events: PreParsedOutage[] =
    contentChanged || parserUpgraded
      ? fetched.events.map(ev => {
          const cached = priorByKey.get(`${ev.externalId}|${ev.rawMessage}`);
          if (cached) {
            return { ...ev, clauses: cached.clauses };
          }
          return { ...ev, clauses: parseOutageClauses(source, ev.rawMessage) };
        })
      : existing.events;

  const needsHeartbeatWrite =
    !existing ||
    existing.consecutiveFailures > 0 ||
    nowMs - existing.lastOkAt >= HEARTBEAT_WRITE_INTERVAL_MS;

  if (!contentChanged && !parserUpgraded && !needsHeartbeatWrite) {
    console.log(JSON.stringify({
      event: 'outage_cron_refreshed',
      source,
      changed: false,
      kvWritten: false,
      eventCount: events.length,
      contentHash,
    }));
    return { source, status: 'unchanged', count: events.length };
  }

  const nextSnapshot: OutageSnapshot = {
    version: 1,
    parserVersion: OUTAGE_PARSER_VERSION,
    source,
    contentHash,
    changedAt: contentChanged || parserUpgraded ? nowMs : existing.changedAt,
    lastOkAt: nowMs,
    lastAttemptAt: nowMs,
    consecutiveFailures: 0,
    skipUntil: 0,
    events,
  };

  try {
    await kv.put(OUTAGE_SNAPSHOT_KEYS[source], JSON.stringify(nextSnapshot), {
      expirationTtl: SNAPSHOT_KV_TTL_SECONDS,
    });
    snapshotMemo.set(source, { snapshot: nextSnapshot, expiresAt: nowMs + SNAPSHOT_MEMO_TTL_MS });
  } catch (err) {
    console.error(JSON.stringify({
      event: 'outage_kv_write_error',
      source,
      error: err instanceof Error ? err.message : String(err),
    }));
  }

  console.log(JSON.stringify({
    event: 'outage_cron_refreshed',
    source,
    changed: contentChanged || parserUpgraded,
    kvWritten: true,
    eventCount: events.length,
    contentHash,
  }));

  return { source, status: contentChanged || parserUpgraded ? 'updated' : 'unchanged', count: events.length };
}

export async function refreshOutagesCron(
  env: Env,
  nowMs: number = Date.now(),
  onlySource?: OutageSource
): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (!onlySource || onlySource === 'tauron') {
    tasks.push(refreshSingleSource(env.EKOSYSTEM_CACHE, 'tauron', fetchTauronWroclawOutages, nowMs));
  }
  if (!onlySource || onlySource === 'mpwik') {
    tasks.push(refreshSingleSource(env.EKOSYSTEM_CACHE, 'mpwik', fetchMpwikWroclawOutages, nowMs));
  }
  const results = await Promise.allSettled(tasks);
  for (const res of results) {
    if (res.status === 'rejected') {
      console.error(JSON.stringify({
        event: 'outage_cron_unhandled_error',
        error: res.reason instanceof Error ? res.reason.message : String(res.reason),
      }));
    }
  }
}
