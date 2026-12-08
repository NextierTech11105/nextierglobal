// A first text, as a DRAFT. Nothing in this toolkit sends it.
//
// Permission first: the first text asks whether it is okay to text. It says nothing about why the
// person was found, carries no link, and is one segment long with a way to opt out.
import { bannedWordsIn } from "../lib/util.mjs";
import { smsSegments } from "../signalhouse/policy.mjs";

// A first text never tells a stranger what we know about their situation.
const SITUATION_WORDS = /\b(deceased|death|died|passed away|passing|estate|probate|heirs?|inherit\w*|surrogate|foreclos\w*|auction|lien|default|delinquen\w*|bankrupt\w*)\b/i;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|ai|co)\b)/i;

export function fillTemplate(template, vars) {
  return String(template ?? "").replace(/\{([a-z_]+)\}/gi, (whole, key) => (vars?.[key] !== undefined && vars[key] !== null && String(vars[key]).trim() !== "" ? String(vars[key]).trim() : whole));
}

/** Why this text may not be offered for approval yet. */
export function draftProblems(text) {
  const problems = [];
  const left = text.match(/\{[a-z_]+\}/gi);
  if (left) problems.push(`not filled in: ${[...new Set(left)].join(", ")}`);
  const banned = bannedWordsIn(text);
  if (banned.length) problems.push(`uses a word that is never used in copy: ${banned.join(", ")}`);
  if (SITUATION_WORDS.test(text)) problems.push(`names the person's situation ("${text.match(SITUATION_WORDS)[0]}"): a first text only asks permission`);
  if (LINK.test(text)) problems.push("carries a link: a first text has none");
  if (!text.includes("?")) problems.push("asks nothing: a permission-first text is a question");
  if (!/\bSTOP\b/.test(text)) problems.push('has no way to opt out (for example "Reply STOP to opt out.")');
  const seg = smsSegments(text);
  if (seg.segments !== 1) problems.push(`is ${seg.segments} segments (${seg.length} characters, ${seg.encoding}): keep it to one`);
  return problems;
}

/**
 * @param {{ template: string, vars: object, to: { number: string, whose?: string, can_text: boolean } | null }} p
 */
export function draftSms({ template, vars, to }) {
  if (!to) return { status: "waiting", reason: "no line that can be texted" };
  if (!to.can_text) return { status: "waiting", reason: `the top line cannot be texted (${to.why_not ?? "not a mobile"})` };
  if (!template) return { status: "waiting", reason: "the tenant file has no opener (outreach.opener)" };
  const text = fillTemplate(template, vars);
  const problems = draftProblems(text);
  const seg = smsSegments(text);
  return {
    status: problems.length ? "draft: fix before approval" : "draft",
    sent: false,
    approval: "the owner reads and approves it before anything goes out",
    to: to.number,
    to_name: to.whose ?? null,
    text,
    segments: seg.segments,
    encoding: seg.encoding,
    problems,
  };
}
