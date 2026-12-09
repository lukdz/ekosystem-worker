const WARSAW_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

function getWarsawWallParts(utcMs: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = WARSAW_PARTS_FORMATTER.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return { year, month, day, hour, minute, second };
}

/**
 * Converts a Europe/Warsaw local wall-clock timestamp ("YYYY-MM-DD HH:MM:SS") to an ISO 8601 UTC string.
 * Explicit DST policy:
 * - Ambiguous fall-back hour (e.g. 02:30 on last Sunday of October): chooses the earlier offset (CEST, UTC+2).
 * - Nonexistent spring-forward hour (e.g. 02:30 on last Sunday of March): shifts forward by +1h (03:30 CEST).
 */
export function parseWarsawLocalToUtcIso(localStr: string): string | null {
  const match = localStr.trim().match(LOCAL_DATETIME_RE);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  // Validate calendar date
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  const targetWallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);

  // Europe/Warsaw only ever has UTC+2 (CEST) or UTC+1 (CET).
  // Checking UTC+2 first guarantees that on ambiguous fall-back times we choose the earlier CEST instant.
  for (const offsetHours of [2, 1]) {
    const candidateUtc = targetWallAsUtc - offsetHours * 3600_000;
    const p = getWarsawWallParts(candidateUtc);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === second
    ) {
      return new Date(candidateUtc).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
  }

  // Nonexistent spring-forward wall time (e.g. 02:30 on last Sunday of March):
  // shift forward by +1h into CEST (UTC+2), which equals targetWallAsUtc - 1h.
  const shiftedUtc = targetWallAsUtc - 1 * 3600_000;
  return new Date(shiftedUtc).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Computes a negative RFC 5545 duration trigger pointing to targetHour:00 Europe/Warsaw
 * before the event start:
 * - If same-day targetHour:00 Warsaw is strictly before eventStartUtc (e.g. a 19:00 outage with targetHour=18), uses same-day targetHour:00.
 * - Otherwise uses targetHour:00 Warsaw on the previous calendar day.
 */
export function computePrevEveningTrigger(eventStartUtcIso: string, targetHour = 18): string | null {
  if (!Number.isInteger(targetHour) || targetHour < 0 || targetHour > 23) return null;
  const startMs = Date.parse(eventStartUtcIso);
  if (Number.isNaN(startMs)) return null;

  const hh = String(targetHour).padStart(2, '0');
  const p = getWarsawWallParts(startMs);
  const sameDayY = String(p.year);
  const sameDayM = String(p.month).padStart(2, '0');
  const sameDayD = String(p.day).padStart(2, '0');
  const sameDayTargetUtc = parseWarsawLocalToUtcIso(`${sameDayY}-${sameDayM}-${sameDayD} ${hh}:00:00`);
  if (sameDayTargetUtc) {
    const sameDayTargetMs = Date.parse(sameDayTargetUtc);
    const sameDayDiffMin = Math.round((startMs - sameDayTargetMs) / 60_000);
    if (sameDayDiffMin > 0) {
      const hours = Math.floor(sameDayDiffMin / 60);
      const mins = sameDayDiffMin % 60;
      if (mins === 0) return `-PT${hours}H`;
      if (hours === 0) return `-PT${mins}M`;
      return `-PT${hours}H${mins}M`;
    }
  }

  const prevDay = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  const py = prevDay.getUTCFullYear();
  const pm = String(prevDay.getUTCMonth() + 1).padStart(2, '0');
  const pd = String(prevDay.getUTCDate()).padStart(2, '0');
  const prevTargetUtcIso = parseWarsawLocalToUtcIso(`${py}-${pm}-${pd} ${hh}:00:00`);
  if (!prevTargetUtcIso) return null;

  const prevTargetMs = Date.parse(prevTargetUtcIso);
  const diffMin = Math.round((startMs - prevTargetMs) / 60_000);
  if (diffMin <= 0) return null;

  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (mins === 0) return `-PT${hours}H`;
  if (hours === 0) return `-PT${mins}M`;
  return `-PT${hours}H${mins}M`;
}

export function computePrevEvening18Trigger(eventStartUtcIso: string): string | null {
  return computePrevEveningTrigger(eventStartUtcIso, 18);
}

/**
 * Streams a Response body up to maxBytes to prevent OOM on unexpectedly large upstream payloads.
 */
export async function readResponseTextCapped(
  response: Response,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; reason: 'response_too_large' | 'body_read_error' }> {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    const parsedLen = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: 'response_too_large' };
    }
  }

  if (!response.body) {
    try {
      const text = await response.text();
      if (new TextEncoder().encode(text).length > maxBytes) {
        return { ok: false, reason: 'response_too_large' };
      }
      return { ok: true, text };
    } catch {
      return { ok: false, reason: 'body_read_error' };
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'response_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'body_read_error' };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}
