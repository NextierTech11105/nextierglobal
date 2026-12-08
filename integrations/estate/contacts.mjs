// Who to reach and on which line. Reads a skip-trace result that was ALREADY run and saved to a
// file. This toolkit never runs a trace: a trace spends credits, and that is a person's press.
import { digits } from "../lib/util.mjs";

const lineType = (t) => {
  const v = String(t ?? "").toLowerCase();
  if (/mobile|wireless|cell/.test(v)) return "mobile";
  if (/land/.test(v)) return "landline";
  if (/voip/.test(v)) return "voip";
  return v ? "other" : "unknown";
};

/**
 * Accepts either shape a trace comes back in:
 *   - a household lookup: { persons: [{ full_name, deceased, phones: [{ number, type, dnc, rank, carrier }] }] }
 *   - a flat trace row:   { mobile_1..5, landline_1..3 }  (no line-level detail)
 * @returns {{ phones: object[], people: object[] }}
 */
export function phonesFromTrace(trace) {
  const phones = [];
  const people = [];
  if (Array.isArray(trace?.persons)) {
    for (const p of trace.persons) {
      const name = p.full_name ?? [p.first_name, p.last_name].filter(Boolean).join(" ") ?? null;
      people.push({ name, deceased: p.deceased === true, age: p.age ?? null, property_owner: p.property_owner === true });
      for (const ph of p.phones ?? []) {
        phones.push({ number: digits(ph.number), whose: name, deceased: p.deceased === true, line_type: lineType(ph.type), dnc: ph.dnc === true, tcpa: ph.tcpa === true, vendor_rank: Number.isFinite(Number(ph.rank)) ? Number(ph.rank) : null, carrier: ph.carrier ?? null });
      }
    }
  } else if (trace && typeof trace === "object") {
    for (const [k, v] of Object.entries(trace)) {
      const m = k.match(/^(mobile|landline)_?(\d)$/i);
      if (!m || !digits(v)) continue;
      phones.push({ number: digits(v), whose: null, deceased: false, line_type: m[1].toLowerCase(), dnc: trace[`${k}_dnc`] === true, tcpa: trace[`${k}_tcpa`] === true, vendor_rank: Number(m[2]), carrier: null });
    }
  }
  return { phones: phones.filter((p) => p.number.length >= 10), people };
}

const TYPE_ORDER = { mobile: 0, voip: 1, other: 2, unknown: 2, landline: 3 };

/**
 * Rank the lines: a line that may be contacted first, mobile first, then the vendor's own
 * connectivity rank. A deceased person's line and a Do Not Call line stay on the list, at the
 * bottom, marked, so nobody dials them by accident and nobody wonders where they went.
 */
export function rankPhones(phones) {
  const seen = new Map();
  for (const p of phones) {
    const prev = seen.get(p.number);
    // The same number twice: a restriction on either copy wins.
    if (prev) Object.assign(prev, { dnc: prev.dnc || p.dnc, tcpa: prev.tcpa || p.tcpa, deceased: prev.deceased && p.deceased, whose: prev.whose ?? p.whose });
    else seen.set(p.number, { ...p });
  }
  const blocked = (p) => p.dnc || p.tcpa || p.deceased;
  const ranked = [...seen.values()].sort(
    (a, b) => Number(blocked(a)) - Number(blocked(b)) || TYPE_ORDER[a.line_type] - TYPE_ORDER[b.line_type] || (a.vendor_rank ?? 99) - (b.vendor_rank ?? 99) || a.number.localeCompare(b.number),
  );
  return ranked.map((p, i) => ({
    rank: i + 1,
    ...p,
    can_text: p.line_type === "mobile" && !blocked(p),
    can_call: !blocked(p),
    why_not: p.deceased ? "the line of someone who has died" : p.dnc ? "on the Do Not Call list" : p.tcpa ? "carries the vendor's TCPA flag" : p.line_type !== "mobile" ? "not a mobile: call, do not text" : null,
  }));
}

export const FACEBOOK_MATCH = "Facebook friend match";
export const FACEBOOK_NO_MATCH = "not found in friends";

/**
 * Mark each relative against the friends list the connector can see. That list is the account's
 * friends only, so the two answers are "Facebook friend match" and "not found in friends". This
 * never says a person is not on Facebook: nobody searched Facebook.
 */
export function markRelatives(relatives, friendNames) {
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  const friends = new Set((friendNames ?? []).map(norm).filter(Boolean));
  const searched = Array.isArray(friendNames);
  return (relatives ?? []).map((r) => ({
    ...r,
    facebook: searched ? (friends.has(norm(r.name)) ? FACEBOOK_MATCH : FACEBOOK_NO_MATCH) : "not checked",
    facebook_scope: "the connected account's friends only",
  }));
}
