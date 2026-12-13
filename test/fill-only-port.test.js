// Fill-only adapted from Exashox ec13caf; also runnable against source via the test-only loader.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { publishAdForm } from '../miniclaw/dist/publish-form.js';
import { createBrowserPublishUpdateSideEffects } from '../miniclaw/dist/publish-side-effects.js';
import { createBrowserSession } from '../miniclaw/dist/browser-session.js';
import { Config } from '../miniclaw/dist/model/config-model.js';
import { AdUpdateStrategy } from '../miniclaw/dist/model/ad-model.js';
import { run } from '../miniclaw/dist/cli.js';
import { parseArgs, prepareCommand } from '../miniclaw/dist/cli/cli-parser.js';
import { planCommand } from '../miniclaw/dist/cli/cli-planning.js';
import { captureStderr, createListingWorkspace } from '../miniclaw/test-support/cli-gates-fixture.js';
import { buildKleinanzeigenArgs } from '../dist/cli-operation-arguments.js';
import { parseMiniclawResult } from '../dist/miniclaw-protocol.js';
import { createMiniclawOperationTools } from '../dist/tools-miniclaw-operations.js';
import { createKleinClawPluginEntry } from '../dist/plugin-entry.js';

const newAd = () => ({ id: null, type: 'OFFER', category: null, specialAttributes: {},
  shippingType: 'NOT_APPLICABLE', sellDirectly: false, priceType: 'FIXED', price: 42,
  description: 'Review text', descriptionPrefix: '', descriptionSuffix: '',
  contact: {name: 'Seller'}, title: 'Review title', images: ['image.jpg'] });
const options = {adFile: 'ad.yaml', rootUrl: 'https://www.kleinanzeigen.de', fillOnly: true};

function formFixture() {
  const dom = new JSDOM('<input id="ad-title"><textarea id="ad-description"></textarea><input id="ad-price-amount"><input id="ad-name">', {runScripts: 'outside-only'});
  const calls = []; let uploaded = false;
  const controller = {
    async webOpen(url) { calls.push(['open', url]); },
    async webClick(by, value) { calls.push(['click', value]); },
    async webProbe(by, value) { return value === 'ad-category-path' ? {textContent: async () => 'Selected category'} : null; },
    async webFind(by, value) { return {sendFile: async file => {uploaded = true; calls.push(['upload', file]);}}; },
    async webFindAll() { return uploaded ? [{getAttribute: async () => 'server-image-url'}] : []; },
    async webCheck() { return false; },
    async webExecute(script) { calls.push(['script', script]); return dom.window.eval(script); },
    async webSleep() {},
  };
  return {controller, calls, dom};
}

test('fill-only fills actual core fields and images, never submits/saves/deletes or writes metadata', async () => {
  const {controller, calls, dom} = formFixture();
  const ad = newAd(); const adBefore = structuredClone(ad);
  const raw = {id: null, content_hash: 'unchanged', updated_on: 'unchanged'};
  const rawBefore = structuredClone(raw);
  const result = await publishAdForm(controller, ad, {...options, adConfig: raw,
    saveAdConfig: async () => assert.fail('metadata save'),
    waitForConfirmation: async () => assert.fail('confirmation wait')});
  assert.deepEqual(result, {adConfig: raw, adId: null, filled: true, removedImageCount: 0});
  for (const [id, value] of [['ad-title','Review title'], ['ad-description','Review text'], ['ad-price-amount','42'], ['ad-name','Seller']]) {
    assert.equal(dom.window.document.getElementById(id).value, value);
  }
  assert.deepEqual(calls.filter(c => c[0] === 'click').map(c => c[1]), ['ad-description','ad-price-type','ad-price-type-menu-option-0']);
  assert.deepEqual(calls.filter(c => c[0] === 'upload'), [['upload','image.jpg']]);
  assert.equal(calls.filter(c => c[0] === 'open').length, 1);
  assert.deepEqual(raw, rawBefore); assert.deepEqual(ad, adBefore);
  dom.window.close();
});

test('fill-only rejects existing ID, modify and saveDraft before opening browser form', async () => {
  const controller = {webOpen: async () => assert.fail('must not open')};
  await assert.rejects(publishAdForm(controller, {...newAd(), id: 7}, options), /new ads/);
  await assert.rejects(publishAdForm(controller, newAd(), {...options, mode: AdUpdateStrategy.Modify}), /new ads/);
  await assert.rejects(publishAdForm(controller, newAd(), {...options, saveDraft: true}), /mutually exclusive/);
});

test('fill-only parser requires confirmation and exactly one explicit file, rejects broad/conflicting scope', () => {
  const prep = (...args) => prepareCommand(parseArgs(['node','miniclaw',...args]));
  const good = ['publish','--fill-only','--confirm','--ad-file=one.yaml'];
  assert.equal(prep(...good).ok, true); assert.equal(prep(...good).adsSelector, 'all');
  for (const extra of ['--save-draft','--ads=new','--force','--keep-old','--ad-file=two.yaml']) assert.equal(prep(...good, extra).ok, false);
  assert.equal(prep('publish','--fill-only','--ad-file=one.yaml').ok, false);
  assert.equal(prep('publish','--fill-only','--confirm').ok, false);
  assert.equal(prep('update','--fill-only','--confirm','--ad-file=one.yaml').ok, false);
});

test('real CLI fill-only processes inactive explicit ad once without fetch/delete/wait or metadata changes', async () => {
  const {configPath, tmp} = await createListingWorkspace({active: false});
  const adFile = path.join(tmp,'ads','listing','ad.yaml'); const before = await fs.readFile(adFile,'utf8');
  const args = ['node','miniclaw','publish','--fill-only','--confirm','--output=json','--workspace-mode=portable', '--config='+configPath,'--ad-file='+adFile];
  const calls = [];
  try {
    assert.equal((await planCommand(parseArgs(args))).selectedCount, 1);
    const result = await captureStderr(() => run(args, {sideEffects: {
      fetchPublishedAds: async () => assert.fail('fetch'), deleteAd: async () => assert.fail('delete'),
      waitForPublishingResult: async () => assert.fail('publish wait'),
      publishAd: async ctx => {calls.push(ctx);},
    }}));
    assert.equal(result.result, 0); assert.equal(calls.length, 1); assert.equal(calls[0].attempt, 1);
    assert.deepEqual(JSON.parse(result.stdout[0]), {schemaVersion:1,command:'publish',status:'filled',filledForms:1});
    assert.equal(await fs.readFile(adFile,'utf8'), before);
  } finally {await fs.rm(tmp,{recursive:true,force:true});}
});

test('real CLI fill-only rejects existing published ID before browser creation', async () => {
  const {configPath, tmp} = await createListingWorkspace({id: 123});
  try {
    await captureStderr(() => assert.rejects(run(['node','miniclaw','publish','--fill-only','--confirm','--allow-live-browser','--workspace-mode=portable','--config='+configPath,'--ad-file='+path.join(tmp,'ads','listing','ad.yaml')], {
      createLiveSideEffects: () => assert.fail('browser opened'),
    }), /exactly one new ad/));
  } finally {await fs.rm(tmp,{recursive:true,force:true});}
});

async function connectedFixture() {
  const calls=[];
  const owned = {close: async () => {calls.push('close-owned');}};
  const unrelated = {close: async () => assert.fail('unrelated tab closed')};
  const context = {pages: () => [unrelated], newPage: async () => {calls.push('new-owned'); return owned;}, close: async () => assert.fail('context close')};
  const browser = {contexts: () => [context], close: async () => assert.fail('browser close'), disconnect: async () => {calls.push('disconnect');}};
  const plan={mode:'connect',remoteHost:'127.0.0.1',remotePort:9222,browserArgs:[],warnings:[]};
  const session=await createBrowserSession(plan,{allowLiveBrowser:true,driver:{connectCdpBrowser:async () => browser}});
  return {session,calls};
}
const attempt = () => ({ad:newAd(),adFile:'ad.yaml',raw:{price:42,content_hash:'unchanged'},relativePath:'ad.yaml',mode:AdUpdateStrategy.Replace,attempt:1,publishedAds:[]});

test('owned connected tab is handed off only after successful filling; no account requests or price mutation', async () => {
  const {session,calls}=await connectedFixture(); const ctx=attempt(); const before=structuredClone(ctx);
  const effects=await createBrowserPublishUpdateSideEffects(new Config(), {session,controller:{},loginBeforeCommands:false,fillOnly:true,
    saveAdConfig:async () => assert.fail('metadata write'), publishAdFormImpl: async (controller,ad,opts) => {
      assert.equal(opts.fillOnly,true); assert.equal(opts.saveDraft,undefined); assert.equal(opts.saveAdConfig,undefined); assert.equal(opts.recoverIdlessAdId,undefined);
      return {filled:true,adId:null,removedImageCount:0};
    }});
  await effects.publishAd(ctx); await effects.close(); await effects.close();
  assert.deepEqual(calls,['new-owned','disconnect']); assert.deepEqual(ctx,before);
});

test('failed fill closes only owned tab; launched browser/controller-only handoff is rejected', async () => {
  const {session,calls}=await connectedFixture();
  const effects=await createBrowserPublishUpdateSideEffects(new Config(), {session,controller:{},loginBeforeCommands:false,fillOnly:true,publishAdFormImpl:async () => {throw new Error('fill failed');}});
  await assert.rejects(effects.publishAd(attempt()), /fill failed/); await effects.close();
  assert.deepEqual(calls,['new-owned','close-owned','disconnect']);
  await assert.rejects(createBrowserPublishUpdateSideEffects(new Config(), {controller:{},loginBeforeCommands:false,fillOnly:true}), /connected browser/);
  let closed=0;
  await assert.rejects(createBrowserPublishUpdateSideEffects(new Config(), {controller:{},session:{mode:'launch',close:async () => closed++},loginBeforeCommands:false,fillOnly:true}), /connected browser/);
  assert.equal(closed,1);
});

test('plugin argument builder requires confirm/scope and preserves saveDraft exclusion', () => {
  const cfg={configPath:'/workspace/config.yaml',adFileOverrides:['/workspace/ad.yaml']};
  const params={confirm:true,fillOnly:true};
  const args=buildKleinanzeigenArgs('publish',params,cfg);
  assert.ok(args.includes('--fill-only')); assert.ok(args.includes('--confirm')); assert.ok(!args.some(a => a.startsWith('--ads=')));
  for (const bad of [{confirm:false},{saveDraft:true},{adIds:['2']},{selector:'all'},{selectors:['new']},{keepOld:true}]) assert.throws(() => buildKleinanzeigenArgs('publish',{...params,...bad},cfg));
  assert.throws(() => buildKleinanzeigenArgs('publish',params,{...cfg,adFileOverrides:[]}));
  assert.throws(() => buildKleinanzeigenArgs('publish',params,{...cfg,adFileOverrides:['a','b']}));
});

test('protocol accepts only a coherent filled result, never a published ID or publish count', () => {
  const base={schemaVersion:1,command:'publish',status:'filled',filledForms:1};
  const parse=v=>parseMiniclawResult(JSON.stringify(v),'publish',{exitCode:0,timedOut:false});
  assert.equal(parse(base).ok,true);
  for (const extra of [{filledForms:0},{filledForms:2},{status:'succeeded'},{savedDrafts:1},{adId:123},{counts:{changed:1,failed:0,total:1}}]) assert.equal(parse({...base,...extra}).ok,false);
});

test('real plugin tool advertises fillOnly, requires confirmation, and returns filled human-review outcome', async () => {
  const {configPath,tmp}=await createListingWorkspace({active:false}); const adFile=path.join(tmp,'ads','listing','ad.yaml'); const calls=[];
  const before=await fs.readFile(adFile,'utf8');
  try {
    const tool=createMiniclawOperationTools({configPath,adRoots:[tmp],commandRunner:async argv => {
      calls.push(argv);
      return {code:0,stdout:JSON.stringify({schemaVersion:1,command:'publish',status:'filled',filledForms:1}),stderr:''};
    }}).find(t=>t.name==='kleinanzeigen_publish');
    assert.equal(tool.parameters.properties.fillOnly.type,'boolean');
    const rejected=JSON.parse((await tool.execute('unconfirmed',{fillOnly:true,adConfigPaths:[adFile]})).content[0].text);
    assert.equal(rejected.ok,false); assert.equal(calls.length,0);
    const out=JSON.parse((await tool.execute('confirmed',{confirm:true,fillOnly:true,adConfigPaths:[adFile]})).content[0].text);
    assert.equal(out.ok,true); assert.equal(out.outcome.status,'filled'); assert.equal(out.outcome.filledForms,1);
    assert.equal(out.needsUserAction,true); assert.match(out.outcome.summary,/not submitted, saved or published/);
    assert.ok(out.nextActions[0].includes('review')); assert.ok(calls[0].includes('--fill-only'));
    assert.equal(out.outcome.counts,undefined); assert.equal(out.outcome.adId,undefined);
    assert.equal(await fs.readFile(adFile,'utf8'),before);
    const hooks=[];
    createKleinClawPluginEntry().register({pluginConfig:{adRoots:[tmp],approvalMode:'mutating'},on:(name,fn)=>hooks.push(fn),registerTool(){}});
    const approval=hooks[0]({toolName:'kleinanzeigen_publish',params:{confirm:true,fillOnly:true,adConfigPaths:[adFile]}});
    assert.ok(approval.requireApproval);
  } finally {await fs.rm(tmp,{recursive:true,force:true});}
});


test('live CLI retains the filled owned tab via its normal finally cleanup', async () => {
  const {configPath,tmp}=await createListingWorkspace(); const {session,calls}=await connectedFixture();
  const {controller,dom}=formFixture();
  try {
    const result=await captureStderr(() => run(['node','miniclaw','publish','--fill-only','--confirm','--allow-live-browser','--output=json','--workspace-mode=portable','--config='+configPath,'--ad-file='+path.join(tmp,'ads','listing','ad.yaml')], {
      createLiveSideEffects: ({config,parsed}) => {
        assert.equal(parsed.fillOnly,true);
        return createBrowserPublishUpdateSideEffects(config,{session,controller,loginBeforeCommands:false,fillOnly:parsed.fillOnly,
          // Category resolution is covered elsewhere; exercise real form core.
          publishAdFormImpl: (c,ad,opts) => publishAdForm(c,{...ad,category:null},opts),
        });
      },
    }));
    assert.equal(result.result,0); assert.equal(JSON.parse(result.stdout[0]).status,'filled');
    assert.deepEqual(calls,['new-owned','disconnect']);
    assert.equal(dom.window.document.getElementById('ad-title').value,'cli gate listing');
  } finally {dom.window.close(); await fs.rm(tmp,{recursive:true,force:true});}
});

test('fill-only errors are not retried and never report filled', async () => {
  const {configPath,tmp}=await createListingWorkspace(); let attempts=0;
  try {
    const captured=await captureStderr(() => assert.rejects(run(['node','miniclaw','publish','--fill-only','--confirm','--output=json','--workspace-mode=portable','--config='+configPath,'--ad-file='+path.join(tmp,'ads','listing','ad.yaml')], {
      sideEffects:{fetchPublishedAds:async () => assert.fail('fetch'),publishAd:async () => {attempts++; throw new Error('form interrupted');}},
    }),/form interrupted/));
    assert.equal(attempts,1); assert.equal(JSON.parse(captured.stdout[0]).status,'failed');
  } finally {await fs.rm(tmp,{recursive:true,force:true});}
});

test('fill-only plugin fails closed on a generic publish-success response', async () => {
  const {configPath,tmp}=await createListingWorkspace();
  try {
    const tool=createMiniclawOperationTools({configPath,adRoots:[tmp],commandRunner:async () => ({code:0,stdout:JSON.stringify({schemaVersion:1,command:'publish',status:'succeeded',counts:{changed:1,failed:0,total:1}}),stderr:''})}).find(t=>t.name==='kleinanzeigen_publish');
    const out=JSON.parse((await tool.execute('mismatch',{confirm:true,fillOnly:true,adConfigPaths:[path.join(tmp,'ads','listing','ad.yaml')]})).content[0].text);
    assert.equal(out.ok,false); assert.equal(out.outcome.status,'protocol_error');
  } finally {await fs.rm(tmp,{recursive:true,force:true});}
});
