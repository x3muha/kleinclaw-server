import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { draftKleinanzeigenAd, readKleinanzeigenAd } from "../../dist/cli-ad-authoring.js";
import { assignKleinanzeigenInternalIds, resolveInternalIdScope, findKleinanzeigenAd, computeImagesFingerprint, resolveAdImageFiles, setKleinanzeigenAdImages, compareWithOnline, compareKleinanzeigenAdSnapshot, onlineStateHash } from "../../dist/cli-ad-identity.js";
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-identity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, config: { adRoots: [root] } };
}
const draft = { confirm: true, directory: "one", title: "A sufficiently long title", description: "Good condition", category: "123" };
async function put(root, dir, data, name = "ad.yaml") {
  await fs.mkdir(path.join(root, dir), { recursive: true });
  const file = path.join(root, dir, name);
  await fs.writeFile(file, data);
  return file;
}
test("draft IDs are allocated sequentially and overwrite preserves publication metadata", async t => {
  const { root, config } = await fixture(t);
  const results = await Promise.all([draftKleinanzeigenAd(draft, config), draftKleinanzeigenAd({ ...draft, directory: "two" }, config)]);
  assert.deepEqual(results.map(r => r.internalId), [1, 2]);
  const file = path.join(root, "one/ad.yaml");
  await fs.appendFile(file, "id: 456\ncreated_on: '2026-01-01'\ncontent_hash: abc\nonline_hash: def\nrepost_count: 7\nimages_fingerprint: xyz\n");
  const result = await draftKleinanzeigenAd({ ...draft, overwrite: true, title: "A replacement listing title" }, config);
  assert.equal(result.internalId, 1);
  const data = parse(await fs.readFile(file, "utf8"));
  assert.equal(data.id, 456);
  assert.equal(data.content_hash, "abc");
  assert.equal(data.online_hash, "def");
  assert.equal(data.repost_count, 7);
  assert.equal(data.images_fingerprint, "xyz");
  assert.equal((await readKleinanzeigenAd({ internalIds: [1] }, config)).summary.title, "A replacement listing title");
});
test("assignment is idempotent, counts JSON and secondary ad filenames, refuses duplicates", async t => {
  const { root, config } = await fixture(t);
  await put(root, "one", "title: Existing ad\ninternal_id: 8\n");
  await put(root, "one", '{"internal_id":20,"title":"JSON ad"}', "ad.json");
  const newFile = await put(root, "two", "title: New ad\n");
  const assigned = await assignKleinanzeigenInternalIds({ confirm: true }, config);
  assert.equal(assigned.assigned[0].internalId, 21);
  assert.equal((await assignKleinanzeigenInternalIds({ confirm: true }, config)).changed, false);
  assert.deepEqual(await resolveInternalIdScope(["#21"], config), [newFile]);
  await put(root, "three", "title: Duplicate\ninternal_id: 21\n");
  await assert.rejects(resolveInternalIdScope([21], config), /multiple ads/);
  await assert.rejects(assignKleinanzeigenInternalIds({ confirm: true }, config), /duplicate internal IDs/);
  await assert.rejects(draftKleinanzeigenAd({ ...draft, directory: "four" }, config), /duplicate internal IDs/);
});
test("find reports ambiguity and # forces internal identity", async t => {
  const { root, config } = await fixture(t);
  await put(root, "one", "title: Speaker audio\ninternal_id: 1\nid: 2\n");
  await put(root, "two", "title: Speaker audio other\ninternal_id: 2\n");
  assert.equal((await findKleinanzeigenAd({ ref: "speaker audio" }, config)).ambiguous, true);
  assert.equal((await findKleinanzeigenAd({ ref: "2" }, config)).ambiguous, true);
  const found = await findKleinanzeigenAd({ ref: "#2" }, config);
  assert.equal(found.count, 1);
  assert.equal(found.matches[0].internalId, 2);
});
test("draft overwrite rejects symlink files without touching their targets", async t => {
  const { root, config } = await fixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const target = await put(outside, "target", "untouched");
  await fs.mkdir(path.join(root, "one"));
  await fs.symlink(target, path.join(root, "one/ad.yaml"));
  await assert.rejects(draftKleinanzeigenAd({ ...draft, overwrite: true }, config), /symlink/);
  assert.equal(await fs.readFile(target, "utf8"), "untouched");
});
test("fingerprints include image contents and order; explicit order never deletes files", async t => {
  const { root, config } = await fixture(t);
  const file = await put(root, "one", "title: Image test\ninternal_id: 1\n");
  const a = path.join(root, "one/a.jpg"), b = path.join(root, "one/b.jpg");
  await fs.writeFile(a, "a"); await fs.writeFile(b, "b");
  const first = await computeImagesFingerprint(file, ["a.jpg", "b.jpg"]);
  assert.notEqual(first.fingerprint, (await computeImagesFingerprint(file, ["b.jpg", "a.jpg"])).fingerprint);
  await fs.writeFile(a, "changed");
  assert.notEqual(first.fingerprint, (await computeImagesFingerprint(file, ["a.jpg", "b.jpg"])).fingerprint);
  assert.deepEqual(await resolveAdImageFiles(file, ["b.jpg", "*.jpg"]), [b, a]);
  await setKleinanzeigenAdImages({ confirm: true, internalIds: [1], images: ["b.jpg", "a.jpg"] }, config);
  assert.deepEqual(parse(await fs.readFile(file, "utf8")).images, ["b.jpg", "a.jpg"]);
  await assert.rejects(setKleinanzeigenAdImages({ confirm: true, internalIds: [1], images: ["*.jpg"] }, config), /not globs/);
  await setKleinanzeigenAdImages({ confirm: true, internalIds: [1], images: [] }, config);
  assert.equal(await fs.readFile(a, "utf8"), "changed");
  assert.equal(await fs.readFile(b, "utf8"), "b");
});
test("image traversal and symlink escapes are rejected", async t => {
  const { root } = await fixture(t);
  const file = await put(root, "one", "title: test\n");
  await fs.writeFile(path.join(root, "secret.jpg"), "secret");
  await fs.symlink(path.join(root, "secret.jpg"), path.join(root, "one/escape.jpg"));
  await assert.rejects(resolveAdImageFiles(file, ["../secret.jpg"]), /relative/);
  await assert.rejects(resolveAdImageFiles(file, ["escape.jpg"]), /outside/);
});
test("sync comparison normalizes types, whitespace, category and option order", () => {
  const local = { title: "Audio   speaker", description: "Fine condition", description_prefix: "Hello", description_suffix: "Bye", category: "Audio", price: 10, price_type: "FIXED", shipping_options: ["DHL_2", "DHL_5"] };
  const online = { ...local, title: " Audio speaker ", description: "Hello\nFine condition\nBye", category: "123", price: "10", shipping_options: ["DHL_5", "DHL_2"], shipping_type: "SHIPPING" };
  assert.deepEqual(compareWithOnline(local, online, { Audio: "123" }), []);
  assert.deepEqual(compareWithOnline(local, { ...online, price: 12 }, { Audio: "123" }).map(d => d.field), ["price"]);
  assert.equal(onlineStateHash(online, local, { Audio: "123" }), onlineStateHash({ ...online, contact: { name: "secret" } }, local, { Audio: "123" }));
});
test("snapshot comparison is read-only and refuses a different site ID", async t => {
  const { root, config } = await fixture(t);
  const text = "internal_id: 1\nid: 456\ntitle: Audio speaker\ndescription: Fine\ncategory: '123'\nprice: 10\nprice_type: FIXED\nimages: []\n";
  const file = await put(root, "one", text);
  const onlineAd = { id: 456, title: "Audio speaker", description: "Fine", category: "123", price: 11, price_type: "FIXED", images: [] };
  const result = await compareKleinanzeigenAdSnapshot({ internalIds: [1], onlineAd }, config);
  assert.equal(result.changed, false); assert.equal(result.inSync, false);
  assert.deepEqual(result.differences.map(d => d.field), ["price"]);
  assert.equal(await fs.readFile(file, "utf8"), text);
  await assert.rejects(compareKleinanzeigenAdSnapshot({ internalIds: [1], onlineAd: { ...onlineAd, id: 999 } }, config), /must match/);
});

test("metadata does not change content hashes; image fingerprints do", async () => {
  const { contentHashForAd } = await import("../../miniclaw/dist/model/content-hash.js");
  const ad = { title: "Speaker", images: ["a.jpg"] };
  assert.equal(contentHashForAd(ad), contentHashForAd({ ...ad, internal_id: 1, online_hash: "xyz", last_synced_on: "now" }));
  assert.notEqual(contentHashForAd(ad), contentHashForAd({ ...ad, images_fingerprint: "changed" }));
});
test("fingerprint refresh baselines unchanged ads but exposes later byte/removal changes", async t => {
  const { root, config } = await fixture(t);
  const { contentHashForAd } = await import("../../miniclaw/dist/model/content-hash.js");
  const { refreshImageFingerprints, setAdYamlFields } = await import("../../dist/cli-ad-identity.js");
  const data = { title: "Speaker", internal_id: 1, id: 456, images: ["a.jpg"] };
  const file = await put(root, "one", setAdYamlFields("", { ...data, content_hash: contentHashForAd(data) }));
  await fs.writeFile(path.join(root, "one/a.jpg"), "first");
  assert.equal((await refreshImageFingerprints([file], config))[0].baseline, true);
  let current = parse(await fs.readFile(file, "utf8"));
  assert.equal(current.content_hash, contentHashForAd(current));
  assert.deepEqual(await refreshImageFingerprints([file], config), []);
  await fs.writeFile(path.join(root, "one/a.jpg"), "second");
  assert.equal((await refreshImageFingerprints([file], config))[0].baseline, false);
  current = parse(await fs.readFile(file, "utf8"));
  assert.notEqual(current.content_hash, contentHashForAd(current));
  await fs.unlink(path.join(root, "one/a.jpg"));
  assert.equal((await refreshImageFingerprints([file], config))[0].imageCount, 0);
});
test("operation adapter never widens scope or maps unpublished ads to live IDs", async t => {
  const { root, config } = await fixture(t);
  const { withInternalIdScope } = await import("../../dist/cli-ad-identity.js");
  const file = await put(root, "one", "title: Speaker\ninternal_id: 1\nid: 456\n");
  await put(root, "two", "title: Unpublished\ninternal_id: 2\n");
  assert.deepEqual(await withInternalIdScope("update", { confirm: true, internalIds: [1] }, config), { confirm: true, adConfigPaths: [file] });
  assert.deepEqual(await withInternalIdScope("delete", { confirm: true, internalIds: [1] }, config), { confirm: true, adIds: ["456"] });
  await assert.rejects(withInternalIdScope("delete", { internalIds: [2] }, config), /never published/);
  await assert.rejects(withInternalIdScope("update", { internalIds: [1], adDirectories: ["one"] }, config), /cannot be combined/);
});

test("list exposes duplicate IDs and treats #1 as exact, not #10", async t => {
  const { root, config } = await fixture(t);
  const { listKleinanzeigenAds } = await import("../../dist/cli-ad-catalog.js");
  await put(root, "one", "title: First\ninternal_id: 1\n");
  await put(root, "ten", "title: Tenth\ninternal_id: 10\n");
  assert.equal((await listKleinanzeigenAds(config, { query: "#1" })).count, 1);
  await put(root, "duplicate", "title: Duplicate\ninternal_id: 1\n");
  const result = await listKleinanzeigenAds(config);
  assert.equal(result.internalIdDuplicates.length, 1);
  assert.equal(result.internalIdDuplicates[0].internalId, 1);
});
