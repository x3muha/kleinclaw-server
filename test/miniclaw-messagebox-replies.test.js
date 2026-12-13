import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, test } from "node:test";

import { RESULT_MARKER, runSendMessage } from "../miniclaw/dist/cli/browser-reads.js";
import { parseArgs } from "../miniclaw/dist/cli/cli-parser.js";
import {
  findMessageProblems,
  MESSAGEBOX_JS,
  normalizeMessageboxSendRequest,
} from "../miniclaw/dist/messagebox.js";

const TOKEN = "Bearer secret-gateway-token";
const CONVERSATION = {
  id: "c1",
  adId: "3210987654",
  adTitle: "Schreibtischlampe",
  role: "SELLER",
  buyerName: "Erika",
  messages: [
    {
      messageId: "m2",
      boundness: "INBOUND",
      textShort: "Würden Sie 40 € nehmen?",
      receivedDate: "2026-11-08T14:30:00.000+0100",
    },
    {
      messageId: "m1",
      boundness: "INBOUND",
      textShort: "Ist die Lampe noch da?",
      receivedDate: "2026-11-08T14:21:00.000+0100",
    },
  ],
};

async function runPageScript(request, { conversation = CONVERSATION, sendStatus = 204, sendBody = null, sendError = null } = {}) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, method: init.method ?? "GET", body: init.body ?? null, headers: init.headers });
    if (target.endsWith("/m-access-token.json")) {
      return new Response("{}", { status: 200, headers: { authorization: TOKEN } });
    }
    if (target.endsWith("/messagebox-api/view")) {
      return new Response(JSON.stringify({ user: { id: 4711 } }), { status: 200 });
    }
    if (init.method === "POST") {
      if (sendError) throw sendError;
      return new Response(sendBody, { status: sendStatus });
    }
    return new Response(JSON.stringify(conversation), { status: 200 });
  };
  try {
    // eslint-disable-next-line no-eval
    const pageFunction = (0, eval)(`(${MESSAGEBOX_JS})`);
    return { result: await pageFunction(request), calls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function sendRequest(overrides = {}) {
  return {
    action: "send",
    conversationId: "c1",
    text: "Hallo Erika, ja, sie ist noch da. Für 55 € gehört sie Ihnen.",
    afterMessageId: "m2",
    expectedAdId: "3210987654",
    minPrice: 50,
    markRead: true,
    ...overrides,
  };
}

const posts = (calls) => calls.filter((call) => call.method === "POST");

describe("message box replies in the page", () => {
  it("re-reads the conversation, sends the reply, and marks it read", async () => {
    const { result, calls } = await runPageScript(sendRequest());

    assert.deepEqual(result, { status: "sent", conversationId: "c1", adId: "3210987654", markedRead: true });
    const [reply, markRead] = posts(calls);
    assert.equal(
      reply.url,
      "https://gateway.kleinanzeigen.de/messagebox/api/users/4711/conversations/c1?warnPhoneNumber=true",
    );
    assert.deepEqual(JSON.parse(reply.body), {
      message: "Hallo Erika, ja, sie ist noch da. Für 55 € gehört sie Ihnen.",
    });
    assert.equal(reply.headers.Authorization, TOKEN);
    assert.equal(
      markRead.url,
      "https://gateway.kleinanzeigen.de/messagebox/api/users/4711/conversations/read?ids=c1",
    );
    assert.doesNotMatch(JSON.stringify(result), /secret-gateway-token/);
  });

  it("refuses when the buyer wrote something newer or it is the buyer's turn", async () => {
    const movedOn = await runPageScript(sendRequest({ afterMessageId: "m1" }));
    assert.equal(movedOn.result.reason, "conversation_moved_on");
    assert.equal(movedOn.result.newestMessageId, "m2");
    assert.equal(posts(movedOn.calls).length, 0);

    const answered = {
      ...CONVERSATION,
      messages: [
        {
          messageId: "m3",
          boundness: "OUTBOUND",
          textShort: "Ja.",
          receivedDate: "2026-11-08T15:00:00.000+0100",
        },
        ...CONVERSATION.messages,
      ],
    };
    const buyersTurn = await runPageScript(sendRequest({ afterMessageId: "m3" }), { conversation: answered });
    assert.equal(buyersTurn.result.reason, "awaiting_buyer");
    assert.equal(posts(buyersTurn.calls).length, 0);
  });

  it("refuses conversations where the account buys or that belong to another ad", async () => {
    const buyer = await runPageScript(sendRequest(), { conversation: { ...CONVERSATION, role: "BUYER" } });
    assert.equal(buyer.result.reason, "not_seller");
    const otherAd = await runPageScript(sendRequest({ expectedAdId: "1111111111" }));
    assert.equal(otherAd.result.reason, "ad_mismatch");
  });

  it("refuses all below-floor amounts except a standalone explicit rejection", async () => {
    const tooLow = await runPageScript(sendRequest({ text: "Für 45 € können Sie sie haben." }));
    assert.equal(tooLow.result.reason, "below_min_price");
    assert.match(tooLow.result.message, /45/);
    assert.equal(posts(tooLow.calls).length, 0);

    const quoting = await runPageScript(sendRequest({
      text: "40 € ist mir zu wenig. 55 € wäre okay.",
    }));
    assert.equal(quoting.result.status, "sent");

    for (const text of ["Abgemacht für 40 € gehört sie Ihnen.", "Für 20 € inklusive Versand gehört sie Ihnen.",
      "40 € ist mir zu wenig, aber abgemacht.", "55 € wäre okay. Versand kostet 4,99 € extra."]) {
      const denied = await runPageScript(sendRequest({text}));
      assert.equal(denied.result.reason, "below_min_price", text);
      assert.equal(posts(denied.calls).length, 0);
    }

    const noFloor = await runPageScript(sendRequest({ text: "Für 20 € gehört sie Ihnen.", minPrice: null }));
    assert.equal(noFloor.result.status, "sent");
  });

  it("treats a failed POST as non-retryable until reconciled without leaking the token", async () => {
    const { result } = await runPageScript(sendRequest(), { sendStatus: 400 });
    assert.deepEqual(result, {
      status: "uncertain",
      step: "send",
      httpStatus: 400,
      message: "the reply may have been sent; reconcile the conversation manually before any further send",
      retryable: false, reconcile: true,
    });
  });

  it("returns the reply context when reading a conversation", async () => {
    const { result } = await runPageScript(
      { conversationId: "c1", limit: 30, includeBuyerConversations: false },
      {
        conversation: {
          ...CONVERSATION,
          paymentAnalyticsData: { paymentId: "p1" },
          textShortTrimmed: "raw-payment-preview-secret",
          messages: [
            ...CONVERSATION.messages,
            {
              type: "PAYMENT_AND_SHIPPING_MESSAGE",
              paymentAndShippingMessageType: "BUYER_OFFER_MADE_SELLER_MESSAGE",
              offerId: "o1",
              offeredPriceInEuroCent: 4200,
              receivedDate: "2026-11-08T14:25:00.000+0100",
            },
          ],
        },
      },
    );

    assert.equal(result.newestMessageId, "m2");
    assert.equal(result.awaitingReply, true);
    assert.equal(result.conversation.preview, "[system event]");
    assert.doesNotMatch(JSON.stringify(result), /raw-payment-preview-secret/);
    assert.equal(result.latestOffer, undefined);
    assert.equal(result.paid, undefined);
    assert.doesNotMatch(JSON.stringify(result), /offeredPrice|paymentId/);
    assert.match(result.messages[1].id, /^event:\d+$/);
    assert.doesNotMatch(JSON.stringify(result), /o1|BUYER_OFFER_MADE|offerId|paymentAndShipping/);
  });
});

describe("reply content checks", () => {
  it("flags contact data, links, and account numbers but not prices or dates", () => {
    assert.deepEqual(
      findMessageProblems("Abholung am 08.11.2026 um 18:30, 1.250 € VB, Maße 40 x 25 cm."),
      [],
    );
    for (const [text, label] of [
      ["Ruf mich an: 0151 23456789", /phone number/],
      ["Meine Nummer +49 151 2345678", /phone number/],
      ["Schreib an max@example.de", /email address/],
      ["Siehe https://example.com/zahlung", /link/],
      ["Bezahlen über kleinanzeigen-sicher.de", /link/],
      ["IBAN DE89 3704 0044 0532 0130 00", /IBAN|long number/],
      ["de89 3704 0044 0532 0130 00", /IBAN/],
      ["Kontonummer 1234 5678 BLZ 12345678", /bank account/],
      ["Kontonummer1234 5678 BLZ12345678", /bank account/],
      ["0151.23456789", /phone number/],
      ["example.app/payment", /link/],
    ]) {
      assert.match(findMessageProblems(text).join("; "), label, text);
    }
    assert.match(findMessageProblems("  ").join(), /empty/);
    assert.match(findMessageProblems("x".repeat(1001)).join(), /longer than 1000/);
  });

  it("validates send requests before a browser opens", () => {
    const valid = {
      conversationId: "c1:2:3",
      text: " Hallo! ",
      afterMessageId: "m2",
      expectedAdId: "3210987654",
      minPrice: 50,
      markRead: true,
    };
    assert.equal(normalizeMessageboxSendRequest(valid).text, "Hallo!");
    assert.throws(() => normalizeMessageboxSendRequest({ ...valid, afterMessageId: "" }), /newest message/);
    assert.throws(() => normalizeMessageboxSendRequest({ ...valid, expectedAdId: "abc" }), /ad id/);
    assert.throws(
      () => normalizeMessageboxSendRequest({ ...valid, text: "0151 23456789" }),
      /reply not sent: .*phone/,
    );
  });
});

describe("miniclaw send-message command", () => {
  async function captureConsole(run) {
    const stdout = [];
    const stderr = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => stdout.push(args.join(" "));
    console.error = (...args) => stderr.push(args.join(" "));
    try {
      return { code: await run(), stdout, stderr };
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  }

  it("passes a complete request to the page and refuses an incomplete one", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-reply-"));
    t.after(() => fs.rm(dir, {recursive: true, force: true}));
    const adFile = path.join(dir, "ad.yaml");
    await fs.writeFile(adFile, "id: 3210987654\nprice: 50\n");
    let evaluated = null;
    const openSession = async () => ({
      page: {
        url: "about:blank",
        async goto(url) {
          this.url = url;
        },
        async evaluate(_script, request) {
          evaluated = request;
          return {
            status: "sent",
            conversationId: request.conversationId,
            adId: request.expectedAdId,
            markedRead: true,
          };
        },
      },
      async close() {},
    });
    const argv = [
      "node", "miniclaw", "send-message", "--allow-live-browser", "--confirm", "--ad-file=" + adFile, "--conversation=c1:2:3",
      "--text=Hallo Erika, ja.", "--after=m2", "--ad-id=3210987654", "--min-price=50", "--mark-read",
    ];

    const { code, stdout } = await captureConsole(() => runSendMessage(parseArgs(argv), null, openSession));

    assert.equal(code, 0);
    const line = stdout.find((entry) => entry.startsWith(RESULT_MARKER));
    assert.equal(JSON.parse(line.slice(RESULT_MARKER.length)).status, "sent");
    assert.deepEqual(evaluated, {
      action: "send",
      conversationId: "c1:2:3",
      text: "Hallo Erika, ja.",
      afterMessageId: "m2",
      expectedAdId: "3210987654",
      minPrice: 50,
      markRead: true,
    });

    const missing = await captureConsole(() =>
      runSendMessage(
        parseArgs(argv.filter((arg) => !arg.startsWith("--after"))),
        null,
        async () => assert.fail("must not open a browser"),
      ));
    assert.equal(missing.code, 2);
  });
});


test('direct send refuses missing confirmation/local scope before opening browser', async () => {
  const noBrowser = async () => assert.fail('must not open browser');
  const original = console.error; console.error = () => {};
  try {
    assert.equal(await runSendMessage(parseArgs(['node', 'miniclaw', 'send-message', '--allow-live-browser']), null, noBrowser), 2);
    assert.equal(await runSendMessage(parseArgs(['node', 'miniclaw', 'send-message', '--allow-live-browser', '--confirm']), null, noBrowser), 2);
  } finally { console.error = original; }
});

test('unknown directions/system events cannot authorize a reply', async () => {
  const conversation = {...CONVERSATION, messages: [...CONVERSATION.messages, {messageId:'m3', textShort:'system', boundness:'UNKNOWN', receivedDate:'2026-11-08T16:00:00.000+0100'}]};
  const {result, calls} = await runPageScript(sendRequest({afterMessageId:'m3'}), {conversation});
  assert.equal(result.status, 'refused');
  assert.equal(posts(calls).length, 0);
});

test('site warnings at any nested wrapper block all POSTs and expose only a neutral indicator', async () => {
  const warning = [{type: 'FRAUD', message: 'Do not continue ' + TOKEN}];
  for (const extra of [
    {contentWarnings: warning},
    {data: {result: {payload: {contentWarnings: warning}}}},
    {messages: CONVERSATION.messages.map(m => ({...m, unichatMessage: {payload: {contentWarnings: warning}}}))},
    {contentWarnings: {unexpected: TOKEN}},
  ]) {
    const conversation = {...CONVERSATION, ...extra};
    const denied = await runPageScript(sendRequest(), {conversation});
    assert.equal(denied.result.reason, 'content_warning');
    assert.deepEqual(denied.result.contentWarnings, ['site_warning']);
    assert.equal(posts(denied.calls).length, 0);
    const read = await runPageScript({conversationId:'c1', limit:30}, {conversation});
    assert.deepEqual(read.result.contentWarnings, ['site_warning']);
    assert.equal(read.result.awaitingReply, false);
    assert.equal(posts(read.calls).length, 0, 'reads never mark read');
    assert.doesNotMatch(JSON.stringify([denied.result, read.result]), /FRAUD|Do not continue|secret-gateway-token/);
  }
  assert.equal((await runPageScript(sendRequest(), {conversation:{...CONVERSATION, contentWarnings:[]}})).result.status, 'sent');
});

test('latest-message gate compares instants across zones, not timestamp strings', async () => {
  const conversation = {...CONVERSATION, messages: [
    {messageId:'old', boundness:'INBOUND', textShort:'Old', receivedDate:'2026-11-08T10:00:00+0100'},
    {messageId:'new', boundness:'INBOUND', textShort:'New', receivedDate:'2026-11-08T09:30:00Z'},
  ]};
  const stale = await runPageScript(sendRequest({afterMessageId:'old'}), {conversation});
  assert.equal(stale.result.reason, 'conversation_moved_on');
  assert.equal(stale.result.newestMessageId, 'new');
  assert.equal(posts(stale.calls).length, 0);
  const read = await runPageScript({conversationId:'c1', limit:30}, {conversation});
  assert.deepEqual(read.result.messages.map(m => m.id), ['old','new']);
  assert.equal(read.result.newestMessageId, 'new');
  assert.equal((await runPageScript(sendRequest({afterMessageId:'new'}), {conversation})).result.status, 'sent');
});

test('missing, invalid, impossible, local and tied timestamps cannot authorize a send', async () => {
  for (const receivedDate of [null, '', 'not-a-date', '2026-02-30T12:00:00Z',
    '2026-11-08T14:30:00', '2026-11-08T14:30:00+1500', CONVERSATION.messages[1].receivedDate]) {
    const conversation = {...CONVERSATION, messages: [{...CONVERSATION.messages[0], receivedDate}, CONVERSATION.messages[1]]};
    const denied = await runPageScript(sendRequest(), {conversation});
    assert.equal(denied.result.reason, 'invalid_message_order', String(receivedDate));
    assert.equal(posts(denied.calls).length, 0);
    const read = await runPageScript({conversationId:'c1', limit:30}, {conversation});
    assert.equal(read.result.newestMessageId, null);
    assert.equal(read.result.awaitingReply, false);
  }
});

test('a started send with a lost or non-JSON response is uncertain, never blindly retried', async () => {
  for (const scenario of [
    {sendStatus:200, sendBody:'<html>sent ' + TOKEN + '</html>'},
    {sendError:new Error(TOKEN)},
    {sendError:new DOMException(TOKEN, 'TimeoutError')},
  ]) {
    const {result, calls} = await runPageScript(sendRequest(), scenario);
    assert.equal(result.status, 'uncertain');
    assert.equal(result.retryable, false);
    assert.equal(result.reconcile, true);
    assert.equal(posts(calls).length, 1, 'no mark-read or retry after uncertainty');
    assert.doesNotMatch(JSON.stringify(result), /secret-gateway-token|<html>/);
  }
});

test('a warning returned by the POST is preserved but cannot be treated as a confirmed send', async () => {
  const {result, calls} = await runPageScript(sendRequest(), {sendStatus:200,
    sendBody:JSON.stringify({data:{contentWarnings:[{type:'FRAUD', message:TOKEN}]}})});
  assert.equal(result.status, 'uncertain');
  assert.equal(result.retryable, false);
  assert.equal(result.reconcile, true);
  assert.deepEqual(result.contentWarnings, ['site_warning']);
  assert.equal(posts(calls).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /FRAUD|secret-gateway-token/);
});
