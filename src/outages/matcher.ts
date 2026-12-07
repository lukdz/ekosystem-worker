import { AMBIGUOUS_CECHA_CORES, RAW_STREETS_WROCLAW } from './streets-wroclaw';
import {
  HouseNumberPoint,
  MatchConfidence,
  MatchedOutage,
  OutageMatchResult,
  OutageSource,
  ParsedNumberSpec,
  ParsedStreetClause,
  PreParsedOutage,
  StreetRecord,
} from './types';

// Official Wrocław allow-list: city + 5 former districts + 48 official osiedla (diacritic-folded lowercase)
const WROCLAW_LOCALITY_ALLOWLIST: ReadonlySet<string> = new Set([
  'wroclaw',
  'fabryczna',
  'krzyki',
  'psie pole',
  'stare miasto',
  'srodmiescie',
  'bienkowice',
  'biskupin sepolno dabe bartoszowice',
  'biskupin',
  'sepolno',
  'dabe',
  'bartoszowice',
  'borek',
  'brochow',
  'gaj',
  'gajowice',
  'gadow popowice pld',
  'gadow maly',
  'popowice',
  'grabiszyn grabiszynek',
  'grabiszyn',
  'grabiszynek',
  'huby',
  'jagodno',
  'jerzmanowo jarnoltow strachowice osiniec',
  'jerzmanowo',
  'jarnoltow',
  'strachowice',
  'osiniec',
  'karlowice rozanka',
  'karlowice',
  'rozanka',
  'klecina',
  'kleczkow',
  'kowale',
  'krzyki partynice',
  'partynice',
  'ksieze',
  'ksieze male',
  'ksieze wielkie',
  'kuzniki',
  'lesnica',
  'lipa piotrowska',
  'maslice',
  'muchobor maly',
  'muchobor wielki',
  'nadodrze',
  'nowy dwor',
  'olbin',
  'oltaszyn',
  'oporow',
  'osobowice redzin',
  'osobowice',
  'redzin',
  'pawlowice',
  'pilczyce kozanow popowice pln',
  'pilczyce',
  'kozanow',
  'plac grunwaldzki',
  'polanowice poswietne ligota',
  'polanowice',
  'poswietne',
  'ligota',
  'powstancow slaskich',
  'pracze odrzanskie',
  'przedmiescie olawskie',
  'przedmiescie swidnickie',
  'psie pole zawidawie',
  'zawidawie',
  'soltysowice',
  'strachocin swojczyce wojnow',
  'strachocin',
  'swojczyce',
  'wojnow',
  'swiniary',
  'szczepin',
  'tarnogaj',
  'widawa',
  'wojszyce',
  'zacisze zalesie szczytniki',
  'zacisze',
  'zalesie',
  'szczytniki',
  'zerniki',
  'stablowice',
  'zakrzow',
  'klokoczyce',
  'marszowice',
  'mokry dwor',
]);

// Applied AFTER diacritic folding so ASCII boundaries work cleanly
const TITLE_ABBREVS_FOLDED: readonly [RegExp, string][] = [
  [/(^|\s)sw\.?(?=\s|$)/g, '$1swietego'],
  [/(^|\s)gen\.?(?=\s|$)/g, '$1generala'],
  [/(^|\s)ks\.?(?=\s|$)/g, '$1ksiedza'],
  [/(^|\s)kard\.?(?=\s|$)/g, '$1kardynala'],
  [/(^|\s)marsz\.?(?=\s|$)/g, '$1marszalka'],
  [/(^|\s)bp\.?(?=\s|$)/g, '$1biskupa'],
  [/(^|\s)abp\.?(?=\s|$)/g, '$1arcybiskupa'],
  [/(^|\s)prof\.?(?=\s|$)/g, '$1profesora'],
  [/(^|\s)plk\.?(?=\s|$)/g, '$1pulkownika'],
  [/(^|\s)pplk\.?(?=\s|$)/g, '$1podpulkownika'],
  [/(^|\s)mjr\.?(?=\s|$)/g, '$1majora'],
  [/(^|\s)kpt\.?(?=\s|$)/g, '$1kapitana'],
  [/(^|\s)por\.?(?=\s|$)/g, '$1porucznika'],
  [/(^|\s)rotm\.?(?=\s|$)/g, '$1rotmistrza'],
  [/(^|\s)inz\.?(?=\s|$)/g, '$1inzyniera'],
  [/(^|\s)bl\.?(?=\s|$)/g, '$1blogoslawionego'],
  [/(^|\s)dr\.?(?=\s|$)/g, '$1doktora'],
  [/(\s)i$/g, '$1pierwszego'],
  [/(\s)ii$/g, '$1drugiego'],
  [/(\s)iii$/g, '$1trzeciego'],
  [/(\s)iv$/g, '$1czwartego'],
];

const CONFIDENCE_RANK: Record<MatchConfidence, number> = {
  none: 0,
  probable: 1,
  street_partial: 2,
  street_wide: 3,
  exact: 4,
};

export function foldDiacritics(value: string): string {
  return value
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function normalizeCecha(raw: string): string {
  const s = foldDiacritics(raw.trim()).replace(/\.$/, '');
  if (!s) return '';
  if (s === 'ul' || s === 'ulica' || s === 'ulice' || s === 'ulicy') return 'ul.';
  if (s === 'al' || s === 'aleja' || s === 'aleje' || s === 'alei') return 'al.';
  if (s === 'pl' || s === 'plac' || s === 'placu') return 'pl.';
  if (s === 'os' || s === 'osiedle' || s === 'osiedlu') return 'os.';
  if (s === 'wyb' || s === 'wybrzeze' || s === 'wybrzezu') return 'wyb.';
  if (s === 'rondo' || s === 'rondzie') return 'rondo';
  if (s === 'skwer' || s === 'skwerze') return 'skwer';
  if (s === 'bulwar' || s === 'bulw') return 'bulw.';
  if (s === 'pasaz') return 'pasaż';
  return s;
}

export function normalizeStreetText(value: string): string {
  let s = foldDiacritics(value.trim())
    .replace(/["'„”()]/g, ' ')
    .replace(/,/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, rep] of TITLE_ABBREVS_FOLDED) {
    s = s.replace(re, rep);
  }
  return s.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
}

interface StreetIndex {
  bySymUl: Map<string, StreetRecord>;
  byEkosystemId: Map<string, StreetRecord>;
  byFullNorm: Map<string, StreetRecord[]>;
  byCoreNorm: Map<string, StreetRecord[]>;
  byLast2Norm: Map<string, StreetRecord[]>;
  byFirst2Norm: Map<string, StreetRecord[]>;
  validEkosystemIds: Set<string>;
}

let cachedIndex: StreetIndex | null = null;

/**
 * Builds the in-memory street index using pre-normalized tuples from streets-wroclaw.ts.
 * Zero regexes and zero NFD work -> completes in <1 ms on a cold Worker isolate.
 */
function getStreetIndex(): StreetIndex {
  if (cachedIndex) return cachedIndex;

  const bySymUl = new Map<string, StreetRecord>();
  const byEkosystemId = new Map<string, StreetRecord>();
  const byFullNorm = new Map<string, StreetRecord[]>();
  const byCoreNorm = new Map<string, StreetRecord[]>();
  const byLast2Norm = new Map<string, StreetRecord[]>();
  const byFirst2Norm = new Map<string, StreetRecord[]>();
  const validEkosystemIds = new Set<string>();

  const pushMap = (map: Map<string, StreetRecord[]>, key: string, rec: StreetRecord) => {
    if (!key) return;
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(rec);
  };

  for (const [symUl, ekosystemId, cecha, name, fullNorm, coreNorm] of RAW_STREETS_WROCLAW) {
    const displayLabel = cecha ? `${cecha} ${name}` : name;
    const rec: StreetRecord = {
      symUl,
      ekosystemId,
      cecha,
      name,
      fullNorm,
      coreNorm,
      displayLabel,
    };

    bySymUl.set(symUl, rec);
    if (ekosystemId) {
      byEkosystemId.set(ekosystemId, rec);
      validEkosystemIds.add(ekosystemId);
    }
    pushMap(byFullNorm, fullNorm, rec);
    if (coreNorm && coreNorm.length >= 4 && !AMBIGUOUS_CECHA_CORES.has(`${cecha}|${coreNorm}`)) {
      pushMap(byCoreNorm, coreNorm, rec);
    }
    const lastSpace = fullNorm.lastIndexOf(' ');
    if (lastSpace > 0) {
      const prevSpace = fullNorm.lastIndexOf(' ', lastSpace - 1);
      const last2 = prevSpace === -1 ? fullNorm : fullNorm.slice(prevSpace + 1);
      pushMap(byLast2Norm, last2, rec);
    }
    const firstSpace = fullNorm.indexOf(' ');
    if (firstSpace > 0) {
      const secondSpace = fullNorm.indexOf(' ', firstSpace + 1);
      if (secondSpace > 0) {
        pushMap(byFirst2Norm, fullNorm.slice(0, secondSpace), rec);
      }
    }
  }

  cachedIndex = {
    bySymUl,
    byEkosystemId,
    byFullNorm,
    byCoreNorm,
    byLast2Norm,
    byFirst2Norm,
    validEkosystemIds,
  };
  return cachedIndex;
}

export function getStreetBySymUl(symUl: string): StreetRecord | undefined {
  return getStreetIndex().bySymUl.get(symUl.trim());
}

export function getStreetByEkosystemId(ekosystemId: string): StreetRecord | undefined {
  return getStreetIndex().byEkosystemId.get(ekosystemId.trim());
}

export function isValidEkosystemStreetId(idUlicy: string): boolean {
  return getStreetIndex().validEkosystemIds.has(idUlicy.trim());
}

function isCompositeBuildingPair(a: number, b: number): boolean {
  // Require both numbers >= 10 so low building/flat pairs like "1/2", "2/1", "3/1", "4/2"
  // are never mistaken for composite buildings.
  if (a < 10 || b < 10) return false;
  const diff = Math.abs(a - b);
  return diff === 2 && a % 2 === b % 2;
}

/**
 * Cleans Ekosystem building-number dropdown labels into building numbers:
 * "56" -> "56", "2a/f1" -> "2a", "1/2" -> "1", "12/5" -> "12", "16/18" -> "16/18", "2-2e" -> "2".
 */
export function cleanEkosystemHouseNumber(rawLabel: string): string {
  const trimmed = rawLabel
    .trim()
    // Strip apartment/unit annotations like "12 lok. 3", "12 m. 4"
    .replace(/\s+(?:lok\.?|m\.?)\s*\d+[a-z]?$/i, '')
    // Collapse space between number and trailing single letter ("5 A" -> "5a")
    .replace(/^(\d+)\s+([a-zA-Z])$/, '$1$2')
    .trim();
  const withoutFirm = trimmed.replace(/\/[a-zA-Z]+\d*$/i, '').trim();
  const slashMatch = withoutFirm.match(/^(\d+[a-zA-Z]?)\/(\d+[a-zA-Z]?)$/);
  if (slashMatch) {
    const a = Number.parseInt(slashMatch[1], 10);
    const b = Number.parseInt(slashMatch[2], 10);
    if (isCompositeBuildingPair(a, b) || (a >= 10 && b >= 10 && Math.abs(a - b) === 1)) {
      return `${slashMatch[1]}/${slashMatch[2]}`;
    }
    return slashMatch[1];
  }
  const rangeMatch = withoutFirm.match(/^(\d+[a-zA-Z]?)(?:\s*-\s*\d+[a-zA-Z]?)?$/);
  if (rangeMatch) return rangeMatch[1];
  return withoutFirm;
}

export function parseUserHouseNumbers(raw: string): HouseNumberPoint[] {
  const trimmed = raw.trim().toLowerCase();
  const slashMatch = trimmed.match(/^(\d+)([a-z]?)\/(\d+)([a-z]?)$/);
  if (slashMatch) {
    const a: HouseNumberPoint = { num: Number(slashMatch[1]), suffix: slashMatch[2] || '' };
    const b: HouseNumberPoint = { num: Number(slashMatch[3]), suffix: slashMatch[4] || '' };
    // Free-text input X/Y: treat as composite building ONLY for same-parity diff 2 with both >= 10 (e.g. 16/18)
    // or consecutive >= 10 (e.g. 62/63). Low pairs like 1/2, 2/1, 3/1, 4/2 and apartment pairs like 12/5 -> building X only.
    if (isCompositeBuildingPair(a.num, b.num) || (a.num >= 10 && b.num >= 10 && Math.abs(a.num - b.num) === 1)) {
      return [a, b];
    }
    return [a];
  }

  const singleMatch = trimmed.match(/^(\d+)([a-z]?)$/);
  if (singleMatch) {
    return [{ num: Number(singleMatch[1]), suffix: singleMatch[2] || '' }];
  }

  const firstMatch = trimmed.match(/^(\d+)([a-z]?)/);
  if (firstMatch) {
    return [{ num: Number(firstMatch[1]), suffix: firstMatch[2] || '' }];
  }
  return [];
}

function comparePoints(a: HouseNumberPoint, b: HouseNumberPoint): number {
  if (a.num !== b.num) return a.num - b.num;
  if (a.suffix === b.suffix) return 0;
  return a.suffix < b.suffix ? -1 : 1;
}

function parseSinglePoint(token: string): HouseNumberPoint | null {
  const m = token.trim().toLowerCase().match(/^(\d+)([a-z]?)$/);
  if (!m) return null;
  return { num: Number(m[1]), suffix: m[2] || '' };
}

function isWroclawLocalityHeader(headerRaw: string): boolean {
  let norm = normalizeStreetText(headerRaw);
  if (!norm) return false;
  // Strip trailing "ulice"/"ulica"/"ul" (e.g. "Wrocław, ulice: Brodzka nr. 57, 61, 63")
  norm = norm.replace(/\s+(?:ulic[ae]|ul)$/i, '').trim();
  if (WROCLAW_LOCALITY_ALLOWLIST.has(norm)) return true;
  if (norm.startsWith('wroclaw ')) {
    const rest = norm.slice('wroclaw '.length).trim();
    return WROCLAW_LOCALITY_ALLOWLIST.has(rest);
  }
  return false;
}

/**
 * Splits a Tauron outage message on locality boundaries (";", newline, "<Locality>:") and
 * retains only Wrocław segments. Unknown non-Wrocław localities are dropped and logged.
 */
export function extractWroclawSegments(rawMessage: string): string[] {
  const cleaned = rawMessage.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  const rawParts = cleaned.split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
  const kept: string[] = [];

  for (const part of rawParts) {
    const colonIdx = part.indexOf(':');
    // Reject headers containing digits (e.g. "Legnicka 5 w godz. 08:00-14:00" has a time colon, not a locality header)
    if (colonIdx !== -1 && colonIdx < 60 && !/\d/.test(part.slice(0, colonIdx))) {
      const prefix = part.slice(0, colonIdx).trim();
      const body = part.slice(colonIdx + 1).trim();
      if (isWroclawLocalityHeader(prefix)) {
        if (body) kept.push(body);
      } else {
        console.warn(JSON.stringify({
          event: 'outage_locality_unknown',
          locality: prefix,
        }));
      }
      continue;
    }

    const folded = foldDiacritics(part);
    if (folded.startsWith('wroclaw ') || folded.startsWith('wroclaw,')) {
      kept.push(part.slice('wroclaw'.length).replace(/^[\s,]+/, '').trim());
    } else if (folded === 'wroclaw') {
      continue;
    } else {
      kept.push(part);
    }
  }

  return kept;
}

/**
 * Strips non-address numbers (times, dates, contextual postal codes, phone numbers)
 * WITHOUT ever deleting real house ranges like "80-120", "95-109", or "101-103-105".
 */
export function stripNonAddressNumbers(text: string): string {
  return (
    text
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      // Times: "w godz. 8-14", "w godzinach 08:00 do 16:00", "od 8.00 do 15.00"
      .replace(/\bw\s+godz(?:inach|\.)?\s*\d{1,2}(?:[:.]\d{2})?\s*(?:-|do)\s*\d{1,2}(?:[:.]\d{2})?/gi, ' ')
      .replace(/\bod\s+\d{1,2}[.:]\d{2}\s+do\s+\d{1,2}[.:]\d{2}\b/gi, ' ')
      .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
      // Dates: 08.12.2026, 08.12.26
      .replace(/\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/g, ' ')
      // Postal codes ONLY with explicit context ("kod 50-123", "50-123 Wrocław") — never bare NN-NNN ranges like 80-120!
      .replace(/\bkod(?:\s+pocztowy)?\s*\d{2}-\d{3}\b/gi, ' ')
      .replace(/\b\d{2}-\d{3}(?=\s+Wroc)/gi, ' ')
      // Phone numbers ONLY with explicit prefix ("tel.", "telefon", "+48", "pogotowie") OR space-separated 9-digit groups
      .replace(/\b(?:tel\.?|telefon|pogotowi\w*)\s*(?:\+?48[\s-]?)?\d[\d\s-]{2,14}\b/gi, ' ')
      .replace(/\+48[\s-]?\d{3}[\s-]?\d{3}[\s-]?\d{3}\b/g, ' ')
      .replace(/\b(?:\d{3}\s+\d{3}\s+\d{3}|\d{2}\s+\d{3}\s+\d{2}\s+\d{2}|\d{2}\s+\d{2}\s+\d{2}\s+\d{3})\b/g, ' ')
  );
}

/**
 * Removes plot ("działka") lists starting at "dz." / "działka" / "działki" until the end of the clause.
 */
function stripPlotsFromClause(clause: string): { text: string; hadPlots: boolean } {
  const plotMarkerRe = /\b(?:(?:oraz|i)\s+)?(?:nr\.?\s+)?(?:dz\.(?=\s|\d|[a-z]|$)|dzialk[ai]\b|działk[ai]\b)/i;
  const match = clause.match(plotMarkerRe);
  if (!match || match.index === undefined) {
    return { text: clause, hadPlots: false };
  }

  const before = clause.slice(0, match.index);
  const afterPlot = clause.slice(match.index);
  // Linear token scan over plot section (safe against backtracking)
  const tokens = afterPlot.split(/\s+/).filter(Boolean);
  let i = 0;
  let inObreb = false;
  while (i < tokens.length) {
    const raw = tokens[i].replace(/[,.;]+$/, '');
    const lower = foldDiacritics(raw);
    if (inObreb) {
      inObreb = false;
      i++;
      continue;
    }
    if (lower === 'obreb') {
      inObreb = true;
      i++;
      continue;
    }
    if (
      lower === 'oraz' ||
      lower === 'i' ||
      lower === 'nr' ||
      lower === 'dz' ||
      lower === 'dzialka' ||
      lower === 'dzialki' ||
      /^dz\.?\d/i.test(raw) ||
      /^\d+[a-z]?(?:\/\d+[a-z]?)?$/i.test(raw) ||
      /^am-\d+$/i.test(raw)
    ) {
      i++;
      continue;
    }
    break;
  }
  const rest = tokens.slice(i).join(' ');
  return {
    text: `${before} ${rest}`.replace(/\s+/g, ' ').trim(),
    hadPlots: true,
  };
}

// Note: use (?=\s|$) instead of \b after abbreviations ending in '.' (since '.' is non-word)
const LANDMARK_RE =
  /(?:\bna\s+odcinku\s+od|\bodcinek\s+od|\bskrzy[zż]owani\w*(?:\s+z)?|\br[oó]g\b|\bprzy\s+skrzy[zż]owani\w*|\b(?:od|do|z)\s+(?:ul\.|ulicy|al\.|alei|pl\.|placu)(?=\s|$))[\s\S]*$/i;

function stripLandmarksFromClause(clause: string): { text: string; isPartialSegment: boolean } {
  const match = clause.match(LANDMARK_RE);
  if (!match || match.index === undefined) {
    return { text: clause, isPartialSegment: false };
  }
  return {
    text: clause.slice(0, match.index).trim(),
    isPartialSegment: true,
  };
}

/**
 * Disambiguates candidates when a clause has no cecha prefix:
 * - If all candidates share the same cecha (or only 1 exists), return them.
 * - If candidates differ by cecha (e.g. ul. Powstańców Śląskich vs pl. Powstańców Śląskich,
 *   or ul. Cybulskiego vs skwer Zbyszka Cybulskiego), pick the single 'ul.' candidate if
 *   exactly one 'ul.' exists (Polish dispatchers always prefix pl./al./skwer/rondo explicitly).
 * - Otherwise return [] to avoid spamming unrelated squares/streets.
 */
function disambiguateCecha(cecha: string, candidates: StreetRecord[]): StreetRecord[] {
  if (candidates.length <= 1) return candidates;
  if (cecha) {
    return candidates.filter(c => !c.cecha || c.cecha === cecha);
  }
  const uniqueCechas = new Set(candidates.map(c => c.cecha));
  if (uniqueCechas.size <= 1) return candidates;

  const ulOnly = candidates.filter(c => c.cecha === 'ul.');
  if (ulOnly.length === 1) return ulOnly;
  return [];
}

function resolveStreetMatches(cecha: string, streetCandidateRaw: string): StreetRecord[] {
  const idx = getStreetIndex();
  const streetNorm = normalizeStreetText(streetCandidateRaw);
  if (!streetNorm) return [];

  const filterCandidates = (candidates: StreetRecord[] | undefined): StreetRecord[] => {
    if (!candidates || candidates.length === 0) return [];
    const byCecha = cecha ? candidates.filter(c => !c.cecha || c.cecha === cecha) : candidates;
    return disambiguateCecha(cecha, byCecha);
  };

  // 1. Exact full normalized name match
  const exact = filterCandidates(idx.byFullNorm.get(streetNorm));
  if (exact.length > 0) return exact;

  // 2. Last 2 words match (e.g. "Armii Krajowej", "Powstańców Śląskich", "Biskupa Tomasza")
  const toks = streetNorm.split(' ');
  if (toks.length >= 2) {
    const last2 = toks.slice(-2).join(' ');
    const l2 = filterCandidates(idx.byLast2Norm.get(last2));
    if (l2.length > 0) return l2;
  }

  // 3. Single core word / surname match (respecting per-cecha ambiguity)
  if (toks.length === 1 && streetNorm.length >= 4) {
    const core = filterCandidates(idx.byCoreNorm.get(streetNorm));
    if (core.length > 0) return core;
  }

  // 4. Multi-word partial match (e.g. "Biskupa Tomasza" -> "Biskupa Tomasza Pierwszego", or "Melchiora Wańkowicza")
  const lastTok = toks[toks.length - 1];
  if (toks.length >= 2 && lastTok.length >= 4) {
    const core = filterCandidates(idx.byCoreNorm.get(lastTok));
    const consistent = core.filter(c => {
      const cToks = c.fullNorm.split(' ');
      if (cToks.length === 1) return cToks[0] === lastTok;
      return toks.every(t => cToks.includes(t)) || cToks.every(t => toks.includes(t));
    });
    if (consistent.length > 0) return consistent;

    // O(1) prefix lookup when message drops trailing ordinal (e.g. "Biskupa Tomasza" -> "Biskupa Tomasza Pierwszego")
    if (toks.length === 2) {
      const prefixHits = filterCandidates(idx.byFirst2Norm.get(streetNorm));
      if (prefixHits.length > 0) return prefixHits;
    }
  }

  return [];
}

function extractLeadingCecha(text: string): { cecha: string; rest: string } {
  const m = text
    .trim()
    .match(
      /^(ul\.|ulica|ulice|ulicy|al\.|aleja|aleje|alei|pl\.|plac|placu|os\.|osiedle|osiedlu|wyb\.|wybrze[zż]e|wybrze[zż]u|rondo|skwer|bulw\.|bulwar|pasa[zż])\s+(.+)$/i
    );
  if (!m) return { cecha: '', rest: text.trim() };
  return { cecha: normalizeCecha(m[1]), rest: m[2].trim() };
}

const NUMBERED_STREET_START_RE =
  /^\d+\s+(?:Maja|Listopada|Stycznia|Lutego|Marca|Kwietnia|Czerwca|Lipca|Sierpnia|Wrze[sś]nia|Pa[zź]dziernika|Grudnia|Wo[lł]y[nń]skiej|Pu[lł]ku|Armii|Dywizji)\b/i;

/**
 * Splits a single Tauron Wrocław segment into street-level clauses.
 * Commas inside house-number lists stay attached; numbered streets like "3 Maja 10-20"
 * after a comma start a new street clause.
 */
function splitTauronSegmentIntoClauses(segment: string): string[] {
  // Handle "ulice Zagaje, Mikory" or "ulice Żwirki i Wigury, Ruska" -> split on commas ONLY (never on " i ")
  const uliceMatch = segment.match(/^ulice\s+(.+)$/i);
  if (uliceMatch) {
    return uliceMatch[1]
      .split(/\s*,\s*/)
      .map(s => s.replace(/\.$/, '').trim())
      .filter(Boolean)
      .map(s => (/^(?:ul\.|al\.|pl\.|os\.|wyb\.|rondo|skwer)/i.test(s) ? s : `ul. ${s}`));
  }

  const parts = segment.split(',').map(p => p.trim()).filter(Boolean);
  const clauses: string[] = [];

  for (const part of parts) {
    const cleanPart = part.replace(/\.$/, '').trim();
    if (!cleanPart) continue;

    // Never treat a numbered street like "3 Maja 10-20" or "11 Listopada 5" as a numeric continuation!
    const startsWithNumberedStreet =
      NUMBERED_STREET_START_RE.test(cleanPart) || /^\d+\s+[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]{2,}/.test(cleanPart);

    const isNumericOrPlotContinuation =
      !startsWithNumberedStreet &&
      /^(?:\d|[a-z](?:\s|$)|(?:nr\.?\s+)?dz\.|działk|dzialk|i\s+\d|oraz\s+(?:nr\.?\s+)?dz\.|parzyste|nieparzyste|od\s+\d)/i.test(
        cleanPart
      );

    if (clauses.length > 0 && isNumericOrPlotContinuation) {
      clauses[clauses.length - 1] = `${clauses[clauses.length - 1]}, ${cleanPart}`;
    } else {
      clauses.push(cleanPart);
    }
  }

  return clauses;
}

function extractMpwikClauses(rawMessage: string): string[] {
  const normalized = rawMessage.replace(/\r\n/g, '\n');
  const beforeNotes = normalized.split(
    /\n\s*(?:Ustawiono|Beczkow[oó]z|Zast[eę]pcz|W\s+przypadku|Informujemy|Przepraszamy)/i
  )[0];

  const afterHeader = beforeNotes.split(/przy\s+ulic(?:ach|y)\s*:/i)[1] ?? beforeNotes;
  const lines = afterHeader
    .split('\n')
    .map(l => l.replace(/^\s*[-•*]\s*/, '').trim())
    .filter(Boolean);

  const clauses: string[] = [];
  for (const line of lines) {
    const subParts = line.split(/\s+oraz\s+(?=(?:ul\.|al\.|pl\.|[A-ZĄĆĘŁŃÓŚŹŻ]))/);
    for (const sp of subParts) {
      const clean = sp.replace(/[.,;]+$/, '').trim();
      if (clean) clauses.push(clean);
    }
  }
  return clauses;
}

/**
 * Separates a clause into its street name part and its house-number specification part.
 */
function splitStreetAndNumbers(clauseText: string): { cecha: string; streetPart: string; numberPart: string } {
  const { cecha, rest } = extractLeadingCecha(clauseText);

  // Handle streets starting with a number ("3 Maja 10-20", "8 Maja 5", "11 Listopada 1-7")
  const numberedStreetRe =
    /^(\d+\s+(?:Maja|Listopada|Stycznia|Lutego|Marca|Kwietnia|Czerwca|Lipca|Sierpnia|Wrze[sś]nia|Pa[zź]dziernika|Grudnia|Wo[lł]y[nń]skiej\b[^0-9]*|Pu[lł]ku\b[^0-9]*|Armii\b[^0-9]*|Dywizji\b[^0-9]*))\s*(.*)$/i;
  const ns = rest.match(numberedStreetRe);
  if (ns) {
    return { cecha, streetPart: ns[1].trim(), numberPart: ns[2].trim() };
  }

  // Match start of house-number list (supports "5 oraz 7", "58 a-e", "nr. 57", "od 142 do 148", etc.)
  const numberStartMatch = rest.match(
    /(?:^|\s)(od\s+(?:numeru\s+|nr\.?\s*)?\d+|(?:nr\.?\s+)?\d+[a-zA-Z]?(?:\s*[-/]\s*\d+[a-zA-Z]?|\s+[a-zA-Z](?:\s*-\s*[a-zA-Z])?(?:\s|,|$)|\s*,|\s+(?:i|oraz)\s+\d|\s+parzyste|\s+nieparzyste|$))/i
  );

  if (numberStartMatch && numberStartMatch.index !== undefined && numberStartMatch.index > 0) {
    return {
      cecha,
      streetPart: rest.slice(0, numberStartMatch.index).trim(),
      numberPart: rest.slice(numberStartMatch.index).trim(),
    };
  }

  return { cecha, streetPart: rest.trim(), numberPart: '' };
}

export function parseHouseNumberSpecs(numberPartRaw: string): {
  specs: ParsedNumberSpec[];
  hadUnparseable: boolean;
} {
  let text = numberPartRaw.trim();
  if (!text) return { specs: [], hadUnparseable: false };

  // Use (?=\s|\d|$) after nr.? so "nr. 57" doesn't leave a stray leading "."
  text = text
    .replace(/\b(?:numery|numeru|numer|budynki|budynek)\b/gi, ' ')
    .replace(/\bnr\.?(?=\s|\d|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[.;]+$/, '')
    .trim();

  if (!text) return { specs: [], hadUnparseable: false };

  const specs: ParsedNumberSpec[] = [];
  let hadUnparseable = false;

  text = text.replace(/\bod\s+(\d+[a-z]?)\s+do\s+(\d+[a-z]?)\b/gi, '$1-$2');
  text = text.replace(/\b(\d+)\s*([a-z])\s*-\s*([a-z])\b/gi, '$1$2-$1$3');
  // Normalize spaced single-letter suffixes like "51 a" -> "51a" (leaves "5 i 7" intact because "i" is followed by a digit)
  text = text.replace(/\b(\d+)\s+([a-z])(?=\s*(?:,|$))/gi, '$1$2');

  const rawTokens = text
    .split(/\s*(?:,|\bi\b|\boraz\b)\s*/i)
    .map(t => t.trim())
    .filter(Boolean);

  let lastBaseNum: number | null = null;
  let globalParityHint: 'even' | 'odd' | null = null;

  const lastRaw = rawTokens[rawTokens.length - 1] || '';
  if (/\bnieparzyste\b/i.test(lastRaw)) {
    globalParityHint = 'odd';
  } else if (/\bparzyste\b/i.test(lastRaw)) {
    globalParityHint = 'even';
  }

  for (let i = 0; i < rawTokens.length; i++) {
    let tok = rawTokens[i].trim();
    if (!tok) continue;

    let tokenParity: 'even' | 'odd' | null = null;
    if (/\bnieparzyste\b/i.test(tok)) {
      tokenParity = 'odd';
      tok = tok.replace(/\bnieparzyste\b/gi, '').trim();
    } else if (/\bparzyste\b/i.test(tok)) {
      tokenParity = 'even';
      tok = tok.replace(/\bparzyste\b/gi, '').trim();
    }
    if (!tok) continue;

    // 1. Bare letter shorthand following a previous number: "58a,b,c,d,e"
    if (/^[a-z]$/i.test(tok) && lastBaseNum !== null) {
      specs.push({ kind: 'single', point: { num: lastBaseNum, suffix: tok.toLowerCase() } });
      continue;
    }

    // 2. Chained dashes with >=3 numbers: "17-19-21" -> explicit discrete list
    if (/^\d+[a-z]?(?:\s*-\s*\d+[a-z]?){2,}$/i.test(tok)) {
      const items = tok.split(/\s*-\s*/);
      for (const item of items) {
        const pt = parseSinglePoint(item);
        if (pt) {
          specs.push({ kind: 'single', point: pt });
          lastBaseNum = pt.num;
        }
      }
      continue;
    }

    // 3. Composite building: "16/18", "215/217"
    const compMatch = tok.match(/^(\d+[a-z]?)\/(\d+[a-z]?)$/i);
    if (compMatch) {
      const a = parseSinglePoint(compMatch[1]);
      const b = parseSinglePoint(compMatch[2]);
      if (a && b) {
        specs.push({ kind: 'composite', a, b });
        lastBaseNum = a.num;
        continue;
      }
    }

    // 4. Range: "16-24", "23-39b", "27a-29a", "148-142"
    const rangeMatch = tok.match(/^(\d+[a-z]?)\s*-\s*(\d+[a-z]?)$/i);
    if (rangeMatch) {
      const p1 = parseSinglePoint(rangeMatch[1]);
      const p2 = parseSinglePoint(rangeMatch[2]);
      if (p1 && p2) {
        const [start, end] = comparePoints(p1, p2) <= 0 ? [p1, p2] : [p2, p1];
        const sameEndpointParity = start.num % 2 === end.num % 2;
        const endpointParity: 'even' | 'odd' | null = sameEndpointParity
          ? start.num % 2 === 0
            ? 'even'
            : 'odd'
          : null;

        // Only apply trailing globalParityHint if the range's own endpoints already have that parity!
        // Prevents "1-15, 2-20 parzyste" from forcing 1-15 to even.
        const applicableGlobalHint =
          globalParityHint && endpointParity === globalParityHint ? globalParityHint : null;
        const effectiveExplicit = tokenParity ?? applicableGlobalHint;

        let parity: 'any' | 'even' | 'odd' | 'implicit_even' | 'implicit_odd';
        if (effectiveExplicit) {
          parity = effectiveExplicit;
        } else if (start.num === end.num) {
          parity = 'any';
        } else if (endpointParity === 'even') {
          parity = 'implicit_even';
        } else if (endpointParity === 'odd') {
          parity = 'implicit_odd';
        } else {
          parity = 'any';
        }
        specs.push({ kind: 'range', start, end, parity });
        lastBaseNum = end.num;
        continue;
      }
    }

    // 5. Single house number: "68", "51b", "60a"
    const singlePt = parseSinglePoint(tok);
    if (singlePt) {
      specs.push({ kind: 'single', point: singlePt });
      lastBaseNum = singlePt.num;
      continue;
    }

    if (/\d/.test(tok)) {
      hadUnparseable = true;
    }
  }

  return { specs, hadUnparseable };
}

export function parseOutageClauses(source: OutageSource, rawMessage: string): ParsedStreetClause[] {
  let rawClauses: string[];
  if (source === 'tauron') {
    const segments = extractWroclawSegments(rawMessage);
    rawClauses = segments.flatMap(splitTauronSegmentIntoClauses);
  } else {
    rawClauses = extractMpwikClauses(rawMessage);
  }

  const parsed: ParsedStreetClause[] = [];

  for (const rawClause of rawClauses) {
    const noNoise = stripNonAddressNumbers(rawClause);
    const { text: noLandmarks, isPartialSegment } = stripLandmarksFromClause(noNoise);
    const { text: noPlots, hadPlots } = stripPlotsFromClause(noLandmarks);
    const { cecha, streetPart, numberPart } = splitStreetAndNumbers(noPlots);

    const streetNorm = normalizeStreetText(streetPart);
    if (!streetNorm) continue;

    const matchedStreets = resolveStreetMatches(cecha, streetPart);
    const { specs, hadUnparseable } = parseHouseNumberSpecs(numberPart);

    if (hadUnparseable) {
      console.warn(JSON.stringify({
        event: 'outage_range_parse_fallback',
        source,
        rawClause,
        numberPart,
      }));
    }

    parsed.push({
      rawClause,
      cecha,
      streetNorm,
      matchedSymUls: matchedStreets.map(s => s.symUl),
      specs,
      hadPlots,
      isPartialSegment,
      hadUnparseableTokens: hadUnparseable,
    });
  }

  return parsed;
}

function evaluateSpecMatch(spec: ParsedNumberSpec, userPt: HouseNumberPoint): MatchConfidence {
  if (spec.kind === 'single') {
    if (spec.point.num !== userPt.num) return 'none';
    if (spec.point.suffix === userPt.suffix) return 'exact';
    // Stem number "68" may cover lettered variant "68a" -> probable (consistent with ranges)
    if (spec.point.suffix === '' && userPt.suffix !== '') return 'probable';
    return 'none';
  }

  if (spec.kind === 'composite') {
    if (
      (spec.a.num === userPt.num && spec.a.suffix === userPt.suffix) ||
      (spec.b.num === userPt.num && spec.b.suffix === userPt.suffix)
    ) {
      return 'exact';
    }
    return 'none';
  }

  const cmpStart = comparePoints(userPt, spec.start);
  const cmpEnd = comparePoints(userPt, spec.end);
  const inBounds = cmpStart >= 0 && cmpEnd <= 0;

  if (!inBounds && userPt.num === spec.end.num && spec.end.suffix === '' && userPt.suffix !== '') {
    const parityOk =
      spec.parity === 'any' ||
      ((spec.parity === 'even' || spec.parity === 'implicit_even') && userPt.num % 2 === 0) ||
      ((spec.parity === 'odd' || spec.parity === 'implicit_odd') && userPt.num % 2 === 1);
    return parityOk ? 'probable' : 'none';
  }

  if (!inBounds) return 'none';

  const isEven = userPt.num % 2 === 0;
  if (spec.parity === 'even') return isEven ? 'exact' : 'none';
  if (spec.parity === 'odd') return !isEven ? 'exact' : 'none';
  if (spec.parity === 'implicit_even') return isEven ? 'exact' : 'probable';
  if (spec.parity === 'implicit_odd') return !isEven ? 'exact' : 'probable';
  return 'exact';
}

function clauseMatchesStreet(clause: ParsedStreetClause, street: StreetRecord): boolean {
  if (clause.matchedSymUls.length > 0) {
    return clause.matchedSymUls.includes(street.symUl);
  }
  // If no known symUl matched, require cecha consistency and non-ambiguous match
  if (clause.cecha && street.cecha && clause.cecha !== street.cecha) {
    return false;
  }
  if (!clause.cecha && street.cecha && street.cecha !== 'ul.') {
    return false;
  }
  if (clause.streetNorm === street.fullNorm) return true;
  if (
    clause.streetNorm === street.coreNorm &&
    street.coreNorm.length >= 4 &&
    !AMBIGUOUS_CECHA_CORES.has(`${street.cecha}|${street.coreNorm}`)
  ) {
    return true;
  }
  return false;
}

export function matchClauseForAddress(
  clause: ParsedStreetClause,
  street: StreetRecord,
  userHousePoints: HouseNumberPoint[]
): MatchConfidence {
  if (!clauseMatchesStreet(clause, street)) return 'none';

  // Plot-only clause (e.g. "Wspólna dz.15") never matches residential house numbers
  if (clause.specs.length === 0 && clause.hadPlots && !clause.hadUnparseableTokens) {
    return 'none';
  }

  // Whole-street or partial-segment notice (no house numbers)
  if (clause.specs.length === 0 && !clause.hadUnparseableTokens) {
    return clause.isPartialSegment ? 'street_partial' : 'street_wide';
  }

  // Only fall back to probable for unparseable tokens when NO specs parsed at all
  // (avoids turning "Legnicka 20 i 12bis" into probable for every unrelated building on Legnicka!)
  if (clause.specs.length === 0 && clause.hadUnparseableTokens) {
    return 'probable';
  }

  let best: MatchConfidence = 'none';
  for (const userPt of userHousePoints) {
    for (const spec of clause.specs) {
      const conf = evaluateSpecMatch(spec, userPt);
      if (CONFIDENCE_RANK[conf] > CONFIDENCE_RANK[best]) {
        best = conf;
      }
    }
  }

  return best;
}

export interface MatchFilterOptions {
  includeProbable?: boolean;
  includeStreetWide?: boolean;
}

function acceptsConfidence(conf: MatchConfidence, opts?: MatchFilterOptions): boolean {
  if (conf === 'none') return false;
  if (conf === 'exact') return true;
  if (conf === 'probable') return opts?.includeProbable ?? true;
  // street_wide and street_partial
  return opts?.includeStreetWide ?? true;
}

export function matchPreParsedOutage(
  outage: PreParsedOutage,
  street: StreetRecord,
  houseNo: string,
  options?: MatchFilterOptions
): OutageMatchResult {
  const userPoints = parseUserHouseNumbers(houseNo);
  let bestConf: MatchConfidence = 'none';
  let bestClause: string | undefined;

  for (const clause of outage.clauses) {
    const conf = matchClauseForAddress(clause, street, userPoints);
    if (CONFIDENCE_RANK[conf] > CONFIDENCE_RANK[bestConf]) {
      bestConf = conf;
      bestClause = clause.rawClause;
    }
  }

  const matched = acceptsConfidence(bestConf, options);
  return {
    matched,
    confidence: bestConf,
    matchedClause: matched ? bestClause : undefined,
  };
}

export function matchOutagesForAddress(
  outages: readonly PreParsedOutage[],
  street: StreetRecord,
  houseNo: string,
  options?: {
    kinds?: readonly ('planned' | 'emergency')[];
    includeProbable?: boolean;
    includeStreetWide?: boolean;
    nowMs?: number;
  }
): MatchedOutage[] {
  const allowedKinds = options?.kinds ?? ['planned'];
  const nowMs = options?.nowMs ?? Date.now();
  const matches: MatchedOutage[] = [];

  for (const outage of outages) {
    if (!allowedKinds.includes(outage.kind)) continue;
    const endMs = Date.parse(outage.endUtc);
    if (!Number.isNaN(endMs) && endMs <= nowMs) continue;

    const res = matchPreParsedOutage(outage, street, houseNo, {
      includeProbable: options?.includeProbable,
      includeStreetWide: options?.includeStreetWide,
    });
    if (res.matched && res.confidence !== 'none') {
      matches.push({
        outage,
        confidence: res.confidence,
        matchedClause: res.matchedClause ?? outage.rawMessage,
      });
    }
  }

  matches.sort((a, b) => a.outage.startUtc.localeCompare(b.outage.startUtc));
  return matches;
}
