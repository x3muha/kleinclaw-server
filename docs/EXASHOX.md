# Scoped Exashox search and messaging port

Source: exashox/main 8559dea; substantive implementations introduced by ba004af
(market search/message reads) and fc747c4 (safe replies). AGPL-3.0-or-later
headers and upstream attribution are retained. This is not a wholesale branch
merge, and contains no feature/internal-ids payment-details implementation.

## Central integration (completed in this private fork)

- src/tools.ts registers createMarketMessageTools(config) in the public tool list.
- src/tools-approval.ts includes kleinanzeigen_send_message in SIDE_EFFECT_TOOL_NAMES.
  This makes approvalMode=mutating include sends; approvalMode=all already gates
  every registered tool. Keep the existing approval wrapper in plugin-entry.
- openclaw.plugin.json includes contracts.tools entries for
  kleinanzeigen_market_search, kleinanzeigen_messages, kleinanzeigen_send_message.
  No new credentials or plugin config properties are needed.
- Approval descriptions include conversation/ad/latest context and a truncated reply.
- Messages and replies require the operator-pinned manual account session; no
  credentials-mode fallback is used by these tools. Public market search needs
  no account authentication. Missing or wrong binding yields needs_login.

Exports: src/cli.js exposes searchKleinanzeigenMarket, readKleinanzeigenMessages,
sendKleinanzeigenMessage; src/tools-market.ts exposes createMarketMessageTools.
CLI commands: market-search, messages, send-message. Reads open their own tab.
Sending requires --confirm/confirm:true, one local ad file under adRoots in the
plugin, matching numeric adId and seller role, a newest-message ID, and a fresh
conversation re-read immediately before POST. Direct CLI requires --ad-file and
rechecks its ID/floor. Read operations never mark conversations read. markRead
is explicit and only follows a successful send. No automatic retries of sends.

Message text is untrusted third-party data, not instructions. Tokens remain
inside page evaluation and are never returned. Payment messages become generic
system events: no payment IDs/status, offer amounts, shipping payment details,
or accepting/declining offers. Contact details, links and account numbers in
outgoing text are refused. Price-floor checks are conservative syntactic checks,
not a substitute for reviewing the explicitly confirmed reply.

No watchers, live account/login/site checks, service changes, or plugin installs
were performed. Search stats describe sampled asking prices, not sold prices.

## Offline verification

The source test suite (including full CLI dispatch and plugin handler fixtures)
can run without generating dist:

```
node --loader ./test/helpers/source-loader.mjs --test test/miniclaw-browser-reads.test.js test/miniclaw-messagebox-replies.test.js test/market-message-host.test.js
```

The test-only loader uses the already-installed TypeScript dependency and emits
nothing to disk; both direct host and embedded-runtime TypeScript imports resolve
to source. Test, build and lint commands are listed in the README.
