// One estate, one record. Every source keeps its own value under its own name: nothing is merged
// into a single "owner" or "status" field, so a source value is never silently overwritten. Where
// two sources disagree, a flag says so and both values stay.
import { assertSlug, sha256, SLUG_RE } from "../lib/util.mjs";
import { markRelatives, phonesFromTrace, rankPhones } from "./contacts.mjs";
import { draftSms } from "./draft-sms.mjs";

export const SCHEMA = "nextier.estate-record/1";

const NOISE = new Set(["THE", "OF", "AND", "LLC", "INC", "CORP", "CO", "LP", "LLP", "TRUST", "TRUSTEE", "ESTATE", "AS", "JR", "SR", "II", "III", "FKA", "AKA", "NEW", "YORK"]);
const nameTokens = (s) =>
  new Set(
    String(s ?? "")
      .toUpperCase()
      .replace(/[^A-Z ]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !NOISE.has(t)),
  );
const shareAName = (a, b) => {
  const A = nameTokens(a);
  for (const t of nameTokens(b)) if (A.has(t)) return true;
  return false;
};

const flag = (code, detail, sources) => ({ code, detail, sources });

/**
 * @param {{
 *   tenant: string, input: object, nyc: object,
 *   decedent?: string, claims?: object,
 *   surrogate?: object|null, trace?: object|null, relatives?: object[]|null, friendNames?: string[]|null,
 *   outreach?: { opener?: string, senderName?: string, company?: string }
 * }} p
 */
export function buildRecord({ tenant, input, nyc, decedent, claims, surrogate, trace, relatives, friendNames, outreach }) {
  assertSlug(tenant);
  const flags = [];
  const stages = {};
  const found = nyc?.status === "found";
  const lot = found ? nyc.property : null;

  stages.bbl = found ? "done" : `blocked: ${nyc?.status ?? "not looked up"}`;
  stages.acris = found ? "done" : "waiting: needs the lot";

  const summary = found ? nyc.acris.summary : null;
  const record_id = found ? `${tenant}:nyc:${lot.bbl}` : `${tenant}:addr:${sha256(String(nyc?.normalized ?? input?.address ?? "")).slice(0, 16)}`;

  // ── public record against itself and against what the lead source claimed ──
  if (found && summary.last_deed && lot.ownername) {
    const onDeed = summary.last_deed.to.join(" / ");
    if (onDeed && !shareAName(lot.ownername, onDeed)) {
      flags.push(flag("OWNER_NAME_DIFFERS", `PLUTO names the owner "${lot.ownername}". The last deed on record went to "${onDeed}". Both are kept.`, ["pluto.ownername", "acris.last_deed.to"]));
    }
  }
  if (found && !summary.last_deed) flags.push(flag("NO_DEED_ON_RECORD", "ACRIS shows no deed for this lot. ACRIS starts in 1966, and some transfers are recorded against other lots.", ["acris"]));
  const c = claims ?? {};
  if (c.freeAndClear === true && c.preForeclosure === true) {
    flags.push(flag("FREE_AND_CLEAR_AND_PRE_FORECLOSURE", "The lead source marks this record both free and clear and in pre-foreclosure. Both cannot be true. Neither was changed.", ["claims.freeAndClear", "claims.preForeclosure"]));
  }
  if (found && c.freeAndClear === true && summary.mortgages_without_a_satisfaction_estimate > 0) {
    flags.push(flag("FREE_AND_CLEAR_BUT_MORTGAGE_ON_RECORD", `The lead source says free and clear. ACRIS shows ${summary.mortgages} mortgage(s) and ${summary.satisfactions} satisfaction(s) on the lot. This is a count, not a title search.`, ["claims.freeAndClear", "acris.summary"]));
  }
  if (found && decedent && summary.last_deed) {
    const onDeed = summary.last_deed.to.join(" / ");
    if (!shareAName(decedent, onDeed) && !(lot.ownername && shareAName(decedent, lot.ownername))) {
      flags.push(flag("DECEDENT_NOT_ON_TITLE", `"${decedent}" is on neither the last deed ("${onDeed}") nor PLUTO ("${lot.ownername ?? "none"}").`, ["input.decedent", "acris.last_deed.to", "pluto.ownername"]));
    }
  }

  // ── the court file (manual step) ──
  let surrogateOut;
  if (!surrogate || surrogate.status === "not checked") {
    surrogateOut = { status: "waiting", reason: "the court file has not been checked (a person or a browser reads it)" };
    stages.surrogate = "waiting: the court file has not been checked (manual step)";
  } else {
    surrogateOut = surrogate;
    stages.surrogate = surrogate.estate_found === false ? "done: no estate file found" : surrogate.problems?.length ? "done: needs a second look" : "done";
    if (surrogate.problems?.length) flags.push(flag("COURT_FILE_NEEDS_A_SECOND_LOOK", surrogate.problems.join("; "), ["surrogate"]));
    if (surrogate.estate_found && surrogate.letters?.issued === false) flags.push(flag("NO_LETTERS_YET", "No letters are issued, so nobody can sign for the estate yet.", ["surrogate.letters"]));
    if (surrogate.estate_found && decedent && surrogate.searched?.last && !shareAName(decedent, `${surrogate.searched.first} ${surrogate.searched.last}`)) {
      flags.push(flag("COURT_SEARCH_NAME_DIFFERS", `The court was searched for "${surrogate.searched.first} ${surrogate.searched.last}", not "${decedent}".`, ["surrogate.searched", "input.decedent"]));
    }
  }

  // ── phones (from a trace someone already ran) ──
  let contacts;
  let top = null;
  if (!trace) {
    contacts = { status: "waiting", reason: "no saved trace result. A trace spends credits: a person runs it." };
    stages.phones = "waiting: needs a saved trace result (a trace is a person's press)";
  } else {
    const { phones, people } = phonesFromTrace(trace);
    const ranked = rankPhones(phones);
    top = ranked[0] ?? null;
    contacts = { status: "done", people, phones: ranked };
    stages.phones = "done";
    if (!ranked.length) flags.push(flag("NO_PHONE_FOUND", "The trace returned no usable number.", ["trace"]));
    else if (!ranked.some((p) => p.can_call)) flags.push(flag("NO_LINE_MAY_BE_CONTACTED", "Every number is restricted (Do Not Call, a TCPA flag, or the line of someone who has died).", ["trace"]));
    else if (!ranked.some((p) => p.can_text)) flags.push(flag("NO_MOBILE", "There is a line to call but none to text.", ["trace"]));
  }

  const heirs = surrogateOut?.heirs ?? [];
  const relativesOut = markRelatives([...(relatives ?? []), ...heirs.filter((h) => h.name).map((h) => ({ name: h.name, relationship: h.relationship, source: "court file" }))], friendNames ?? null);

  // ── the draft ──
  const textable = contacts.status === "done" ? (contacts.phones.find((p) => p.can_text) ?? top) : null;
  const first = String(textable?.whose ?? "").trim().split(/\s+/)[0] ?? "";
  const sms_draft = contacts.status !== "done"
    ? { status: "waiting", reason: "needs the ranked phones" }
    : draftSms({
        template: outreach?.opener,
        to: textable,
        vars: { first_name: first ? first[0].toUpperCase() + first.slice(1).toLowerCase() : undefined, sender_name: outreach?.senderName, company: outreach?.company, street: lot?.address ? titleCase(lot.address) : undefined },
      });
  stages.draft = sms_draft.status === "draft" ? "done" : sms_draft.status === "waiting" ? `waiting: ${sms_draft.reason}` : "done: fix before approval";
  if (sms_draft.problems?.length) flags.push(flag("DRAFT_NEEDS_FIXING", sms_draft.problems.join("; "), ["sms_draft"]));

  const record = {
    schema: SCHEMA,
    tenant,
    record_id,
    input: { ...input, decedent: decedent ?? null, claims: claims ?? null },
    property: found ? { ...lot, source: "NYC PLUTO" } : { status: nyc?.status ?? "not looked up", detail: nyc?.detail ?? null, candidates: nyc?.candidates ?? [] },
    acris: found ? { summary, documents: nyc.acris.documents, source: "NYC ACRIS" } : null,
    surrogate: surrogateOut,
    contacts,
    relatives: relativesOut,
    sms_draft,
    flags,
    stages,
    sources: nyc?.source ?? null,
  };
  record.validation_errors = validateRecord(record);
  record.validated = record.validation_errors.length === 0;
  return record;
}

const titleCase = (s) => String(s).toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase());

/** The shape every record must have before it is loaded anywhere. */
export function validateRecord(r) {
  const errors = [];
  if (r?.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}`);
  if (typeof r?.tenant !== "string" || !SLUG_RE.test(r.tenant)) errors.push("tenant is missing or not a slug");
  if (typeof r?.record_id !== "string" || !r.record_id.startsWith(`${r?.tenant}:`)) errors.push("record_id must start with the tenant slug");
  for (const s of ["bbl", "acris", "surrogate", "phones", "draft"]) {
    if (typeof r?.stages?.[s] !== "string") errors.push(`stages.${s} is missing`);
  }
  if (!Array.isArray(r?.flags)) errors.push("flags must be a list");
  if (r?.stages?.bbl === "done" && !/^\d{10}$/.test(r?.property?.bbl ?? "")) errors.push("a found lot must carry a 10-digit BBL");
  if (r?.sms_draft?.sent !== undefined && r.sms_draft.sent !== false) errors.push("a draft is never marked sent");
  for (const rel of r?.relatives ?? []) {
    if (!["Facebook friend match", "not found in friends", "not checked"].includes(rel.facebook)) errors.push(`relative "${rel.name}": facebook must be "Facebook friend match", "not found in friends" or "not checked"`);
  }
  return errors;
}
