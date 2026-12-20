const CONFIG_SCHEMA_URL = "miniclaw://schemas/config.schema.json";

export const VERSION = "1.0.0";

export const DEFAULT_CONFIG = `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}
ad_files:
  - "./**/ad_*.{json,yml,yaml}"

ad_defaults:
  active: true
  type: OFFER
  description_prefix: ""
  description_suffix: ""
  price_type: NEGOTIABLE
  shipping_type: SHIPPING
  sell_directly: false
  images: []
  contact:
    name: ""
    street: ""
    zipcode: ""
    location: ""
    phone: ""
  republication_interval: 7

categories: {}

browser:
  arguments: []
  binary_location: ""
  extensions: []
  use_private_window: true
  user_data_dir: ""
  profile_name: ""

login:
  username: "changeme"
  password: "changeme"
`;

export function usage(): string {
  return `Usage: miniclaw COMMAND [OPTIONS]

Commands:
  market-search - read real search results and asking-price statistics
  messages - read conversations without marking them read
  send-message - explicitly confirmed reply for a selected local ad
  publish  - (re-)publishes ads
  verify   - verifies the configuration files
  delete   - deletes ads
  update   - updates published ads
  extend   - extends ads within the 8-day window before expiry
  download - downloads one or multiple ads
  update-content-hash - recalculates each ad's content_hash
  create-config - creates a new default configuration file
  diagnose - diagnoses browser connection issues
  --
  help     - displays this help
  version  - displays the application version

Options:
  --ads=all|due|new|changed|<id(s)>
  --force
  --keep-old
  --save-draft (publish only; with --ad-file: save new ads as site drafts)
  --fill-only --confirm (publish only; exactly one new --ad-file; connected browser; leaves form for review, never submits or saves)
  --ad-file=<PATH> (repeatable)
  --allow-live-browser
  --manual-action-timeout=<SECONDS> (0-1800, default 300)
  --config=<PATH>
  --workspace-mode=portable|xdg
  --logfile=<PATH>
  --output=json
  --progress-file=<PATH> (append one JSON line per run/phase/ad event; survives kills)
  --query=<TEXT> --category-id=<ID> --min-price=<EUR> --max-price=<EUR> --pages=1..3
  --conversation=<ID> --limit=1..100 --include-buyer
  --confirm --text=<REPLY> --after=<NEWEST_MESSAGE_ID> --ad-id=<ID> --mark-read
`;
}
