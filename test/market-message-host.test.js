import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import { searchKleinanzeigenMarket, readKleinanzeigenMessages, sendKleinanzeigenMessage } from "../dist/cli.js";
import { createMarketMessageTools } from "../dist/tools-market.js";
import { run } from "../miniclaw/dist/cli.js";
import { MARKET_SEARCH_EXTRACT_JS } from "../miniclaw/dist/market-research.js";

async function fixture(t, payload, code = 0) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-market-"));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const root = path.join(dir, "ads"); await fs.mkdir(root);
  await fs.writeFile(path.join(dir, "config.yaml"), "{}");
  await fs.writeFile(path.join(root, "ad.yaml"), "id: 3210987654\nprice: 50.50\n");
  const calls = [];
  return {dir, root, calls, config: {configPath: path.join(dir, "config.yaml"), adRoots: [root],
    commandRunner: async (argv) => { calls.push(argv); return {code, stdout: "KLEINCLAW_RESULT " + JSON.stringify(payload), stderr: ""}; }} };
}
const reply = {confirm: true, conversationId: "c1:2:3", afterMessageId: "m2", adId: "3210987654", adConfigPath: "ad.yaml", text: "Hallo, ja sie ist da."};

test("host search forwards bounded filters and preserves returned stats", async t => {
  const f = await fixture(t, {listings: [], stats: {priced: 0}, pagesRead: 1});
  const result = await searchKleinanzeigenMarket({query: "Lampe", pages: 2, minPrice: 10}, f.config);
  assert.equal(result.ok, true); assert.equal(result.stats.priced, 0);
  assert.ok(f.calls[0].includes("--pages=2")); assert.ok(f.calls[0].includes("--logfile="));
  await assert.rejects(() => searchKleinanzeigenMarket({query: "Lampe", pages: 4}, f.config));
  await assert.rejects(() => searchKleinanzeigenMarket({query: "Lampe", minPrice: 20, maxPrice: 10}, f.config));
});

test("host reports missing login and preserves a refused send despite nonzero exit", async t => {
  const f = await fixture(t, {status: "not_logged_in"}, 1);
  const result = await readKleinanzeigenMessages({}, f.config);
  assert.equal(result.ok, false); assert.equal(result.needsUserAction, true);
  const g = await fixture(t, {status: "refused", reason: "conversation_moved_on"}, 1);
  const refused = await sendKleinanzeigenMessage(reply, g.config);
  assert.equal(refused.status, "refused"); assert.equal(refused.ok, false);
  assert.ok(g.calls[0].includes("--confirm")); assert.ok(g.calls[0].includes("--min-price=50.5"));
  assert.ok(!g.calls[0].includes("--mark-read"));
});

test("sending requires confirmation, matching local ID and real adRoots containment", async t => {
  const f = await fixture(t, {status: "sent"});
  await assert.rejects(() => sendKleinanzeigenMessage({...reply, confirm: false}, f.config), /confirm/);
  await assert.rejects(() => sendKleinanzeigenMessage({...reply, adId: "1234567890"}, f.config), /match/);
  await assert.rejects(() => sendKleinanzeigenMessage(reply, {...f.config, adRoots: []}), /adRoots/);
  const outside = path.join(f.dir, "outside.yaml"); await fs.writeFile(outside, "id: 3210987654");
  await fs.symlink(outside, path.join(f.root, "escape.yaml"));
  await assert.rejects(() => sendKleinanzeigenMessage({...reply, adConfigPath: "escape.yaml"}, f.config), /outside/);
  assert.equal(f.calls.length, 0);
});

test("host rejects spaced bank details, dotted phones and uncommon payment domains before launching", async t => {
  const f = await fixture(t, {status: "sent"});
  for (const text of ["de89 3704 0044 0532 0130 00", "Kontonummer1234 5678 BLZ12345678",
    "0151.23456789", "example.app/payment"]) {
    await assert.rejects(() => sendKleinanzeigenMessage({...reply, text}, f.config), /reply not sent/);
  }
  assert.equal(f.calls.length, 0);
});

test("host preserves uncertain outcomes and never retries a potentially completed send", async t => {
  const payload = {status: "uncertain", step: "send", retryable:false, reconcile:true};
  const f = await fixture(t, payload, 1);
  const explicit = await sendKleinanzeigenMessage(reply, f.config);
  assert.equal(explicit.status, "uncertain");
  assert.equal(explicit.ok, false);
  assert.equal(explicit.retryable, false);
  assert.equal(explicit.reconcile, true);
  assert.equal(explicit.needsUserAction, true);
  assert.equal(f.calls.length, 1);
  for (const output of [
    {code:1, stdout:"not-json", stderr:"Bearer private-sentinel"},
    {code:0, stdout:"KLEINCLAW_RESULT {broken", stderr:"Bearer private-sentinel"},
    {code:1, termination:"timeout", stdout:"", stderr:"Bearer private-sentinel"},
  ]) {
    let launched = 0;
    const result = await sendKleinanzeigenMessage(reply, {...f.config, commandRunner:async () => {launched++; return output;}});
    assert.equal(result.status, "uncertain");
    assert.equal(result.retryable, false);
    assert.equal(result.reconcile, true);
    assert.equal(result.ok, false);
    assert.equal(launched, 1);
    assert.doesNotMatch(JSON.stringify(result), /private-sentinel/);
  }
});

test("plugin tool module exposes working read and send handlers", async t => {
  const f = await fixture(t, {status: "sent", conversationId: reply.conversationId, adId: reply.adId});
  const tools = createMarketMessageTools(f.config);
  assert.deepEqual(tools.map(t => t.name), ["kleinanzeigen_market_search", "kleinanzeigen_messages", "kleinanzeigen_send_message"]);
  const result = await tools[2].execute("call", reply);
  assert.equal(JSON.parse(result.content[0].text).ok, true);
});

test("DOM extraction reads organic cards and excludes struck-through old prices", () => {
  const dom = new JSDOM('<div id="srchrslt-adtable"><li><article data-adid="123" data-href="/s-anzeige/lampe/123"><h3>Lampe</h3><p>Gut</p><p class="font-strong line-through">80 €</p><p class="font-strong">50 € VB</p><span>Berlin</span><span>Versand möglich</span></article></li></div>', {url: "https://www.kleinanzeigen.de/s-lampe/k0", runScripts: "outside-only"});
  const result = dom.window.eval(MARKET_SEARCH_EXTRACT_JS);
  assert.equal(result.source, "dom"); assert.equal(result.listings.length, 1);
  assert.equal(result.listings[0].priceText, "50 € VB"); assert.equal(result.listings[0].oldPriceText, "80 €");
  dom.window.close();
});

test("Astro extraction unwraps typed props and excludes sponsored ads", () => {
  const dom = new JSDOM('<astro-island></astro-island>', {url: "https://www.kleinanzeigen.de/s-lampe/k0", runScripts: "outside-only"});
  const wrap = value => Array.isArray(value) ? [1, value.map(wrap)] : value && typeof value === "object" ? [0, Object.fromEntries(Object.entries(value).map(([k,v])=>[k,wrap(v)]))] : [0,value];
  dom.window.document.querySelector("astro-island").setAttribute("props", JSON.stringify({resultAds: wrap([
    {organicAdPreview: {id: 1, title: "Lampe", price: "50 €", sortingDate: "Heute", seoLink: "/s-anzeige/1"}},
    {sponsoredAdPresent: true, organicAdPreview: {id: 2, sortingDate: "Heute"}},
  ])}));
  const result = dom.window.eval(MARKET_SEARCH_EXTRACT_JS);
  assert.equal(result.source, "astro"); assert.equal(result.listings.length, 1); assert.equal(result.listings[0].id, "1");
  dom.window.close();
});


test("full CLI dispatch routes search/read/send through isolated injected sessions", async t => {
  const f = await fixture(t, {});
  let closed = 0;
  const openReadSession = async () => ({ page: {url: "about:blank", async goto(url) {this.url=url;},
    async evaluate(script, request) {
      if (!request) return {source:"dom", summary:"", noResults:true, listings:[]};
      return request.action === "send" ? {status:"sent", conversationId:request.conversationId, adId:request.expectedAdId, markedRead:false}
        : {status:"ok", mode:"list", conversations:[], total:0, skippedBuyerConversations:0};
    }}, async close() {closed++;} });
  const original = console.log; const output = []; console.log = line => output.push(line);
  try {
    const base = ["node", "miniclaw", "--config="+f.config.configPath, "--workspace-mode=portable", "--logfile=", "--allow-live-browser"];
    assert.equal(await run([...base, "market-search", "--query=Lampe"], {openReadSession}), 0);
    assert.equal(await run([...base, "messages"], {openReadSession}), 0);
    assert.equal(await run([...base, "send-message", "--confirm", "--ad-file="+path.join(f.root,"ad.yaml"), "--conversation=c1:2:3", "--ad-id=3210987654", "--text=Hallo, ja sie ist da.", "--after=m2"], {openReadSession}), 0);
    assert.equal(closed, 3);
    assert.equal(output.filter(line => line.startsWith("KLEINCLAW_RESULT ")).length, 3);
  } finally {console.log = original;}
});
