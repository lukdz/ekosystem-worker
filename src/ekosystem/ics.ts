import { escapeIcsText, finalizeIcs, formatUtcIcsDateTime, nextUtcDateCompact } from '../ics/utils';
import { groupEventsByDate, ParsedWasteEvent, toAsciiSlug } from './parser';

export const ICS_PRODID = '-//lukdz//Wroclaw Waste Calendar//PL';
export const ICS_CALNAME = 'Wywóz Śmieci (Wrocław)';
export const ICS_UID_DOMAIN = 'ekosystem-worker.lukdz.github.io';

export interface StaleNotice {
  date: string;
  lastUpdatedDate: string;
}

export interface GenerateWasteIcsOptions {
  addressHash: string;
  alarm: string | null;
  combine?: boolean;
  dtstampDate?: Date;
  lastUpdatedDate?: string | null;
  staleNotice?: StaleNotice | null;
}

export function buildWasteVeventLines(
  events: ParsedWasteEvent[],
  options: {
    addressHash: string;
    alarm: string | null;
    combine?: boolean;
    dtstamp: string;
    staleNotice?: StaleNotice | null;
  }
): string[] {
  const { addressHash, alarm, combine = false, dtstamp, staleNotice = null } = options;
  const processedEvents = combine ? groupEventsByDate(events) : events;
  const lines: string[] = [];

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
      `DESCRIPTION:${descriptionText}`
    );

    if (alarm) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${summaryText}`,
        `TRIGGER:${alarm}`,
        'END:VALARM'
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
      'END:VEVENT'
    );
  }

  return lines;
}

export function generateWasteIcs(events: ParsedWasteEvent[], options: GenerateWasteIcsOptions): string {
  const {
    addressHash,
    alarm,
    combine = false,
    dtstampDate = new Date(),
    lastUpdatedDate = null,
    staleNotice = null,
  } = options;
  const dtstamp = formatUtcIcsDateTime(dtstampDate);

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
    ...buildWasteVeventLines(events, { addressHash, alarm, combine, dtstamp, staleNotice }),
    'END:VCALENDAR',
  ];

  return finalizeIcs(lines);
}
