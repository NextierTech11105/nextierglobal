// New York City public record for one property, from NYC Open Data (Socrata). No key, no cost.
//
//   address -> tax lot (BBL) through PLUTO -> every recorded document on the lot through ACRIS
//
// Coverage: the five boroughs only. ACRIS and PLUTO hold nothing for Nassau, Suffolk, Westchester
// or any other county. A property outside the city comes back "not in NYC records", never a guess.
import { nowIso } from "../lib/util.mjs";

export const NYC_OPEN_DATA = "https://data.cityofnewyork.us/resource";
export const DATASETS = {
  pluto: "64uk-42ks",
  acrisMaster: "bnx9-e6tj",
  acrisLegals: "8h5j-fqxa",
  acrisParties: "636b-3b5g",
  acrisDocCodes: "7isb-wh4c",
};

const BOROUGHS = [
  { code: "1", pluto: "MN", names: ["manhattan", "new york", "mn", "ny"] },
  { code: "2", pluto: "BX", names: ["bronx", "the bronx", "bx"] },
  { code: "3", pluto: "BK", names: ["brooklyn", "kings", "bk"] },
  { code: "4", pluto: "QN", names: ["queens", "qn"] },
  { code: "5", pluto: "SI", names: ["staten island", "richmond", "si"] },
];

export function boroughOf(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return null;
  return BOROUGHS.find((b) => b.code === v || b.pluto.toLowerCase() === v || b.names.includes(v)) ?? null;
}

const STREET_WORDS = {
  ST: "STREET", STR: "STREET", AVE: "AVENUE", AV: "AVENUE", BLVD: "BOULEVARD", RD: "ROAD", PL: "PLACE", DR: "DRIVE",
  CT: "COURT", LN: "LANE", PKWY: "PARKWAY", TER: "TERRACE", TERR: "TERRACE", HWY: "HIGHWAY", SQ: "SQUARE", TPKE: "TURNPIKE",
  EXPY: "EXPRESSWAY", CIR: "CIRCLE", PLZ: "PLAZA", E: "EAST", W: "WEST", N: "NORTH", S: "SOUTH",
};

/**
 * The way PLUTO writes an address: upper case, full street words, no ordinal endings.
 * "28-27 30th St." -> "28-27 30 STREET"
 */
export function normalizeAddress(address) {
  const first = String(address ?? "").split(",")[0];
  const words = first
    .toUpperCase()
    .replace(/[.#]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  return words
    .map((w, i) => {
      if (i === 0) return w; // the house number, hyphen and all
      const ord = w.match(/^(\d+)(ST|ND|RD|TH)$/);
      if (ord) return ord[1];
      return STREET_WORDS[w] ?? w;
    })
    .join(" ");
}

const soqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function soql(dataset, params, { fetchImpl = globalThis.fetch, base = NYC_OPEN_DATA } = {}) {
  const url = new URL(`${base}/${dataset}.json`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(45000) });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`NYC Open Data answered HTTP ${res.status} for ${dataset}`);
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`NYC Open Data answered HTTP ${res.status} for ${dataset}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (!/HTTP 4\d\d/.test(String(err?.message))) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      else break;
    }
  }
  throw lastErr;
}

const PLUTO_FIELDS = "bbl,borough,block,lot,address,zipcode,ownername,bldgclass,landuse,yearbuilt,unitsres,unitstotal,lotarea,bldgarea,zonedist1,assesstot";

/**
 * Resolve an address to tax lots. Returns every lot that matches: the caller decides, never this.
 * @returns {Promise<{ normalized: string, matches: object[] }>}
 */
export async function findLots({ address, borough, zip }, opts) {
  const normalized = normalizeAddress(address);
  const where = [`address=${soqlText(normalized)}`];
  const b = boroughOf(borough);
  if (borough && !b) throw new Error(`unknown borough: ${borough}`);
  if (b) where.push(`borough=${soqlText(b.pluto)}`);
  if (zip) where.push(`zipcode=${soqlText(String(zip).slice(0, 5))}`);
  const rows = await soql(DATASETS.pluto, { $select: PLUTO_FIELDS, $where: where.join(" AND "), $limit: "25" }, opts);
  return { normalized, matches: rows.map(cleanLot) };
}

function cleanLot(r) {
  const bbl = String(r.bbl ?? "").split(".")[0];
  const b = BOROUGHS.find((x) => x.pluto === r.borough);
  return {
    bbl,
    borough: r.borough ?? null,
    boroughCode: b?.code ?? bbl.slice(0, 1),
    block: String(r.block ?? ""),
    lot: String(r.lot ?? ""),
    address: r.address ?? null,
    zipcode: r.zipcode ?? null,
    ownername: r.ownername ?? null,
    bldgclass: r.bldgclass ?? null,
    landuse: r.landuse ?? null,
    yearbuilt: r.yearbuilt ?? null,
    unitsres: r.unitsres ?? null,
    unitstotal: r.unitstotal ?? null,
    lotarea: r.lotarea ?? null,
    bldgarea: r.bldgarea ?? null,
    zonedist1: r.zonedist1 ?? null,
    assesstot: r.assesstot ?? null,
  };
}

let docCodeCache = null;
/** The city's own table of document types: what each code means and who party 1 and party 2 are. */
export async function docCodes(opts) {
  if (docCodeCache && !opts?.fetchImpl) return docCodeCache;
  const rows = await soql(DATASETS.acrisDocCodes, { $limit: "500" }, opts);
  const map = new Map(rows.map((r) => [r.doc__type, { label: r.doc__type_description ?? r.doc__type, docClass: r.class_code_description ?? null, party1: r.party1_type ?? "PARTY 1", party2: r.party2_type ?? "PARTY 2", party3: r.party3_type ?? "PARTY 3" }]));
  if (!opts?.fetchImpl) docCodeCache = map;
  return map;
}

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/** Every ACRIS document recorded against one lot, with its parties, newest first. */
export async function acrisForLot({ boroughCode, block, lot }, opts) {
  const legals = await soql(
    DATASETS.acrisLegals,
    { borough: String(boroughCode), block: String(Number(block)), lot: String(Number(lot)), $select: "document_id", $limit: "5000" },
    opts,
  );
  const ids = [...new Set(legals.map((l) => l.document_id).filter(Boolean))];
  if (!ids.length) return [];
  const codes = await docCodes(opts);
  const masters = [];
  const parties = [];
  for (const part of chunk(ids, 40)) {
    const inList = part.map(soqlText).join(",");
    masters.push(...(await soql(DATASETS.acrisMaster, { $where: `document_id in (${inList})`, $limit: "5000" }, opts)));
    parties.push(...(await soql(DATASETS.acrisParties, { $where: `document_id in (${inList})`, $limit: "20000" }, opts)));
  }
  const byDoc = new Map();
  for (const p of parties) {
    if (!byDoc.has(p.document_id)) byDoc.set(p.document_id, []);
    byDoc.get(p.document_id).push(p);
  }
  return masters
    .map((m) => {
      const code = codes.get(m.doc_type) ?? { label: m.doc_type, docClass: null, party1: "PARTY 1", party2: "PARTY 2", party3: "PARTY 3" };
      return {
        document_id: m.document_id,
        crfn: m.crfn ?? null,
        doc_type: m.doc_type,
        label: code.label,
        doc_class: code.docClass,
        document_date: (m.document_date ?? "").slice(0, 10) || null,
        recorded: (m.recorded_datetime ?? "").slice(0, 10) || null,
        amount: m.document_amt === undefined ? null : Number(m.document_amt),
        parties: (byDoc.get(m.document_id) ?? []).map((p) => ({
          party_type: p.party_type,
          role: p.party_type === "1" ? code.party1 : p.party_type === "2" ? code.party2 : code.party3,
          name: p.name ?? null,
          address: [p.address_1, p.address_2, p.city, p.state, p.zip].filter(Boolean).join(", ") || null,
        })),
      };
    })
    .sort((a, b) => String(b.recorded ?? b.document_date ?? "").localeCompare(String(a.recorded ?? a.document_date ?? "")));
}

const isClass = (d, re) => re.test(String(d.doc_class ?? ""));
export const isDeed = (d) => isClass(d, /DEEDS AND OTHER CONVEYANCES/i);
export const isMortgageClass = (d) => isClass(d, /MORTGAGES/i);

/** What the recorded documents say, kept apart from what any other source says. */
export function summarizeAcris(documents) {
  const deeds = documents.filter(isDeed);
  const mortgageClass = documents.filter(isMortgageClass);
  const mortgages = mortgageClass.filter((d) => /^MTGE$|^M&CON$/.test(d.doc_type));
  const satisfactions = mortgageClass.filter((d) => /^SAT$|^PSAT$/.test(d.doc_type));
  const lastDeed = deeds[0] ?? null;
  return {
    documents: documents.length,
    deeds: deeds.length,
    mortgages: mortgages.length,
    satisfactions: satisfactions.length,
    // A count, not a title search: assignments, consolidations and paid-off loans with no
    // satisfaction on record all move this number.
    mortgages_without_a_satisfaction_estimate: Math.max(0, mortgages.length - satisfactions.length),
    last_deed: lastDeed
      ? { document_id: lastDeed.document_id, doc_type: lastDeed.doc_type, label: lastDeed.label, recorded: lastDeed.recorded, document_date: lastDeed.document_date, amount: lastDeed.amount, from: lastDeed.parties.filter((p) => p.party_type === "1").map((p) => p.name), to: lastDeed.parties.filter((p) => p.party_type === "2").map((p) => p.name) }
      : null,
  };
}

/** One property's public record. `status` says what happened in plain words. */
export async function propertyRecord({ address, borough, zip }, opts) {
  const fetchedAt = nowIso();
  const { normalized, matches } = await findLots({ address, borough, zip }, opts);
  const source = { name: "NYC Open Data", datasets: DATASETS, fetched_at: fetchedAt };
  if (matches.length === 0) {
    return { status: "not in NYC records", detail: `PLUTO has no lot at "${normalized}". The address is outside the five boroughs, or written another way.`, normalized, candidates: [], source };
  }
  if (matches.length > 1) {
    return { status: "more than one lot", detail: "Say the borough or the ZIP. A lot is never picked by guess.", normalized, candidates: matches.map((m) => ({ bbl: m.bbl, borough: m.borough, zipcode: m.zipcode, address: m.address })), source };
  }
  const lot = matches[0];
  const documents = await acrisForLot(lot, opts);
  return { status: "found", normalized, property: lot, acris: { summary: summarizeAcris(documents), documents }, source };
}
