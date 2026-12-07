import { describe, it, expect } from 'vitest';
import {
  cleanEkosystemHouseNumber,
  extractWroclawSegments,
  getStreetByEkosystemId,
  getStreetBySymUl,
  matchOutagesForAddress,
  matchPreParsedOutage,
  parseOutageClauses,
  parseUserHouseNumbers,
  stripNonAddressNumbers,
} from '../src/outages/matcher';
import { computePrevEvening18Trigger, parseWarsawLocalToUtcIso } from '../src/outages/time';
import { PreParsedOutage } from '../src/outages/types';

function makeOutage(
  source: 'tauron' | 'mpwik',
  rawMessage: string,
  opts?: { kind?: 'planned' | 'emergency'; id?: string; startUtc?: string; endUtc?: string }
): PreParsedOutage {
  return {
    source,
    externalId: opts?.id ?? 'test-1',
    kind: opts?.kind ?? 'planned',
    startUtc: opts?.startUtc ?? '2026-12-11T06:00:00Z',
    endUtc: opts?.endUtc ?? '2026-12-11T15:00:00Z',
    rawMessage,
    sourceUrl: 'https://example.test',
    clauses: parseOutageClauses(source, rawMessage),
  };
}

function requireStreetByEko(id: string) {
  const s = getStreetByEkosystemId(id);
  if (!s) throw new Error(`Expected Ekosystem street ${id} to exist`);
  return s;
}

describe('Wrocław merged street registry & helpers', () => {
  it('keeps pl. Tadeusza Kościuszki and ul. Tadeusza Kościuszki distinct', () => {
    const pl = requireStreetByEko('44471');
    const ul = requireStreetByEko('94');
    expect(pl.cecha).toBe('pl.');
    expect(ul.cecha).toBe('ul.');
    expect(pl.symUl).not.toBe(ul.symUl);
  });

  it('resolves Maślicka, Legnicka, Wincentego Pola', () => {
    expect(requireStreetByEko('985').name).toBe('Maślicka');
    expect(requireStreetByEko('953').name).toBe('Legnicka');
    expect(requireStreetByEko('1544').name).toContain('Pola');
  });

  it('cleans Ekosystem bin-location labels into building numbers (low pairs 1/2 -> 1, 16/18 -> 16/18)', () => {
    expect(cleanEkosystemHouseNumber('56')).toBe('56');
    expect(cleanEkosystemHouseNumber('56a')).toBe('56a');
    expect(cleanEkosystemHouseNumber('2a/f1')).toBe('2a');
    expect(cleanEkosystemHouseNumber('1/2')).toBe('1');
    expect(cleanEkosystemHouseNumber('2/1')).toBe('2');
    expect(cleanEkosystemHouseNumber('3/1')).toBe('3');
    expect(cleanEkosystemHouseNumber('4/2')).toBe('4');
    expect(cleanEkosystemHouseNumber('12/5')).toBe('12');
    expect(cleanEkosystemHouseNumber('16/18')).toBe('16/18');
    expect(cleanEkosystemHouseNumber('62/63')).toBe('62/63');
    expect(cleanEkosystemHouseNumber('2-2e')).toBe('2');
    expect(cleanEkosystemHouseNumber('5 A')).toBe('5A');
    expect(cleanEkosystemHouseNumber('12 lok. 3')).toBe('12');
  });

  it('treats low/apartment slashes as building X only and high composite pairs (16/18, 62/63) as composite', () => {
    expect(parseUserHouseNumbers('1/2')).toEqual([{ num: 1, suffix: '' }]);
    expect(parseUserHouseNumbers('2/1')).toEqual([{ num: 2, suffix: '' }]);
    expect(parseUserHouseNumbers('3/1')).toEqual([{ num: 3, suffix: '' }]);
    expect(parseUserHouseNumbers('4/2')).toEqual([{ num: 4, suffix: '' }]);
    expect(parseUserHouseNumbers('12/5')).toEqual([{ num: 12, suffix: '' }]);
    expect(parseUserHouseNumbers('16/18')).toEqual([
      { num: 16, suffix: '' },
      { num: 18, suffix: '' },
    ]);
    expect(parseUserHouseNumbers('62/63')).toEqual([
      { num: 62, suffix: '' },
      { num: 63, suffix: '' },
    ]);
  });
});

describe('Live Wrocław outage fixtures (2026-12-07) pinpoint accuracy', () => {
  const liveOutages: PreParsedOutage[] = [
    makeOutage('tauron', 'Wrocław Krzyki: Sernicka 16-24 parzyste. ', { id: 't-sernicka' }),
    makeOutage('tauron', 'Wrocław Stare Miasto: Ruska 56-70 i 57-69, pl. Solny 6 i 7-7a. ', { id: 't-ruska' }),
    makeOutage('tauron', 'Wrocław Krzyki: Wspólna dz.15. ', { id: 't-wspolna-dz' }),
    makeOutage('tauron', 'Radomierzyce: Wspólna 66. ', { id: 't-radomierzyce' }),
    makeOutage('tauron', 'Wrocław ulica Powstańców Śląskich od 142 do 148', { id: 't-powst-em', kind: 'emergency' }),
    makeOutage('tauron', 'Wrocław ulica Karłowicza', { id: 't-karlowicza', kind: 'emergency' }),
    makeOutage('tauron', 'Wrocław Psie Pole: Twardogórska. ', { id: 't-twardogorska' }),
    makeOutage('tauron', 'Wrocław Fabryczna: Jordanowska 55-55c. ', { id: 't-jordanowska' }),
    makeOutage('tauron', 'Wrocław, ulice: Brodzka nr. 57, 61, 63', { id: 't-brodzka' }),
    makeOutage('tauron', 'Wrocław Krzyki: Traugutta 95-109 nieparzyste.', { id: 't-traugutta' }),
    makeOutage('tauron', 'Wrocław Śródmieście: Cybulskiego 20-26 parzyste.', { id: 't-cybulskiego' }),
    makeOutage('tauron', 'Wrocław Śródmieście: Biskupa Tomasza 15, Łowiecka 6-14 parzyste.', { id: 't-tomasza' }),
    makeOutage(
      'mpwik',
      'Z powodu prowadzenia prac przy usuwaniu awarii na sieci wodociągowej w dniu 07.12.2026 w godzinach 09:00 do 23:30 może nastąpić przerwa w dostawie wody do budynków przy ulicach: \r\n - Melchiora Wańkowicza  2-22\r\n - Mińska 58a,b,c,d,e,60,60a,41a,\r\n - Witolda Gombrowicza 1-13\r\nUstawiono zastępczy punkt poboru wody w postaci beczkowozu przy ul. Gombrowicza 3',
      { id: 'm-minska', kind: 'emergency' }
    ),
    makeOutage(
      'mpwik',
      'Z powodu prowadzenia prac przy usuwaniu awarii na sieci wodociągowej w dniu 07.12.2026 w godzinach 20:00 do 23:59 może nastąpić przerwa w dostawie wody do budynków przy ulicach: \r\n - Powstańców Śląskich  159-161\r\n - Racławicka 2-4',
      { id: 'm-powst', kind: 'emergency' }
    ),
    makeOutage(
      'mpwik',
      'Z powodu prowadzenia planowanych prac na sieci wodociągowej w dniu 08.12.2026 w godzinach 08:00 do 16:00 nastąpi przerwa w dostawie wody do budynków przy ulicach:  \r\n - Mieczysława Romanowskiego  54-58\r\n - Wincentego Pola  50-64,68, 75-77a\r\n',
      { id: 'm-pola-dec8', startUtc: '2026-12-08T07:00:00Z', endUtc: '2026-12-08T15:00:00Z' }
    ),
    makeOutage(
      'mpwik',
      'Z powodu prowadzenia planowanych prac na sieci wodociągowej w dniu 10.12.2026 w godzinach 08:00 do 16:00 nastąpi przerwa w dostawie wody do budynków przy ulicach:  \r\n - Wincentego Pola  44-48b, 51-65\r\n',
      { id: 'm-pola-dec10', startUtc: '2026-12-10T07:00:00Z', endUtc: '2026-12-10T15:00:00Z' }
    ),
    makeOutage(
      'mpwik',
      'Z powodu prowadzenia prac przy usuwaniu awarii na sieci wodociągowej w dniu 08.12.2026 w godzinach 08:00 do 16:00 może nastąpić przerwa w dostawie wody do budynków przy ulicach: \r\n - Grochowa  17-19-21, 25-31',
      { id: 'm-grochowa', kind: 'emergency' }
    ),
  ];

  const nowMs = Date.parse('2026-12-07T08:00:00Z');

  it('keeps quiet addresses completely spam-free (Maślicka 56, Legnicka 20)', () => {
    const maslicka = requireStreetByEko('985');
    const legnicka = requireStreetByEko('953');
    expect(
      matchOutagesForAddress(liveOutages, maslicka, '56', { kinds: ['planned', 'emergency'], includeStreetWide: true, nowMs })
    ).toHaveLength(0);
    expect(
      matchOutagesForAddress(liveOutages, legnicka, '20', { kinds: ['planned', 'emergency'], includeStreetWide: true, nowMs })
    ).toHaveLength(0);
  });

  it('enforces explicit parity on Sernicka 16-24 parzyste (hits 20, skips 19 and 28)', () => {
    const sernickaOut = liveOutages.find(o => o.externalId === 't-sernicka')!;
    const sernicka = getStreetBySymUl(sernickaOut.clauses[0].matchedSymUls[0])!;

    expect(matchPreParsedOutage(sernickaOut, sernicka, '20').confidence).toBe('exact');
    expect(matchPreParsedOutage(sernickaOut, sernicka, '19').confidence).toBe('none');
    expect(matchPreParsedOutage(sernickaOut, sernicka, '28').confidence).toBe('none');
  });

  it('parses live Tauron edge cases: Brodzka nr. 57, Traugutta 95-109, Cybulskiego 20-26, Biskupa Tomasza 15', () => {
    const brodzkaOut = liveOutages.find(o => o.externalId === 't-brodzka')!;
    expect(brodzkaOut.clauses).toHaveLength(1);
    const brodzka = getStreetBySymUl(brodzkaOut.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(brodzkaOut, brodzka, '57').confidence).toBe('exact');
    expect(matchPreParsedOutage(brodzkaOut, brodzka, '61').confidence).toBe('exact');
    expect(matchPreParsedOutage(brodzkaOut, brodzka, '59').confidence).toBe('none');

    const trauguttaOut = liveOutages.find(o => o.externalId === 't-traugutta')!;
    const traugutta = getStreetBySymUl(trauguttaOut.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(trauguttaOut, traugutta, '99').confidence).toBe('exact');
    expect(matchPreParsedOutage(trauguttaOut, traugutta, '100').confidence).toBe('none');

    const cybOut = liveOutages.find(o => o.externalId === 't-cybulskiego')!;
    expect(cybOut.clauses[0].matchedSymUls).toHaveLength(1);
    const cyb = getStreetBySymUl(cybOut.clauses[0].matchedSymUls[0])!;
    expect(cyb.cecha).toBe('ul.');
    expect(matchPreParsedOutage(cybOut, cyb, '22').confidence).toBe('exact');

    const tomOut = liveOutages.find(o => o.externalId === 't-tomasza')!;
    const tomClause = tomOut.clauses[0];
    expect(tomClause.matchedSymUls.length).toBeGreaterThan(0);
    const tom = getStreetBySymUl(tomClause.matchedSymUls[0])!;
    expect(matchPreParsedOutage(tomOut, tom, '15').confidence).toBe('exact');
  });

  it('separates Powstańców Śląskich 144 (power) vs 160 (water) and never hits pl. Powstańców Śląskich', () => {
    const powerOut = liveOutages.find(o => o.externalId === 't-powst-em')!;
    const waterOut = liveOutages.find(o => o.externalId === 'm-powst')!;
    const ulPowst = getStreetBySymUl(powerOut.clauses[0].matchedSymUls[0])!;
    expect(ulPowst.cecha).toBe('ul.');

    // Verify bare MPWiK "Powstańców Śląskich 159-161" resolves ONLY to ul., never pl.
    const waterClause = waterOut.clauses.find(c => c.streetNorm === 'powstancow slaskich')!;
    expect(waterClause.matchedSymUls).toEqual([ulPowst.symUl]);

    const hits144 = matchOutagesForAddress(liveOutages, ulPowst, '144', { kinds: ['planned', 'emergency'], nowMs });
    expect(hits144.map(h => h.outage.externalId)).toEqual(['t-powst-em']);

    const hits160 = matchOutagesForAddress(liveOutages, ulPowst, '160', { kinds: ['planned', 'emergency'], nowMs });
    expect(hits160.map(h => h.outage.externalId)).toEqual(['m-powst']);
  });

  it('expands letter shorthands on Mińska 58a,b,c,d,e,60,60a,41a', () => {
    const minskaOut = liveOutages.find(o => o.externalId === 'm-minska')!;
    const minskaClause = minskaOut.clauses.find(c => c.streetNorm === 'minska')!;
    const minska = getStreetBySymUl(minskaClause.matchedSymUls[0])!;

    expect(matchPreParsedOutage(minskaOut, minska, '58a').confidence).toBe('exact');
    expect(matchPreParsedOutage(minskaOut, minska, '58c').confidence).toBe('exact');
    expect(matchPreParsedOutage(minskaOut, minska, '58e').confidence).toBe('exact');
    expect(matchPreParsedOutage(minskaOut, minska, '60a').confidence).toBe('exact');
    expect(matchPreParsedOutage(minskaOut, minska, '41a').confidence).toBe('exact');
    expect(matchPreParsedOutage(minskaOut, minska, '58').confidence).toBe('none');
    expect(matchPreParsedOutage(minskaOut, minska, '59').confidence).toBe('none');
  });

  it('matches Wincentego Pola 54 (Dec 8 & Dec 10), 46 (Dec 10 only), 68a (probable from 68), 10 (none)', () => {
    const pola = requireStreetByEko('1544');
    const h54 = matchOutagesForAddress(liveOutages, pola, '54', { kinds: ['planned'], nowMs });
    expect(h54.map(h => h.outage.externalId)).toEqual(['m-pola-dec8', 'm-pola-dec10']);

    const h46 = matchOutagesForAddress(liveOutages, pola, '46', { kinds: ['planned'], includeProbable: false, nowMs });
    expect(h46.map(h => h.outage.externalId)).toEqual(['m-pola-dec10']);

    const dec8 = liveOutages.find(o => o.externalId === 'm-pola-dec8')!;
    expect(matchPreParsedOutage(dec8, pola, '68a').confidence).toBe('probable');

    const h10 = matchOutagesForAddress(liveOutages, pola, '10', { kinds: ['planned'], nowMs });
    expect(h10).toHaveLength(0);
  });

  it('handles discrete chained dashes (Grochowa 17-19-21 and 3-digit 101-103-105)', () => {
    const grochowaOut = liveOutages.find(o => o.externalId === 'm-grochowa')!;
    const grochowa = getStreetBySymUl(grochowaOut.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(grochowaOut, grochowa, '17').confidence).toBe('exact');
    expect(matchPreParsedOutage(grochowaOut, grochowa, '19').confidence).toBe('exact');
    expect(matchPreParsedOutage(grochowaOut, grochowa, '21').confidence).toBe('exact');
    expect(matchPreParsedOutage(grochowaOut, grochowa, '18').confidence).toBe('none');

    const legnicka = requireStreetByEko('953');
    const leg3d = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 101-103-105.');
    expect(matchPreParsedOutage(leg3d, legnicka, '101').confidence).toBe('exact');
    expect(matchPreParsedOutage(leg3d, legnicka, '103').confidence).toBe('exact');
    expect(matchPreParsedOutage(leg3d, legnicka, '105').confidence).toBe('exact');
    expect(matchPreParsedOutage(leg3d, legnicka, '102').confidence).toBe('none');
  });

  it('ignores plot-only clauses (Wspólna dz.15) and neighboring cities (Radomierzyce: Wspólna 66)', () => {
    const dzOut = liveOutages.find(o => o.externalId === 't-wspolna-dz')!;
    const radOut = liveOutages.find(o => o.externalId === 't-radomierzyce')!;
    expect(radOut.clauses).toHaveLength(0);

    const wspolna = getStreetBySymUl(dzOut.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(dzOut, wspolna, '15', { includeStreetWide: true }).matched).toBe(false);
    expect(matchPreParsedOutage(dzOut, wspolna, '66', { includeStreetWide: true }).matched).toBe(false);
  });

  it('includes whole-street notices by default and suppresses them when includeStreetWide is false', () => {
    const twOut = liveOutages.find(o => o.externalId === 't-twardogorska')!;
    const tw = getStreetBySymUl(twOut.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(twOut, tw, '10').matched).toBe(true);
    expect(matchPreParsedOutage(twOut, tw, '10').confidence).toBe('street_wide');
    expect(matchPreParsedOutage(twOut, tw, '10', { includeStreetWide: false }).matched).toBe(false);
  });
});

describe('Council adversarial edge cases (Opus 5.5 + Grok 4.6)', () => {
  it('strips times, dates, contextual postcodes & phones WITHOUT deleting real ranges like 80-120, 99-101, 50-123', () => {
    const cleaned = stripNonAddressNumbers(
      'Legnicka 50-123 i 80-120 oraz 99-101 w godz. 8-14 dnia 08.12.2026 kod 50-123 50-123 Wrocław tel. 71 34 09 600 pogotowie 994 od 8.00 do 15.00'
    );
    expect(cleaned).toContain('50-123');
    expect(cleaned).toContain('80-120');
    expect(cleaned).toContain('99-101');
    expect(cleaned).not.toContain('8-14');
    expect(cleaned).not.toContain('kod 50-123');
    expect(cleaned).not.toContain('994');
    expect(cleaned).not.toContain('15.00');
  });

  it('swallows multi-plot lists (dz. nr 15/3, 16, 17 AM-12) without matching houses 16 or 17', () => {
    const out = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 20 oraz dz. nr 15/3, 16, 17 AM-12 obręb Popowice.');
    const legnicka = requireStreetByEko('953');
    expect(matchPreParsedOutage(out, legnicka, '20').confidence).toBe('exact');
    expect(matchPreParsedOutage(out, legnicka, '16').confidence).toBe('none');
    expect(matchPreParsedOutage(out, legnicka, '17').confidence).toBe('none');
    expect(matchPreParsedOutage(out, legnicka, '15').confidence).toBe('none');
  });

  it('never matches cross-streets in landmarks including bare "od ul. X do ul. Y"', () => {
    const legnicka = requireStreetByEko('953');
    const maslicka = requireStreetByEko('985');

    const out1 = makeOutage('tauron', 'Wrocław Fabryczna: ul. Legnicka na odcinku od ul. Maślickiej do ul. Ruskiej.');
    expect(matchPreParsedOutage(out1, legnicka, '20').confidence).toBe('street_partial');
    expect(matchPreParsedOutage(out1, maslicka, '56').matched).toBe(false);

    const out2 = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka od ul. Maślickiej do ul. Ruskiej.');
    expect(matchPreParsedOutage(out2, legnicka, '20').confidence).toBe('street_partial');
    expect(matchPreParsedOutage(out2, maslicka, '56').matched).toBe(false);
  });

  it('separates pl. Kościuszki and ul. Kościuszki (both explicit and bare)', () => {
    const pl = requireStreetByEko('44471');
    const ul = requireStreetByEko('94');

    const outPl = makeOutage('tauron', 'Wrocław Stare Miasto: pl. Kościuszki 1-5.');
    expect(matchPreParsedOutage(outPl, pl, '3').confidence).toBe('exact');
    expect(matchPreParsedOutage(outPl, ul, '3').matched).toBe(false);

    const outBare = makeOutage('tauron', 'Wrocław Stare Miasto: Kościuszki 1-5.');
    expect(matchPreParsedOutage(outBare, ul, '3').confidence).toBe('exact');
    expect(matchPreParsedOutage(outBare, pl, '3').matched).toBe(false);
  });

  it('handles numbered streets after a comma (Morelowskiego 1-43, 3 Maja 10-20)', () => {
    const out = makeOutage('tauron', 'Wrocław Fabryczna: Morelowskiego 1-43, 3 Maja 10-20.');
    expect(out.clauses).toHaveLength(2);
    const maja3 = requireStreetByEko('103');
    expect(matchPreParsedOutage(out, maja3, '14').confidence).toBe('exact');
    expect(matchPreParsedOutage(out, maja3, '30').confidence).toBe('none');
  });

  it('handles "Legnicka 5 oraz 7", "Legnicka 58 a-e", "Legnicka 20 i 12bis", and "1-15, 2-20 parzyste"', () => {
    const legnicka = requireStreetByEko('953');

    const outOraz = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 5 oraz 7.');
    expect(matchPreParsedOutage(outOraz, legnicka, '5').confidence).toBe('exact');
    expect(matchPreParsedOutage(outOraz, legnicka, '7').confidence).toBe('exact');
    expect(matchPreParsedOutage(outOraz, legnicka, '6').confidence).toBe('none');

    const outSpaceRange = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 58 a-e.');
    expect(matchPreParsedOutage(outSpaceRange, legnicka, '58b').confidence).toBe('exact');
    expect(matchPreParsedOutage(outSpaceRange, legnicka, '59').confidence).toBe('none');

    // "12bis" fails to parse, but "20" parsed cleanly -> MUST NOT turn unrelated house 56 into probable!
    const outPartialUnparse = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 20 i 12bis.');
    expect(matchPreParsedOutage(outPartialUnparse, legnicka, '20').confidence).toBe('exact');
    expect(matchPreParsedOutage(outPartialUnparse, legnicka, '56').confidence).toBe('none');

    // Trailing "parzyste" applies only to 2-20 (even), NOT to 1-15 (odd)!
    const outMixedParity = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 1-15, 2-20 parzyste.');
    expect(matchPreParsedOutage(outMixedParity, legnicka, '7').confidence).toBe('exact');
    expect(matchPreParsedOutage(outMixedParity, legnicka, '18').confidence).toBe('exact');
    expect(matchPreParsedOutage(outMixedParity, legnicka, '19').confidence).toBe('none');

    // Spaced single-letter suffix ("Ruska 51 a") and house number 991 (never stripped without phone context)
    const outSpacedLetter = makeOutage('tauron', 'Wrocław Stare Miasto: Ruska 51 a.');
    const ruska = getStreetBySymUl(outSpacedLetter.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(outSpacedLetter, ruska, '51a').confidence).toBe('exact');
    expect(matchPreParsedOutage(outSpacedLetter, ruska, '10').confidence).toBe('none');

    const out991 = makeOutage('tauron', 'Wrocław Fabryczna: Legnicka 991.');
    expect(matchPreParsedOutage(out991, legnicka, '991').confidence).toBe('exact');
    expect(matchPreParsedOutage(out991, legnicka, '20').confidence).toBe('none');
  });

  it('preserves "ulice Żwirki i Wigury, Ruska" and messages with time colons ("Legnicka 5 w godz. 08:00-14:00")', () => {
    const outUlice = makeOutage('tauron', 'Wrocław ulice Żwirki i Wigury, Ruska', { kind: 'emergency' });
    expect(outUlice.clauses).toHaveLength(2);
    expect(outUlice.clauses[0].streetNorm).toBe('zwirki i wigury');

    const segs = extractWroclawSegments('Legnicka 5 w godz. 08:00-14:00');
    expect(segs).toEqual(['Legnicka 5 w godz. 08:00-14:00']);
    const legnicka = requireStreetByEko('953');
    const outTime = makeOutage('tauron', 'Legnicka 5 w godz. 08:00-14:00', { kind: 'emergency' });
    expect(matchPreParsedOutage(outTime, legnicka, '5').confidence).toBe('exact');
  });

  it('handles reversed ranges (od numeru 148 do numeru 142)', () => {
    const out = makeOutage('tauron', 'Powstańców Śląskich od numeru 148 do numeru 142', { kind: 'emergency' });
    const powst = getStreetBySymUl(out.clauses[0].matchedSymUls[0])!;
    expect(matchPreParsedOutage(out, powst, '144').confidence).toBe('exact');
    expect(matchPreParsedOutage(out, powst, '145').confidence).toBe('probable');
    expect(matchPreParsedOutage(out, powst, '150').confidence).toBe('none');
  });

  it('filters multi-locality Tauron strings keeping only Wrocław segments', () => {
    const segs = extractWroclawSegments('Wrocław Psie Pole: Kiełczowska 51b; Długołęka: Wrocławska 10');
    expect(segs).toEqual(['Kiełczowska 51b']);
  });
});

describe('Europe/Warsaw DST conversion & 18:00 alarm trigger', () => {
  it('converts winter CET (+01:00) and summer CEST (+02:00) accurately', () => {
    expect(parseWarsawLocalToUtcIso('2026-12-08 08:00:00')).toBe('2026-12-08T07:00:00Z');
    expect(parseWarsawLocalToUtcIso('2026-07-15 08:00:00')).toBe('2026-07-15T06:00:00Z');
  });

  it('handles ambiguous October fall-back hour and nonexistent March hour', () => {
    expect(parseWarsawLocalToUtcIso('2026-10-25 02:30:00')).toBe('2026-10-25T00:30:00Z');
    expect(parseWarsawLocalToUtcIso('2026-03-29 02:30:00')).toBe('2026-03-29T01:30:00Z');
  });

  it('computes 18:00 trigger: previous evening for morning events, same-day 18:00 for 19:00 events, and DST weekend', () => {
    expect(computePrevEvening18Trigger('2026-12-11T06:00:00Z')).toBe('-PT13H'); // 07:00 CET -> prev 18:00 CET
    expect(computePrevEvening18Trigger('2026-12-11T12:00:00Z')).toBe('-PT19H'); // 13:00 CET -> prev 18:00 CET
    expect(computePrevEvening18Trigger('2026-12-11T18:00:00Z')).toBe('-PT1H');  // 19:00 CET -> same-day 18:00 CET
    // DST spring-forward Sunday 2026-03-29 07:00 CEST (05:00Z) -> Saturday 18:00 CET (17:00Z) = 12h
    expect(computePrevEvening18Trigger('2026-03-29T05:00:00Z')).toBe('-PT12H');
  });
});
