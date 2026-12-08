// A valid record on a made-up lot, for tests. Not a test file itself, so importing it runs nothing.
import { buildRecord } from "../estate/record.mjs";

export function sampleRecord(tenant, n, extra = {}) {
  const bbl = `40000${String(10000 + n)}`;
  const nyc = {
    status: "found",
    normalized: `${n} MADE UP STREET`,
    property: { bbl, borough: "QN", boroughCode: "4", block: "1", lot: String(n), address: `${n} MADE UP STREET`, zipcode: "11101", ownername: "EXAMPLE, PAT" },
    acris: { summary: { documents: 0, deeds: 0, mortgages: 0, satisfactions: 0, mortgages_without_a_satisfaction_estimate: 0, last_deed: null }, documents: [] },
    source: { name: "test" },
  };
  return { ...buildRecord({ tenant, input: { address: `${n} Made Up St` }, nyc }), ...extra };
}
