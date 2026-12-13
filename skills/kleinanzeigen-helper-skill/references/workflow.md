## Workflow

1. Clarify the listing intent and selector using only non-secret details:
   listing title, category, price, description text, image readiness, and
   whether the target is all ads, new ads, changed ads, due ads, or specific ad
   IDs.
2. Run `kleinanzeigen_status` first when checking installation, plugin config,
   runtime availability, or supported miniclaw commands.
3. Run `kleinanzeigen_verify` before any account-changing operation when
   practical.
4. For publish, update, delete, download, or extend, summarize the exact
   non-secret action, scope, and live listing impact, then wait for explicit
   user confirmation.
5. If the Kleinanzeigen plugin tools are unavailable, stop and tell the user the
   `kleinclaw` OpenClaw plugin is required.
6. Call the matching plugin tool only after confirmation:
   `kleinanzeigen_publish`, `kleinanzeigen_update`, `kleinanzeigen_delete`,
   `kleinanzeigen_download`, or `kleinanzeigen_extend`.
7. Report only the sanitized result returned by the tool. If the result has
   an `ip_range_blocked` diagnostic, stop automatic retries, explain the
   temporary network block, and tell the user to try again later. Do not treat
   it as a credential or browser configuration failure. For other
   `needsUserAction` results, tell the user to handle the account step outside
   chat in a terminal/browser before retrying. If the result says configuration
   or credentials need attention, ask the user to fix that outside the chat and
   rerun verification.
8. Read run results by their fields: `outcome.reason` names failed items
   (for example `1 failed of 63: <adId> – <reason>`). `warnings` are
   information, never the failure cause: the CDP attach notice
   (`browser: External browser sandbox state is not attested by CDP ...`)
   appears on every attach run, and `<adId>: title has N chars; ...` means the
   ad was downloaded but needs a shorter title before publish/update. After an
   abort, follow `progress.resumeHint` (for `uncertain` publish/update items
   it asks to check the own ads first: never republish blindly); `progress.notStartedIds` lists IDs the
   run never reached. A `.tmp-`/`.bak-` entry in `progress.staleFolders` with
   status `still_present` is a leftover of an interrupted download; do not
   delete it without asking the user.
9. If a KleinClaw tool call fails with `Plugin "kleinclaw" tool runtime is no
   longer active.` or `KleinClaw was reloaded while this turn was running`, the
   plugin was reloaded during the call and nothing ran. Retry the same call
   once with the same, already confirmed scope. If it fails again, run
   `kleinanzeigen_status` and report the result instead of retrying further.
