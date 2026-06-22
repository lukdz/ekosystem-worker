import html from './index.html';

export interface Env {
  EKOSYSTEM_CACHE: KVNamespace;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    if (url.pathname === '/calendar.ics') {
      return handleCalendarRequest(request, env, ctx);
    }

    return new Response('Not found', { status: 404 });
  },
};

interface WasteEvent {
  type: string;
  emoji: string;
  date: string;
}

async function handleCalendarRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const idNumeru = url.searchParams.get('id_numeru');
  const idUlicy = url.searchParams.get('id_ulicy');
  
  if (!idNumeru || !idUlicy) {
    return new Response('Missing id_numeru or id_ulicy', { status: 400 });
  }

  let typesParam = url.searchParams.get('types') || 'papier,zmieszane,bio,tworzywa,szklo';
  try { typesParam = decodeURIComponent(typesParam); } catch (e) {}
  const requestedTypes = typesParam.split(',').map(t => t.trim().toLowerCase());
  const alarm = url.searchParams.get('alarm');
  const combine = url.searchParams.get('combine') === 'true';

  const cacheKey = `${idNumeru}_${idUlicy}`;
  let rawJson = await env.EKOSYSTEM_CACHE.get(cacheKey);

  if (!rawJson) {
    // Fetch from PHP API
    const formData = new URLSearchParams();
    formData.append('action', 'waste_disposal_form_get_schedule_direct');
    formData.append('id_numeru', idNumeru);
    formData.append('id_ulicy', idUlicy);

    const apiRes = await fetch('https://ekosystem.wroc.pl/wp-admin/admin-ajax.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': 'CloudflareWorker-CalendarSync/1.0'
      },
      body: formData.toString()
    });

    if (!apiRes.ok) {
      return new Response('Upstream API error', { status: 502 });
    }

    rawJson = await apiRes.text();
    // Cache for 24 hours (86400 seconds)
    ctx.waitUntil(env.EKOSYSTEM_CACHE.put(cacheKey, rawJson, { expirationTtl: 86400 }));
  }

  const events = parseEkosystemHtml(rawJson, requestedTypes);
  const icsString = generateIcs(events, alarm, combine);

  return new Response(icsString, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="harmonogram.ics"',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    }
  });
}

function getFormattedWasteType(categoryKey: string, categoryNameRaw: string): { type: string, emoji: string } {
  if (categoryKey.includes('papier')) return { type: 'Papier', emoji: '🔵' };
  if (categoryKey.includes('zmieszane')) return { type: 'Zmieszane', emoji: '⚫' };
  if (categoryKey.includes('bio')) return { type: 'Bio', emoji: '🟤' };
  if (categoryKey.includes('tworzywa')) return { type: 'Tworzywa', emoji: '🟡' };
  if (categoryKey.includes('szklo')) return { type: 'Szkło', emoji: '🟢' };
  const capitalized = categoryNameRaw.charAt(0).toUpperCase() + categoryNameRaw.slice(1).toLowerCase();
  return { type: capitalized, emoji: '⚪' };
}

function parseEkosystemHtml(rawJson: string, requestedTypes: string[]): WasteEvent[] {
  const events: WasteEvent[] = [];
  try {
    const parsed = JSON.parse(rawJson);
    const htmlTable = parsed.link || '';
    
    // Split by header rows
    const blocks = htmlTable.split(/<tr class="head">/i);
    for (const block of blocks) {
      if (!block.trim()) continue;
      
      const thMatch = block.match(/<th[^>]*>(.*?)<\/th>/i);
      if (!thMatch) continue;
      
      const categoryNameRaw = thMatch[1].trim();
      let categoryKey = categoryNameRaw.toLowerCase()
        .replace('szkło', 'szklo')
        .replace('tworzywa', 'tworzywa')
        .replace('zmieszane', 'zmieszane')
        .replace('papier', 'papier')
        .replace('bio', 'bio');
      
      if (categoryKey.includes('szk')) categoryKey = 'szklo';
      if (categoryKey.includes('tworz')) categoryKey = 'tworzywa';

      if (!requestedTypes.includes(categoryKey)) continue;

      const formatted = getFormattedWasteType(categoryKey, categoryNameRaw);

      const tdMatches = [...block.matchAll(/<td[^>]*>(.*?)<\/td>/gi)];
      for (const tdMatch of tdMatches) {
          const dateStr = tdMatch[1].trim(); // expected format: YYYY-MM-DD
          if (dateStr.match(/^\d{4}-\d{2}-\d{2}$/)) {
              events.push({ type: formatted.type, emoji: formatted.emoji, date: dateStr });
          }
      }
    }
  } catch (e) {
    console.error('Error parsing JSON from Ekosystem', e);
  }
  return events;
}

function groupEventsByDate(events: WasteEvent[]): WasteEvent[] {
    const grouped = new Map<string, WasteEvent[]>();
    for (const event of events) {
        if (!grouped.has(event.date)) {
            grouped.set(event.date, []);
        }
        grouped.get(event.date)!.push(event);
    }
    
    const combinedEvents: WasteEvent[] = [];
    for (const [date, dateEvents] of grouped.entries()) {
        if (dateEvents.length === 1) {
            combinedEvents.push(dateEvents[0]);
        } else {
            const emojis = dateEvents.map(e => e.emoji).join('');
            const types = dateEvents.map(e => e.type);
            
            const lowercased = types.map(t => t.toLowerCase());
            lowercased[0] = lowercased[0].charAt(0).toUpperCase() + lowercased[0].slice(1);
            
            const last = lowercased.pop();
            const combinedTypeStr = lowercased.join(', ') + ' i ' + last;

            combinedEvents.push({
                type: combinedTypeStr,
                emoji: emojis,
                date: date
            });
        }
    }
    return combinedEvents;
}

function generateIcs(events: WasteEvent[], alarm: string | null, combine: boolean = false): string {
    const now = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    
    let processedEvents = events;
    if (combine) {
        processedEvents = groupEventsByDate(events);
    }
    
    let ics = `BEGIN:VCALENDAR\r\n`;
    ics += `VERSION:2.0\r\n`;
    ics += `PRODID:-//Ekosystem//Harmonogram Wywozu//PL\r\n`;
    ics += `CALSCALE:GREGORIAN\r\n`;
    ics += `METHOD:PUBLISH\r\n`;
    ics += `X-WR-CALNAME:Wywóz Śmieci (Ekosystem)\r\n`;
    ics += `X-PUBLISHED-TTL:PT12H\r\n`;
    ics += `REFRESH-INTERVAL;VALUE=DURATION:PT12H\r\n`;

    for (const event of processedEvents) {
        const dtstart = event.date.replace(/-/g, '');
        const dateObj = new Date(event.date);
        dateObj.setDate(dateObj.getDate() + 1);
        const dtend = dateObj.toISOString().split('T')[0].replace(/-/g, '');

        const uid = `${dtstart}-${event.type.toLowerCase().replace(/[^a-z0-9]/g, '')}@ekosystem.wroc.pl`;

        ics += `BEGIN:VEVENT\r\n`;
        ics += `UID:${uid}\r\n`;
        ics += `DTSTAMP:${now}\r\n`;
        ics += `DTSTART;VALUE=DATE:${dtstart}\r\n`;
        ics += `DTEND;VALUE=DATE:${dtend}\r\n`;
        ics += `SUMMARY:${event.emoji} ${event.type} odbiór\r\n`;
        ics += `DESCRIPTION:Zaplanowany odbiór odpadów typu: ${event.type} odbiór\r\n`;
        
        if (alarm) {
            ics += `BEGIN:VALARM\r\n`;
            ics += `ACTION:DISPLAY\r\n`;
            ics += `DESCRIPTION:${event.emoji} ${event.type} odbiór\r\n`;
            ics += `TRIGGER:${alarm}\r\n`;
            ics += `END:VALARM\r\n`;
        }
        
        ics += `END:VEVENT\r\n`;
    }

    ics += `END:VCALENDAR\r\n`;
    return ics;
}
