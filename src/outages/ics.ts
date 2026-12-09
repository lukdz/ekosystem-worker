import { buildWasteVeventLines, ICS_CALNAME, ICS_PRODID, ICS_UID_DOMAIN, StaleNotice } from '../ekosystem/ics';
import { ParsedWasteEvent } from '../ekosystem/parser';
import {
  escapeIcsText,
  finalizeIcs,
  formatUtcIcsDateTime,
  nextUtcDateCompact,
  sanitizeIcsText,
} from '../ics/utils';
import { computePrevEveningTrigger } from './time';
import { MatchedOutage, OutageSource } from './types';

export const ICS_OUTAGES_CALNAME = 'Wyłączenia Prądu i Wody (Wrocław)';
export const ICS_COMBINED_CALNAME = 'Wrocław – Odpady i Wyłączenia';

const MAX_DESCRIPTION_CHARS = 1200;

function escapeSanitizedIcsText(value: string): string {
  return escapeIcsText(sanitizeIcsText(value));
}

function truncateText(value: string, maxChars: number): string {
  // Iterate Unicode code points so truncation never splits a surrogate-pair emoji
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars - 1).join('').trimEnd() + '…';
}

function safeUidPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64);
}

function buildOutageSummary(match: MatchedOutage): string {
  const { source, kind } = match.outage;
  const base =
    source === 'tauron'
      ? kind === 'emergency'
        ? '⚡ Awaria prądu'
        : '⚡ Planowane wyłączenie prądu'
      : kind === 'emergency'
        ? '💧 Awaria wody'
        : '💧 Planowane wyłączenie wody';

  if (match.confidence === 'probable') return `${base} (prawdopodobne)`;
  if (match.confidence === 'street_wide' || match.confidence === 'street_partial') {
    return `${base} (cała ulica)`;
  }
  return base;
}

function buildOutageDescription(match: MatchedOutage, streetLabel: string, houseNo: string): string {
  const { outage, matchedClause } = match;
  const providerName = outage.source === 'tauron' ? 'Tauron Dystrybucja' : 'MPWiK Wrocław';
  const parts: string[] = [
    `Adres: ${streetLabel} ${houseNo}`,
    `Dopasowanie: ${matchedClause}`,
  ];
  if (outage.extraNote) {
    parts.push(`Info: ${outage.extraNote}`);
  }
  if (outage.endEstimated) {
    parts.push('Uwaga: czas zakończenia nieznany (szacowany).');
  }
  parts.push(`Komunikat (${providerName}): ${outage.rawMessage}`);
  parts.push(`Źródło: ${outage.sourceUrl}`);
  parts.push('Narzędzie nieoficjalne — w razie wątpliwości sprawdź stronę źródłową.');
  return truncateText(sanitizeIcsText(parts.join('\n')), MAX_DESCRIPTION_CHARS);
}

export interface OutageStaleNotice {
  date: string;
  sources: OutageSource[];
  lastOkDate: string | null;
}

export function buildOutageVeventLines(
  matches: readonly MatchedOutage[],
  options: {
    addressHash: string;
    streetLabel: string;
    houseNo: string;
    dtstamp: string;
    outageAlarm: string | null; // 'prev<0-23>' | RFC 5545 duration | null
    staleNotice?: OutageStaleNotice | null;
  }
): string[] {
  const { addressHash, streetLabel, houseNo, dtstamp, outageAlarm, staleNotice = null } = options;
  const lines: string[] = [];

  for (const match of matches) {
    const startMs = Date.parse(match.outage.startUtc);
    let endMs = Date.parse(match.outage.endUtc);
    if (Number.isNaN(startMs)) continue;
    if (Number.isNaN(endMs) || endMs <= startMs) {
      endMs = startMs + 4 * 60 * 60 * 1000;
    }

    const dtstart = formatUtcIcsDateTime(new Date(startMs));
    const dtend = formatUtcIcsDateTime(new Date(endMs));
    const uid = `outage-${match.outage.source}-${safeUidPart(match.outage.externalId)}-${addressHash}@${ICS_UID_DOMAIN}`;

    const summaryText = escapeSanitizedIcsText(buildOutageSummary(match));
    const descriptionText = escapeSanitizedIcsText(buildOutageDescription(match, streetLabel, houseNo));
    const locationText = escapeSanitizedIcsText(`${streetLabel} ${houseNo}, Wrocław`);

    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART:${dtstart}`,
      `DTEND:${dtend}`,
      `SUMMARY:${summaryText}`,
      `LOCATION:${locationText}`,
      `DESCRIPTION:${descriptionText}`
    );

    const prevMatch = outageAlarm?.match(/^prev([01]?\d|2[0-3])$/);
    const trigger = prevMatch
      ? computePrevEveningTrigger(match.outage.startUtc, Number(prevMatch[1]))
      : outageAlarm;

    if (trigger) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${summaryText}`,
        `TRIGGER:${trigger}`,
        'END:VALARM'
      );
    }

    lines.push('END:VEVENT');
  }

  if (staleNotice) {
    const dtstart = staleNotice.date.replace(/-/g, '');
    const dtend = nextUtcDateCompact(staleNotice.date);
    const srcLabel = staleNotice.sources.map(s => (s === 'tauron' ? 'Tauron' : 'MPWiK')).join(', ');
    const summaryText = escapeSanitizedIcsText(`⚠️ Brak aktualnych danych o wyłączeniach (${srcLabel})`);
    const detailText = staleNotice.lastOkDate
      ? `Nie udało się odświeżyć danych z ${srcLabel} od ${staleNotice.lastOkDate}. `
      : `Nie udało się jeszcze pobrać danych z ${srcLabel} (źródło chwilowo niedostępne). `;
    const descriptionText = escapeSanitizedIcsText(
      detailText + 'Kalendarz zaktualizuje się automatycznie po przywróceniu dostępu do źródła.'
    );
    lines.push(
      'BEGIN:VEVENT',
      `UID:outage-stale-${addressHash}-${staleNotice.sources.join('-')}@${ICS_UID_DOMAIN}`,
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

export interface GenerateUnifiedCalendarOptions {
  hasWaste: boolean;
  hasOutages: boolean;
  wasteEvents?: ParsedWasteEvent[];
  wasteAddressHash?: string;
  wasteAlarm?: string | null;
  combineWaste?: boolean;
  wasteStaleNotice?: StaleNotice | null;
  outageMatches?: MatchedOutage[];
  outageAddressHash?: string;
  outageStreetLabel?: string;
  outageHouseNo?: string;
  outageAlarm?: string | null;
  outageStaleNotice?: OutageStaleNotice | null;
  dtstampDate: Date;
  lastUpdatedDate: string | null;
}

export function generateUnifiedCalendarIcs(options: GenerateUnifiedCalendarOptions): string {
  const {
    hasWaste,
    hasOutages,
    wasteEvents = [],
    wasteAddressHash = '',
    wasteAlarm = null,
    combineWaste = false,
    wasteStaleNotice = null,
    outageMatches = [],
    outageAddressHash = '',
    outageStreetLabel = '',
    outageHouseNo = '',
    outageAlarm = null,
    outageStaleNotice = null,
    dtstampDate,
    lastUpdatedDate,
  } = options;

  const dtstamp = formatUtcIcsDateTime(dtstampDate);
  const calName =
    hasWaste && hasOutages
      ? ICS_COMBINED_CALNAME
      : hasOutages
        ? ICS_OUTAGES_CALNAME
        : ICS_CALNAME;
  const refreshTtl = hasOutages ? 'PT2H' : 'PT12H';

  const sourceNames: string[] = [];
  if (hasWaste) sourceNames.push('ekosystem.wroc.pl');
  if (hasOutages) sourceNames.push('tauron-dystrybucja.pl / geoportal.mpwik.wroc.pl');
  const updatedSuffix = lastUpdatedDate ? ` Ostatnia zmiana danych: ${lastUpdatedDate}.` : '';
  const calDesc = escapeSanitizedIcsText(
    `Nieoficjalny kalendarz dla Wrocławia na podstawie publicznych danych z ${sourceNames.join(' oraz ')}.${updatedSuffix} Narzędzie niezależne.`
  );

  const eventLines: string[] = [];
  if (hasWaste && wasteAddressHash) {
    eventLines.push(
      ...buildWasteVeventLines(wasteEvents, {
        addressHash: wasteAddressHash,
        alarm: wasteAlarm,
        combine: combineWaste,
        dtstamp,
        staleNotice: wasteStaleNotice,
      })
    );
  }
  if (hasOutages && outageAddressHash) {
    eventLines.push(
      ...buildOutageVeventLines(outageMatches, {
        addressHash: outageAddressHash,
        streetLabel: outageStreetLabel,
        houseNo: outageHouseNo,
        dtstamp,
        outageAlarm,
        staleNotice: outageStaleNotice,
      })
    );
  }

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${ICS_PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeSanitizedIcsText(calName)}`,
    `X-WR-CALDESC:${calDesc}`,
    `X-PUBLISHED-TTL:${refreshTtl}`,
    `REFRESH-INTERVAL;VALUE=DURATION:${refreshTtl}`,
    ...eventLines,
    'END:VCALENDAR',
  ];

  return finalizeIcs(lines);
}
