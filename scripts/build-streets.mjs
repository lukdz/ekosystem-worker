#!/usr/bin/env node
/**
 * Builds the merged Wrocław street dataset from:
 * 1. Official Wrocław EMUiA ArcGIS registry (TERYT ID_ULICY, CECHA_ULICY, NAZWA_ULICY)
 * 2. Ekosystem Wrocław schedule form street options (id_ulicy, label)
 *
 * Outputs:
 * - src/outages/streets-wroclaw.ts (Pre-normalized Worker & matcher lookup table for <1ms cold start)
 * - public/streets.json (Client-side autocomplete static asset)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EMUIA_BASE = 'https://gis.um.wroc.pl/portal_srv/rest/services/emuia_wroclaw/MapServer';
const EKOSYSTEM_URL = 'https://ekosystem.wroc.pl/gospodarowanie-odpadami/harmonogram-wywozu-odpadow/';

function foldDiacritics(value) {
  return value
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function normalizeCecha(raw) {
  const s = foldDiacritics(String(raw || '').trim()).replace(/\.$/, '');
  if (!s) return '';
  if (s === 'ul' || s === 'ulica') return 'ul.';
  if (s === 'al' || s === 'aleja' || s === 'aleje') return 'al.';
  if (s === 'pl' || s === 'plac') return 'pl.';
  if (s === 'os' || s === 'osiedle') return 'os.';
  if (s === 'wyb' || s === 'wybrzeze') return 'wyb.';
  if (s === 'rondo') return 'rondo';
  if (s === 'skwer') return 'skwer';
  if (s === 'bulwar' || s === 'bulw') return 'bulw.';
  if (s === 'pasaz') return 'pasaż';
  if (s === 'park') return 'park';
  if (s === 'wyspa') return 'wyspa';
  if (s === 'droga') return 'droga';
  if (s === 'inna' || s === 'inne') return '';
  return raw.trim();
}

function stripLeadingCecha(name, cecha) {
  let clean = name.trim();
  const prefixes = [
    /^ulica\s+/i,
    /^ul\.\s*/i,
    /^aleja\s+/i,
    /^aleje\s+/i,
    /^al\.\s*/i,
    /^plac\s+/i,
    /^pl\.\s*/i,
    /^osiedle\s+/i,
    /^os\.\s*/i,
    /^wybrzeże\s+/i,
    /^wybrzeze\s+/i,
    /^wyb\.\s*/i,
    /^rondo\s+/i,
    /^skwer\s+/i,
    /^bulwar\s+/i,
    /^bulw\.\s*/i,
    /^pasaż\s+/i,
    /^pasaz\s+/i,
  ];
  if (cecha && cecha !== 'park' && cecha !== 'wyspa' && cecha !== 'droga') {
    for (const re of prefixes) {
      if (re.test(clean)) {
        clean = clean.replace(re, '').trim();
        break;
      }
    }
  }
  return clean;
}

// Applied AFTER diacritic folding so \b works cleanly on ASCII characters
const TITLE_ABBREVS_FOLDED = [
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
  // Trailing Roman numerals on royal/papal/bishop names (e.g. "Biskupa Tomasza I" -> "biskupa tomasza pierwszego")
  [/(\s)i$/g, '$1pierwszego'],
  [/(\s)ii$/g, '$1drugiego'],
  [/(\s)iii$/g, '$1trzeciego'],
  [/(\s)iv$/g, '$1czwartego'],
];

function normName(value) {
  let s = foldDiacritics(String(value || '').trim())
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

function extractCoreWord(fullNorm) {
  const tokens = fullNorm.split(' ').filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens[tokens.length - 1];
}

function tokenBagKey(norm) {
  return norm.split(' ').filter(Boolean).sort().join(' ');
}

async function fetchEmuiaLayer(layerId) {
  const all = [];
  let offset = 0;
  const pageSize = 1000;
  while (true) {
    const params = new URLSearchParams({
      where: '1=1',
      outFields: 'ID_ULICY,CECHA_ULICY,NAZWA_ULICY',
      returnGeometry: 'false',
      resultOffset: String(offset),
      resultRecordCount: String(pageSize),
      f: 'json',
    });
    const res = await fetch(`${EMUIA_BASE}/${layerId}/query?${params}`, {
      headers: { 'User-Agent': 'WroclawCalendarBuilder/1.0' },
    });
    if (!res.ok) throw new Error(`EMUiA layer ${layerId} HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`EMUiA error: ${JSON.stringify(data.error)}`);
    const feats = data.features || [];
    for (const f of feats) {
      if (f.attributes) all.push(f.attributes);
    }
    if (!data.exceededTransferLimit || feats.length === 0) break;
    offset += feats.length;
  }
  return all;
}

async function fetchEkosystemStreets() {
  const res = await fetch(EKOSYSTEM_URL, {
    headers: { 'User-Agent': 'WroclawCalendarBuilder/1.0' },
  });
  if (!res.ok) throw new Error(`Ekosystem HTTP ${res.status}`);
  const html = await res.text();
  const selectMatch = html.match(/<select[^>]*id=["']firstStep["'][^>]*>([\s\S]*?)<\/select>/i);
  if (!selectMatch) throw new Error('Could not find #firstStep select in Ekosystem HTML');
  const opts = [];
  for (const m of selectMatch[1].matchAll(/<option[^>]*value=["'](\d+)["'][^>]*>([\s\S]*?)<\/option>/gi)) {
    const id = m[1].trim();
    const rawLabel = m[2].replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"').trim();
    if (!id || !rawLabel) continue;
    let cecha = '';
    let base = rawLabel;
    const commaIdx = rawLabel.lastIndexOf(',');
    if (commaIdx !== -1) {
      const maybeCecha = rawLabel.slice(commaIdx + 1).trim();
      const normalized = normalizeCecha(maybeCecha);
      if (normalized || foldDiacritics(maybeCecha) === 'inna') {
        cecha = normalized;
        base = rawLabel.slice(0, commaIdx).trim();
      }
    }
    opts.push({ ekosystemId: id, rawLabel, cecha, base, normBase: normName(base) });
  }
  return opts;
}

async function main() {
  console.log('Fetching EMUiA layers (place + ulice) and Ekosystem street list...');
  const [placeRows, uliceRows, ekoRows] = await Promise.all([
    fetchEmuiaLayer(1),
    fetchEmuiaLayer(2),
    fetchEkosystemStreets(),
  ]);

  console.log(`EMUiA place: ${placeRows.length}, ulice: ${uliceRows.length}, Ekosystem: ${ekoRows.length}`);

  const bySymUl = new Map();
  for (const row of [...uliceRows, ...placeRows]) {
    const symUl = String(row.ID_ULICY || '').trim();
    const rawName = String(row.NAZWA_ULICY || '').trim();
    if (!symUl || !rawName) continue;
    const cecha = normalizeCecha(row.CECHA_ULICY);
    const name = stripLeadingCecha(rawName, cecha);
    const fullNorm = normName(name);
    if (!bySymUl.has(symUl)) {
      bySymUl.set(symUl, {
        symUl,
        ekosystemId: '',
        cecha,
        name,
        fullNorm,
        coreNorm: extractCoreWord(fullNorm),
      });
    }
  }

  const streets = [...bySymUl.values()];

  const exactFullWithCecha = new Map();
  const exactFullAny = new Map();
  const tokenBagWithCecha = new Map();
  const tokenBagAny = new Map();
  const coreWithCecha = new Map();
  const coreAny = new Map();

  function addToMultiMap(map, key, val) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(val);
  }

  for (const st of streets) {
    addToMultiMap(exactFullWithCecha, `${st.cecha}|${st.fullNorm}`, st);
    addToMultiMap(exactFullAny, st.fullNorm, st);
    const bag = tokenBagKey(st.fullNorm);
    addToMultiMap(tokenBagWithCecha, `${st.cecha}|${bag}`, st);
    addToMultiMap(tokenBagAny, bag, st);
    addToMultiMap(coreWithCecha, `${st.cecha}|${st.coreNorm}`, st);
    addToMultiMap(coreAny, st.coreNorm, st);
    const toks = st.fullNorm.split(' ');
    if (toks.length >= 2) {
      const last2 = toks.slice(-2).join(' ');
      addToMultiMap(coreWithCecha, `${st.cecha}|${last2}`, st);
      addToMultiMap(coreAny, last2, st);
    }
  }

  let matchedCount = 0;
  const fallbackEko = [];

  for (const eko of ekoRows) {
    const c1 = exactFullWithCecha.get(`${eko.cecha}|${eko.normBase}`);
    let hit = c1 && c1.length === 1 ? c1[0] : null;

    if (!hit) {
      const c2 = exactFullAny.get(eko.normBase);
      if (c2 && c2.length === 1) hit = c2[0];
      else if (c2 && c2.length > 1) {
        hit = c2.find(s => s.cecha === eko.cecha) || null;
      }
    }

    if (!hit) {
      const bag = tokenBagKey(eko.normBase);
      const b1 = tokenBagWithCecha.get(`${eko.cecha}|${bag}`);
      if (b1 && b1.length === 1) hit = b1[0];
      else {
        const b2 = tokenBagAny.get(bag);
        if (b2 && b2.length === 1) hit = b2[0];
      }
    }

    if (!hit) {
      const c3 = coreWithCecha.get(`${eko.cecha}|${eko.normBase}`);
      if (c3 && c3.length === 1) hit = c3[0];
    }

    if (!hit) {
      const c4 = coreAny.get(eko.normBase);
      if (c4 && c4.length === 1) hit = c4[0];
    }

    if (!hit) {
      const candidates = streets.filter(
        s =>
          (!eko.cecha || !s.cecha || s.cecha === eko.cecha) &&
          (s.fullNorm.endsWith(` ${eko.normBase}`) || eko.normBase.endsWith(` ${s.fullNorm}`))
      );
      if (candidates.length === 1) hit = candidates[0];
    }

    if (hit && !hit.ekosystemId) {
      hit.ekosystemId = eko.ekosystemId;
      matchedCount++;
    } else {
      // Either unmatched OR a second Ekosystem ID mapped to an already-claimed EMUiA street:
      // NEVER drop an Ekosystem ID — emit a synthetic e<id> record so every Ekosystem ID stays valid!
      fallbackEko.push(eko);
    }
  }

  for (const eko of fallbackEko) {
    const name = stripLeadingCecha(eko.base, eko.cecha);
    const fullNorm = normName(name);
    streets.push({
      symUl: `e${eko.ekosystemId}`,
      ekosystemId: eko.ekosystemId,
      cecha: eko.cecha,
      name,
      fullNorm,
      coreNorm: extractCoreWord(fullNorm),
    });
  }

  // Integrity assertion: EVERY Ekosystem ID must exist in output
  const outputEkoIds = new Set(streets.map(s => s.ekosystemId).filter(Boolean));
  const missingEko = ekoRows.filter(e => !outputEkoIds.has(e.ekosystemId));
  if (missingEko.length > 0) {
    throw new Error(`Missing ${missingEko.length} Ekosystem IDs in output!`);
  }

  streets.sort((a, b) => a.name.localeCompare(b.name, 'pl') || a.cecha.localeCompare(b.cecha, 'pl'));

  // Compute AMBIGUOUS_CECHA_CORE_KEYS per (cecha, coreNorm):
  // Only ambiguous if >=2 streets with the SAME cecha have DIFFERENT fullNorm sharing that coreNorm.
  const cechaCoreToFulls = new Map();
  for (const st of streets) {
    if (!st.coreNorm) continue;
    const key = `${st.cecha}|${st.coreNorm}`;
    if (!cechaCoreToFulls.has(key)) cechaCoreToFulls.set(key, new Set());
    cechaCoreToFulls.get(key).add(st.fullNorm);
  }
  const ambiguousCechaCores = [...cechaCoreToFulls.entries()]
    .filter(([, fulls]) => fulls.size > 1)
    .map(([key]) => key)
    .sort();

  console.log(
    `Merged total: ${streets.length} streets | Ekosystem joined: ${matchedCount}/${ekoRows.length} (${((matchedCount / ekoRows.length) * 100).toFixed(1)}%) | Synthetic fallback: ${fallbackEko.length} | Ambiguous (cecha|core): ${ambiguousCechaCores.length}`
  );

  // Worker tuple includes precomputed fullNorm & coreNorm -> ZERO regex/NFD work at Worker cold start!
  const workerTuples = streets.map(s => [s.symUl, s.ekosystemId, s.cecha, s.name, s.fullNorm, s.coreNorm]);
  // Browser static asset stays compact: [symUl, ekosystemId, cecha, name]
  const clientTuples = streets.map(s => [s.symUl, s.ekosystemId, s.cecha, s.name]);

  const tsContent = `// AUTO-GENERATED by scripts/build-streets.mjs — DO NOT EDIT MANUALLY
// Sources: Wrocław EMUiA (gis.um.wroc.pl) + Ekosystem Wrocław (ekosystem.wroc.pl)
// Generated: ${new Date().toISOString().slice(0, 10)}

export type RawStreetTuple = readonly [
  symUl: string,
  ekosystemId: string,
  cecha: string,
  name: string,
  fullNorm: string,
  coreNorm: string,
];

export const RAW_STREETS_WROCLAW: readonly RawStreetTuple[] = ${JSON.stringify(workerTuples)};

export const AMBIGUOUS_CECHA_CORES: ReadonlySet<string> = new Set(${JSON.stringify(ambiguousCechaCores)});
`;

  await fs.mkdir(path.join(ROOT, 'src', 'outages'), { recursive: true });
  await fs.writeFile(path.join(ROOT, 'src', 'outages', 'streets-wroclaw.ts'), tsContent, 'utf-8');
  await fs.writeFile(path.join(ROOT, 'public', 'streets.json'), JSON.stringify(clientTuples), 'utf-8');
  console.log('Wrote src/outages/streets-wroclaw.ts and public/streets.json');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
