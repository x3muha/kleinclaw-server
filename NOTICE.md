# Notices and credits

KleinClaw Server is a community fork. It is licensed under the
GNU Affero General Public License v3.0 or later (see `LICENSE`), like the
projects it is built on. All original copyright and license headers are retained.

## Built on

- **KleinClaw** by Ilya Zarubin ([@ilyaZar](https://github.com/ilyaZar)) —
  <https://github.com/ilyaZar/kleinclaw>. This fork is based on upstream v0.3.0;
  the OpenClaw plugin, the embedded `miniclaw` runtime and most of the code come
  from there.
- **kleinanzeigen-bot** by Sebastian Thomschke and contributors
  ([Second-Hand-Friends](https://github.com/Second-Hand-Friends/kleinanzeigen-bot)) —
  the original automation that `miniclaw` is derived from.

## Ported contributions

- **Denis R** ([@denrzh](https://github.com/denrzh)) — saving new ads as
  Kleinanzeigen site drafts (`saveDraft`), from
  <https://github.com/denrzh/kleinclaw> (branch `feat/save-draft`, upstream PR #97).
- **exashox** ([@exashox](https://github.com/exashox)) — marketplace search with
  price statistics, reading and confirmed answering of messages, fill-only form
  mode, stable internal ad IDs and related tests, from
  <https://github.com/exashox/kleinclaw>. These were ported selectively onto
  upstream v0.3.0, not merged wholesale (see `docs/EXASHOX.md`).

## Changes in this fork

Modifications © 2026 x3muha ([@x3muha](https://github.com/x3muha)), see
`CHANGELOG.md`; an overview is in `README.md` ("Differences from upstream KleinClaw" / "Unterschiede zum Original"). Highlights: server/headless-browser operation (attach to a running
browser via CDP), safe config initialisation, structured progress and error
reporting for live runs (resume hints, uncertain results instead of blind retries),
current Kleinanzeigen confirmation-page detection for publish/update, verified DHL
carrier selection, faster downloads, and plugin reload hand-over.

This project is not affiliated with or endorsed by Kleinanzeigen.
Use it responsibly and in line with the Kleinanzeigen terms of use.
