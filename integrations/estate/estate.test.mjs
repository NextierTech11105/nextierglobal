// Everything here runs on made-up people, a made-up lot and a stand-in for NYC Open Data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeAddress, propertyRecord, summarizeAcris, boroughOf } from "./nyc.mjs";
import { WORKLIST_COLUMNS, courtFor, readResults, splitName, worklist } from "./surrogate.mjs";
import { FACEBOOK_MATCH, FACEBOOK_NO_MATCH, markRelatives, phonesFromTrace, rankPhones } from "./contacts.mjs";
import { draftProblems, draftSms } from "./draft-sms.mjs";
import { buildRecord, validateRecord } from "./record.mjs";
import { parseCsv, toCsv } from "../lib/util.mjs";

const OPENER = "Hi {first_name}, this is {sender_name} with {company}. Is it okay if I text you about {street}? Reply STOP to opt out.";

// A stand-in for the four data sets, answering the way Socrata does.
function fakeCity({ lots, legals = [], masters = [], parties = [] }) {
  const seen = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    seen.push(u);
    const id = u.pathname.split("/").pop().replace(".json", "");
    const where = u.searchParams.get("$where") ?? "";
    let rows = [];
    if (id === "64uk-42ks") rows = lots.filter((l) => where.includes(`address='${l.address}'`) && (!/borough='(\w+)'/.test(where) || where.includes(`borough='${l.borough}'`)));
    if (id === "8h5j-fqxa") rows = legals.filter((l) => l.borough === u.searchParams.get("borough") && l.block === u.searchParams.get("block") && l.lot === u.searchParams.get("lot"));
    if (id === "bnx9-e6tj") rows = masters.filter((m) => where.includes(`'${m.document_id}'`));
    if (id === "636b-3b5g") rows = parties.filter((p) => where.includes(`'${p.document_id}'`));
    if (id === "7isb-wh4c")
      rows = [
        { doc__type: "DEED", doc__type_description: "DEED", class_code_description: "DEEDS AND OTHER CONVEYANCES", party1_type: "GRANTOR/SELLER", party2_type: "GRANTEE/BUYER" },
        { doc__type: "MTGE", doc__type_description: "MORTGAGE", class_code_description: "MORTGAGES & INSTRUMENTS", party1_type: "MORTGAGOR/BORROWER", party2_type: "MORTGAGEE/LENDER" },
        { doc__type: "SAT", doc__type_description: "SATISFACTION OF MORTGAGE", class_code_description: "MORTGAGES & INSTRUMENTS", party1_type: "MORTGAGOR/BORROWER", party2_type: "MORTGAGEE/LENDER" },
      ];
    return { ok: true, status: 200, json: async () => rows };
  };
  return { fetchImpl, seen };
}

const LOT = { bbl: "4000010001.00000000", borough: "QN", block: "1", lot: "1", address: "10-01 1 STREET", zipcode: "11101", ownername: "EXAMPLE, PAT", bldgclass: "A1", yearbuilt: "1950", unitsres: "1" };
const CITY = {
  lots: [LOT],
  legals: [
    { document_id: "D1", borough: "4", block: "1", lot: "1" },
    { document_id: "M1", borough: "4", block: "1", lot: "1" },
  ],
  masters: [
    { document_id: "D1", doc_type: "DEED", document_date: "1988-05-01T00:00:00.000", recorded_datetime: "1988-05-20T00:00:00.000", document_amt: "120000" },
    { document_id: "M1", doc_type: "MTGE", document_date: "1999-03-01T00:00:00.000", recorded_datetime: "1999-03-15T00:00:00.000", document_amt: "80000" },
  ],
  parties: [
    { document_id: "D1", party_type: "1", name: "SELLER, SAM" },
    { document_id: "D1", party_type: "2", name: "EXAMPLE, PAT" },
    { document_id: "M1", party_type: "1", name: "EXAMPLE, PAT" },
    { document_id: "M1", party_type: "2", name: "MADE UP BANK NA" },
  ],
};

test("addresses are written the way PLUTO writes them", () => {
  assert.equal(normalizeAddress("28-27 30th St., Astoria, NY 11102"), "28-27 30 STREET");
  assert.equal(normalizeAddress("120 W 42nd st"), "120 WEST 42 STREET");
  assert.equal(normalizeAddress("5 Ocean Pkwy"), "5 OCEAN PARKWAY");
  assert.equal(boroughOf("Kings").code, "3");
  assert.equal(boroughOf("nassau"), null);
});

test("address -> lot -> every recorded document, with parties labeled by the city's own code table", async () => {
  const { fetchImpl } = fakeCity(CITY);
  const r = await propertyRecord({ address: "10-01 1st St", borough: "Queens" }, { fetchImpl });
  assert.equal(r.status, "found");
  assert.equal(r.property.bbl, "4000010001");
  assert.equal(r.acris.documents.length, 2);
  assert.equal(r.acris.documents[0].doc_type, "MTGE", "newest first");
  assert.deepEqual(r.acris.summary.last_deed.to, ["EXAMPLE, PAT"]);
  assert.equal(r.acris.documents[1].parties[0].role, "GRANTOR/SELLER");
  assert.equal(r.acris.summary.mortgages_without_a_satisfaction_estimate, 1);
});

test("outside the city, or two lots: it says so and picks nothing", async () => {
  const none = await propertyRecord({ address: "1 Main St" }, { fetchImpl: fakeCity({ lots: [] }).fetchImpl });
  assert.equal(none.status, "not in NYC records");
  const two = await propertyRecord({ address: "10-01 1st St" }, { fetchImpl: fakeCity({ lots: [LOT, { ...LOT, bbl: "3000010001.0", borough: "BK" }] }).fetchImpl });
  assert.equal(two.status, "more than one lot");
  assert.equal(two.candidates.length, 2);
});

test("summary counts are by document class", () => {
  const s = summarizeAcris([
    { doc_type: "SAT", doc_class: "MORTGAGES & INSTRUMENTS", parties: [] },
    { doc_type: "MTGE", doc_class: "MORTGAGES & INSTRUMENTS", parties: [] },
  ]);
  assert.equal(s.mortgages_without_a_satisfaction_estimate, 0);
  assert.equal(s.last_deed, null);
});

test("court worklist: one search per name and county, and a round trip through CSV", () => {
  assert.deepEqual(splitName("Example, Pat Q"), { last: "Example", first: "Pat" });
  assert.deepEqual(splitName("Pat Q Example Jr"), { last: "Example", first: "Pat" });
  assert.equal(courtFor("Queens County"), "Queens County Surrogate's Court");
  const { rows, skipped } = worklist([{ name: "Pat Example", county: "Queens", ref: "r1" }, { name: "No County" }, { county: "Kings", file_number: "2020-123" }]);
  assert.equal(rows.length, 2);
  assert.equal(skipped.length, 1);
  assert.equal(rows[0].checked, "N");
  const back = parseCsv(toCsv(rows, WORKLIST_COLUMNS));
  assert.equal(back[0].court, "Queens County Surrogate's Court");
  assert.equal(readResults(back)[0].status, "not checked", "an unchecked row is never read as an answer");
});

test("court results: what the file says, validated, nothing guessed", () => {
  const filled = {
    ref: "r1", search_last: "Example", search_first: "Pat", county: "Queens", checked: "Y", estate_found: "Y", court_file: "2024-1234", file_date: "2024-02-01",
    proceeding: "Probate", decedent_dod: "2023-12-01", fiduciary_name: "Jordan Example", fiduciary_role: "executor", letters_issued: "Y", letters_type: "letters testamentary", letters_date: "2024-04-10",
    heirs: "Jordan Example | child | 1 Made Up Rd; Riley Example | child | ", attorney_name: "A. Lawyer", next_step: "Call the executor", checked_by: "tester", checked_at: "2026-01-02",
  };
  const [ok] = readResults([filled]);
  assert.equal(ok.status, "checked");
  assert.equal(ok.proceeding, "probate");
  assert.equal(ok.letters.who_can_sign, "Jordan Example");
  assert.deepEqual(ok.heirs[1], { name: "Riley Example", relationship: "child", address: null });
  const [bad] = readResults([{ ...filled, letters_date: "4/10/24", fiduciary_role: "boss", court_file: "" }]);
  assert.equal(bad.status, "checked: needs a second look");
  assert.equal(bad.problems.length, 3);
  const [nothing] = readResults([{ ref: "r2", checked: "Y", estate_found: "N" }]);
  assert.equal(nothing.status, "checked: no estate file found");
});

const TRACE = {
  persons: [
    { full_name: "Pat Example", deceased: true, phones: [{ number: "(555) 010-0001", type: "Mobile", rank: 1 }] },
    { full_name: "Jordan Example", deceased: false, phones: [{ number: "555-010-0002", type: "Landline", rank: 1 }, { number: "555-010-0003", type: "Mobile", rank: 2 }, { number: "555-010-0004", type: "Mobile", rank: 1, dnc: true }] },
  ],
};

test("phones: a line that may be contacted first, mobile first, restricted lines kept and marked", () => {
  const ranked = rankPhones(phonesFromTrace(TRACE).phones);
  assert.deepEqual(ranked.map((p) => p.number), ["5550100003", "5550100002", "5550100001", "5550100004"]);
  assert.deepEqual(ranked.map((p) => p.can_text), [true, false, false, false]);
  assert.equal(ranked[1].can_call, true);
  assert.equal(ranked[2].why_not, "the line of someone who has died");
  assert.equal(ranked[3].why_not, "on the Do Not Call list");
  const flat = rankPhones(phonesFromTrace({ mobile_1: "5550100009", landline_1: "5550100008" }).phones);
  assert.equal(flat[0].line_type, "mobile");
});

test("relatives: the only two answers are a friend match or not found in friends", () => {
  const marked = markRelatives([{ name: "Jordan Example" }, { name: "Riley Example" }], ["jordan example"]);
  assert.equal(marked[0].facebook, FACEBOOK_MATCH);
  assert.equal(marked[1].facebook, FACEBOOK_NO_MATCH);
  assert.equal(markRelatives([{ name: "X Y" }], null)[0].facebook, "not checked");
});

test("a first text asks permission and nothing else", () => {
  assert.deepEqual(draftProblems("Hi Jordan, this is Sam with Acme. Is it okay if I text you about 10-01 1 Street? Reply STOP to opt out."), []);
  assert.match(draftProblems("Sorry about the estate. Okay to text? Reply STOP to opt out.")[0], /names the person's situation/);
  assert.match(draftProblems("A free look, okay? Reply STOP to opt out.")[0], /never used in copy/);
  assert.match(draftProblems("Okay to text? See example.com Reply STOP to opt out.")[0], /link/);
  assert.match(draftProblems("Hi {first_name}, okay to text? Reply STOP to opt out.")[0], /not filled in/);
  const d = draftSms({ template: OPENER, vars: { first_name: "Jordan", sender_name: "Sam", company: "Acme", street: "10-01 1 Street" }, to: { number: "5550100003", whose: "Jordan Example", can_text: true } });
  assert.equal(d.status, "draft");
  assert.equal(d.sent, false);
  assert.equal(draftSms({ template: OPENER, vars: {}, to: { number: "5", can_text: false, why_not: "on the Do Not Call list" } }).status, "waiting");
});

test("one estate end to end: address -> lot -> documents -> court file -> ranked phones -> a draft, nothing sent", async () => {
  const { fetchImpl } = fakeCity(CITY);
  const nyc = await propertyRecord({ address: "10-01 1st St", borough: "QN" }, { fetchImpl });
  const [surrogate] = readResults([{ ref: "r1", search_last: "Example", search_first: "Pat", county: "Queens", checked: "Y", estate_found: "Y", court_file: "2024-1234", proceeding: "probate", fiduciary_name: "Jordan Example", fiduciary_role: "executor", letters_issued: "Y", heirs: "Jordan Example | child | ; Riley Example | child | " }]);
  const record = buildRecord({
    tenant: "tenant-a", input: { address: "10-01 1st St", borough: "QN" }, nyc, decedent: "Pat Example", claims: { freeAndClear: true, preForeclosure: true },
    surrogate, trace: TRACE, friendNames: ["Jordan Example"], outreach: { opener: OPENER, senderName: "Sam", company: "Acme" },
  });
  assert.equal(record.validated, true, record.validation_errors.join("; "));
  assert.equal(record.record_id, "tenant-a:nyc:4000010001");
  assert.deepEqual(record.stages, { bbl: "done", acris: "done", surrogate: "done", phones: "done", draft: "done" });
  assert.equal(record.sms_draft.to, "5550100003");
  assert.equal(record.sms_draft.sent, false);
  assert.equal(record.sms_draft.text, "Hi Jordan, this is Sam with Acme. Is it okay if I text you about 10-01 1 Street? Reply STOP to opt out.");
  assert.deepEqual(record.flags.map((f) => f.code).sort(), ["FREE_AND_CLEAR_AND_PRE_FORECLOSURE", "FREE_AND_CLEAR_BUT_MORTGAGE_ON_RECORD"]);
  assert.deepEqual(record.input.claims, { freeAndClear: true, preForeclosure: true }, "a flagged claim is kept as it came");
  assert.deepEqual(record.relatives.map((r) => r.facebook), [FACEBOOK_MATCH, FACEBOOK_NO_MATCH]);
});

test("with only an address, later stages wait and say what they need", async () => {
  const nyc = await propertyRecord({ address: "10-01 1st St", borough: "QN" }, { fetchImpl: fakeCity(CITY).fetchImpl });
  const record = buildRecord({ tenant: "tenant-a", input: { address: "10-01 1st St" }, nyc });
  assert.equal(record.validated, true);
  assert.match(record.stages.surrogate, /^waiting: .*manual step/);
  assert.match(record.stages.phones, /^waiting: .*person's press/);
  assert.match(record.stages.draft, /^waiting:/);
  assert.equal(record.sms_draft.status, "waiting");
});

test("sources that disagree are flagged and both kept", async () => {
  const city = { ...CITY, lots: [{ ...LOT, ownername: "SOMEONE ELSE LLC" }] };
  const nyc = await propertyRecord({ address: "10-01 1st St", borough: "QN" }, { fetchImpl: fakeCity(city).fetchImpl });
  const record = buildRecord({ tenant: "tenant-a", input: {}, nyc, decedent: "Chris Unrelated" });
  assert.deepEqual(record.flags.map((f) => f.code).sort(), ["DECEDENT_NOT_ON_TITLE", "OWNER_NAME_DIFFERS"]);
  assert.equal(record.property.ownername, "SOMEONE ELSE LLC");
  assert.deepEqual(record.acris.summary.last_deed.to, ["EXAMPLE, PAT"]);
});

test("a record that breaks the shape is caught", () => {
  assert.ok(validateRecord({ schema: "x", tenant: "Bad Slug", record_id: "z", stages: {}, flags: [] }).length >= 4);
  assert.match(validateRecord({ schema: "nextier.estate-record/1", tenant: "t-a", record_id: "t-a:x", stages: { bbl: "x", acris: "x", surrogate: "x", phones: "x", draft: "x" }, flags: [], relatives: [{ name: "n", facebook: "not on Facebook" }] })[0], /facebook must be/);
});
