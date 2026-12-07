export const UTF8_ENCODER = new TextEncoder();

export const VALID_ALARM_RE =
  /^[+-]?P(?:\d+W|\d+D(?:T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))?|T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))$/i;

const WARSAW_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function getWarsawIsoDate(ms: number): string {
  return WARSAW_DATE_FORMATTER.format(new Date(ms));
}

export function formatUtcIcsDateTime(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

export function nextUtcDateCompact(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, '');
}

export function sanitizeIcsText(value: string): string {
  // Strip C0 control chars except HTAB (\t) and LF (\n) / CR (\r before normalization), plus DEL (0x7F)
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function escapeIcsText(value: string): string {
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

export function foldIcsLine(line: string, maxOctets: number = 75): string {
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

export async function computeShortHash(content: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(content));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function computeEtag(content: string): Promise<string> {
  return `"${await computeShortHash(content)}"`;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .map(part => part.trim().replace(/^W\//i, ''))
    .includes(etag);
}

export function matchesIfModifiedSince(header: string | null, lastModifiedMs: number, nowMs: number): boolean {
  if (!header) return false;
  const imsMs = Date.parse(header);
  if (Number.isNaN(imsMs)) return false;
  // Ignore invalid future dates (allowing 60s for minor client clock skew)
  if (imsMs > nowMs + 60_000) return false;
  const truncatedLastMod = Math.floor(lastModifiedMs / 1000) * 1000;
  return imsMs >= truncatedLastMod;
}

export function finalizeIcs(lines: string[]): string {
  return lines.map(line => foldIcsLine(line)).join('\r\n') + '\r\n';
}
