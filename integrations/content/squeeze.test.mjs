import { test } from "node:test";
import assert from "node:assert/strict";
import { MAP, squeeze } from "./squeeze.mjs";

const assets = [
  { asset_id: "pod-1", tenant: "tenant-a", type: "Podcast", title: "How a deal came together", pillar: "deal-story" },
  { asset_id: "vid-1", tenant: "tenant-a", type: "video", title: "What an owner should know", pillar: "owner-education" },
  { asset_id: "doc-1", tenant: "tenant-a", type: "document", title: "This month in the market", pillar: "market-signal" },
  { asset_id: "pod-9", tenant: "tenant-b", type: "podcast", title: "Someone else's", pillar: "deal-story" },
];

test("one asset becomes many drafts, and an asset with nothing made from it is named", () => {
  const plan = squeeze({ tenant: "tenant-a", assets, made: [{ asset_id: "pod-1", kind: "clip" }, { asset_id: "pod-1", kind: "Quote" }] });
  assert.equal(plan.assets, 3);
  assert.equal(plan.other_tenant_rows_ignored, 1, "another tenant's assets never enter the plan");
  assert.deepEqual(plan.items[0].made, ["clip", "quote"]);
  assert.deepEqual(plan.items[0].to_prepare.map((d) => d.kind), ["reel-script", "post"]);
  assert.deepEqual(plan.items[1].to_prepare.map((d) => d.kind), ["still", "caption", "short"]);
  assert.deepEqual(plan.items[2].to_prepare.map((d) => d.kind), ["post", "carousel", "checklist"]);
  assert.deepEqual(plan.unused_assets, ["vid-1", "doc-1"]);
  assert.deepEqual({ possible: plan.drafts_possible, made: plan.drafts_made, left: plan.drafts_to_prepare }, { possible: 10, made: 2, left: 8 });
  assert.deepEqual(plan.by_slot, { Monday: ["pod-1"], Wednesday: ["vid-1"], Friday: ["doc-1"] });
});

test("everything it lists is a draft for the owner to publish", () => {
  const plan = squeeze({ tenant: "tenant-a", assets });
  for (const item of plan.items) for (const d of item.to_prepare) assert.deepEqual({ s: d.status, p: d.publish }, { s: "draft", p: "owner" });
  assert.match(plan.rule, /Nothing is posted until the owner presses publish/);
});

test("a wrong type, a wrong pillar and a banned word are reported", () => {
  const plan = squeeze({ tenant: "tenant-a", assets: [{ asset_id: "x", tenant: "tenant-a", type: "hologram", title: "A free guide", pillar: "hype" }] });
  assert.equal(plan.problems.length, 3);
});

test("the map covers the five asset types and the three weekly slots", () => {
  assert.deepEqual(Object.keys(MAP.derivatives).sort(), ["document", "image", "podcast", "space", "video"]);
  assert.deepEqual(Object.values(MAP.pillars), ["Monday", "Wednesday", "Friday"]);
});
