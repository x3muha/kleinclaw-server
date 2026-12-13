/*
 * SPDX-FileCopyrightText: © KleinClaw contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Access to the Kleinanzeigen message box from a logged-in page.
 *
 * The web app reads conversations from gateway.kleinanzeigen.de with a bearer
 * token that www.kleinanzeigen.de/m-access-token.json hands out in its
 * `authorization` response header, scoped to the user id from
 * /messagebox-api/view. Replies are a POST to the conversation, marking as read
 * a POST to /conversations/read. The script below runs inside a
 * www.kleinanzeigen.de page, so the session cookies apply; the token never
 * leaves the page. Reading a conversation does not mark it as read.
 *
 * Accepting or declining "Direkt kaufen" price offers is deliberately not
 * supported: it commits real money and stays with the account owner.
 */

export interface MessageboxRequest {
  /** Read one conversation instead of the list. */
  conversationId?: string | null;
  /** Conversations (list) or latest messages (one conversation) to return. */
  limit?: number;
  /** Also list conversations where the account is the buyer. */
  includeBuyerConversations?: boolean;
}

export interface MessageboxSendRequest {
  action: "send";
  conversationId: string;
  text: string;
  /** Newest message the reply answers; the send is refused if anything is newer. */
  afterMessageId: string;
  /** The conversation must be about this ad. */
  expectedAdId: string;
  /** Lowest price the reply may name, in euros; only explicit rejections are exempt. */
  minPrice: number | null;
  markRead: boolean;
}

export interface MessageboxConversationSummary {
  contentWarnings?: ["site_warning"];
  id: string;
  adId: string | null;
  adTitle: string;
  adStatus: string | null;
  role: "seller" | "buyer" | null;
  counterpart: string;
  unread: boolean;
  unreadCount: number;
  lastActivity: string | null;
  preview: string;
}

export interface MessageboxMessage {
  id: string | null;
  direction: "in" | "out" | "system";
  at: string | null;
  text: string;
  attachments: number;
}

export type MessageboxResult =
  | { status: "not_logged_in" }
  | { status: "error"; step: string; httpStatus: number | null; message: string }
  | {
    status: "ok";
    mode: "list";
    total: number | null;
    skippedBuyerConversations: number;
    conversations: MessageboxConversationSummary[];
    contentWarnings?: ["site_warning"];
  }
  | {
    status: "ok";
    mode: "conversation";
    conversation: MessageboxConversationSummary;
    messages: MessageboxMessage[];
    truncated: boolean;
    newestMessageId: string | null;
    awaitingReply: boolean;
    contentWarnings?: ["site_warning"];

  };

export type MessageboxSendResult =
  | { status: "not_logged_in" }
  | { status: "error"; step: string; httpStatus: number | null; message: string }
  | {
    status: "refused";
    reason: "not_seller" | "ad_mismatch" | "conversation_moved_on" | "awaiting_buyer" | "below_min_price" | "content_warning" | "invalid_message_order";
    contentWarnings?: ["site_warning"];
    message: string;
    newestMessageId?: string | null;
    recentMessages?: MessageboxMessage[];
  }
  | { status: "uncertain"; step: "send"; httpStatus: number | null; message: string; retryable: false; reconcile: true; contentWarnings?: ["site_warning"] }
  | { status: "sent"; conversationId: string; adId: string | null; markedRead: boolean };

export const MESSAGEBOX_MAX_LIST = 100;
export const MESSAGEBOX_MAX_MESSAGES = 100;
export const MESSAGE_MAX_CHARS = 1000;

/**
 * Page function for reading (default) and sending (`action: "send"`); call it
 * with a {@link MessageboxRequest} or a {@link MessageboxSendRequest}.
 */
export const MESSAGEBOX_JS = String.raw`async (request) => {
  const GATEWAY = "https://gateway.kleinanzeigen.de";
  const PAGE_SIZE = 30;
  const fail = (step, httpStatus, message) => ({ status: "error", step, httpStatus, message });
  const refuse = (reason, message, extra) => Object.assign({ status: "refused", reason, message }, extra || {});
  const str = (value) => (value === undefined || value === null ? "" : String(value));

  let tokenResponse;
  try {
    tokenResponse = await fetch("/m-access-token.json", { credentials: "include" });
  } catch (error) {
    return fail("access-token", null, "message box request failed");
  }
  const authorization = tokenResponse.headers.get("authorization");
  if (!authorization) {
    return { status: "not_logged_in" };
  }

  let userId;
  try {
    const view = await fetch("/messagebox-api/view", {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!view.ok) {
      return fail("user-context", view.status, "message box user context not available");
    }
    const body = await view.json();
    userId = body && body.user && body.user.id;
  } catch (error) {
    return fail("user-context", null, "message box request failed");
  }
  if (userId === undefined || userId === null || !/^\d+$/.test(String(userId))) {
    return fail("user-context", null, "message box user context contained no user id");
  }

  const gateway = async (path, step, init) => {
    const response = await fetch(GATEWAY + "/messagebox/api/users/" + userId + path, Object.assign({
      headers: { Authorization: authorization, Accept: "application/json" },
    }, init || {}));
    if (!response.ok) {
      throw { step, httpStatus: response.status };
    }
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (step === "send" && hasWarnings(body)) throw { step, httpStatus: response.status, siteWarning: true };
    return body;
  };
  const post = (path, step, body) => gateway(path, step, {
    method: "POST",
    headers: Object.assign(
      { Authorization: authorization, Accept: "application/json" },
      body === undefined ? {} : { "Content-Type": "application/json" },
    ),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // Inspect nested API wrappers/messages, but never export warning payloads:
  // even a warning's message/type may contain credentials or personal data.
  const hasWarnings = (value) => {
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key, child]) => {
      if (key === "contentWarnings" && child != null && child !== false) {
        if (typeof child !== "object") return Boolean(child);
        if (Array.isArray(child)) return child.length > 0;
        return Object.keys(child).length > 0;
      }
      return hasWarnings(child);
    });
  };
  const warningIndicator = (value) => hasWarnings(value) ? { contentWarnings: ["site_warning"] } : {};
  const isPaymentEvent = (entry) => Boolean(entry && typeof entry === "object" && (
    [entry.type, entry.messageType, entry.lastMessageType, entry.previewMessageType]
      .some((type) => /PAYMENT|SHIPPING|OFFER/.test(str(type).toUpperCase())) ||
    entry.offerId != null || entry.paymentAndShippingMessageType != null ||
    // A detail response may put the preview text at the conversation level
    // and its event discriminator only in the messages array. Scrub conservatively.
    (Array.isArray(entry.messages) && entry.messages.some(isPaymentEvent)) ||
    ["lastMessage", "latestMessage", "previewMessage", "unichatMessage", "payload", "content", "data"]
      .some((key) => isPaymentEvent(entry[key]))
  ));
  // Require a complete ISO instant with an explicit zone. Date.parse alone
  // accepts local times and normalizes impossible calendar dates.
  const instant = (value) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})$/.exec(str(value));
    if (!m) return null;
    const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
    const calendar = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (year < 100 || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 ||
        calendar.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
    if (m[8] !== "Z") {
      const zone = m[8].slice(1).replace(":", "");
      if (Number(zone.slice(0, 2)) > 14 || Number(zone.slice(2)) > 59 ||
          (Number(zone.slice(0, 2)) === 14 && Number(zone.slice(2)) !== 0)) return null;
    }
    const parsed = Date.parse(str(value));
    return Number.isFinite(parsed) ? parsed : null;
  };
  const summarize = (entry) => {
    const role = str(entry.role).toUpperCase();
    return {
      id: str(entry.id),
      adId: entry.adId === undefined || entry.adId === null ? null : str(entry.adId),
      adTitle: str(entry.adTitle),
      adStatus: entry.adStatus ? str(entry.adStatus) : null,
      role: role === "SELLER" ? "seller" : role === "BUYER" ? "buyer" : null,
      counterpart: role === "SELLER" ? str(entry.buyerName) : str(entry.sellerName),
      unread: Boolean(entry.unread) || Number(entry.unreadMessagesCount || 0) > 0,
      unreadCount: Number(entry.unreadMessagesCount || 0),
      lastActivity: entry.receivedDate ? str(entry.receivedDate) : null,
      preview: isPaymentEvent(entry) ? "[system event]" : str(entry.textShortTrimmed || entry.textShort || "").slice(0, 160),
      ...warningIndicator(entry),
    };
  };

  const longestText = (message) => {
    const content = message.unichatMessage && message.unichatMessage.payload &&
      message.unichatMessage.payload.content;
    return [message.textShort, content && content.text, message.text]
      .map(str)
      .reduce((longest, value) => (value.length > longest.length ? value : longest), "")
      .trim();
  };

  const conversationMessages = (detail) => (Array.isArray(detail.messages) ? detail.messages : [])
    .map((message, index) => {
      const isOffer = isPaymentEvent(message);
      const boundness = str(message.boundness).toUpperCase();
      const at = message.receivedDate ? str(message.receivedDate) : null;
      return {
        id: isOffer ? "event:" + index : message.messageId ? str(message.messageId)
          : at ? "at:" + at : null,
        direction: isOffer ? "system" : boundness === "OUTBOUND" ? "out" : boundness === "INBOUND" ? "in" : "system",
        at,
        text: isOffer ? "[system event]" : longestText(message),
        attachments: !isOffer && Array.isArray(message.attachments) ? message.attachments.length : 0,

      };
    })
    // The API returns blank inbound entries next to one's own messages.
    .filter((message) => message.text || message.attachments)
    .sort((a, b) => (instant(a.at) ?? -Infinity) - (instant(b.at) ?? -Infinity));

  const validOrder = (detail, all) => {
    const times = (Array.isArray(detail.messages) ? detail.messages : []).map((m) => instant(m.receivedDate));
    return all.length > 0 && times.every((t) => t !== null) &&
      new Set(times).size === times.length && all.every((m) => m.id) &&
      new Set(all.map((m) => m.id)).size === all.length;
  };

  // Shipping words and buyer quotations never exempt an offered price.
  const AMOUNT = /(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(?:€|euro\b|eur\b)/gi;
  const amountsIn = (text) => {
    const amounts = [];
    for (const match of String(text).matchAll(AMOUNT)) {
      const before = String(text).slice(0, match.index);
      const after = String(text).slice(match.index + match[0].length);
      // Only a standalone, explicit rejection clause is safe to quote.
      // No positive words or additional offers may occur in that clause.
      if (/(?:^|[.!?;]\s*)\s*$/.test(before) &&
          /^\s+(?:ist|sind)\s+(?:mir\s+)?zu\s+wenig\s*(?:[.!?;]|$)/i.test(after)) continue;
      amounts.push(Number(match[1].replace(/\./g, "")) + (match[2] ? Number(match[2].padEnd(2, "0")) / 100 : 0));
    }
    return amounts;
  };
  let sendStarted = false;

  try {
    if (request.action === "send") {
      const detail = await gateway(
        "/conversations/" + encodeURIComponent(request.conversationId) + "?contentWarnings=true",
        "conversation",
      );
      if (hasWarnings(detail)) {
        return refuse("content_warning", "the site reports a content warning; review it manually before continuing", warningIndicator(detail));
      }
      const conversation = summarize(detail);
      if (conversation.role !== "seller") {
        return refuse("not_seller", "replies are only sent in conversations about the account's own ads");
      }
      if (conversation.adId !== request.expectedAdId) {
        return refuse("ad_mismatch", "the conversation is about a different ad");
      }
      const all = conversationMessages(detail);
      const newest = all.length ? all[all.length - 1] : null;
      const recentMessages = all.slice(-5);
      if (!validOrder(detail, all)) {
        return refuse("invalid_message_order", "message timestamps or identifiers are missing, invalid or ambiguous; review manually");
      }
      if (!newest || newest.id !== request.afterMessageId) {
        return refuse("conversation_moved_on", "the conversation has newer messages; read it again", {
          newestMessageId: newest ? newest.id : null,
          recentMessages,
        });
      }
      if (newest.direction !== "in") {
        return refuse("awaiting_buyer", "the latest message is not an inbound buyer message; read and review it manually", {
          newestMessageId: newest.id,
          recentMessages,
        });
      }
      if (typeof request.minPrice === "number") {
        const tooLow = amountsIn(request.text).filter((value) => value < request.minPrice);
        if (tooLow.length) {
          return refuse(
            "below_min_price",
            "the reply names " + tooLow.join(", ") + " EUR, below the minimum price for this ad",
          );
        }
      }
      sendStarted = true;
      await post(
        "/conversations/" + encodeURIComponent(request.conversationId) + "?warnPhoneNumber=true",
        "send",
        { message: request.text },
      );
      let markedRead = false;
      if (request.markRead) {
        try {
          await post("/conversations/read?ids=" + encodeURIComponent(request.conversationId), "mark-read");
          markedRead = true;
        } catch {
          // The reply is out; an unread marker is not worth failing for.
        }
      }
      return { status: "sent", conversationId: request.conversationId, adId: conversation.adId, markedRead };
    }

    if (request.conversationId) {
      const detail = await gateway(
        "/conversations/" + encodeURIComponent(request.conversationId) + "?contentWarnings=true",
        "conversation",
      );
      const all = conversationMessages(detail);
      const messages = all.slice(-request.limit);
      const newest = all.length ? all[all.length - 1] : null;
      return {
        status: "ok",
        mode: "conversation",
        conversation: summarize(detail),
        messages,
        truncated: messages.length < all.length,
        newestMessageId: validOrder(detail, all) && newest ? newest.id : null,
        awaitingReply: Boolean(!hasWarnings(detail) && validOrder(detail, all) && newest && newest.direction === "in"),
        ...warningIndicator(detail),

      };
    }

    const conversations = [];
    let skippedBuyerConversations = 0;
    let total = null;
    let listHasWarnings = false;
    for (let page = 0; page < 20 && conversations.length < request.limit; page += 1) {
      const body = await gateway("/conversations?page=" + page + "&size=" + PAGE_SIZE, "conversations");
      listHasWarnings = listHasWarnings || hasWarnings(body);
      const entries = Array.isArray(body && body.conversations) ? body.conversations : [];
      if (body && body._meta && typeof body._meta.numFound === "number") {
        total = body._meta.numFound;
      }
      for (const entry of entries) {
        const summary = summarize(entry);
        if (summary.role === "buyer" && !request.includeBuyerConversations) {
          skippedBuyerConversations += 1;
          continue;
        }
        if (conversations.length < request.limit) {
          conversations.push(summary);
        }
      }
      const pageSize = (body && body._meta && body._meta.pageSize) || PAGE_SIZE;
      if (entries.length < pageSize || (total !== null && (page + 1) * pageSize >= total)) {
        break;
      }
    }
    return { status: "ok", mode: "list", total, skippedBuyerConversations, conversations,
      ...(listHasWarnings ? { contentWarnings: ["site_warning"] } : {}) };
  } catch (error) {
    if (sendStarted) {
      return { status: "uncertain", step: "send", httpStatus: error && error.httpStatus || null,
        message: "the reply may have been sent; reconcile the conversation manually before any further send",
        retryable: false, reconcile: true,
        ...(error && error.siteWarning ? { contentWarnings: ["site_warning"] } : {}) };
    }
    if (error && error.step) {
      return fail(error.step, error.httpStatus, "message box request failed");
    }
    return fail("gateway", null, "message box request failed");
  }
}`;

/** @deprecated Same script as {@link MESSAGEBOX_JS}; kept for readers of 0.4.0. */
export const MESSAGEBOX_READ_JS = MESSAGEBOX_JS;

const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9:_-]{3,100}$/;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9:@._+-]{1,200}$/;

const PHONE_SEPARATORS = String.raw`[\s\-/(). ]`;
const MESSAGE_CHECKS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(String.raw`(?:\+|00)\d{1,3}${PHONE_SEPARATORS}*\d(?:${PHONE_SEPARATORS}*\d){6,}`), "a phone number"],
  // A dotted local phone is still contact data; exclude complete date tokens.
  [/\b0\d{2,}[\s\-/(). ]*\d(?:[\s\-/(). ]*\d){5,}/, "a phone number"],
  [/\d{9,}/, "a long number (phone or account number)"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "an email address"],
  [/\bhttps?:\/\/|\bwww\.|\b(?:[a-z0-9-]+\.)+[a-z]{2,63}\b/i, "a link"],
  [/\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){11,30}\b/i, "an IBAN"],
  [/\b(?:kontonummer|konto(?:\s*nr\.?)?|blz|bankleitzahl|bic|swift)\s*[:=]?\s*(?:[A-Z]{6,11}|\d[\d\s.-]{3,})/i, "bank account data"],
];

/**
 * Reasons a reply must not go out unattended: contact data, links, and
 * account numbers are what scams and accidental oversharing look like.
 */
export function findMessageProblems(text: string): string[] {
  const problems: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) {
    problems.push("the reply is empty");
  }
  if (trimmed.length > MESSAGE_MAX_CHARS) {
    problems.push(`the reply is longer than ${MESSAGE_MAX_CHARS} characters`);
  }
  for (const [pattern, label] of MESSAGE_CHECKS) {
    if (pattern.test(trimmed) && !problems.includes(`the reply contains ${label}`)) {
      problems.push(`the reply contains ${label}`);
    }
  }
  return problems;
}

export function normalizeMessageboxRequest(request: MessageboxRequest): Required<MessageboxRequest> {
  const conversationId = request.conversationId?.trim() || null;
  if (conversationId !== null && !CONVERSATION_ID_PATTERN.test(conversationId)) {
    throw new Error("conversation id must contain only letters, digits, ':', '_' or '-'");
  }
  if (request.limit !== undefined && (!Number.isFinite(request.limit) || !Number.isInteger(request.limit))) {
    throw new Error("limit must be a finite whole number");
  }
  const max = conversationId ? MESSAGEBOX_MAX_MESSAGES : MESSAGEBOX_MAX_LIST;
  const limit = Math.min(Math.max(Math.trunc(request.limit ?? (conversationId ? 30 : 20)), 1), max);
  return {
    conversationId,
    limit,
    includeBuyerConversations: request.includeBuyerConversations === true,
  };
}

export function normalizeMessageboxSendRequest(
  request: Omit<MessageboxSendRequest, "action">,
): MessageboxSendRequest {
  const conversationId = request.conversationId?.trim() ?? "";
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    throw new Error("conversation id must contain only letters, digits, ':', '_' or '-'");
  }
  const afterMessageId = request.afterMessageId?.trim() ?? "";
  if (!MESSAGE_ID_PATTERN.test(afterMessageId)) {
    throw new Error("the id of the newest message the reply answers is required");
  }
  const expectedAdId = request.expectedAdId?.trim() ?? "";
  if (!/^\d{6,15}$/.test(expectedAdId)) {
    throw new Error("the numeric ad id of the conversation is required");
  }
  const text = request.text?.trim() ?? "";
  const problems = findMessageProblems(text);
  if (problems.length) {
    throw new Error(`reply not sent: ${problems.join("; ")}`);
  }
  if (request.minPrice !== null && (!Number.isFinite(request.minPrice) || request.minPrice < 0)) {
    throw new Error("minimum price must be a non-negative number");
  }
  return {
    action: "send",
    conversationId,
    text,
    afterMessageId,
    expectedAdId,
    minPrice: request.minPrice,
    markRead: request.markRead,
  };
}
