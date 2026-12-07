export interface WasteEvent {
  type: string;
  emoji: string;
  date: string;
}

export interface ParsedWasteEvent extends WasteEvent {
  categoryKey: string;
}

export type ParseResult =
  | { ok: true; events: ParsedWasteEvent[] }
  | { ok: false; reason: string };

export function normalizeCategoryKey(categoryNameRaw: string): string {
  const lower = categoryNameRaw.toLowerCase();
  if (lower.includes('papier')) return 'papier';
  if (lower.includes('zmieszane')) return 'zmieszane';
  if (lower.includes('bio')) return 'bio';
  if (lower.includes('tworz')) return 'tworzywa';
  if (lower.includes('szk')) return 'szklo';
  return lower;
}

export function getFormattedWasteType(categoryKey: string, categoryNameRaw: string): { type: string; emoji: string } {
  if (categoryKey === 'papier') return { type: 'Papier', emoji: '🔵' };
  if (categoryKey === 'zmieszane') return { type: 'Zmieszane', emoji: '⚫' };
  if (categoryKey === 'bio') return { type: 'Bio', emoji: '🟤' };
  if (categoryKey === 'tworzywa') return { type: 'Tworzywa', emoji: '🟡' };
  if (categoryKey === 'szklo') return { type: 'Szkło', emoji: '🟢' };
  const capitalized = categoryNameRaw.charAt(0).toUpperCase() + categoryNameRaw.slice(1).toLowerCase();
  return { type: capitalized, emoji: '⚪' };
}

export function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function parseEkosystemHtml(rawJson: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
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

export function toAsciiSlug(value: string): string {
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

export function groupEventsByDate(events: ParsedWasteEvent[]): ParsedWasteEvent[] {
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
        categoryKey: `combined-${sortedKeySlug}`,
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
        date,
      });
    }
  }
  return combinedEvents;
}
