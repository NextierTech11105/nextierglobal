// New York Surrogate's Court, list-driven.
//
// WebSurrogates (https://websurrogates.nycourts.gov) is a public court site with NO public API.
// This file never fetches it. It does the two clerical halves around the one manual step:
//
//   1. worklist():      names + county  ->  one row per search, with the columns to fill in
//   2. (manual)         a person, or an agent driving a browser, opens the site, searches by
//                       decedent name or file number in that county's court, reads the file, and
//                       types what the file says into the row. checked = Y only when it was read.
//   3. readResults():   the filled rows  ->  checked, validated estate facts
//
// A row nobody checked stays "not checked". Nothing is guessed, and an empty cell stays empty.
export const WEBSURROGATES_URL = "https://websurrogates.nycourts.gov";

export const WORKLIST_COLUMNS = [
  "ref", // your own id for the row (a lead id, a BBL): carried through untouched
  "search_last",
  "search_first",
  "county",
  "court",
  "file_number", // if you already have it, search by this instead of the name
  "site",
  // ── filled in from the court file ──
  "checked", // Y when the search was done and read. N until then.
  "estate_found", // Y / N
  "court_file",
  "file_date",
  "proceeding", // probate | administration | small estate | other
  "decedent_dod",
  "fiduciary_name",
  "fiduciary_role", // executor | administrator | voluntary administrator | preliminary executor | other
  "letters_issued", // Y / N
  "letters_type", // letters testamentary | letters of administration | limited letters | ...
  "letters_date",
  "who_can_sign", // the person or people the letters name
  "heirs", // Name | relationship | address ; Name | relationship | address
  "attorney_name",
  "attorney_firm",
  "attorney_phone",
  "next_step",
  "blocker",
  "notes",
  "checked_by",
  "checked_at",
];

const PROCEEDINGS = ["probate", "administration", "small estate", "other"];
const ROLES = ["executor", "administrator", "voluntary administrator", "preliminary executor", "other"];

export const courtFor = (county) => `${String(county).trim().replace(/\s+county$/i, "")} County Surrogate's Court`;

/** Split "Last, First" or "First Middle Last" into the two search boxes. */
export function splitName(name) {
  const n = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!n) return { last: "", first: "" };
  if (n.includes(",")) {
    const [last, rest] = n.split(",").map((s) => s.trim());
    return { last, first: (rest ?? "").split(" ")[0] ?? "" };
  }
  const parts = n.split(" ").filter((p) => !/^(jr|sr|ii|iii|iv)\.?$/i.test(p));
  return { last: parts.at(-1) ?? "", first: parts[0] ?? "" };
}

/**
 * Input rows: { name, county, file_number?, ref? }  (name may also be given as last + first).
 * @returns {{ rows: object[], skipped: { row: number, why: string }[] }}
 */
export function worklist(inputRows) {
  const rows = [];
  const skipped = [];
  inputRows.forEach((r, i) => {
    const county = (r.county ?? "").trim();
    const { last, first } = r.search_last || r.last ? { last: r.search_last ?? r.last, first: r.search_first ?? r.first ?? "" } : splitName(r.name ?? r.decedent ?? r.owner);
    const fileNumber = (r.file_number ?? r.court_file ?? "").trim();
    if (!county) return skipped.push({ row: i + 2, why: "no county: the search is per county court" });
    if (!last && !fileNumber) return skipped.push({ row: i + 2, why: "no name and no file number" });
    const row = Object.fromEntries(WORKLIST_COLUMNS.map((c) => [c, ""]));
    Object.assign(row, { ref: r.ref ?? r.id ?? String(i + 1), search_last: last, search_first: first, county: county.replace(/\s+county$/i, ""), court: courtFor(county), file_number: fileNumber, site: WEBSURROGATES_URL, checked: "N" });
    rows.push(row);
  });
  return { rows, skipped };
}

const yn = (v) => (/^(y|yes|true)$/i.test(String(v ?? "").trim()) ? true : /^(n|no|false)$/i.test(String(v ?? "").trim()) ? false : null);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

export function parseHeirs(cell) {
  return String(cell ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [name, relationship, address] = s.split("|").map((p) => p.trim());
      return { name: name || null, relationship: relationship || null, address: address || null };
    });
}

/**
 * Filled worklist rows -> estate facts. Every problem is reported; a row with a problem is still
 * returned so nothing disappears.
 */
export function readResults(rows) {
  return rows.map((r, i) => {
    const base = { ref: r.ref || String(i + 1), searched: { last: r.search_last ?? "", first: r.search_first ?? "", county: r.county ?? "", court: r.court || (r.county ? courtFor(r.county) : ""), file_number: r.file_number ?? "" } };
    if (yn(r.checked) !== true) return { ...base, status: "not checked", problems: [] };

    const problems = [];
    const found = yn(r.estate_found);
    if (found === null) problems.push("estate_found must be Y or N");
    if (found === false) {
      return { ...base, status: "checked: no estate file found", estate_found: false, checked_by: r.checked_by || null, checked_at: r.checked_at || null, notes: r.notes || null, problems };
    }

    const proceeding = (r.proceeding ?? "").trim().toLowerCase();
    const proceedingKind = PROCEEDINGS.find((p) => proceeding.startsWith(p)) ?? (proceeding ? "other" : null);
    if (!proceeding) problems.push("proceeding is empty (probate or administration)");
    const role = (r.fiduciary_role ?? "").trim().toLowerCase();
    if (role && !ROLES.includes(role)) problems.push(`fiduciary_role "${r.fiduciary_role}" is not one of: ${ROLES.join(", ")}`);
    for (const col of ["file_date", "decedent_dod", "letters_date"]) {
      if (r[col] && !isDate(r[col])) problems.push(`${col} must be YYYY-MM-DD (got "${r[col]}")`);
    }
    const letters = yn(r.letters_issued);
    if (letters === null) problems.push("letters_issued must be Y or N");
    if (letters === true && !r.who_can_sign && !r.fiduciary_name) problems.push("letters are issued but nobody is named as able to sign");
    if (!r.court_file) problems.push("court_file is empty");

    return {
      ...base,
      status: problems.length ? "checked: needs a second look" : "checked",
      estate_found: true,
      court_file: r.court_file || null,
      file_date: r.file_date || null,
      proceeding: proceedingKind,
      proceeding_as_written: r.proceeding || null,
      decedent_dod: r.decedent_dod || null,
      fiduciary: r.fiduciary_name ? { name: r.fiduciary_name, role: role || null } : null,
      letters: { issued: letters, type: r.letters_type || null, date: r.letters_date || null, who_can_sign: r.who_can_sign || (letters ? r.fiduciary_name || null : null) },
      heirs: parseHeirs(r.heirs),
      attorney: r.attorney_name || r.attorney_firm ? { name: r.attorney_name || null, firm: r.attorney_firm || null, phone: r.attorney_phone || null } : null,
      next_step: r.next_step || null,
      blocker: r.blocker || null,
      notes: r.notes || null,
      checked_by: r.checked_by || null,
      checked_at: r.checked_at || null,
      problems,
    };
  });
}
